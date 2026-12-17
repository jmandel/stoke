// Run one arm in a fresh engine-check container. Use an isolated database
// archive without external Binary objects. Report only aggregate statistics.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { restore } from "../src/engine/archive";
import { initialize } from "../src/engine/store";

const [directory, pin, mode, ...extra] = process.argv.slice(2);
assert(directory && /^[a-f0-9]{64}$/.test(pin) && !extra.length &&
  (mode === "bulk-exact" || mode === "incremental"),
  "Expected a database archive directory, manifest SHA-256 and incremental or bulk-exact");
const url = new URL(process.env.ENGINE_TEST_DB!);
assert.equal(url.hostname, "127.0.0.1");
const db = new SQL({ url: url.href, max: 1, idleTimeout: 0 });

async function indexes() {
  return [...await db`select c.relname, pg_get_indexdef(c.oid) as definition, i.indisvalid, i.indisready
    from pg_index i join pg_class c on c.oid=i.indexrelid
    where i.indrelid='public.indexed_term'::regclass order by c.relname`];
}
try {
  await initialize(db);
  const before = await indexes();
  const [start] = await db`select pg_current_wal_insert_lsn() as pos,
    'public.exact_term'::regclass::oid as idx, current_setting('shared_buffers') as buffers`;
  const begin = performance.now();
  const result = await restore(db, directory, pin, undefined, undefined, mode);
  const elapsedMs = Math.round(performance.now() - begin);
  const [end] = await db`select pg_wal_lsn_diff(pg_current_wal_insert_lsn(),${start.pos}::pg_lsn)::text as wal,
    pg_indexes_size('public.indexed_term')::text as bytes, 'public.exact_term'::regclass::oid as idx`;
  assert.equal(start.idx !== end.idx, mode === "bulk-exact");
  assert.deepEqual(await indexes(), before);
  await db`select pg_stat_force_next_flush()`;
  const [stats] = await db`select coalesce(sum(idx_blks_read),0)::text as reads,
    coalesce(sum(idx_blks_hit),0)::text as hits from pg_statio_user_indexes
    where schemaname='public' and relname='indexed_term'`;
  console.log(JSON.stringify({
    mode, buffers: start.buffers, heads: result.index.heads, terms: result.index.terms, elapsedMs,
    walBytes: end.wal, indexBytes: end.bytes, blocksRead: stats.reads, blocksHit: stats.hits,
  }));
} finally {
  await db.close();
}
