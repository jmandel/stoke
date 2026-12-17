// Compare ordered title plans in the same authorized snapshot. Measure
// matching and ordering only. Never print imported text or resource IDs.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { plan } from "../../src/engine/query";
import { scopedRead } from "../../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
const grant = { actor: "anonymous", epoch: "public", scopes: ["public"] };
const cases = [
  "minutes", "epic", "FHIR", "FHIR Infrastructure Minutes", "ballot reconciliation",
  "asynchronous", "the", "US Core", "2026-11-23 InM WG Agenda Minutes", "SMART App Launch",
  "Meeting", "FHIR Minutes", "publication", "2026", "International Patient Access", "FHIR-I", "oo",
];

try {
  const sample = await scopedRead(db, grant, tx => tx`
    select title from composition_listing where key like 'Composition/cf-%'
    and length(title) between 12 and 90 order by md5(key) limit 45`);
  assert.equal(sample.length, 45, "Need the imported public page corpus");
  for (const [index, text] of [...cases, ...sample.map((r: { title: string }) => r.title)].entries()) {
    const params = new URLSearchParams("type=wiki-page&status=amended,final&category:not=archived&_sort=-date,_id&_count=11&_total=none&_maxresults=11");
    for (const word of text.trim().split(/\s+/))
      params.append("title:contains", word.replace(/[\\,$|]/g, "\\$&"));
    const plans = [false, true].map(indexedPageTitles =>
      plan("Composition", params, undefined, false, { indexedPageTitles }));
    const result = await scopedRead(db, grant, async (tx, _access, _stamp, _visibility, indexes) => {
      assert(indexes.indexedPageTitles, "Apply search/indexed.sql first");
      const times: number[][] = [[], []];
      let expected: string | undefined;
      let hits = 0, recent = 0;
      for (const n of [0, 1, 1, 0]) {
        const q = plans[n];
        const start = performance.now();
        const first = q.leading ? await tx.unsafe(q.leading, q.values) : [];
        const rows = first.length === q.count ? first : await tx.unsafe(q.sql, q.values);
        times[n].push(Math.round((performance.now() - start) * 10) / 10);
        if (n) recent = first.length;
        hits = rows.length;
        const ordered = JSON.stringify(rows.map((r: { key: string; version: number }) => [r.key, r.version]));
        expected ??= ordered;
        assert(ordered === expected, "Ordered keys or versions differed at sample " + index);
      }
      return { hits, recent, priorMs: times[0], indexedMs: times[1] };
    });
    console.log(JSON.stringify({ text: cases[index] ?? "sample", ...result }));
  }
} finally {
  await db.close();
}
