import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countsView, counter, viewEndpoint } from "./counts";
import { projector, eligible } from "./project";
test("visible opens accumulate by target and UTC hour with stable retry IDs", async () => {
  const writes: any[] = [];
  const c = counter(async (batch) => {
    writes.push(batch);
    if (writes.length === 1) throw Error("offline");
  });
  c.record("Task/2", 1);
  c.record("Task/2", 500);
  c.record("Composition/3", 3000);
  await expect(c.flush()).rejects.toThrow();
  c.record("Task/2", 3600000);
  await c.flush();
  expect(writes[0]).toEqual(writes[1]);
  const rows: any[] = [];
  for (const r of writes.slice(1)) {
    expect(eligible(r)).toBe(true);
    expect(Object.keys(r).sort()).toEqual(["group", "id", "measure", "period", "resourceType", "status", "type"]);
    projector(countsView)(r, (row) => rows.push([row.target, row.hour, row.views]));
  }
  expect(rows).toEqual([
    ["Task/2", "1970-01-01T00:00:00.000Z", "2"],
    ["Composition/3", "1970-01-01T00:00:00.000Z", "1"],
    ["Task/2", "1970-01-01T01:00:00.000Z", "1"],
  ]);
});

test("shutdown joins a periodic flush including records arriving during the save", async () => {
  const wait = Promise.withResolvers<void>();
  let writes = 0;
  const c = counter(async () => { writes++; await wait.promise; });
  c.record("Task/first");
  const periodic = c.flush();
  c.record("Task/second");
  let stopped = false;
  const closing = c.flush().then(() => { stopped = true; });
  await Bun.sleep(1);
  expect(stopped).toBeFalse();
  wait.resolve();
  await Promise.all([closing, periodic]);
  expect(writes).toBe(2);
});

test("H24: viewEndpoint uses in-process save callback on native engine instead of unauthenticated HTTP PUT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stoke-views-"));
  try {
    const gen = "1700000000000-deadbeef";
    mkdirSync(join(dir, gen), { recursive: true });
    writeFileSync(join(dir, "current"), gen + "\n");
    writeFileSync(join(dir, gen, "targets.txt"), "Task/123\n");
    const saved: any[] = [];
    const ep = viewEndpoint(dir, "http://127.0.0.1:1/unreachable", async (batch) => {
      saved.push(batch);
    });
    await Bun.sleep(20);
    const body = JSON.stringify({ target: "Task/123" });
    const res = await ep.handle(
      new Request("https://stoke.example/analytics/view", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(body.length),
          "sec-fetch-site": "same-origin",
        },
        body,
      }),
    );
    expect(res.status).toBe(204);
    await ep.stop();
    expect(saved).toHaveLength(1);
    expect(saved[0].resourceType).toBe("MeasureReport");
    expect(saved[0].group[0].code.coding[0].code).toBe("Task/123");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
