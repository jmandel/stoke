// Pool identical excerpts once, hide method and rank from the reviewer, and
// require a grade even when the excerpt is unrelated or ambiguous.
import { join } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const [dir, gradesFile] = process.argv.slice(2);
const methods = ["lexical", "semantic", "combined"] as const;
type Hit = { key: string; pos: number; excerpt: string };
type Results = Record<string, Record<typeof methods[number], Hit[]>>;
const results: Results = await Bun.file(join(dir, "passages.json")).json();
const jobs = [
  "asynchronous processing",
  "removing personal identifiers from health data",
  "decisions when too few voting members attend",
];
const id = (q: string, h: Hit) =>
  createHash("sha256")
    .update(JSON.stringify([q, h.key, h.pos, h.excerpt]))
    .digest("hex")
    .slice(0, 10);
const pooled = jobs.map((q) => {
  const unique = new Map<string, string>();
  for (const m of methods) {
    const hits = results[q][m].slice(0, 10);
    assert.equal(new Set(hits.map((h) => h.key)).size, hits.length);
    for (const h of hits) unique.set(id(q, h), h.excerpt);
  }
  return {
    query: q,
    excerpts: Object.fromEntries(
      [...unique].sort(([a], [b]) => a.localeCompare(b))
    ),
  };
});
if (!gradesFile) {
  await Bun.write(join(dir, "review.json"), JSON.stringify(pooled, null, 2));
  console.log(pooled.map((p) => Object.keys(p.excerpts).length));
} else {
  const grades: Record<string, number> = await Bun.file(gradesFile).json();
  const ids = pooled.flatMap((p) => Object.keys(p.excerpts));
  assert.deepEqual(Object.keys(grades).sort(), ids.sort());
  for (const score of Object.values(grades)) assert([0, 1, 2].includes(score));
  for (const query of jobs)
    for (const method of methods) {
      const scores = results[query][method]
        .slice(0, 10)
        .map((h) => grades[id(query, h)]);
      const direct = scores.indexOf(2);
      console.log(
        JSON.stringify({
          query,
          method,
          firstDirect: direct < 0 ? null : direct + 1,
          direct: scores.filter((n) => n === 2).length,
          related: scores.filter((n) => n === 1).length,
        })
      );
    }
}
