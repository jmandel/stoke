import { test, expect } from "bun:test";
import { calendarSeries } from "./calendar-series";
const row = (id: number, start_et: string, group_id = 1) => ({
  id,
  start_et,
  group_id,
  title: "Standing call",
  listserv: "Main",
  minutes: 60,
});
test("a rolling directory anchors earlier dates, exceptions and later cancellations", () => {
  const rows = [
    row(1, "2026-11-16T15:00"),
    row(2, "2026-11-24T14:00"),
    row(3, "2026-12-14T15:00"),
    { ...row(4, "2026-12-21T15:00"), status: "CANCEL" },
    row(5, "2026-12-21T15:00", 2),
    row(6, "2026-11-30T15:00"),
  ];
  const groups = calendarSeries(rows, new Set([1, 2, 3, 4, 5]), [
    { ids: [3, 4], frequency: "weekly", until: "2026-12-21" },
  ]);
  expect(groups).toEqual([
    {
      anchor: 3,
      ids: [1, 2, 3, 4],
      changed: new Set([2]),
      rule: { frequency: "weekly", until: "2026-12-21" },
    },
  ]);
});
test("irregular dates have no invented weekly rule", () => {
  const groups = calendarSeries(
    [row(3, "2026-12-10T12:00"), row(4, "2026-12-22T08:00")],
    new Set([3, 4]),
    []
  );
  expect(groups[0].rule.frequency).toBe("dates");
});
test("directory limits bound title matching, including exceptions", () => {
  const groups = calendarSeries(
    [1, 2, 3, 4, 5].map((i) => row(i, "2026-12-0" + i + "T12:00")),
    new Set([1, 2, 3, 4, 5]),
    [{ ids: [2, 3], frequency: "weekly", from: "2026-12-02", until: "2026-12-04" }]
  );
  expect(groups[0].ids).toEqual([2, 3, 4]);
});
