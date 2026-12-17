import { fuse } from "../../src/engine/search/fusion";
// Optional experiment in a disposable database. No vector dependency in the server.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { initialize, seed, scopedRead } from "../../src/engine/store";

const [corpus, encoded, out, variant] = process.argv.slice(2);
const split = variant === "--split";
const hnsw = split || variant === "--hnsw";
const allTerms = hnsw || variant === "--all-terms";
assert(!variant || allTerms);
assert(corpus && encoded && out, "Supply corpus directory, encoded directory and private output directory");
const url = new URL(process.env.ENGINE_TEST_DB!);
assert.equal(url.hostname, "127.0.0.1");
const db = new SQL(url.href);
const queries: Record<string, number[]> = await Bun.file(join(encoded, "queries.json")).json();
const anonymous = { actor: "reader", epoch: "1", scopes: ["public"] };
const pageKeys = new Set<string>();
const subjects = new Map<string, string>();
async function* pages() {
  const lines = createReadStream(join(corpus, "export.ndjson.gz")).pipe(createGunzip());
  for await (const line of createInterface({ input: lines })) {
    const r = JSON.parse(line);
    if (r.resourceType === "Composition" && pageKeys.has(r.id)) {
      subjects.set("Composition/" + r.id, r.subject.reference);
      yield { resource: r, scope: "public" };
    }
  }
}
const dimension = 384;
function vector(v: Float32Array | number[]) {
  assert.equal(v.length, dimension);
  return "[" + v.join(",") + "]";
}
async function load() {
  const rows = (await Bun.file(join(encoded, "rows.ndjson")).text())
    .trimEnd()
    .split("\n")
    .map((s) => JSON.parse(s) as [string, number, string]);
  const vectors = new Float32Array(await Bun.file(join(encoded, "vectors.f32")).arrayBuffer());
  assert.equal(rows.length * dimension, vectors.length);
  for (const [id] of rows) pageKeys.add(id);
  const start = performance.now();
  await seed(db, pages(), 1000);
  // Batch the vectors inside the same transaction. Store a position for each
  // passage, retaining a single document result when chunks overlap.
  await db.begin(async (tx) => {
    for (let lo = 0; lo < rows.length; lo += 256) {
      const values = rows.slice(lo, lo + 256).map(([id, pos, excerpt], i) => ({
        key: "Composition/" + id,
        pos,
        excerpt,
        embedding: vector(vectors.subarray((lo + i) * dimension, (lo + i + 1) * dimension)),
      }));
      await tx`insert into passage(key,version,pos,excerpt,embedding)
 select key,1,pos,excerpt,embedding::vector from jsonb_to_recordset(${JSON.stringify(values)}::text::jsonb)
 as v(key text,pos int,excerpt text,embedding text)`;
    }
  });
  await db`create index passage_terms on passage using gin(words)`;
  if (hnsw) {
    const build = performance.now();
    await db.begin(async (tx) => {
      await tx`set local maintenance_work_mem='256MB'`;
      await tx`set local max_parallel_maintenance_workers=0`;
      if (split) {
        await tx`create index passage_hnsw on passage using hnsw (embedding vector_cosine_ops) where pos>=0`;
        await tx`create index title_hnsw on passage using hnsw (embedding vector_cosine_ops) where pos=-1`;
      } else {
        await tx`create index passage_hnsw on passage using hnsw (embedding vector_cosine_ops)`;
      }
    });
    console.log({
      buildMs: performance.now() - build,
      indexBytes: (await db`select sum(pg_relation_size(indexrelid))::text as n from pg_stat_user_indexes where indexrelname in ('passage_hnsw','title_hnsw')`)[0].n,
    });
  }
  await db`analyze`;
  console.log({
    pages: pageKeys.size,
    passages: rows.length,
    loadMs: performance.now() - start,
    bytes: (await db`select pg_total_relation_size('passage')::text as n`)[0].n,
  });
}
async function lookup(q: string, access = anonymous, groups?: string[], breadth = 128) {
  const needle = vector(queries[q]);
  return scopedRead(db, access, async (tx) => {
    // Approximate passage selection under exactly the same RLS and optional
    // space predicate. Keep scanning past filtered rows, then pool by page.
    if (hnsw) {
      await tx`set local hnsw.iterative_scan='strict_order'`;
      await tx`select set_config('hnsw.ef_search',${String(breadth)},true)`;
    }
    // Find the winning pages first. Only revisit their few passages for
    // snippets, so the full vector scan needs no per-passage sort or spill.
    // Compare an all-word proximity baseline with the broad OR baseline on
    // exactly the same passage pool and access policy.
    const terms = q.match(/[\p{L}\p{N}]+/gu)?.join(" OR ") ?? "";
    const rows = await tx`with allowed as not materialized (
      select * from passage
      where ${!groups}::boolean or key in (
        select key from term where code='subject' and value in (
          select jsonb_array_elements_text(${JSON.stringify(groups ?? [])}::text::jsonb)
        )
      )
    ), nearest as (
      ${split ? tx`
        (select key,version,embedding <=> ${needle}::vector as distance from allowed
         where pos=-1 order by embedding <=> ${needle}::vector limit 30)
        union all
        (select key,version,embedding <=> ${needle}::vector as distance from allowed
         where pos>=0 order by embedding <=> ${needle}::vector limit 120)
      ` : tx`
        select key,version,embedding <=> ${needle}::vector as distance from allowed
        ${hnsw ? tx`order by embedding <=> ${needle}::vector limit 120` : tx``}
      `}
    ), query as (
      select case when ${allTerms} then plainto_tsquery('english',${q})
                  else websearch_to_tsquery('english',${terms}) end as words,
             ${allTerms ? 0 : 2}::integer as normalization
    ), candidates as (
      (select 'semantic' as source,key,version,min(distance) score
       from nearest group by key,version order by score,key limit 30)
      union all
      (select 'lexical' as source,a.key,a.version,-max(ts_rank_cd(a.words,q.words,q.normalization)) as score
       from allowed a,query q where a.words @@ q.words
       group by a.key,a.version order by score,key limit 30)
    )
    select c.source,c.key,p.pos,p.excerpt from candidates c
    cross join lateral (
      select pos,excerpt from passage p,query q where p.key=c.key and p.version=c.version
      order by case when c.source='semantic' then p.embedding <=> ${needle}::vector
                    else -ts_rank_cd(p.words,q.words,q.normalization) end,pos limit 1
    ) p order by c.source,c.score,c.key`;
    const list = (name: string) =>
      Array.from(
        rows as Array<{
          source: string;
          key: string;
          pos: number;
          excerpt: string;
        }>,
      )
        .filter((r) => r.source === name)
        .map(({ key, pos, excerpt }) => ({ key, pos, excerpt }));
    const lexical = list("lexical"),
      semantic = list("semantic");
    return {
      lexical,
      semantic,
      combined: fuse(lexical, semantic).slice(0, 30),
    };
  });
}
async function boundaries() {
  const q = Object.keys(queries)[0];
  const before = await lookup(q);
  assert(before.semantic.length);
  const groups = Array.from(new Set(subjects.values()));
  assert(groups.length > 1);
  for (const selected of [groups.slice(0, 1), groups.slice(0, 2), []]) {
    const subset = await lookup(q, anonymous, selected);
    assert(subset.combined.length || !selected.length);
    for (const list of Object.values(subset))
      for (const hit of list) assert(selected.includes(subjects.get(hit.key)!));
  }
  console.log("Verified narrowing to one, two and no spaces among", groups.length);
  await seed(
    db,
    ["ops", "public"].map((scope, i) => ({
      scope,
      resource: {
        resourceType: "Composition",
        id: "probe" + i,
        title: "Probe",
        status: "final",
        type: { text: "page" },
        date: "2026-01-01",
        author: [{ display: "Demo" }],
      },
    })),
  );
  const embedding = vector(queries[q]);
  await db`insert into passage(key,version,pos,excerpt,embedding) values
 ('Composition/probe0',1,0,'hidden',${embedding}::vector),
 ('Composition/probe1',1,0,'old',${embedding}::vector)`;
  const first = await lookup(q);
  assert(
    first.semantic.some((r: any) => r.excerpt === "old") &&
      !first.semantic.some((r: any) => r.excerpt === "hidden"),
  );
  const member = { ...anonymous, scopes: ["public", "ops"] };
  assert((await lookup(q, member)).semantic.some((r: any) => r.excerpt === "hidden"));
  await db.begin(async (tx) => {
    await tx`insert into revision(key,scope,version,body) select key,scope,2,body from revision where key='Composition/probe1' and version=1`;
    await tx`update resource set current_version=2 where key='Composition/probe1'`;
  });
  const after = await lookup(q);
  if (hnsw) {
    // Updating a graph can change neighboring approximate ranks.
    assert.deepEqual(after.lexical, before.lexical);
    assert(after.semantic.length > 0);
    for (const list of Object.values(after))
      for (const h of list) assert(!h.key.startsWith("Composition/probe"));
  } else assert.deepEqual(after, before);
  console.log("Private best match and superseded version excluded before top 30");
}
try {
  await initialize(db);
  await db
    .unsafe(
      `
 create extension vector;
 create table passage(
   key text collate "C",version integer,pos integer,excerpt text not null,embedding vector(384) not null,
   words tsvector generated always as (to_tsvector('english',excerpt)) stored,
   primary key(key,version,pos),foreign key(key,version) references revision(key,version)
 );
 alter table passage enable row level security;
 create policy active_visible on passage for select to engine_reader using (
   (key,version) in (select key,current_version from resource where not deleted and scope <> 'authority')
 );
 grant select on passage to engine_reader;
 `,
    )
    .simple();
  await load();
  for (const breadth of hnsw ? [128, 512] : [undefined]) {
    const results: Record<string, unknown> = {};
    const ms: number[] = [];
    for (let pass = 0; pass < 4; pass++)
      for (const q of Object.keys(queries)) {
        const start = performance.now();
        const hits = await lookup(q, anonymous, undefined, breadth);
        if (!pass) results[q] = hits;
        else {
          ms.push(performance.now() - start);
          assert.deepEqual(hits, results[q]);
        }
      }
    ms.sort((a, b) => a - b);
    console.log({
      semantic: split ? "split" : hnsw ? "hnsw" : "exact",
      lexical: allTerms ? "all-terms" : "any-term",
      breadth,
      p50: ms[Math.floor(ms.length * 0.5)],
      p95: ms[Math.ceil(ms.length * 0.95) - 1],
    });
    const path = join(out, breadth === 512 ? "wide" : "");
    await mkdir(path, { mode: 0o700, recursive: true });
    await Bun.write(join(path, "passages.json"), JSON.stringify(results));
  }
  if (hnsw) {
    await db`select pg_stat_force_next_flush()`;
    const scans = await db`select indexrelname,idx_scan from pg_stat_user_indexes
      where indexrelname in ('passage_hnsw','title_hnsw')`;
    console.log({ hnswScans: scans });
    assert.equal(scans.length, split ? 2 : 1);
    for (const index of scans) assert(Number(index.idx_scan) > 0);
  }
  await boundaries();
} finally {
  await db.close();
}
