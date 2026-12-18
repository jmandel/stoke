// Trusted offline owner only. Advance an isolated, previously verified restore
// from one authenticated full cut to the next. Preserve every old revision,
// receipt and outbox identity. Never run delivery workers on this database.
import type { SQL, TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { isIdentityScope } from "../../community/account";
import { isUserScope } from "../access/policy";
import { requireGeneration } from "../generations";
import { projectPage } from "../generations/project";
import { batches, checked, format, queueFormat, queueTables, records, tables,
  type Detail, type Manifest, type Table } from "./streams";
import type { RestoreProgress } from "./index";

const all = [...tables, ...queueTables];
const empty = { rows: 0, bytes: 0, sha256: createHash("sha256").digest("hex") };
const equal = (a: Detail, b: Detail) => a.rows === b.rows && a.bytes === b.bytes && a.sha256 === b.sha256;
const detail = (manifest: Manifest, table: Table) => manifest.files[table] ?? empty;
const reserved = (scope: string) => scope === "authority" || isIdentityScope(scope) || isUserScope(scope);

function compare(table: Table, a: any, b: any) {
  // Receipt keys need byte order. The other keys are ASCII FHIR addresses.
  if (table === "receipt") return Buffer.compare(Buffer.from(a.operation), Buffer.from(b.operation));
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  return table === "resource" ? 0 : a.version - b.version;
}

// Merge the database cursor with the incoming file. Fingerprint every old
// row even when no replacement is needed. Keep only changed rows in PG temp
// tables until the complete source and destination checks have passed.
async function compareStream(
  tx: TransactionSQL, table: Table, directory: string, next: Manifest, progress?: RestoreProgress
) {
  const digest = createHash("sha256");
  let rows = 0, bytes = 0;
  async function* current() {
    for await (const page of batches(tx, table)) {
      const values = page.map(r => checked(table, r));
      const chunk = Buffer.from(values.map(row => JSON.stringify(row) + "\n").join(""));
      digest.update(chunk);
      rows += values.length;
      bytes += chunk.length;
      if (rows % 16384 === 0) progress?.("compare-" + table, rows);
      yield values;
    }
  }
  const queue = table === "event_consumer" || table === "event_delivery";
  const input = next.files[table];
  const cursor = current();
  let old = (await cursor.next()).value ?? [];
  let last: any;
  if (input) for await (const page of records(directory, table, input)) {
    const changes = [];
    for (const row of page) {
      if (!queue) {
        if (last && compare(table, last, row) >= 0) throw Error("Unordered " + table + " archive");
        last = row;
        const prior = old[0];
        const cmp = prior ? compare(table, prior, row) : 1;
        if (cmp < 0) throw Error("Missing previous " + table);
        if (!cmp) {
          old.shift();
          if (!old.length) old = (await cursor.next()).value ?? [];
          if (JSON.stringify(prior) === JSON.stringify(row)) continue;
          if (table !== "resource") throw Error("Rewritten " + table);
          if (row.current_version < prior.current_version ||
              (row.current_version === prior.current_version && row.deleted !== prior.deleted))
            throw Error("Invalid head change");
          if (row.scope !== prior.scope && (reserved(row.scope) || reserved(prior.scope!)))
            throw Error("Cannot move into or out of protected administration");
        }
      }
      changes.push(row);
    }
    if (!changes.length) continue;
    if (table === "event_consumer")
      await tx`insert into catch_event_consumer select id,actor,kinds
        from jsonb_to_recordset(${JSON.stringify(changes)}::text::jsonb) t(id text,actor text,kinds jsonb)`;
    else if (table === "revision")
      await tx`insert into catch_revision select key,version,body,recorded
        from jsonb_to_recordset(${JSON.stringify(changes)}::text::jsonb)
          t(key text,version integer,body text,recorded timestamptz)`;
    else await tx`insert into ${tx("catch_" + table)} ${tx(changes)}`;
  }
  if (!queue && old.length) throw Error("Missing previous " + table);
  if (queue) for await (const _ of cursor) { /* finish hashing the old queue */ }
  return { rows, bytes, sha256: digest.digest("hex") };
}

async function applyChanges(tx: TransactionSQL, slot: string, progress?: RestoreProgress) {
  // No gaps after the previous head, no backfill into an earlier hole, and
  // no revision without its corresponding changed head.
  const bad = await tx`with additions as (
      select key,min(version) first_v,max(version) last_v,count(*) n from catch_revision group by key
    ) select 1 from catch_resource c full join additions a using(key) left join resource r using(key)
      where c.key is null or coalesce(a.n,0) <> c.current_version-coalesce(r.current_version,0)
      or a.first_v <> coalesce(r.current_version,0)+1 or a.last_v <> c.current_version limit 1`;
  if (bad.length) throw Error("Missing or unexpected intervening revision");
  const [counts] = await tx`select count(*)::int as changed,
      count(*) filter(where r.key is null)::int as created,
      count(*) filter(where c.scope <> r.scope)::int as moved,
      count(*) filter(where c.deleted and not coalesce(r.deleted,false))::int as deleted,
      count(*) filter(where not c.deleted and r.deleted)::int as restored,
      (select count(*)::int from catch_revision) as revisions
    from catch_resource c left join resource r using(key)`;

  // Removing a changed projection first cascades only through derived data.
  // Ordinary resource and revision triggers regenerate all dependent listings.
  await tx`set constraints revision_key_scope_fkey deferred`;
  await tx`delete from index_head h using catch_resource c where h.slot=${slot} and h.key=c.key`;
  await tx`insert into resource(key,kind,scope,current_version,deleted)
    select key,kind,scope,current_version,deleted from catch_resource
    on conflict(key) do update set scope=excluded.scope,current_version=excluded.current_version,deleted=excluded.deleted`;
  await tx`update revision v set scope=c.scope from catch_resource c where v.key=c.key and v.scope<>c.scope`;
  await tx`insert into revision(key,scope,version,body,recorded)
    select v.key,c.scope,v.version,v.body,v.recorded from catch_revision v join catch_resource c using(key)
    order by v.key,v.version`;
  await tx`declare catch_heads no scroll cursor for
    select c.key,c.scope,c.current_version as version,c.deleted,v.body
    from catch_resource c join revision v on v.key=c.key and v.version=c.current_version order by c.key`;
  let projected = 0;
  for (;;) {
    const page = await tx`fetch forward 64 from catch_heads`;
    if (!page.length) break;
    await projectPage(tx, slot, page, "restore");
    projected += page.length;
  }
  await tx`close catch_heads`;
  if (projected !== counts.changed) throw Error("Missing changed head");
  await tx`set constraints all immediate`;
  progress?.("reproject", projected);

  // Exact current registrations and pending effects, including acks that
  // changed without a FHIR write. Do not fan out imported outbox rows.
  await tx`delete from event_consumer`;
  await tx`insert into receipt select * from catch_receipt`;
  await tx`insert into outbox select * from catch_outbox`;
  await tx`insert into event_consumer select * from catch_event_consumer`;
  await tx`insert into event_delivery(consumer,key,version,attempts)
    select consumer,key,version,attempts from catch_event_delivery`;
  return counts;
}

// Compare the canonical SQL representation with the expected archive before
// commit. Includes microsecond timestamps, tombstones, original body bytes,
// receipts, registration filters, outbox keys and pending delivery attempts.
async function confirm(tx: TransactionSQL, next: Manifest, progress?: RestoreProgress) {
  for (const table of all) {
    const digest = createHash("sha256");
    let rows = 0, bytes = 0;
    for await (const page of batches(tx, table)) {
      const chunk = Buffer.from(page.map(r => JSON.stringify(checked(table, r)) + "\n").join(""));
      digest.update(chunk);
      bytes += chunk.length;
      rows += page.length;
      if (rows % 16384 === 0) progress?.("confirm-" + table, rows);
    }
    if (!equal({ rows, bytes, sha256: digest.digest("hex") }, detail(next, table)))
      throw Error("Post-replay mismatch in " + table);
  }
}

export async function advance(
  db: SQL, previous: Manifest, directory: string, next: Manifest,
  prepare: (tx: TransactionSQL) => Promise<void>, progress?: RestoreProgress
) {
  for (const m of [previous, next]) {
    const expected = m.format === format ? tables : all;
    if (m.selection || (m.format !== format && m.format !== queueFormat) ||
        !expected.every(t => m.files?.[t]) || Object.keys(m.files).length !== expected.length)
      throw Error("Expected complete archive streams");
  }
  if (previous.format !== next.format) throw Error("Delivery schema changed between snapshots");
  return db.begin(async tx => {
    await tx`set local row_security=off`;
    await tx`lock table write_gate in access exclusive mode nowait`;
    await requireGeneration(tx, true);
    const [state] = await tx`select active,building,previous from index_state for update`;
    if (state.building || state.previous) throw Error("Expected a single isolated index generation");
    await tx`lock table resource,revision,index_head,indexed_term,receipt,outbox,event_consumer,event_delivery
      in access exclusive mode nowait`;
    if ((await tx`select from event_delivery where lease is not null limit 1`).length)
      throw Error("Destination has an active delivery lease");
    await prepare(tx);
    await tx`create temp table catch_revision(key text collate "C",version int,body text,recorded timestamptz,
      primary key(key,version)) on commit drop`;
    for (const table of all)
      if (table !== "revision")
        await tx`create temp table ${tx("catch_" + table)} (like ${tx(table)} including defaults including indexes)
          on commit drop`;
    let atPrevious = true, atNext = true;
    for (const table of all) {
      const actual = await compareStream(tx, table, directory, next, progress);
      atPrevious &&= equal(actual, detail(previous, table));
      atNext &&= equal(actual, detail(next, table));
      if (!atPrevious && !atNext) throw Error("Destination differs from the pinned snapshot");
    }
    if (atNext) return { alreadyApplied: true as const };
    const changes = await applyChanges(tx, state.active, progress);
    await confirm(tx, next, progress);
    progress?.("confirmed", next.files.resource.rows);
    return { alreadyApplied: false as const, changes };
  });
}
