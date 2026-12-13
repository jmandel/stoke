import { expect, test } from "bun:test";
import { attendanceChanges, attendanceBlocks, parseAttendance, attendanceText, nextAttendance, type Attendance } from "./attendance";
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

test("merge independent attendance observations without touching unrelated rows", () => {
  const before = attendanceText(roll);
  const live = structuredClone(roll),
    mine = structuredClone(roll);
  live.people[1].mark = "partial";
  live.people[1].note = "10:15";
  mine.people[0].note = "Early | remote";
  mine.people[2].mark = "absent";
  const current = attendanceText(live).replace("@someone", "  @someone");
  const changes = attendanceChanges(before, current, attendanceText(mine))!;
  expect(changes.length).toBe(2);
  const merged = changes.reduceRight((s, c) => s.slice(0, c.from) + c.insert + s.slice(c.to), current);
  expect(merged).toContain("  @someone");
  expect(parseAttendance(merged)?.people).toEqual([mine.people[0], live.people[1], mine.people[2]]);
  expect(attendanceChanges(before, merged, attendanceText(mine))).toEqual([]);
});
test("reject competing observations, changed quorum and ambiguous roster identity", () => {
  const mine = structuredClone(roll);
  mine.people[0].mark = "absent";
  for (const change of [
    (r: typeof roll) => (r.people[0].note = "Late arrival"),
    (r: typeof roll) => r.people.reverse(),
    (r: typeof roll) => r.people.pop(),
    (r: typeof roll) => (r.people[1].role = "chair"),
    (r: typeof roll) => (r.note += "changed"),
  ]) {
    const latest = structuredClone(roll);
    change(latest);
    expect(attendanceChanges(attendanceText(roll), attendanceText(latest), attendanceText(mine))).toBeUndefined();
  }
  const duplicate = structuredClone(roll);
  duplicate.people[1].name = duplicate.people[0].name;
  const text = attendanceText(duplicate);
  expect(attendanceChanges(text, text, text)).toBeUndefined();
});
