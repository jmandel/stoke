import { expect, test } from "bun:test";
import { markdownToSections, pageComposition, EXT_PAGE } from "../wiki/model";
import { pageRolls, attendanceOf } from "../wiki/attendance-fhir";
import { fmgRoll, upgradeRoll } from "./attendance";
const head = `| Quorum = chair + 4 | | | **yes/no** | | | |
| --- | --- | --- | --- | --- | --- | --- |
| Co chairs | x | A | Regrets | B | | |
| ex-officio | | C | | | | |`;
const body = `| Members | | Members | | Members | | Observers/Guests | |
| --- | --- | --- | --- | --- | --- | --- | --- |
| x | D | | E | Regrets | F | x | G |
| | | | | | | | H |`;
const page = (md: string) =>
  pageComposition({
    id: "cf-123",
    title: "Meeting",
    space: "cf-fmg",
    author: "u-importer",
    sections: markdownToSections(md),
  });
test("a pair of FMG tables becomes a stable, immutable response and a graphical roll", () => {
  const source = page(head + "\n\n" + body);
  const result = upgradeRoll(source, "u-importer")!;
  const [roll] = pageRolls(result.page, EXT_PAGE.markdown);
  expect(roll.ref).toBe("QuestionnaireResponse/" + result.response.id);
  expect(result.response.status).toBe("completed");
  expect(roll.block.attendance).toEqual(attendanceOf(result.response));
  expect(roll.block.attendance.people.map((p: {mark:string}) => p.mark)).toEqual([
    "present",
    "regrets",
    "unmarked",
    "present",
    "unmarked",
    "regrets",
    "present",
    "unmarked",
  ]);
  expect(roll.block.attendance.decision).toBe("unrecorded");
  expect(upgradeRoll(source, "u-importer")!.response.id).toBe(result.response.id);
  expect(upgradeRoll(result.page, "u-importer")).toBeUndefined();
  const explicit = upgradeRoll(page(head.replace("yes/no", "yes") + "\n\n" + body), "u-importer")!;
  expect(attendanceOf(explicit.response).decision).toBe("met");
  expect(explicit.response.id).not.toBe(result.response.id);
});
test("leave ambiguous marks, stacked names, orphan marks and code examples intact", () => {
  for (const x of ["D<br>E", "[D](/x)", "", "D | E"]) expect(fmgRoll(head, body.replace("D", x))).toBeUndefined();
  expect(fmgRoll(head, body.replace("x | D", "? | D"))).toBeUndefined();
  expect(upgradeRoll(page("~~~\n\n" + head + "\n\n" + body + "\n\n~~~"), "u-importer")).toBeUndefined();
});
