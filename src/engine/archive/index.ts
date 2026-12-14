// Offline maintenance by a trusted database owner. No caller-provided query,
// file names, scopes, or SQL are accepted from a FHIR endpoint.
import type { SQL, TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { generation } from "../metadata";
import { indexedValues } from "../search/text";
import { parseResource, validateResource } from "../wire";

const format = "stoke-engine-v1";
const tables = ["resource", "revision", "receipt", "outbox"] as const;
type Table = typeof tables[number];
type Detail = { sha256: string; bytes: number; rows: number };
export type Manifest = { format: typeof format; generation: string; files: Record<Table, Detail> };
const queries = {
  resource: "select key,kind,scope,current_version,deleted from resource order by key",
  revision: `select key,version,body,to_char(recorded at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as recorded from revision order by key collate "C",version`,
  receipt: 'select operation,digest,response from receipt order by operation collate "C"',
  outbox: 'select key,version from outbox order by key collate "C",version',
  heads: `select r.key,r.current_version as version,v.body from resource r join revision v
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

function checkBody(row: any) {
  if (row.body === null) return null;
  const r = parseResource(row.body);
  if (r.resourceType + "/" + r.id !== row.key || r.meta?.versionId !== String(row.version))
    throw Error("Revision identity mismatch");
  validateResource(r);
  return r;
}

// Map only the expected columns into the SQL insert helper.
function checked(table: Table, row: any) {
  const { key, kind, scope, current_version, deleted, body, recorded, version, operation, digest, response } = row;
  const positive = (n: any) => Number.isInteger(n) && n > 0;
  switch (table) {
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
        checkBody(row);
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

export async function backup(db: SQL, directory: string): Promise<Manifest> {
  await mkdir(directory, { mode: 0o700 });
  const files = {} as Record<Table, Detail>;
  await db.begin(async (tx) => {
    await snapshot(tx);
    await checkHeads(tx);
    for (const table of tables) {
      const output = await open(join(directory, table + ".ndjson"), "wx", 0o600);
      const hash = createHash("sha256");
      let rows = 0,
        bytes = 0;
      try {
        for await (const page of batches(tx, table)) {
          const chunk = Buffer.from(page.map((row) => JSON.stringify(checked(table, row)) + "\n").join(""));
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
  });
  const manifest: Manifest = { format, generation, files };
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
    await tx`insert into ${tx(table)} ${tx(page)}`;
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
  for await (const page of batches(tx, "heads")) {
    const expected = [];
    for (const row of page) {
      heads++;
      const r = checkBody(row);
      if (!r) continue;
      const values = indexedValues(r);
      for (const [ordinal, { code, value, system }] of values.entries())
        expected.push({ key: row.key, ordinal, code, value, system: system ?? null });
    }
    terms += expected.length;
    if (write) {
      for (let i = 0; i < expected.length; i += 1000)
        await tx`insert into term ${tx(expected.slice(i, i + 1000))}`;
    } else {
      const keys = page.map((row) => row.key);
      const found = await tx`select key,ordinal,code,value,system from term
         where key in ${tx(keys)} order by key collate "C",ordinal`;
      if (
        found.length !== expected.length ||
        expected.some((value, i) => {
          const row = found[i];
          return (
            value.key !== row.key ||
            value.ordinal !== row.ordinal ||
            value.code !== row.code ||
            value.value !== row.value ||
            value.system !== row.system
          );
        })
      )
        throw Error("Search index differs from current revisions");
    }
  }
  return { generation, heads, terms };
}

export async function verifyIndex(db: SQL) {
  return db.begin(async (tx) => {
    await snapshot(tx);
    await checkHeads(tx);
    return project(tx, false);
  });
}

async function rebuild(tx: TransactionSQL) {
  await checkHeads(tx);
  await tx`delete from term`;
  await project(tx, true);
  return project(tx, false);
}

export async function reindex(db: SQL) {
  return db.begin(async (tx) => {
    await tx`set local row_security=off`;
    await tx`lock table resource,revision,term in share row exclusive mode`;
    return rebuild(tx);
  });
}

export async function restore(db: SQL, directory: string) {
  const manifest: Manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  if (
    manifest.format !== format ||
    !tables.every((table) => manifest.files?.[table]) ||
    !/^[a-f0-9]{64}$/.test(manifest.generation)
  )
    throw Error("Invalid or incompatible archive manifest");
  return db.begin(async (tx) => {
    await tx`set local row_security=off`;
    await tx`lock table resource,revision,term,receipt,outbox in access exclusive mode`;
    const existing = await tx`select 1 where exists(select from resource) or exists(select from revision)
        or exists(select from term) or exists(select from receipt) or exists(select from outbox)`;
    if (existing.length) throw Error("Restore requires an empty initialized database");
    for (const table of tables) await restoreTable(tx, directory, table, manifest.files[table]);
    const index = await rebuild(tx);
    return { manifest, index };
  });
}
