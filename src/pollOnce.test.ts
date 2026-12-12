import { expect, test } from "bun:test";
import { coalescer, newestOf } from "./pollOnce";

test("asks during a run fold into one more run; other keys run alone", async () => {
  const run = coalescer();
  let n = 0, release!: () => void;
  const slow = () => { n++; return new Promise<void>((r) => { release = r; }); };
  const a = run("FHIRI", slow);
  const more = Array.from({ length: 50 }, () => run("FHIRI", slow)); // a burst of notices
  expect(n).toBe(1);
  release(); await Bun.sleep(0);
  expect(n).toBe(2); // one more, not fifty
  release(); await Promise.all([a, ...more]);
  expect(n).toBe(2);
  let m = 0;
  await Promise.all([run("A", async () => { m++; }), run("B", async () => { m++; })]);
  expect(m).toBe(2);
  await run("FHIRI", async () => { n++; }); // runs again once idle
  expect(n).toBe(3);
});

test("a failing run frees the key", async () => {
  const run = coalescer();
  await expect(run("X", async () => { throw new Error("down"); })).rejects.toThrow("down");
  let ok = false; await run("X", async () => { ok = true; }); expect(ok).toBe(true);
});

test("newest time among versions and deletes", () => {
  expect(newestOf([{ resource: { meta: { lastUpdated: "2026-12-12T10:00:00.000+00:00" } } }, { response: { lastModified: "2026-12-12T11:00:00.000+00:00" } }], "2026-12-12T09:00:00.000+00:00")).toBe("2026-12-12T11:00:00.000+00:00");
  expect(newestOf([], "x")).toBe("x");
  expect(newestOf([{ request: { method: "DELETE" } }])).toBeUndefined();
});
