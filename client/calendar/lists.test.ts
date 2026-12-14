import { expect, test } from "bun:test";
import { inviteOptions, inviteKey, inviteLabel } from "./lists";
import { reasons } from "./date";
test("Repeated list labels stay distinct by group", () => {
  const groups = [
    { id: "a", name: "A", lists: ["Shared"] },
    { id: "b", name: "B", lists: ["Shared", "Beta", "Beta"] },
    { id: "c", name: "C", lists: ["Shared"] },
  ];
  const choices = inviteOptions(groups, "a");
  expect(choices.map((i) => inviteLabel(i, groups))).toEqual(["B · Shared", "B · Beta", "C"]);
  expect(new Set(choices.map(inviteKey)).size).toBe(3);
});
test("A call added through an invited calendar explains its origin", () => {
  expect(
    reasons(
      {
        owner: "a",
        id: "x",
        ownerName: "A",
        start: "",
        minutes: 30,
        title: "",
        version: "",
        cancelled: false,
        audience: "public",
        invites: [{ owner: "b", list: "Beta" }],
      },
      { owners: ["b"], series: [], dates: [], version: "", views: [] }
    )
  ).toContain("Beta");
});
