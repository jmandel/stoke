import { Dependencies, selectScopes } from "./selection";
import type { Projection, Selection } from "./selection";
// Offline maintenance by a trusted database owner. No caller-provided query,
// file names, scopes, or SQL are accepted from a FHIR endpoint.
import type { SQL, TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { generation } from "../metadata";
import { requireGeneration, rebuildGeneration } from "../generations";
import { checkBody, projectPage } from "../generations/project";

const format = "stoke-engine-v1";
const tables = ["resource", "revision", "receipt", "outbox"] as const;
const queueFormat = "stoke-engine-v2";
const queueTables = ["event_consumer", "event_delivery"] as const;
type Table = typeof tables[number] | typeof queueTables[number];
type Detail = { sha256: string; bytes: number; rows: number };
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

async function* batches(tx: TransactionSQL, source: keyof typeof queries) {
  // Each prepared FETCH must always have the same result schema.
  const cursor = "archive_" + source;
  await tx.unsafe("declare " + cursor + " no scroll cursor for " + queries[source]);
  for (;;) {
    const rows: any[] = await tx.unsafe("fetch forward 64 from " + cursor);
    if (!rows.length) break;
    yield rows;
  }
  await tx.unsafe("close " + cursor);
}

// Map only the expected columns into the SQL insert helper.
function checked(table: Table, row: any, deps?: Dependencies) {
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

async function checkHeads(tx: TransactionSQL) {
  const problem = await tx`select 1 from resource r left join revision v
   on v.key=r.key and v.version=r.current_version
   where v.key is null or r.deleted<>(v.body is null)
      or exists(select 1 from revision later where later.key=r.key and later.version>r.current_version)
   limit 1`;
  if (problem.length) throw Error("Inconsistent revision head or tombstone");
}

async function snapshot(tx: TransactionSQL) {
  await tx`set transaction isolation level repeatable read read only`;
  // PostgreSQL rejects any accidental row filtering for this transaction.
  await tx`set local row_security=off`;
}

async function hasDelivery(tx: TransactionSQL) {
  const [r] = await tx`select to_regclass('event_consumer') is not null as consumers,
      to_regclass('event_delivery') is not null as deliveries`;
  if (r.consumers !== r.deliveries) throw Error("Incomplete event schema");
  return r.consumers as boolean;
}

export function backup(db: SQL, directory: string) {
  return writeArchive(db, directory, null);
}
export function exportScopes(db: SQL, directory: string, request: Selection) {
  if (!request) throw Error("Export scope unavailable");
  return writeArchive(db, directory, request);
}
async function writeArchive(db: SQL, directory: string, request: Selection | null): Promise<Manifest> {
  await mkdir(directory, { mode: 0o700 });
  const files = {} as Record<Table, Detail>;
  const selection = await db.begin(async (tx) => {
    if (request) await tx`set transaction isolation level repeatable read read only`;
    else await snapshot(tx);
    await requireGeneration(tx);
    const deps = request ? new Dependencies(await selectScopes(tx, request)) : undefined;
    await checkHeads(tx);
    const selected = !request && (await hasDelivery(tx)) ? [...tables, ...queueTables] : tables;
    for (const table of selected) {
      const output = await open(join(directory, table + ".ndjson"), "wx", 0o600);
      const hash = createHash("sha256");
      let rows = 0,
        bytes = 0;
      try {
        const omit = deps && table !== "resource" && table !== "revision";
        if (!omit)
          for await (const page of batches(tx, table)) {
            const chunk = Buffer.from(
              page.map((row) => JSON.stringify(checked(table, row, deps)) + "\n").join("")
            );
            await deps?.flush(tx);
            hash.update(chunk);
            rows += page.length;
            bytes += chunk.length;
            await output.writeFile(chunk);
          }
        await output.sync();
      } finally {
        await output.close();
      }
      files[table] = { rows, bytes, sha256: hash.digest("hex") };
    }
    return deps?.projection;
  });
  const manifest: Manifest = {
    ...(selection ? { selection } : {}),
    format: files.event_consumer ? queueFormat : format,
    generation,
    files,
  };
  const pending = join(directory, "manifest.partial");
  const output = await open(pending, "wx", 0o600);
  try {
    await output.writeFile(JSON.stringify(manifest, null, 2) + "\n");
    await output.sync();
  } finally {
    await output.close();
  }
  await rename(pending, join(directory, "manifest.json"));
  return manifest;
}

async function restoreTable(tx: TransactionSQL, directory: string, table: Table, detail: Detail) {
  const hash = createHash("sha256");
  let rows = 0,
    bytes = 0,
    rest = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const page: any[] = [];
  async function flush() {
    if (!page.length) return;
    if (table === "revision") {
      // The body stays opaque text, including decimal spelling. Recover the
      // authoritative owner in one join instead of a trigger lookup per row.
      const inserted = await tx`insert into revision(key,scope,version,body,recorded)
        select r.key,r.scope,v.version,v.body,v.recorded
        from jsonb_to_recordset(${JSON.stringify(page)}::text::jsonb)
          v(key text,version integer,body text,recorded timestamptz)
        join resource r on r.key=v.key collate "C" returning key`;
      if (inserted.length !== page.length) throw Error("Missing revision owner");
    } else if (table === "event_consumer") {
      await tx`insert into event_consumer(id,actor,kinds)
        select id,actor,kinds from jsonb_to_recordset(${JSON.stringify(
          page
        )}::text::jsonb) t(id text,actor text,kinds jsonb)`;
    } else await tx`insert into ${tx(table)} ${tx(page)}`;
    page.length = 0;
  }
  for await (const chunk of createReadStream(join(directory, table + ".ndjson"))) {
    hash.update(chunk);
    bytes += chunk.length;
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      page.push(checked(table, JSON.parse(line)));
      rows++;
      if (page.length === 64) await flush();
    }
  }
  rest += decoder.decode();
  if (rest || hash.digest("hex") !== detail.sha256 || rows !== detail.rows || bytes !== detail.bytes)
    throw Error("Archive checksum or count mismatch in " + table);
  await flush();
}

async function project(tx: TransactionSQL, write: boolean) {
  let heads = 0,
    terms = 0;
  const [{ active }] = await tx`select active from index_state`;
  for await (const page of batches(tx, "heads")) {
    heads += page.length;
    terms += await projectPage(tx, active, page, write ? "restore" : "verify");
  }
  return { generation, heads, terms };
}

export async function verifyIndex(db: SQL) {
  return db.begin(async (tx) => {
    await snapshot(tx);
    await requireGeneration(tx);
    await checkHeads(tx);
    return project(tx, false);
  });
}

async function rebuild(tx: TransactionSQL) {
  await checkHeads(tx);
  await tx`delete from term`;
  await project(tx, true);
  await tx`analyze index_head, indexed_term`;
  return project(tx, false);
}

export const reindex = rebuildGeneration;

export async function restore(
  db: SQL,
  directory: string,
  expectedManifest?: string,
  prepareFiles?: (tx: TransactionSQL) => Promise<void>
) {
  const data = await readFile(join(directory, "manifest.json"));
  if (expectedManifest && createHash("sha256").update(data).digest("hex") !== expectedManifest)
    throw Error("Database manifest checksum mismatch");
  const manifest: Manifest = JSON.parse(data.toString("utf8"));
  const queue = manifest.format === queueFormat;
  const selected = queue ? [...tables, ...queueTables] : tables;
  if (
    (!queue && manifest.format !== format) ||
    !selected.every((table) => manifest.files?.[table]) ||
    !/^[a-f0-9]{64}$/.test(manifest.generation)
  )
    throw Error("Invalid or incompatible archive manifest");
  return db.begin(async (tx) => {
    await tx`set local row_security=off`;
    await prepareFiles?.(tx);
    await requireGeneration(tx, true);
    await tx`lock table resource,revision,indexed_term,receipt,outbox in access exclusive mode`;
    if (await hasDelivery(tx)) {
      await tx`lock table event_consumer,event_delivery in access exclusive mode`;
      if ((await tx`select from event_consumer limit 1`).length)
        throw Error("Restore requires an empty event registry");
    } else if (queue) throw Error("Run installEvents before restoring registered consumers");
    const existing = await tx`select 1 where exists(select from resource) or exists(select from revision)
        or exists(select from term) or exists(select from receipt) or exists(select from outbox)`;
    if (existing.length) throw Error("Restore requires an empty initialized database");
    // Insert outbox first, before restoring registrations. Fanout must never
    // regenerate already acknowledged or suppressed notifications.
    for (const table of selected) {
      await restoreTable(tx, directory, table, manifest.files[table]!);
      if (table === "resource") await tx`analyze resource`;
      if (table === "revision") await tx`analyze revision`;
    }
    const index = await rebuild(tx);
    return { manifest, index };
  });
}
