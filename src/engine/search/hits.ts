import type { TransactionSQL } from "bun";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { SearchError } from "../query";

export type Hit = { key: string; version: number };
export const chunkSize = 2048;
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

export async function scanHits(
  tx: TransactionSQL,
  sql: string,
  values: string[]
) {
  // The portal exists only inside the read transaction. No connection or
  // PostgreSQL snapshot stays open while a client thinks between requests.
  await tx.unsafe("declare matches no scroll cursor for " + sql, values);
  const fetch = () =>
    tx.unsafe<Hit[]>("fetch forward " + chunkSize + " from matches");
  let rows = await fetch();
  if (rows.length < chunkSize) return rows;
  const packed = new PackedHits();
  while (rows.length) {
    packed.append(rows);
    if (rows.length < chunkSize) break;
    rows = await fetch();
  }
  return packed;
}
