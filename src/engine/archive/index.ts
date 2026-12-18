import { requireInlineBinaries } from "../blobs/inline";
import { dehydrateDocumentReference, storeAttachmentBlobs, type AttachmentBlob } from "../blobs/attachments";
import { parseRevision, serializeResource } from "../wire";
import { Dependencies, selectScopes } from "./selection";
import type { Selection } from "./selection";
// Offline maintenance by a trusted database owner. No caller-provided query,
// file names, scopes, or SQL are accepted from a FHIR endpoint.
import type { SQL, TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { open, mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { generation } from "../metadata";
import { requireGeneration, rebuildGeneration } from "../generations";
import { foldAndAnalyze } from "../generations/perf";
import { projectPage } from "../generations/project";

import {
  batches, checked, format, queueFormat, queueTables, records, tables, type Manifest, type Table, type Detail,
} from "./streams";
export type { Manifest } from "./streams";

async function checkHeads(tx: TransactionSQL) {
  // A valid archive must check every key. The revision PK guarantees at
  // most one matching head per resource, even during a deferred FK check.
  // Project the null flag before joining (OFFSET 0 prevents flattening)
  // so a batched hash join never spills full FHIR bodies to disk.
  const [check] = await tx`select
    count(*) filter (where v.version=r.current_version and r.deleted=v.tombstone)
      = (select count(*) from resource)
    and count(*) filter (where v.version>r.current_version)=0 as valid
    from resource r join (
      select key,version,body is null as tombstone from revision offset 0
    ) v using(key)`;
  if (!check.valid) throw Error("Inconsistent revision head or tombstone");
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

export function backup(db: SQL, directory: string, storage: "inline" | "legacy-files" = "inline") {
  return writeArchive(db, directory, null, storage);
}
export function exportScopes(db: SQL, directory: string, request: Selection, storage: "inline" | "legacy-files" = "inline") {
  if (!request) throw Error("Export scope unavailable");
  return writeArchive(db, directory, request, storage);
}
async function writeArchive(db: SQL, directory: string, request: Selection | null, storage: "inline" | "legacy-files"): Promise<Manifest> {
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
              page.map((row) => JSON.stringify(checked(table, row, deps, storage)) + "\n").join("")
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

export type RestoreProgress = (stage: string, rows: number) => void;

// A listing is initially empty. Its deferred refresh can cache a sequential
// DELETE for each incoming key and rescan every preceding row until commit.
// Each listing starts filling at a different point in key order. Give the
// planner statistics once that table has a representative first batch.
// Use only fixed engine table names, including on older installations.
const restoreTables = [
  "resource", "revision", "index_head", "indexed_term",
  "appointment_listing", "communication_link", "text_listing", "composition_listing",
  "composition_header", "task_listing", "reference_edge",
  "current_reference", "resource_owner_task",
];
async function analyzeNewTables(tx: TransactionSQL, pending: Set<string>) {
  if (!pending.size) return;
  const populated = await tx`select relname from pg_catalog.pg_stat_xact_user_tables
    where schemaname='public' and n_tup_ins >= 512`;
  for (const { relname } of populated) {
    if (pending.delete(relname)) await tx`analyze public.${tx(relname)}`;
  }
}

// Both portable formats write ASCII resource keys and revision keys in C
// order. Join each resource page to its entire history without accumulating
// a prolific resource's earlier revisions. Keep only the current bodies for
// extraction. Flush deferred foreign keys and listing triggers AFTER terms
// are complete for the range. No commit occurs before all checks succeed.
async function restoreHeads(tx: TransactionSQL, directory: string, manifest: Manifest, progress?: RestoreProgress) {
  const [{ active }] = await tx`select active from index_state`;
  const [hasBlobTable] = await tx`select to_regclass('public.attachment_blob') is not null as present`;
  const useBlobs = Boolean(hasBlobTable?.present);
  const history = records(directory, "revision", manifest.files.revision);
  const pending = new Set(restoreTables);
  let heads = 0, last = "", flushed = 0;
  try {
    let revisions = (await history.next()).value || [];
    for await (const resources of records(directory, "resource", manifest.files.resource)) {
      for (const row of resources) {
        if (row.key <= last) throw Error("Expected resource archive in C key order");
        last = row.key;
      }
      await tx`insert into resource ${tx(resources)}`;
      const current = new Map(resources.map(r => [r.key, {
        key: r.key, scope: r.scope, version: r.current_version, deleted: r.deleted, projected: null,
        body: null as string | null,
      }]));
      while (revisions.length && revisions[0].key <= last) {
        const end = revisions.findIndex(r => r.key > last);
        const page = revisions.splice(0, end < 0 ? revisions.length : end);
        const pageBlobs: AttachmentBlob[] = [];
        for (const row of page) {
          const owner = current.get(row.key);
          if (!owner) throw Error("Missing revision owner or unordered revision archive");
          row.scope = owner.scope;
          if (row.version === owner.version) owner.body = row.body;
          if (useBlobs && row.body !== null && row.key.startsWith("DocumentReference/")) {
            const { resource, blobs, changed } = dehydrateDocumentReference(parseRevision(row.body));
            if (changed) {
              row.body = serializeResource(resource);
              pageBlobs.push(...blobs);
            }
          }
        }
        if (pageBlobs.length) await storeAttachmentBlobs(tx, pageBlobs);
        // Preserve the original FHIR JSON text and microsecond timestamps.
        await tx`insert into revision(key,scope,version,body,recorded)
          select key,scope,version,body,recorded
          from jsonb_to_recordset(${JSON.stringify(page)}::text::jsonb)
            v(key text,scope text,version integer,body text,recorded timestamptz)`;
        if (!revisions.length) revisions = (await history.next()).value || [];
      }
      await projectPage(tx, active, [...current.values()], "restore");
      heads += resources.length;
      if (heads - flushed >= 1024) {
        await tx.unsafe("set constraints all immediate; set constraints all deferred").simple();
        await analyzeNewTables(tx, pending);
        flushed = heads;
        progress?.("import", heads);
      }
    }
    if (revisions.length) throw Error("Missing revision owner");
    await tx`set constraints all immediate`;
    if (heads !== flushed) progress?.("import", heads);
  } finally {
    await history.return(undefined);
  }
}

async function project(tx: TransactionSQL, progress?: RestoreProgress, stage = "verify") {
  let heads = 0, terms = 0;
  const [{ active }] = await tx`select active from index_state`;
  for await (const page of batches(tx, "heads")) {
    heads += page.length;
    terms += await projectPage(tx, active, page, "verify");
    if (heads % 1024 === 0) progress?.(stage, heads);
  }
  if (heads % 1024) progress?.(stage, heads);
  return { generation, heads, terms };
}

export async function verifyIndex(db: SQL, progress?: RestoreProgress) {
  return db.begin(async (tx) => {
    await snapshot(tx);
    await requireGeneration(tx);
    await checkHeads(tx);
    return project(tx, progress, "readback");
  });
}

export const reindex = rebuildGeneration;

// A full generation upgrade loads in resource-key order. Inserting the
// folded value digest in that order causes random B-tree leaf reads. Keep
// every constraint and the indexes used by listing triggers during import.
// Only the stock secondary index on a fresh, exclusively locked destination
// is eligible. Leave operator-maintained definitions and metadata alone.
async function stockExactIndex(tx: TransactionSQL) {
  const [row] = await tx`select pg_catalog.pg_get_indexdef(i.indexrelid) as definition
    from pg_catalog.pg_index i join pg_catalog.pg_class c on c.oid=i.indexrelid
    where i.indrelid='public.indexed_term'::regclass
      and i.indexrelid=pg_catalog.to_regclass('public.exact_term')
      and i.indisvalid and i.indisready and not i.indisunique
      and not i.indisclustered and not i.indisreplident
      and c.reltablespace=0 and c.reloptions is null
      and pg_catalog.obj_description(c.oid,'pg_class') is null`;
  return (
    row?.definition ===
      "CREATE INDEX exact_term ON public.indexed_term USING btree (slot, code, folded_digest, split_part(key, '/'::text, 1)) WHERE (folded_digest IS NOT NULL)" ||
    row?.definition ===
      "CREATE INDEX exact_term ON public.indexed_term USING btree (slot, code, folded_digest, key)"
  );
}

export async function restore(
  db: SQL,
  directory: string,
  expectedManifest?: string,
  prepareFiles?: (tx: TransactionSQL) => Promise<void>,
  progress?: RestoreProgress,
  indexing: "incremental" | "bulk-exact" = "incremental"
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
    const bulk = indexing === "bulk-exact" && await stockExactIndex(tx);
    if (bulk) await tx`drop index public.exact_term`;
    await restoreHeads(tx, directory, manifest, progress);
    if (!prepareFiles) await requireInlineBinaries(tx);
    // restoreHeads has drained the deferred triggers. DDL, data and the
    // independent projection check all roll back on any later failure.
    if (bulk) {
      await tx`create index exact_term on public.indexed_term (slot,code,folded_digest,(split_part(key,'/',1))) where folded_digest is not null`;
      if (!await stockExactIndex(tx)) throw Error("Exact term index differs after bulk build");
    }
    await tx`analyze resource, revision, index_head, indexed_term`;
    // Insert outbox first, before restoring registrations. Fanout must never
    // regenerate already acknowledged or suppressed notifications.
    for (const table of selected) {
      if (table === "resource" || table === "revision") continue;
      let rows = 0;
      for await (const page of records(directory, table, manifest.files[table]!)) {
        if (table === "event_consumer") {
          await tx`insert into event_consumer(id,actor,kinds)
            select id,actor,kinds from jsonb_to_recordset(${JSON.stringify(page)}::text::jsonb)
              t(id text,actor text,kinds jsonb)`;
        } else await tx`insert into ${tx(table)} ${tx(page)}`;
        rows += page.length;
        if (rows % 1024 === 0) progress?.(table, rows);
      }
      if (rows % 1024) progress?.(table, rows);
    }
    await checkHeads(tx);
    const index = await project(tx, progress);
    await foldAndAnalyze(tx);
    return { manifest, index };
  });
}
