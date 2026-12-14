import { expect, test } from "bun:test";
import { preferences } from "./preferences";
const empty = { version: "1", dates: [], owners: [], series: [], views: [] };
test("rapid edits render immediately, serialize writes and rollback only failed changes", async () => {
  const versions: string[] = [];
  const p = preferences(async (change) => {
    versions.push(change.version);
    if (versions.length === 2) throw Error("offline");
    return {
      personal: { ...empty, version: String(versions.length + 1), dates: versions.length === 1 ? ["a"] : [] },
    };
  });
  p.beginRead()(empty);
  const stale = p.beginRead();
  const a = p.change({ version: "1", action: "add", kind: "date", id: "a" });
  expect(p.store.getState().personal?.dates).toEqual(["a"]);
  const b = p.change({ version: "1", action: "add", kind: "series", id: "b" });
  const c = p.change({ version: "1", action: "remove", kind: "date", id: "a" });
  expect(p.store.getState().personal?.dates).toEqual([]);
  expect(p.store.getState().personal?.series).toEqual(["b"]);
  await Promise.allSettled([a, b, c]);
  stale(empty);
  expect(versions).toEqual(["1", "2", "2"]);
  expect(p.store.getState()).toEqual({ personal: { ...empty, version: "4" }, pending: false });
});
