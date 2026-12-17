// Run on a static imported local capacity clone. The two readers use
// separate snapshots. Never log issue IDs, senders, or search results.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { Engine } from "../src/engine/store";
import { compileQuery, issueSearchPath, type QueryContext } from "../src/query";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
const base = "http://localhost/fhir";
const grant = { actor: "bench", epoch: "public", scopes: ["public"] };
const ctx: QueryContext = {
  me: "bench", trackers: [], userByName: () => undefined,
  issueIdByKey: () => undefined, spaceIdByKey: () => undefined,
};
const cases = [
  "done = true", "done = false", "assignee IS EMPTY", "resolution IS EMPTY",
  "summary ~ ballot", "summary ~ zzzxabsenttt", "text ~ External AND resolution IS EMPTY",
  "text ~ FHIR", "priority = routine AND done = false",
];
try {
  for (const [i, child] of cases.entries()) {
    const expression = "hasChild = " + JSON.stringify(child);
    for (const offset of [0, 50]) {
      const run = async (nativeFilter: boolean) => {
        const compiled = compileQuery(expression, { ...ctx, nativeFilter });
        assert.equal(compiled.usesFilter, nativeFilter);
        const path = issueSearchPath(compiled, offset, 50, false, true);
        const at = performance.now();
        const bundle = await new Engine(db, base).search(grant, path);
        return {
          ms: Math.round(performance.now() - at),
          total: bundle.total,
          hits: bundle.entry.map(e => [e.resource.id, e.resource.meta.versionId]),
        };
      };
      const a = await run(false), b = await run(true), c = await run(true), d = await run(false);
      const same = [b, c, d].every(r => r.total === a.total && JSON.stringify(r.hits) === JSON.stringify(a.hits));
      console.log(JSON.stringify({ i, offset, same, total: a.total, branch: [a.ms, d.ms], filter: [b.ms,c.ms] }));
      assert(same, "Ordered keys, versions or total disagreed");
    }
  }
} finally {
  await db.close();
}
