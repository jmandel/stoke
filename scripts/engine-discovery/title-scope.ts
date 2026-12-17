// Compare two planners within the same authorized snapshot, bypassing result
// caches. Keep page titles, references, and individual keys out of the log.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { plan } from "../../src/engine/query";
import { scopedRead } from "../../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
assert(process.argv[2], "Pass the previous checkout or --refs");
const compareRefs = process.argv[2] === "--refs";
const previous: typeof plan = compareRefs ? plan : (await import(resolve(process.argv[2], "src/engine/query.ts"))).plan;
const db = new SQL(url.href, { max: 1 });
const grant = { actor: "bench", epoch: "public", scopes: ["public"] };
const examples = [
  "minutes", "the", "epic", "FHIR Infrastructure minutes", "2026-11-23 InM WG Agenda Minutes",
  "a", "missingzzz", "FHIR,STU minutes,cc", "ballot reconciliation",
  "HL7 FHIR International patient access guide", "minutes,notes", "meet", "ballot", "agenda", "minutes 2026",
];
type Hit = { key: string; version: number };
try {
  await scopedRead(db, grant, async (tx, _access, _stamp, _visibility, indexes) => {
    await tx`set local statement_timeout = '12s'`;
    const spaces: { value: string; n: number }[] = await tx`
      select value,count(*)::int n from term where code='subject'
        and key>='Composition/' and key<'Composition0' and value ~ '^Group/[A-Za-z0-9.-]+$'
      group by value order by n desc,value collate "C"`;
    assert(spaces.length > 11, "Need multiple imported spaces");
    const scopes: Record<string, number[]> = { largest: [0], multi: [0, 5, 10], medium: [10], smallest: [spaces.length - 1] };
    const authors: string[] = [];
    if (compareRefs) {
      assert(indexes.pageReferences, "Install the scoped page listing first");
      const rows = await tx`select value from term where code='author'
        and key>='Composition/' and key<'Composition0' and value ~ '^Practitioner/[A-Za-z0-9.-]+$'
        group by value order by count(*) desc,value collate "C" limit 2`;
      assert(rows.length === 2);
      for (const row of rows) authors.push(row.value);
      scopes.authors = [0];
      scopes.combined = scopes.multi;
    }
    for (const [scope, selected] of Object.entries(scopes)) {
      const samples: { title: string }[] = await tx`
        select l.title from composition_listing l join term t on t.key=l.key and t.code='subject'
        where t.value=${spaces[selected[0]].value} and length(l.title) between 12 and 160
        order by md5(l.key) limit 6`;
      const queries = [
        ...examples.map(text => text.split(" ")),
        ...samples.map(row => row.title.trim().split(/\s+/).map(word => word.replace(/[\\,$|]/g, "\\$&"))),
      ];
      for (const [index, terms] of queries.entries()) {
        const params = new URLSearchParams("type=wiki-page&status=amended,final&category:not=archived&_sort=-date,_id");
        if (scope !== "authors") params.set("subject", selected.map(i => spaces[i].value).join(","));
        if (scope === "authors" || scope === "combined") params.set("author", authors.join(","));
        for (const term of terms) params.append("title:contains", term);
        const expanded = process.argv.includes("--expanded");
        params.set("_total", "none");
        params.set("_count", expanded ? "21" : "11");
        params.set("_maxresults", params.get("_count")!);
        if (expanded) params.set("_offset", "20");
        const plans = [previous, plan].map((p, i) => p("Composition", params, undefined, true,
          compareRefs && i === 0 ? {...indexes, pageReferences:false} : indexes));
        const ms: number[][] = [[], []];
        let expected: string | undefined;
        let hits = 0;
        for (const n of index % 2 ? [1, 0, 0, 1] : [0, 1, 1, 0]) {
          const q = plans[n];
          const start = performance.now();
          const first = q.leading ? await tx.unsafe<Hit[]>(q.leading, q.values) : [];
          const rows = first.length === q.count ? first : await tx.unsafe<Hit[]>(q.sql, q.values);
          ms[n].push(Math.round((performance.now() - start) * 10) / 10);
          hits = rows.length;
          const ordered = JSON.stringify(rows.map(r => [r.key, r.version]));
          expected ??= ordered;
          assert(ordered === expected, "Order or version mismatch for " + scope + " sample " + index);
        }
        console.log(JSON.stringify({ scope, index, words: terms.length, expanded, hits, before: ms[0], after: ms[1] }));
      }
    }
  });
} finally {
  await db.close();
}
