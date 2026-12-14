import { expect, test } from "bun:test";
import { add, eastWall, utcFromWall, range, move, valid, link, filterFrom } from "./date";
test("Eastern meetings keep their wall time across clock changes", () => {
  expect(utcFromWall("2026-03-03T15:00")).toBe("2026-03-03T20:00:00.000Z");
  expect(utcFromWall("2026-03-10T15:00")).toBe("2026-03-10T19:00:00.000Z");
  expect(eastWall(new Date("2026-03-10T04:00Z"))).toBe("2026-03-10T00:00");
  expect(() => utcFromWall("2026-03-08T02:30")).toThrow("does not exist");
  expect(() => utcFromWall("2026-11-01T01:30")).toThrow("twice");
});
test("Monday-based calendar spans enough whole weeks", () => {
  expect(range("2026-02-20", "month").days).toHaveLength(35);
  expect(range("2026-03-10", "month").days).toHaveLength(42);
  expect(range("2026-01-01", "week").start).toBe("2025-12-29");
  expect(move("2026-01-31", "month", 1)).toBe("2026-02-01");
  expect(add("2026-03-08", 1)).toBe("2026-03-09");
  expect(valid("2026-02-29")).toBe(false);
});
test("links carry owner and subscription criteria", () => {
  const filter = { owners: ["1", "2"], mine: true, q: "quality & outcomes", series: ["c-1"] };
  expect(
    filterFrom(new URL(link("/calendar", "2026-02-01", "week", filter), "http://localhost").searchParams)
  ).toMatchObject(filter);
});
