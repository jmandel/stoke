// Run only on a disposable capacity clone. Keep all writes in an isolated scope.
// Measure full SERIALIZABLE commits including search terms, outbox and reference checks.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { transaction } from "../src/engine/commit";
import { Engine } from "../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 4 });
const scope = "load-bundle-" + crypto.randomUUID();
const writer = { scope, actor: "fixture" };
const engine = new Engine(db, "http://localhost/fhir");
const grant = { actor: writer.actor, epoch: "1", scopes: [scope] };
const now = () => new Date().toISOString();
const write = (entry: any[]) =>
  transaction(db, writer, { resourceType: "Bundle", type: "transaction", entry });
try {
  for (const size of [1, 5, 40]) {
    let tasks: any[] = [];
    const times: number[][] = [[], []];
    const n = size < 10 ? 32 : 8;
    for (let i = 0; i <= n; i++) {
      const updates = i % 2 === 1;
      let first = "";
      const entry = Array.from({ length: size }, (_, j) => {
        const prev = updates && j % 2 === 0 && tasks[j];
        const id = prev ? prev.id : crypto.randomUUID();
        const resource = {
          resourceType: "Task",
          id,
          status: "requested",
          intent: "order",
          priority: "routine",
          description: "Workflow review " + id + " " + i,
          lastModified: now(),
          note: [{ text: "Verify the published narrative and notify the work group. ".repeat(8) }],
          ...(j ? { partOf: [{ reference: "Task/" + first }] } : {}),
        };
        if (!j) first = id;
        return {
          resource,
          request: {
            method: "PUT",
            url: "Task/" + id,
            ...(prev ? { ifMatch: 'W/"' + prev.meta.versionId + '"' } : { ifNoneMatch: "*" }),
          },
        };
      });
      const start = performance.now();
      const result = await write(entry);
      const elapsed = performance.now() - start;
      if (i) times[Number(updates)].push(elapsed);
      tasks = result.entry.map((e: any) => e.resource);
      assert.deepEqual(
        tasks.map((t) => t.id),
        entry.map((e) => e.resource.id)
      );
      assert.deepEqual(
        tasks.map((t) => t.meta.versionId),
        entry.map((e) => ("ifMatch" in e.request ? "2" : "1"))
      );
    }
    for (const [i, v] of times.entries()) {
      v.sort((a, b) => a - b);
      const pick = (p: number) => Number(v[Math.ceil(v.length * p) - 1].toFixed(1));
      console.log(
        JSON.stringify({
          size,
          mix: i ? (size === 1 ? "update" : "update+create") : "create",
          n: v.length,
          median: pick(0.5),
          p95: pick(0.95),
        })
      );
    }
    const sample = await engine.read(grant, "Task/" + tasks[0].id);
    assert.equal(sample.description, tasks[0].description);
  }
  const [audit] = await db`select count(*)::int as revisions,
    count(o.key)::int as events from revision v left join outbox o using(key,version) where v.scope=${scope}`;
  assert.equal(audit.revisions, 33 * 6 + 9 * 40);
  assert.equal(audit.revisions, audit.events);
} finally {
  await db.close();
}
