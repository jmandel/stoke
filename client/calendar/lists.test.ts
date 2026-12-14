import { expect, test } from "bun:test";
import { inviteOptions } from "./lists";
import { reasons } from "./date";
test("Only mailing lists that identify one other calendar can be invited", () => {
  expect(
    inviteOptions(
      [
        { id: "a", name: "A", lists: ["Host", "Shared"] },
        { id: "b", name: "B", lists: ["shared ", "Beta", "Beta"] },
      ],
      "a"
    )
  ).toEqual([{ owner: "b", list: "Beta" }]);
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
