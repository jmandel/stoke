import { describe, expect, test } from "bun:test";
import { EXT, addInvolved, commentPeople, involvedOf } from "./model";
import { compileQuery } from "./query";

const task = () => ({
  resourceType: "Task", id: "t1", lastModified: "2026-12-01T00:00:00Z",
  extension: [
    { url: EXT.issueTracker, valueReference: { reference: "Basic/tr" } },
    { url: EXT.points, valueDecimal: 3 },
    { url: EXT.modifiedBy, valueReference: { reference: "Practitioner/a" } },
  ],
});

describe("the involves index", () => {
  test("a comment brings its sender and the people it mentions", () => {
    expect(commentPeople({ sender: { reference: "Practitioner/x" }, recipient: [{ reference: "Practitioner/y" }, { reference: "Group/g" }] })).toEqual(["x", "y"]);
    expect(commentPeople({})).toEqual([]);
  });
  test("people are added once each, before the modified-by stamp, and nothing else moves", () => {
    const t = task();
    expect(addInvolved(t, ["x", "y", "x", undefined])).toBe(true);
    expect(involvedOf(t)).toEqual(["x", "y"]);
    expect(t.extension.map((e: any) => e.url)).toEqual([EXT.issueTracker, EXT.points, EXT.involved, EXT.involved, EXT.modifiedBy]);
    // Again: nothing to add, nothing changes (so no write is needed).
    expect(addInvolved(t, ["y", "x"])).toBe(false);
    expect(t.lastModified).toBe("2026-12-01T00:00:00Z");
  });
  test("ids that are no FHIR ids are refused", () => {
    const t = task();
    expect(addInvolved(t, ["bad/id", ""])).toBe(false);
  });
  test("`involves = me` is one indexed search, not an OR", () => {
    const ctx = { me: "u1", userByName: (v: string) => (v === "lloyd" ? "u-lloyd" : undefined), issueIdByKey: () => undefined, trackers: [], spaceIdByKey: () => undefined } as any;
    const c = compileQuery("involves = currentUser() ORDER BY updated DESC", ctx);
    expect(c.branches).toBeUndefined();
    expect(decodeURIComponent(c.query)).toBe("Task?involves=Practitioner/u1&_sort=-modified");
    expect(decodeURIComponent(compileQuery("involves = lloyd AND done = false", ctx).query)).toBe("Task?involves=Practitioner/u-lloyd&status:not=completed,cancelled&_sort=-modified");
  });
});
