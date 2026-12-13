import { expect, test } from "bun:test";
import { attendanceOf, responseFor, pageRolls, replaceRoll } from "./attendance-fhir";
import { attendanceText, type Attendance } from "./attendance";
import { EXT_PAGE } from "./model";

const roll: Attendance = {
  decision: "unrecorded",
  rule: "Chair + 4",
  note: "",
  people: [
    { name: "A | B", role: "member", mark: "unmarked", note: "" },
    { name: "A | B", role: "guest", mark: "partial", note: "Joined 10:15" },
  ],
};
const qr = responseFor(roll, "roll-" + crypto.randomUUID(), true);
test("attendance preserves duplicate names, pipes, notes and the manual quorum decision", () => {
  expect(attendanceOf(qr)).toEqual(roll);
  const changed = structuredClone(roll);
  changed.people[0].mark = "present";
  const original = {
    section: [
      {
        entry: [{ reference: "QuestionnaireResponse/" + qr.id }],
        extension: [{ url: EXT_PAGE.markdown, valueMarkdown: "Intro\n" + attendanceText(roll) + "\nTail" }],
      },
    ],
  };
  const result = replaceRoll(original, EXT_PAGE.markdown, responseFor(changed, qr.id, true));
  expect(pageRolls(result, EXT_PAGE.markdown)[0].block.attendance).toEqual(changed);
  expect(result.section[0].extension[0].valueMarkdown).toBe("Intro\n" + attendanceText(changed) + "\nTail");
  expect(pageRolls(original, EXT_PAGE.markdown)[0].block.attendance).toEqual(roll);
  expect(() => replaceRoll(result, EXT_PAGE.markdown, { ...qr, id: "other" })).toThrow();
});
test("reject unknown questions, duplicate fields and wrong coding systems", () => {
  const bad: any = structuredClone(qr);
  bad.item[0].answer[0].valueCoding.system = "other";
  expect(() => attendanceOf(bad)).toThrow();
  expect(() => attendanceOf({ ...qr, item: [...qr.item, qr.item[0]] })).toThrow();
  expect(() => attendanceOf({ ...qr, item: [...qr.item, { linkId: "permissions" }] })).toThrow();
});
