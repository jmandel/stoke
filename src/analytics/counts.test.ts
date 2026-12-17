import { test, expect } from "bun:test";
import { countsView, counter } from "./counts";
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
