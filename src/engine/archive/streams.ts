// Shared wire format for offline export, restore and catch-up.
import type { TransactionSQL } from "bun";
import type { Dependencies, Projection } from "./selection";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { archiveLines } from "./lines";
import { pointer } from "../blobs/pointer";
import { hasAttachmentPointer, hydrateDocumentReferences } from "../blobs/attachments";
import { parseRevision, serializeResource } from "../wire";
import { checkBody } from "../generations/project";

export const format = "stoke-engine-v1";
export const tables = ["resource", "revision", "receipt", "outbox"] as const;
export const queueFormat = "stoke-engine-v2";
export const queueTables = ["event_consumer", "event_delivery"] as const;
export type Table = typeof tables[number] | typeof queueTables[number];
export type Detail = { sha256: string; bytes: number; rows: number };
export type Manifest = {
  selection?: Projection;
  format: typeof format | typeof queueFormat;
  generation: string;
  files: Record<typeof tables[number], Detail> & Partial<Record<typeof queueTables[number], Detail>>;
};
const queries = {
  resource: "select key,kind,scope,current_version,deleted from resource order by key",
  revision: `select key,version,body,to_char(recorded at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as recorded from revision order by key collate "C",version`,
  receipt: 'select operation,digest,response from receipt order by operation collate "C"',
  outbox: 'select key,version from outbox order by key collate "C",version',
  event_consumer: 'select id,actor,kinds from event_consumer order by id collate "C"',
  // Pending rows include in-flight leases. A lease belongs only to the old process.
  event_delivery:
    'select consumer,key,version,attempts from event_delivery order by consumer collate "C",key,version',
  heads: `select r.key,r.scope,r.current_version as version,r.deleted,v.body from resource r join revision v
 on v.key=r.key and v.version=r.current_version order by r.key`,
};

export async function* batches(tx: TransactionSQL, source: keyof typeof queries) {
  // Each prepared FETCH must always have the same result schema.
  const cursor = "archive_" + source;
  await tx.unsafe("declare " + cursor + " no scroll cursor for " + queries[source]);
  for (;;) {
    const rows: any[] = await tx.unsafe("fetch forward 64 from " + cursor);
    if (!rows.length) break;
    if (source === "revision" || source === "heads") {
      const idx: number[] = [];
      for (let i = 0; i < rows.length; i++) {
        if (hasAttachmentPointer(rows[i].body)) idx.push(i);
      }
      if (idx.length) {
        const hydrated = await hydrateDocumentReferences(
          tx,
          idx.map((i) => parseRevision(rows[i].body))
        );
        for (let j = 0; j < idx.length; j++) {
          rows[idx[j]] = { ...rows[idx[j]], body: serializeResource(hydrated[j]) };
        }
      }
    }
    yield rows;
  }
  await tx.unsafe("close " + cursor);
}

// Map only the expected columns into the SQL insert helper.
export function checked(table: Table, row: any, deps?: Dependencies, storage?: "inline" | "legacy-files") {
  const { key, kind, scope, current_version, deleted, body, recorded, version, operation, digest, response } = row;
  const positive = (n: any) => Number.isInteger(n) && n > 0;
  switch (table) {
    case "event_consumer":
      if (
        typeof row.id === "string" &&
        row.id &&
        typeof row.actor === "string" &&
        row.actor &&
        Array.isArray(row.kinds) &&
        row.kinds.length &&
        row.kinds.every((k: unknown) => typeof k === "string")
      )
        return { id: row.id, actor: row.actor, kinds: row.kinds };
      break;
    case "event_delivery":
      if (
        typeof row.consumer === "string" &&
        row.consumer &&
        typeof key === "string" &&
        positive(version) &&
        Number.isInteger(row.attempts) &&
        row.attempts >= 0
      )
        return { consumer: row.consumer, key, version, attempts: row.attempts };
      break;
    case "resource":
      if (
        typeof key === "string" &&
        /^[A-Z][A-Za-z0-9]+\/[A-Za-z0-9.-]{1,64}$/.test(key) &&
        kind === key.split("/")[0] &&
        typeof scope === "string" &&
        scope &&
        positive(current_version) &&
        typeof deleted === "boolean"
      )
        return { key, kind, scope, current_version, deleted };
      break;
    case "revision":
      if (
        typeof key === "string" &&
        positive(version) &&
        (body === null || typeof body === "string") &&
        typeof recorded === "string" &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(recorded)
      ) {
        const resource = checkBody(row);
        if (storage === "inline" && pointer(resource))
          throw Error("File-backed Binary history requires migration or a backup with its object directory");
        deps?.scan(resource);
        return { key, version, body, recorded };
      }
      break;
    case "receipt":
      if (typeof operation === "string" && typeof digest === "string" && typeof response === "string")
        return { operation, digest, response };
      break;
    case "outbox":
      if (typeof key === "string" && positive(version)) return { key, version };
      break;
  }
  throw Error("Invalid archive record in " + table);
}

// Keep both ends of a restore streaming. The byte budget holds back a run
// of large bodies, while a single larger record remains valid.
export async function* records(directory: string, table: Table, detail: Detail) {
  const hash = createHash("sha256");
  let rows = 0, bytes = 0, size = 0;
  let page: any[] = [];
  for await (const lines of archiveLines(join(directory, table + ".ndjson"), chunk => {
    hash.update(chunk);
    bytes += chunk.length;
  })) {
    for (const line of lines) {
      page.push(checked(table, JSON.parse(line)));
      rows++;
      size += Buffer.byteLength(line);
      if (page.length === 64 || size >= 2 * 1024 * 1024) {
        yield page;
        page = [];
        size = 0;
      }
    }
  }
  if (hash.digest("hex") !== detail.sha256 || rows !== detail.rows || bytes !== detail.bytes)
    throw Error("Archive checksum or count mismatch in " + table);
  if (page.length) yield page;
}
