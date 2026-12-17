import { expect, test } from "bun:test";
import { groupReads } from "./engine-capacity-batch";

test("only independent requests within one action share an envelope", async () => {
  const calls: string[][] = [];
  const group = () =>
    groupReads(
      async (url) => {
        calls.push([url]);
        return url;
      },
      async (bundle: any) => {
        const paths = bundle.entry.map((e: any) => e.request.url);
        calls.push(paths);
        return {
          type: "batch-response",
          entry: paths.map((path: string) =>
            path === "Task/b"
              ? { response: { status: "404" } }
              : { response: { status: "200 OK" }, resource: { path } },
          ),
        };
      },
    );
  const a = group(),
    b = group();
  const results = await Promise.allSettled([a("Task/a"), a("Task/b"), b("Task/c"), a("Task/a")]);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"]);
  expect(results[0]).toEqual({ status: "fulfilled", value: { path: "Task/a" } });
  expect(await a("Task/d")).toBe("Task/d");
  expect(calls).toEqual([["Task/a", "Task/b", "Task/a"], ["Task/c"], ["Task/d"]]);
});

test("incomplete batch fails all entries and the next request remains usable", async () => {
  const read = groupReads(
    async (url) => url,
    async () => ({ type: "batch-response", entry: [] }),
  );
  const attempts = await Promise.allSettled([read("Task/a"), read("Task/b")]);
  expect(attempts.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(await read("Task/a")).toBe("Task/a");
});
