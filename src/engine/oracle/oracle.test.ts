import { expect, test } from "bun:test";
import { cases, evaluate, evaluateIncludes, records } from "./index";

test("the portable inputs have unique logical keys and named cases", () => {
  expect(new Set(records.map(({ resource: r }) => r.resourceType + "/" + r.id)).size).toBe(records.length);
  expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
  for (const c of cases) expect(c.scopes).toContain("public");
});

for (const c of cases) {
  test(c.name, () => {
    // Check the independent expected results with original and reverse insertion order.
    // An inaccessible clone of every resource (including each linked person)
    // must not change a result, even if a clone would sort before the first page.
    const hidden = records.map(({ resource }) => ({
      scope: "other",
      resource: { ...resource, id: "a-" + resource.id },
    }));
    for (const rows of [records, [...hidden, ...records.toReversed()]]) {
      expect(evaluate(c, rows)).toEqual(c.expected);
      expect(evaluateIncludes(c, rows)).toEqual(c.includes ?? []);
    }
  });
}
