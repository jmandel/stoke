import { expect, test } from "bun:test";
import { joinTracker, type FieldDef } from "../../src/model";
import { defaultFields, inSpace, parts, scoped } from "./query";
import { activeFilterCount, initialQuery, keepsSelection, navigatorLayout, trackerColumns } from "./trackerColumns";

test("filter count matches chips, excluding order and the fixed space constraint", () => {
  const count = (q: string, fixed?: string) => activeFilterCount(parts(q).terms, fixed);
  expect(count("")).toBe(0);
  expect(count("ORDER BY updated DESC")).toBe(0);
  expect(count("responsible = group", "responsible")).toBe(0);
  expect(count("responsible = group AND done = false ORDER BY updated DESC", "responsible")).toBe(1);
  expect(count("tracker = OTHER AND status IN (one, two) AND (priority = High OR text ~ example)")).toBe(3);
});

test("space and tracker start open, preserving explicit all, closed and saved queries", () => {
  const q = initialQuery(new URLSearchParams());
  const open = "done = false ORDER BY updated DESC";
  expect(inSpace(q, { field: "responsible", value: "group" })).toBe("responsible = group AND " + open);
  expect(inSpace(q, { field: "space", value: "local" })).toBe("space = local AND " + open);
  expect(scoped(q, "OTHER")).toBe("tracker = OTHER AND " + open);
  expect(initialQuery(new URLSearchParams("q="))).toBe("");
  const closed = new URLSearchParams({ q: "done = true" });
  expect(initialQuery(closed)).toBe("done = true");
  expect(initialQuery(closed, "status = review")).toBe("status = review");
});

test("tracker defaults use distinct compact fields in metadata order independent of tracker key", () => {
  const field = (key: string, type: FieldDef["type"] = "choice"): FieldDef =>
    ({ key, name: key, type, multiple: false });
  const tracker = joinTracker({
    id: "test", key: "NEW", name: "Test", counter: 0, workflow: "workflow", fieldSet: "fields",
  }, undefined, undefined);
  const fields = [field("workgroup"), field("notes", "markdown"), field("region"), field("region"), field("deadline", "date"), field("extra")];
  for (const key of ["NEW", "PSS"]) {
    expect(trackerColumns({ ...tracker, key, fields })).toEqual([
      "key", "summary", "status", "field:region", "field:deadline", "updated",
    ]);
  }
  expect(trackerColumns()).toEqual(defaultFields);
  expect(trackerColumns(tracker)).toEqual(defaultFields);
  expect(trackerColumns({ ...tracker, fields: [field("body", "markdown")] })).toEqual(defaultFields);
});

test("mobile selection is opt-in and reversible, desktop selection is always available", () => {
  expect(navigatorLayout(true, false).showCheckboxes).toBe(false);
  expect(navigatorLayout(true, true).showCheckboxes).toBe(true);
  for (const selecting of [true, false]) {
    expect(navigatorLayout(false, selecting)).toEqual({ showCheckboxes: true, overflow: [] });
    expect(navigatorLayout(true, selecting).overflow).toEqual([
      ["select", "navigation", "workflow", "pin", "link", "save", "agent"],
      ["status", "refresh", "columns", "export", "plan"],
      ["pageSize", "count"],
    ]);
  }
});

test("C5 P2-1: crossing the mobile width keeps the selection only while a batch is open", () => {
  expect(keepsSelection("bulk")).toBe(true);
  for (const panel of ["", "more", "columns", "export"]) expect(keepsSelection(panel)).toBe(false);
});
