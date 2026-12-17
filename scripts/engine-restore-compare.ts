// Compare two offline, disposable PostgreSQL 16 databases initialized by the
// same checkout. Run as their owners after the reference and trial restores:
// ENGINE_TEST_DB="$reference" ENGINE_COMPARE_DB="$trial" bun --no-env-file scripts/engine-restore-compare.ts
// Exit 0 equal, 2 different, 1 invalid invocation or incomplete comparison.
// Reports counts only. This checks database parity, not the input or object store.
import { SQL, type TransactionSQL } from "bun";
import { createHash } from "node:crypto";

// Fixed table names and a total order, using each primary key where possible.
// Read base tables, including all protected rows and any unexpected slots.
const order = {
  resource: "key", revision: "key,version", index_head: "slot,key", indexed_term: "slot,key,ordinal",
  receipt: 'operation collate "C"', outbox: "key,version", decision_guard: "singleton",
  authority_member: "key,person", authority_policy: "key", composition_header: "key",
  composition_listing: "slot,key", task_listing: "slot,key", appointment_listing: "slot,key",
  text_listing: "slot,key,ordinal", task_listing_batch: "slot,keys", write_gate: "unused",
  communication_link: "slot,key,ordinal", reference_edge: "slot,key,ordinal",
  event_consumer: 'id collate "C"', event_delivery: 'consumer collate "C",key,version',
};
const optional = new Set(["communication_link", "reference_edge", "event_consumer", "event_delivery"]);

// Group the append-only change log exactly as compaction does. Batch boundaries
// can differ, and the reader view filters scopes and hides negative totals.
const counts = `select slot=(select active from public.index_state) as active,
  scope,trackers,statuses,business_status::text as codes,workgroups,specifications,sum(weight) as weight
  from public.task_count_delta group by slot,scope,trackers,statuses,business_status,workgroups,specifications
  having sum(weight)<>0 order by slot,scope,trackers,statuses,business_status,workgroups,specifications`;

// Catch a missing or disabled trigger, unvalidated foreign key or different
// index left behind by a trial even when all rows happen to agree.
const schema = `with relations as (
  select * from pg_class where relnamespace='public'::regnamespace and relkind='r'
)
select 'table' as kind,relname::text as name,row(relpersistence,relrowsecurity,relforcerowsecurity)::text as detail
  from relations
union all select 'column',relname||'.'||attname,
  row(format_type(atttypid,atttypmod),attnotnull,attgenerated,attcollation::regcollation,
    pg_get_expr(adbin,adrelid))::text from relations r join pg_attribute a on a.attrelid=r.oid
  left join pg_attrdef d on d.adrelid=r.oid and d.adnum=a.attnum where attnum>0 and not attisdropped
union all select 'index',relname::text,row(indisvalid,indisready,indislive,pg_get_indexdef(indexrelid))::text
  from relations join pg_index on indrelid=oid
union all select 'constraint',relname||'.'||conname,row(convalidated,pg_get_constraintdef(c.oid))::text
  from relations r join pg_constraint c on conrelid=r.oid
union all select 'trigger',relname||'.'||tgname,row(tgenabled,pg_get_triggerdef(t.oid))::text
  from relations r join pg_trigger t on tgrelid=r.oid where not tgisinternal
union all select 'policy',tablename||'.'||policyname,row(permissive,roles,cmd,qual,with_check)::text
  from pg_policies where schemaname='public'
order by 1,2,3`;

type Fingerprint = { rows: number; digest: string };
async function fingerprint(tx: TransactionSQL, query: string): Promise<Fingerprint> {
  // Binary records frame every field with a type and length, including NULL.
  // Hash in PostgreSQL to bound transfer even for long pages and text vectors.
  // Only fixed-width digests ever enter the cursor result.
  await tx.unsafe(`declare parity no scroll cursor for
    select sha256(record_send(t)) as digest from (${query}) t`);
  const hash = createHash("sha256");
  let rows = 0;
  for (;;) {
    const batch = await tx`fetch forward 8192 from parity`;
    for (const row of batch) hash.update(row.digest);
    rows += batch.length;
    if (batch.length < 8192) break;
  }
  await tx`close parity`;
  return { rows, digest: hash.digest("hex") };
}

async function scan(tx: TransactionSQL) {
  await tx`set transaction isolation level repeatable read, read only`;
  await tx`set local row_security=off`;
  await tx`set local search_path=pg_catalog,public`;
  await tx`set local timezone='UTC'`;
  const result = new Map<string, Fingerprint>();
  result.set("schema", await fingerprint(tx, schema));
  // Store identity and build UUIDs are generated independently at initialization.
  result.set("binary_store", await fingerprint(tx, "select singleton from public.binary_store"));
  result.set("index_build", await fingerprint(tx, `select definition,slot=active as active,
    previous is null,building is null,job is null from public.index_build cross join public.index_state
    order by definition,2,3,4,5`));
  const columns: { relname: string; attname: string }[] = await tx`
    select relname,attname from pg_class join pg_attribute on attrelid=oid
    where relnamespace='public'::regnamespace and relkind='r' and attnum>0 and not attisdropped
    order by relname,attname collate "C"`;
  for (const [name, sort] of Object.entries(order)) {
    const fields = columns.filter(c => c.relname === name).map(c => c.attname);
    if (!fields.length && optional.has(name)) continue;
    if (!fields.length || fields.some(field => !/^[a-z_]+$/.test(field))) throw Error();
    // Restore regenerates revision XIDs and queue availability timestamps.
    const projection = fields.filter(field => !(name === "revision" && field === "written_by") &&
      !(name === "event_delivery" && field === "available_at")).map(field => {
      // Compare slot membership, not the random UUID. Composite array type OIDs
      // are local to each installation, so use their unambiguous text format.
      if (field === "slot") return "slot=(select active from public.index_state) as active";
      if (field === "business_status") return "business_status::text as codes";
      return '"' + field + '"';
    });
    result.set(name, await fingerprint(tx, `select ${projection.join(",")} from public.${name} order by ${sort}`));
  }
  result.set("task_count_delta", await fingerprint(tx, counts));
  return result;
}

function local(value?: string) {
  const url = new URL(value ?? "");
  if (!/^postgres(ql)?:$/.test(url.protocol) || url.hostname !== "127.0.0.1" ||
      !/^\/[\w-]+$/.test(url.pathname) || url.search || url.hash) throw Error();
  return url;
}

async function compare() {
  const start = performance.now();
  const reference = local(process.env.ENGINE_TEST_DB), trial = local(process.env.ENGINE_COMPARE_DB);
  const sameServer = (reference.port || "5432") === (trial.port || "5432");
  if (process.argv.length !== 2 || (sameServer && reference.pathname === trial.pathname)) throw Error();
  const read = async (url: URL) => {
    const db = new SQL({ url: url.href, max: 1, idleTimeout: 0 });
    try { return await db.begin(scan); }
    finally { await db.close(); }
  };
  const [a, b] = await Promise.all([read(reference), read(trial)]);
  const checks = [...new Set([...a.keys(), ...b.keys()])].map(table => {
    const left = a.get(table), right = b.get(table);
    return { table, reference: left?.rows ?? null, candidate: right?.rows ?? null,
      match: left?.rows === right?.rows && left?.digest === right?.digest };
  });
  const ok = checks.every(c => c.match);
  console.log(JSON.stringify({ ok, elapsedMs: Math.round(performance.now() - start), checks }));
  return ok ? 0 : 2;
}

if (import.meta.main) {
  try { process.exitCode = await compare(); }
  catch {
    // Driver errors can contain connection details or row contents.
    console.error("Comparison failed. Set ENGINE_TEST_DB and ENGINE_COMPARE_DB to distinct local owner URLs (127.0.0.1) for initialized offline restores.");
    process.exitCode = 1;
  }
}
