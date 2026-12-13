import { NS } from "../model";
import { attendanceBlocks, attendanceText, marks, roles, quorum, type Attendance } from "./attendance";

const id = "stoke-attendance-v1";
const url = NS + "/Questionnaire/" + id;
export const attendanceCanonical = url + "|1";
const choices = { decision: quorum, role: roles, mark: marks };
function coding(linkId: string, code: string) {
  return { system: NS + "/CodeSystem/attendance-" + linkId, code };
}
function question(linkId: string, text: string, required = false) {
  const options = choices[linkId as keyof typeof choices];
  return {
    linkId,
    text,
    required,
    ...(options
      ? {
          type: "choice",
          answerOption: Object.entries(options).map(([code, display]) => ({
            valueCoding: { ...coding(linkId, code), display },
          })),
        }
      : { type: "string" }),
  };
}
export const attendanceQuestionnaire = {
  resourceType: "Questionnaire",
  id,
  url,
  version: "1",
  name: "MeetingAttendance",
  title: "Meeting attendance",
  status: "active",
  item: [
    question("decision", "Recorded quorum", true),
    question("rule", "Quorum rule"),
    question("note", "Quorum notes"),
    {
      linkId: "participant",
      type: "group",
      text: "Participant",
      repeats: true,
      item: [
        question("name", "Name", true),
        question("role", "Capacity at this meeting", true),
        question("mark", "Attendance", true),
        question("detail", "Time or notes"),
      ],
    },
  ],
};
function answer(linkId: string, value: string) {
  return value
    ? [
        {
          linkId,
          answer: [Object.hasOwn(choices, linkId) ? { valueCoding: coding(linkId, value) } : { valueString: value }],
        },
      ]
    : [];
}
export function responseFor(a: Attendance, id: string, draft: boolean) {
  return {
    resourceType: "QuestionnaireResponse",
    id,
    questionnaire: attendanceCanonical,
    status: draft ? "in-progress" : "completed",
    item: [
      ...answer("decision", a.decision),
      ...answer("rule", a.rule),
      ...answer("note", a.note),
      ...a.people.map((p) => ({
        linkId: "participant",
        item: [
          ...answer("name", p.name),
          ...answer("role", p.role),
          ...answer("mark", p.mark),
          ...answer("detail", p.note),
        ],
      })),
    ],
  };
}
export const isAttendanceResponse = (r: any) =>
  r?.resourceType === "QuestionnaireResponse" && r.questionnaire === attendanceCanonical;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid attendance response. Check the item types, required answers and section references.");
}
export function attendanceOf(r: any): Attendance {
  check(isAttendanceResponse(r) && Array.isArray(r.item));
  function fields(items: any[], allowed: string[]) {
    check(Array.isArray(items) && items.every((i) => allowed.includes(i.linkId)));
    return (key: string) => {
      const matches = items.filter((i) => i.linkId === key);
      if (!matches.length) return "";
      const i = matches[0];
      check(matches.length === 1 && !i.item && i.answer?.length === 1);
      const v = i.answer[0];
      if (Object.hasOwn(choices, key)) {
        const c = v.valueCoding;
        check(
          c && c.system === coding(key, c.code).system && Object.hasOwn(choices[key as keyof typeof choices], c.code),
        );
        return c.code;
      }
      check(typeof v.valueString === "string" && v.valueString.trim() && !/[\r\n]/.test(v.valueString));
      return v.valueString.trim();
    };
  }
  const get = fields(r.item, ["decision", "rule", "note", "participant"]);
  const people = r.item
    .filter((i: any) => i.linkId === "participant")
    .map((group: any) => {
      check(!group.answer);
      const member = fields(group.item, ["role", "name", "mark", "detail"]);
      const role = member("role"),
        name = member("name"),
        mark = member("mark");
      check(role && name && mark);
      return { role, name, mark, note: member("detail") };
    });
  const decision = get("decision");
  check(decision);
  return { decision, rule: get("rule"), note: get("note"), people };
}

export const rollEntry = (e: any) => /^QuestionnaireResponse\/roll-[a-f0-9-]{36}$/.test(e.reference);
export function pageRolls(c: any, markdown: string) {
  const walk = (sections: any[]): any[] =>
    sections.flatMap((s) => {
      const field = s.extension?.find((e: any) => e.url === markdown);
      const refs = s.entry?.filter(rollEntry) ?? [];
      return [
        ...attendanceBlocks(field?.valueMarkdown ?? "").map((block, i) => ({
          section: s,
          field,
          block,
          ref: refs[i]?.reference,
          text: attendanceText(block.attendance),
        })),
        ...walk(s.section ?? []),
      ];
    });
  return walk(c?.section ?? []);
}
export function replaceRoll(page: any, markdown: string, qr: any) {
  const updated = structuredClone(page);
  const matches = pageRolls(updated, markdown).filter((x) => x.ref === "QuestionnaireResponse/" + qr.id);
  check(matches.length === 1);
  const { field, block } = matches[0];
  const value = field.valueMarkdown;
  field.valueMarkdown = value.slice(0, block.from) + attendanceText(attendanceOf(qr)) + value.slice(block.to);
  return updated;
}
