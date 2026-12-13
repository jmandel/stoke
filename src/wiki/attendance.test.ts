import { expect, test } from "bun:test";
import { attendanceBlocks, parseAttendance, attendanceText, nextAttendance, type Attendance } from "./attendance";
import { mentionsOf } from "../blocks/model";
import { actionItems } from "../blocks/checklist";
import { markdownToSections, sectionsToMarkdown, pageComposition, compositionToPage } from "./model";

const roll: Attendance = {
  decision: "met",
  rule: "Chair + 4",
  note: "Quorum at 16:15",
  people: [
    { name: "Name | Local", role: "cochair", mark: "present", note: "a\\b" },
    { name: "@someone", role: "exofficio", mark: "regrets", note: "" },
    { name: "Other", role: "guest", mark: "partial", note: "Left early" },
  ],
};
test("a versioned attendance block round trips without tasks or mention events", () => {
  const text = attendanceText(roll);
  const raw = pageComposition({
    id: "test",
    title: "Minutes",
    author: "u-test",
    space: "test",
    sections: markdownToSections(text),
  });
  const copy = sectionsToMarkdown(compositionToPage(raw).sections);
  expect(parseAttendance(copy.trimEnd())).toEqual(roll);
  expect(attendanceBlocks(copy).map((x) => x.attendance)).toEqual([roll]);
  expect(mentionsOf(copy)).toEqual([]);
  expect(actionItems(copy, (h) => h)).toEqual([]);
  expect(nextAttendance(roll)).toEqual({
    rule: roll.rule,
    decision: "unrecorded",
    note: "",
    people: roll.people.slice(0, 2).map((p) => ({ ...p, mark: "unmarked", note: "" })),
  });
});
test("examples, unfamiliar roles, incomplete blocks and tables remain untouched", () => {
  const source = attendanceText(roll);
  for (const text of [
    "~~~~\n" + source + "\n~~~~",
    source.replace("cochair", "volunteer"),
    source.slice(0, -1),
    "| Attendee | x |\n| --- | --- |",
  ]) {
    expect(attendanceBlocks(text)).toEqual([]);
  }
  const text = "Intro\n\n" + source + "\n\nNotes";
  const [block] = attendanceBlocks(text);
  expect(text.slice(block.from, block.to)).toBe(source);
});
