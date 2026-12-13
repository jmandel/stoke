import { expect, test } from "bun:test";
import { revisionList, revisionView } from "./revisions";
import { eligible, projector } from "./project";
test("A gap preserves the source ordinal and never implies an edit date", () => {
  const date = "2024-01-01T12:00:00.000Z";
  const list = revisionList(1, [
    [5, 45, "snapshot", date],
    [5, 33, "recovered", date],
    [5, 32, "missing", null],
  ]);
  const rows: any[] = [];
  expect(eligible(list)).toBe(true);
  expect(eligible({ ...list, meta: { security: [{}] } })).toBe(false);
  projector(revisionView)(list, (row) => rows.push([row.target, row.source_version, row.edited, row.availability]));
  expect(rows).toEqual([
    ["Composition/cf-5", "45", date, "snapshot"],
    ["Composition/cf-5", "33", date, "recovered"],
    ["Composition/cf-5", "32", null, "missing"],
  ]);
  expect(() => revisionList(1, [[5, 32, "missing", date]])).toThrow();
  expect(() => revisionList(1, [[5, 0, "snapshot", date]])).toThrow();
});
