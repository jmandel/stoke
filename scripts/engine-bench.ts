// Run via scripts/engine-check.sh --bench. No application database or server.
import { SQL } from "bun";
import { Engine, initialize, seed } from "../src/engine/store";
import { records } from "../src/engine/oracle";
import { extractLocated } from "../src/engine/metadata";
import { strict as assert } from "node:assert";
const url = process.env.ENGINE_TEST_DB;
if (!url) throw Error("Use bash scripts/engine-check.sh --bench");
const db = new SQL(url);
try {
  await initialize(db);
  const sample = records.find((r) => r.resource.id === "review")!.resource;
  console.log(
    "Why does Task/review match?",
    extractLocated(sample).filter((t) =>
      ["owner", "status", "authored-on"].includes(t.code)
    )
  );
  const tasks = Array.from({ length: 2000 }, (_, i) => ({
    scope: i % 2 ? "public" : "admin",
    resource: {
      ...sample,
      id: "bench-" + i,
      authoredOn: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    },
  }));
  const start = performance.now();
  await seed(db, [
    ...records.filter((r) => r.resource.resourceType === "Practitioner"),
    ...tasks,
  ]);
  console.log("Fixture insertion ms", Math.round(performance.now() - start));
  await db`analyze resource`;
  await db`analyze indexed_term`;
  await db`analyze revision`;
  const engine = new Engine(db, "http://localhost/fhir");
  const publicReader = { actor: "public", scopes: ["public"], epoch: "1" };
  const paths = [
    "Task?_sort=-authored-on&_count=50",
    "Task?status=requested&_sort=-authored-on&_include=Task:owner&_count=50",
    "Task?owner:Practitioner.family=Vale&_count=50",
  ];
  for (const path of paths) {
    const times = [];
    for (let i = 0; i < 21; i++) {
      const start = performance.now();
      const bundle = await engine.search(publicReader, path);
      times.push(performance.now() - start);
      assert.equal(bundle.total, 1000);
      assert.equal(bundle.entry.length, path.includes("_include") ? 51 : 50);
      if (path.includes("_sort"))
        assert.equal(bundle.entry[0].resource.id, "bench-1999");
    }
    const first = times.shift();
    times.sort((a, b) => a - b);
    console.log(path, {
      first: first!.toFixed(2),
      p50: times[9].toFixed(2),
      p95: times[18].toFixed(2),
    });
  }
} finally {
  await db.close();
}
