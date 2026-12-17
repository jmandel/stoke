import { expect, test } from "bun:test";
import { attendanceView, formRouteKey } from "./attendanceView";

const sessions = ["2026-11-02-q1", "2026-11-02-q2", "2026-11-04-q1"].map(id => ({ id, title: id }));
const view = (query: string, today = "2026-11-04") =>
  attendanceView(new URLSearchParams(query), sessions, today);

test("meeting links select an exact quarter, day or the current scheduled day", () => {
  expect(view("")).toMatchObject({ day: "2026-11-04", review: false });
  expect(view("", "2027-01-01").day).toBe("2026-11-02");
  expect(view("session=2026-11-02-q2")).toMatchObject({
    day: "2026-11-02", focus: "2026-11-02-q2", review: true, whole: false,
  });
  expect(view("session=2026-11-02-q2&roll=hidden").review).toBe(false);
  expect(view("day=2026-11-02&roll=whole")).toMatchObject({ day: "2026-11-02", focus: "", review: true, whole: true });
  expect(view("day=2026-11-02&roll=day")).toMatchObject({ review: true, whole: false });
});

test("stale, empty and conflicting dates leave no check-in selected", () => {
  for (const q of [
    "day=", "day=2026-11-03", "session=", "session=2026-11-02-q9", "session=2026-11-02",
    "session=2026-11-02-q1&day=2026-11-04", "session=2026-11-02-q1&session=2026-11-04-q1",
    "day=2026-11-02&day=2026-11-04",
  ]) expect(view(q).day, q).toBe("");
});

test("view changes keep the same form, response and launch context mounted", () => {
  for (const route of ["/forms/wgm-group", "/responses/visit-1"]) {
    const key = formRouteKey(route + "?request=A&session=2026-11-02-q1");
    expect(key).toBe(formRouteKey(route + "?day=2026-11-04&roll=whole&request=A"));
    expect(key).not.toBe(formRouteKey(route + "?day=2026-11-04&request=B"));
  }
  expect(formRouteKey("/forms/?mine=1")).toBe("/forms");
  expect(formRouteKey("/forms/other?q=FHIR")).toBe("/forms/other");
  expect(formRouteKey("/forms/other?q=FHIR&request=A")).toBe("/forms/other?request=A");
  expect(formRouteKey("/forms/other?session=1")).toBe("/forms/other?session=1");
  expect(formRouteKey("/forms/other/responses")).toBe("/forms/other");
  expect(formRouteKey("/forms/new?space=CDS")).toBe("/forms/new?space=CDS");
});
