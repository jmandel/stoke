import { expect, test } from "bun:test";
import { rosterFor, termsOf, expectedRoll, onDay, type Term } from "./membership";
const base: Term = { person: "a", role: "member", start: "2024-01-01" };
test("appointment boundaries are inclusive and overlapping capacities identify the same person", () => {
  const terms = termsOf(
    rosterFor("test", [base, { ...base, role: "cochair", start: "2024-02-29", end: "2024-03-01" }]),
  );
  for (const day of ["2024-02-29", "2024-03-01"]) expect(onDay(terms, day).map((t) => t.role)).toEqual(["cochair"]);
  expect(onDay(terms, "2024-03-02")).toEqual([base]);
  expect(onDay(terms, "2023-12-31")).toHaveLength(0);
});
test("roll keeps namesakes distinct and unmarked", () => {
  const roll = expectedRoll([base, { ...base, person: "b" }], base.start, () => "Same");
  expect(roll.map((t) => t.name)).toEqual(["Same (a)", "Same (b)"]);
  expect(roll.every((t) => t.mark === "unmarked")).toBe(true);
});
test("invalid, overlapping and unknown terms are rejected", () => {
  for (const start of ["2023-02-29", "2024-01-02"])
    expect(() => rosterFor("test", [base, { ...base, start }])).toThrow();
  const g = rosterFor("test", [base]);
  expect(() => termsOf({ ...g, id: "roster-other" })).toThrow();
  Object.assign(g.member![0]!.extension[0]!, { valueCode: "unsupported" });
  expect(() => termsOf(g)).toThrow();
});
