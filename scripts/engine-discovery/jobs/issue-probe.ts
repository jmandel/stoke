// Diagnostic only. Build an English index inside one public snapshot and
// discard it on commit. Never mix approximate candidates into exact results.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { load } from "./deck";

const { digest, inputs } = load("development");
const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
try {
  await db.begin("isolation level repeatable read", async (tx) => {
    const [state] = await tx`select definition, stamp from index_state join index_build on slot=active where building is null`;
    assert(state);
    await tx`set local role engine_reader`;
    await tx`set local jit = off`;
    await tx`select set_config('engine.access','{"actor":"anonymous","epoch":"public","scopes":["public"]}',true)`;
    const start = performance.now();
    await tx`create temporary table documents on commit drop as
      select t.key, t.modified, t.summary,
        setweight(to_tsvector('english', coalesce(t.summary,'')), 'A') ||
        to_tsvector('english', coalesce(v.body::json #>> '{note,0,text}','')) as words
      from public.task_listing t join public.revision v using(key,version)
      where t.scope='public' and v.scope='public'`;
    await tx`create index on documents using gin(words)`;
    await tx`analyze documents`;
    const [count] = await tx`select count(*)::int as docs, pg_total_relation_size('documents') as bytes,
      (select count(*)::int from public.task_listing) as expected from documents`;
    assert.equal(count.docs, count.expected);
    console.log(JSON.stringify({ digest, state, ...count, buildMs: performance.now() - start }));
    for (const { id, surface, query } of inputs) {
      // Only unstructured and unscoped inputs. Include distractor searches,
      // even when a different group would be preferred by a reviewer.
      if (surface !== "masthead" || !/^[a-z]+(?: [a-z]+)+$/i.test(query)) continue;
      let prefix: string[] | undefined;
      let expanded: string[] | undefined;
      for (const mode of ["strict", "partial", "partial", "strict"]) {
        const tick = performance.now();
        const rows = await tx`with q as materialized (
          select tsvector_to_array(to_tsvector('english',${query})) as terms,
            plainto_tsquery('english',${query}) as needle
        ), precise as materialized (
          select key, summary, modified, ts_rank_cd(words, needle, 1) as proximity
          from documents cross join q
          where cardinality(terms)>=2 and words @@ needle
          order by proximity desc, modified desc nulls last, key limit 10
        ), needles as materialized (
          select (select string_agg(quote_literal(t),' & ') from unnest(terms) t where t<>omit)::tsquery as sub
          from q cross join lateral unnest(terms) omit
          where ${mode === "partial"} and cardinality(terms)>=3 and (select count(*) from precise)<10
        ), suggestions as (
          select h.* from needles cross join lateral (
            select key, summary, modified, ts_rank_cd(words, sub, 1) as proximity
            from documents where words @@ sub and key not in (select key from precise)
            order by proximity desc, modified desc nulls last, key limit 10
          ) h
        ), best as (
          select distinct on (key) * from suggestions order by key, proximity desc
        ), combined as (
          select *, true as complete from precise union all select *, false as complete from best
        )
        select key, summary, complete from combined
        order by complete desc, proximity desc, modified desc nulls last, key limit 10`;
        const ms = performance.now() - tick;
        const keys: string[] = rows.map((r: { key: string }) => r.key);
        assert.equal(new Set(keys).size, keys.length);
        if (mode === "strict") {
          prefix ??= keys;
          assert.deepEqual(keys, prefix);
        } else {
          assert(prefix);
          expanded ??= keys;
          assert.deepEqual(keys, expanded);
          assert.deepEqual(keys.slice(0, prefix.length), prefix);
        }
        console.log(JSON.stringify({ id, mode, ms, rows }));
      }
    }
  });
} finally {
  await db.close();
}
