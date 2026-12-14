import { plan } from "../src/engine/query";
// Compare native filters with branch execution, alternating order on a single database.
import { SQL } from "bun";
import { Engine, initialize, seed } from "../src/engine/store";
import assert from "node:assert/strict";
const url = new URL(process.env.ENGINE_TEST_DB!);
assert.equal(url.hostname, "127.0.0.1");
const db = new SQL(url.href);
const engine = new Engine(db, "http://localhost/fhir");
const access = { actor: "reader", scopes: ["public"], epoch: "1" };
try {
  await initialize(db);
  function* tasks() {
    for (let i = 0; i < 12000; i++)
      yield {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t" + i,
          status: i % 7 ? "completed" : "requested",
          intent: "order",
          identifier: [{ value: "FHIR-" + i }],
        },
      };
  }
  await seed(db, tasks(), 1000);
  await db`analyze`;
  for (const broad of [false, true]) {
    const a = broad ? "status=requested" : "identifier=FHIR-1";
    const b = "identifier=FHIR-7";
    const expr =
      (broad ? "status eq requested" : "identifier eq FHIR-1") +
      " or identifier eq FHIR-7";
    const paths = [
      "Task/$or?" +
        new URLSearchParams([
          ["branch", "Task?" + a],
          ["branch", "Task?" + b],
        ]),
      "Task?" + new URLSearchParams({ _filter: expr }),
    ].map((x) => x + "&_sort=_id&_count=20&_total=accurate");
    if (process.env.EXPLAIN)
      await db.begin(async (tx) => {
        await tx`set local role engine_reader`;
        await tx`set local jit = off`;
        await tx`select set_config('engine.access',${JSON.stringify(
          access
        )},true)`;
        const q = plan("Task", new URLSearchParams(paths[1].split("?")[1]));
        const rows = await tx.unsafe(
          "explain (analyze,buffers) " + q.sql + " limit 100001",
          q.values
        );
        console.log(
          rows.map((r: Record<string, string>) => r["QUERY PLAN"]).join("\n")
        );
      });
    const times: number[][] = [[], []];
    for (let pass = 0; pass < 32; pass++) {
      const seen = [];
      for (const k of pass % 2 ? [1, 0] : [0, 1]) {
        const start = performance.now();
        const r = await engine.search(access, paths[k]);
        if (pass >= 2) times[k].push(performance.now() - start);
        seen.push([r.total, ...(r.entry ?? []).map((e: any) => e.resource.id)]);
      }
      assert.deepEqual(seen[0], seen[1]);
      assert.equal(seen[0][0], broad ? 1715 : 2);
    }
    console.log({
      broad,
      order: ["$or", "_filter"],
      ms: times.map((t) => {
        t.sort((a, b) => a - b);
        return [t[14], t[28]];
      }),
    });
  }
} finally {
  await db.close();
}
