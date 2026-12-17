import { expect, test } from "bun:test";
import { batchReads } from "./batch";

function request(paths: string[], extra = {}) {
  return new Request("http://localhost/fhir", {
    method: "POST",
    headers: { "content-type": "application/fhir+json" },
    body: JSON.stringify({
      resourceType: "Bundle",
      type: "batch",
      entry: paths.map((url) => ({ request: { method: "GET", url, ...extra } })),
    }),
  });
}

test("read batch rejects unsupported requests before admission", async () => {
  for (const path of [
    "https://example.org/Task",
    "/Task",
    "//example.org",
    "Task/../Group",
    "Task/%2e%2e",
    "Binary",
    "Binary/file",
    "Task/.",
    "Task/..",
    "Task#id",
    "Task/a/_history",
    "Task/a?extra=1",
    "Task/$create",
    "Task?_cursor=abc",
    "Task?_revinclude=Communication:part-of",
    "Task?_include:iterate=Task:owner",
    "Task?_count=101",
    "Task?_count=1&_count=500",
    "Task?q=" + "é".repeat(34000),
  ])
    await expect(batchReads(request(["Task", path]))).rejects.toThrow();
  for (const extra of [{ method: "POST" }, { ifNoneMatch: 'W/"1"' }])
    await expect(batchReads(request(["Task/a"], extra))).rejects.toThrow();
  for (const urls of [
    [],
    Array(9).fill("Task/a"),
    Array(6).fill("Task"),
    Array(3).fill("Task?_count=86"),
  ])
    await expect(batchReads(request(urls))).rejects.toThrow();
  const urls = ["Task/a/_history/1", "Task?_count=100", "Task?_count=100", "Task?_count=55"];
  expect((await batchReads(request(urls))).map((x) => x.path)).toEqual(urls);
});
