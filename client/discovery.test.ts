import { test, expect } from "bun:test";
import { discover, findPath, parseFind, issueExpression } from "./discovery";
import { parseQuery } from "../src/query";
import type { Space } from "../src/model";
const spaces = [{ key: "FHIRI", id: "cf-fhiri" } as Space];
const search = { mode: "pages" as const, q: "minutes", body: true, space: "FHIRI" };
const row = (i: number) => ({
  resource: {
    resourceType: "Composition",
    id: String(i),
    title: "minutes",
    status: "final",
    subject: { reference: "Group/cf-fhiri" },
  },
});
test("scope and punctuation survive sharing and issue handoff", () => {
  const s = { ...search, mode: "issues" as const, q: 'literal "test" & quiz? + AND', start: 40 };
  expect(parseFind(findPath(s))).toEqual(s);
  const root = parseQuery(issueExpression(s)).root!;
  expect(root.kind === "and" && root.items[1]).toMatchObject({ field: "text", values: [s.q] });
});
test("unknown scope cannot widen the search", async () => {
  await expect(
    discover(search, [], new Map(), async () => {
      throw Error("read");
    }),
  ).rejects.toThrow("scope");
});
test("search uses HAPI full-text paging, with no phantom next page from the candidate count", async () => {
  const calls: string[] = [];
  const res = await discover({ ...search, start: 20 }, spaces, new Map(), async (path) => {
    calls.push(path);
    return calls.length === 1
      ? {
          resourceType: "Bundle",
          total: 3578,
          entry: Array.from({ length: 20 }, (_, i) => row(i)),
          link: [{ relation: "next", url: "http://hapi.invalid/fhir?_getpages=abc" }],
        }
      : { resourceType: "Bundle", entry: [row(20)], total: 3578 };
  });
  expect(calls[0]).toContain("subject=Group/cf-fhiri");
  expect(calls[1]).toBe("?_getpages=abc");
  expect(res.hits.map((h) => h.to)).toEqual(["/p/minutes/~20"]);
  expect(res.more).toBeFalse();
});
