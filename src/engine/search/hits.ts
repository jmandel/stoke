import type { TransactionSQL } from "bun";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { cursorBudget, cursorSlots } from "./cursors";
import { SearchError } from "../query";

export type Hit = { key: string; version: number; contained?: number; childId?: string };
export const chunkSize = 2048;
// Keep small arrays cheap to slice. Above the average slot allowance,
// retaining an array would exhaust the weight budget before the slots.
// Cursor retention is independent of portal and SELECT fetch sizes.
export const packFrom = Math.floor(cursorBudget / cursorSlots) + 1;
const maxRows = 1000000;
const maxBytes = 32 * 1024 * 1024;

// Position is defined by the SQL ORDER BY at the original snapshot. Keep
// the exact version per position. Decompress only chunks touching a page.
export class PackedHits {
  private chunks: Buffer[] = [];
  bytes = 0;
  length = 0;
  append(rows: Hit[]) {
    if (rows.length > chunkSize || this.length % chunkSize !== 0)
      throw Error("Invalid search chunk boundary");
    const data = deflateRawSync(JSON.stringify(rows), { level: 1 });
    if (
      this.length + rows.length > maxRows ||
      this.bytes + data.byteLength > maxBytes
    )
      throw new SearchError("Search exceeds snapshot budget", 422);
    this.bytes += data.byteLength;
    this.length += rows.length;
    const exact = Buffer.allocUnsafeSlow(data.byteLength);
    data.copy(exact);
    this.chunks.push(exact);
  }
  slice(start: number, end: number): Hit[] {
    const page: Hit[] = [];
    for (
      let index = Math.floor(start / chunkSize);
      index * chunkSize < Math.min(end, this.length);
      index++
    ) {
      const at = index * chunkSize;
      const rows: Hit[] = JSON.parse(
        inflateRawSync(this.chunks[index]).toString()
      );
      page.push(...rows.slice(Math.max(0, start - at), end - at));
    }
    return page;
  }
}

function singleBatch(rows: Hit[]) {
  if (rows.length < packFrom) return rows;
  const packed = new PackedHits();
  packed.append(rows);
  return packed;
}

// DECLARE replans on each execution. A bounded SELECT can reuse a prepared
// plan even for entirely different bindings. Learn only the fetch strategy
// for parameterized SQL, never identities, rows, grants or parameter values.
export class HitScanner {
  private small = new Map<string, boolean>();

  async scan(tx: TransactionSQL, sql: string, values: string[],
    { probe = true, batch = false }: {probe?: boolean; batch?: boolean} = {}) {
    // A rare term says little about the cost of a subsequent common one.
    // Don't repeat a full text lookup and sort to discover it overflowed.
    if (!probe) return streamHits(tx, sql, values, batch);
    if (this.small.get(sql)) {
      const rows = await tx.unsafe<Hit[]>(sql + " limit " + chunkSize, values);
      if (rows.length < chunkSize) return singleBatch(rows);
      // A different binding can match many more rows. Restart in this
      // same snapshot and keep mixed shapes streaming until eviction.
      this.small.set(sql, false);
    }
    const hits = await streamHits(tx, sql, values, batch);
    if (hits.length >= chunkSize || !this.small.has(sql)) {
      if (this.small.size >= 256 && !this.small.has(sql))
        this.small.delete(this.small.keys().next().value!);
      this.small.set(sql, hits.length < chunkSize);
    }
    return hits;
  }
}

async function streamHits(
  tx: TransactionSQL,
  sql: string,
  values: string[],
  batch: boolean,
) {
  // The portal exists only inside the read transaction. No connection or
  // PostgreSQL snapshot stays open while a client thinks between requests.
  await tx.unsafe("declare matches no scroll cursor for " + sql, values);
  try {
    return await fetchMatches(tx);
  } finally {
    // A batch reuses this transaction. A standalone search ends it
    // immediately after hydration and needs no extra round trip.
    if (batch) await tx.unsafe("close matches");
  }
}

async function fetchMatches(tx: TransactionSQL) {
  const fetch = () =>
    tx.unsafe<Hit[]>("fetch forward " + chunkSize + " from matches");
  let rows = await fetch();
  if (rows.length < chunkSize) return singleBatch(rows);
  const packed = new PackedHits();
  while (rows.length) {
    packed.append(rows);
    if (rows.length < chunkSize) break;
    rows = await fetch();
  }
  return packed;
}
