import { expect, test } from "bun:test";
import { join, parts, scoped, compile, csv, revisionTable } from "./query";
const directory = { trackers: [], spaces: [], users: new Map(), me: "id" };
test("visual expressions retain nested logic, negation, quoted punctuation and sort", () => {
  const q = 'NOT (labels IN ("High Priority", "AND") OR done = true) AND text ~ "order by date" ORDER BY updated DESC';
  const p = parts(q);
  expect(compile(join(p.terms, p.order), directory)).toEqual(compile(q, directory));
});
test("tracker restriction applies to both parts of a disjunction", () => {
  const q = parts(scoped('summary ~ "one" OR summary ~ "two" ORDER BY key', "FHIR", "FHIRI"));
  expect(q.terms.map((n) => n.kind)).toEqual(["clause", "clause", "or"]);
  expect(q.order[0].field).toBe("key");
});
test("a frozen export always retains key and version and escapes formulas", () => {
  expect(csv([{ key: "TEST-1", versionId: "5", summary: '=a,"b"' } as any], ["summary"], directory, { summary: "Title" })).toContain(
    `"TEST-1","5","'=a,""b"""`,
  );
});

test("page snapshots retain the Task identity and keep rich field text in a single cell", () => {
  const i = { key: "TEST-1", id: "demo-1", versionId: "5", summary: "A | B\n[link](url)" } as any;
  const table = revisionTable([i], ["summary"], directory, { summary: "Title" });
  expect(table.split("\n")).toEqual([
    "| Issue revision | Title |",
    "| --- | --- |",
    "| [TEST-1 · v5](/browse/TEST-1?revision=Task/demo-1/_history/5) | A \\| B \\[link\\](url) |",
  ]);
  expect(() => revisionTable([{ ...i, versionId: undefined }], [], directory, {})).toThrow("revision");
});
