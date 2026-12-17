// Optional, isolated-clone diagnostics. Never log statement text, reset
// database counters or put a statistics read on the request path.
import type { SQL } from "bun";
import assert from "node:assert/strict";

type Counters = {
  key: string;
  family: string;
  calls: number;
  elapsed: number;
  hits: number;
  reads: number;
  readMs: number;
  spills: number;
};
type Snapshot = { reset: string; evictions: number; vacuums: number; counters: Counters[] };

// q is the lowercased, trimmed PostgreSQL statement. This expression stays
// in the database so the harness never receives query text or grant values.
export function statementFamily(db: SQL) {
  return db`case
      when q like '%pg_stat_statements%' then 'sampler'
      -- Setup also probes the availability of text_hits using to_regprocedure.
      -- Match the leading call before checking any embedded function names.
      when q ~ '^select[[:space:]]+set_config[(]' then 'sessionSetup'
      when q like '%public.read_policy_candidates(%' or q like '%with groups as materialized%' then 'authority'
      when q like '%with seeds(key) as materialized%' then 'referenceIntersection'
      when q like '%from jsonb_to_recordset%join revision %' then 'revisionBatch'
      when q like '%from jsonb_to_recordset%join composition_%' then 'pageBatch'
      when q like '%from composition_listing %' then 'pageListing'
      when q like '%from task_listing %' then 'taskListing'
      when q like '%public.text_hits(%' then 'textMatch'
      when q like '%public.title_hits(%' then 'titleMatch'
      when q like '%public.reference_edge %' then 'references'
      when q like 'select %from revision %' or q like 'select %join revision %' then 'revisionRead'
      when q like 'insert %' or q like 'update %' or q like 'delete %' then 'write'
      else 'other'
    end`;
}

export async function ioSample(db: SQL): Promise<Snapshot> {
  const [status] = await db`select current_setting('track_io_timing') as timing,
    stats_reset::text as reset, dealloc::float8 as evictions,
    (select count(*)::int from pg_stat_progress_vacuum where datname=current_database()) as vacuums
    from pg_stat_statements_info`;
  assert.equal(status.timing, "on", "--io requires track_io_timing");
  // Group normalized statements inside PostgreSQL. No SQL, identifiers or
  // parameters leave the database in these labels. First matching shape wins.
  const counters: Counters[] = await db`select concat_ws('/',userid,queryid,toplevel) as key,
    calls::float8 as calls,total_exec_time as elapsed, shared_blks_hit::float8 as hits,
    shared_blks_read::float8 as reads,blk_read_time as "readMs", temp_blks_written::float8 as spills,
    ${statementFamily(db)} as family
    from pg_stat_statements(true) s cross join lateral (select lower(trim(s.query)) as q offset 0) normalized where dbid=(select oid from pg_database where datname=current_database())
    and toplevel`;
  return { reset: status.reset, evictions: status.evictions, vacuums: status.vacuums, counters };
}

export function ioDifference(before: Snapshot, after: Snapshot) {
  const vacuums = [before.vacuums, after.vacuums];
  if (before.reset !== after.reset || before.evictions !== after.evictions)
    return { vacuums, invalid: "Statement counters reset or evicted" };
  const previous = new Map(before.counters.map((c) => [c.key, c]));
  const empty = () => ({ calls: 0, elapsed: 0, hits: 0, reads: 0, readMs: 0, spills: 0 });
  type Totals = ReturnType<typeof empty>;
  const total = empty();
  const families = new Map<string, Totals>();
  for (const c of after.counters) {
    const old = previous.get(c.key);
    previous.delete(c.key);
    const bucket = families.get(c.family) ?? empty();
    families.set(c.family, bucket);
    for (const field of Object.keys(total) as (keyof typeof total)[]) {
      const delta = c[field] - (old?.[field] ?? 0);
      if (!Number.isFinite(delta) || delta < 0) return { vacuums, invalid: "Invalid statement delta" };
      total[field] += delta;
      bucket[field] += delta;
    }
  }
  if (previous.size) return { vacuums, invalid: "Missing statement counters" };
  const format = (t: Totals) => ({
    calls: t.calls,
    executionMs: Math.round(t.elapsed),
    sharedHits: t.hits,
    sharedReads: t.reads,
    readMs: Math.round(t.readMs),
    tempBlocksWritten: t.spills,
  });
  return {
    vacuums,
    ...format(total),
    families: Object.fromEntries([...families].filter(([, b]) => b.calls).map(([name, b]) => [name, format(b)])),
  };
}
