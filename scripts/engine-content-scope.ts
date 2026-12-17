// Quantify the change in comment retrieval if every string in the resource
// participated. Read-only, fixed public scope. Never print records or terms.
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { SQL } from "bun";
import { Engine, scopedRead } from "../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(
  url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname)
);
const db = new SQL(url.href, { max: 1 });
const grant = { actor: "anonymous", epoch: "public", scopes: ["public"] };
try {
  const queries = [
    "epic",
    "quorum",
    "ballot review",
    "minutes",
    "fhir",
    "fhir infrastructure",
    "hl7",
    "jira",
    "comment",
    "completed",
    "practitioner",
  ];
  const rows = await scopedRead(db, grant, async (tx) => {
    // This is a deliberately broad control. Search strings with an AND of
    // lexemes across fields. Exclude property names, numbers and booleans.
    // Keep current terms per payload for the existing reader baseline.
    return tx`with controls as materialized (
      select q,plainto_tsquery('simple',q) as predicate from jsonb_array_elements_text(${JSON.stringify(
        queries
      )}::text::jsonb) as t(q)
    ), documents as materialized (
      select r.key,
        jsonb_to_tsvector('simple',v.body::jsonb,'["string"]') as words
      from resource r join revision v on r.key=v.key and r.current_version=v.version
      where r.kind='Communication' and not r.deleted
    ), matched as materialized (
      select distinct t.key,c.q from term t cross join controls c
      where t.code='_content' and t.key>='Communication/' and t.key<'Communication0' and t.words @@ c.predicate
    )
    select c.q,count(*)::int as documents,count(m.key)::int as payload,
      count(*) filter(where d.words @@ c.predicate)::int as whole,
      count(*) filter(where m.key is null and d.words @@ c.predicate)::int as extra,
      count(*) filter(where m.key is not null and not (d.words @@ c.predicate))::int as lost
    from documents d cross join controls c left join matched m on m.key=d.key and m.q=c.q
    group by c.q order by c.q`;
  });
  assert.equal(rows.length, queries.length);
  const reader = new Engine(db, "http://localhost/fhir");
  for (const row of rows) {
    for (const key of ["payload-text", "_content"]) {
      const count = await reader.search(
        grant,
        "Communication?" +
          new URLSearchParams({ [key]: row.q, _summary: "count" })
      );
      assert.equal(
        count.total,
        key === "_content" ? row.whole : row.payload,
        key + " " + row.q
      );
    }
    console.log(JSON.stringify(row));
  }
  // Optional A/B on identical generation-13 data. The earlier source must
  // already implement whole-resource search. Alternate order and use fresh
  // readers so the result-window cache cannot hide a costly plan.
  const compare = process.argv.indexOf("--compare");
  if (compare > 0) {
    const before = (
      await import(resolve(process.argv[compare + 1], "src/engine/store.ts"))
    ).Engine;
    const probes = [...queries, '"ballot review"'];
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < probes.length; i++) {
        const term = probes[(i + 5 * round) % probes.length];
        const path =
          "Communication?" +
          new URLSearchParams({
            _content: term,
            _sort: "-sent,_id",
            _count: "20",
            _maxresults: "20",
            _total: "none",
            _include: "Communication:part-of",
          });
        let previous;
        for (const arm of (round + i) % 2 ? [0, 1] : [1, 0]) {
          const start = performance.now();
          const result = await new (arm ? Engine : before)(
            db,
            "http://localhost/fhir"
          ).search(grant, path);
          const ms = performance.now() - start;
          if (previous && !Bun.deepEquals(result.entry, previous))
            throw Error("Search entries differ for " + term);
          previous = result.entry;
          console.log(JSON.stringify({ term, round, arm, ms }));
        }
      }
    }
  }
} finally {
  await db.close();
}
