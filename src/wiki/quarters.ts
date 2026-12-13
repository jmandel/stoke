import { patternQuery } from "./quarterPattern";
import { NS } from "../model";
import { spaceOf, withSpace, canonicalOf, type Questionnaire, type QuestionnaireResponse } from "../forms/model";
import { marks } from "./attendance";

export const schedulePrefix = NS + "/Questionnaire/wgm-";
// A WGM schedule always has one version and its canonical contains the complete resource ID.
// Only this reserved namespace can be read by ID instead of searching a canonical across forms.
const scheduleIdPattern = /^wgm-[A-Za-z0-9.-]{1,60}$/;
export function scheduleIdOf(canonical: string): string | undefined {
  if (!canonical.startsWith(schedulePrefix) || !canonical.endsWith("|1")) return;
  const id = canonical.slice((NS + "/Questionnaire/").length, -2);
  return scheduleIdPattern.test(id) ? id : undefined;
}
export const scheduleCode = { system: NS + "/CodeSystem/kind", code: "working-group-attendance" };
const markSystem = NS + "/CodeSystem/attendance-mark";
export type Session = { id: string; title: string };
export type Visit = { mark: Exclude<keyof typeof marks, "unmarked">; note?: string };
export type Visits = Record<string, Visit>;
export function schedule(id: string, space: string, title: string, sessions: Session[]): Questionnaire {
  return withSpace(
    {
      resourceType: "Questionnaire",
      id,
      url: NS + "/Questionnaire/" + id,
      version: "1",
      title,
      status: "active",
      code: [scheduleCode],
      subjectType: ["Practitioner"],
      item: sessions.map(({ id, title }) => ({
        linkId: id,
        text: title,
        type: "group",
        code: [scheduleCode],
        item: [
          {
            linkId: id + "-mark",
            text: "Attendance",
            type: "choice",
            answerOption: Object.entries(marks)
              .filter(([code]) => code !== "unmarked")
              .map(([code, display]) => ({ valueCoding: { system: markSystem, code, display } })),
          },
          { linkId: id + "-note", text: "Time or notes", type: "string" },
        ],
      })),
    },
    space,
  );
}
export function sessionsOf(q: Questionnaire): Session[] {
  if (
    !q.id?.match(scheduleIdPattern) ||
    q.url !== NS + "/Questionnaire/" + q.id ||
    q.version !== "1" ||
    !q.title?.trim() ||
    !spaceOf(q)?.match(/^[a-zA-Z0-9.-]{1,64}$/) ||
    !q.item?.length
  )
    throw Error("Choose a group, title and sessions.");
  const ids = new Set<string>();
  return q.item
    .map((i) => {
      const day = i.linkId.slice(0, 10);
      if (
        !/^\d{4}-\d{2}-\d{2}-q(?:0|[1-9]\d*)$/.test(i.linkId) ||
        !Number.isFinite(Date.parse(day)) ||
        new Date(day).toISOString().slice(0, 10) !== day ||
        !i.text?.trim() ||
        ids.has(i.linkId)
      )
        throw Error("Every session needs a unique date and quarter and a title.");
      ids.add(i.linkId);
      return { id: i.linkId, title: i.text };
    })
    .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
}
export async function visitId(q: Questionnaire, person: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalOf(q) + "|Practitioner/" + person),
  );
  return "visit-" + Array.from(new Uint8Array(bytes).slice(0, 24), (x) => x.toString(16).padStart(2, "0")).join("");
}
export function visitsOf(q: Questionnaire, qr?: QuestionnaireResponse): Visits {
  const visits: Visits = {};
  if (!qr) return visits;
  const ids = new Set(sessionsOf(q).map((s) => s.id));
  for (const group of qr.item ?? []) {
    const id = group.linkId;
    const mark = group.item?.find((i) => i.linkId === id + "-mark")?.answer?.[0]?.valueCoding;
    const note = group.item?.find((i) => i.linkId === id + "-note")?.answer?.[0]?.valueString;
    if (
      !ids.has(id) ||
      Object.hasOwn(visits, id) ||
      group.answer ||
      !mark ||
      mark.system !== markSystem ||
      typeof mark.code !== "string" ||
      !Object.hasOwn(marks, mark.code) ||
      mark.code === "unmarked" ||
      (note !== undefined && typeof note !== "string") ||
      group.item?.length !== (note === undefined ? 1 : 2) ||
      group.item?.some((i) => i.item || i.answer?.length !== 1 || Object.keys(i.answer[0]).length !== 1)
    )
      throw Error("Choose a single attendance mark and optional note for each recorded session.");
    visits[id] = { mark: mark.code, ...(note?.trim() ? { note: note.trim() } : {}) };
  }
  return visits;
}
export async function visitResponse(q: Questionnaire, person: string, visits: Visits): Promise<QuestionnaireResponse> {
  return {
    resourceType: "QuestionnaireResponse",
    id: await visitId(q, person),
    questionnaire: canonicalOf(q),
    subject: { reference: "Practitioner/" + person },
    status: "in-progress",
    item: sessionsOf(q).flatMap(({ id }) => {
      const v = visits[id];
      if (!v) return [];
      return [
        {
          linkId: id,
          item: [
            { linkId: id + "-mark", answer: [{ valueCoding: { system: markSystem, code: v.mark } }] },
            ...(v.note?.trim() ? [{ linkId: id + "-note", answer: [{ valueString: v.note.trim() }] }] : []),
          ],
        },
      ];
    }),
  };
}
// Rebase only edits to independent sessions. An explicit removal matters too.
export function reviewVisits(before: Visits, edits: Visits, current: Visits) {
  const merged = { ...current };
  const conflicts: string[] = [];
  const same = (a?: Visit, b?: Visit) => a?.mark === b?.mark && (a?.note?.trim() || "") === (b?.note?.trim() || "");
  for (const id of new Set([...Object.keys(before), ...Object.keys(edits)])) {
    if (same(before[id], edits[id])) continue;
    if (!same(current[id], before[id]) && !same(current[id], edits[id]))
      conflicts.push(id);
    if (edits[id]) merged[id] = edits[id];
    else delete merged[id];
  }
  return { merged, conflicts };
}

export function parseQuarterBlock(source: string) {
  const m = /^\x60{3}quarters\n(wgm-[a-zA-Z0-9.-]{1,60})(?: (\d{4}-\d{2}-\d{2}-q(?:0|[1-9]\d*)))?\n\x60{3}$/.exec(source);
  if (m) return { form: m[1], session: m[2] || "" };
}
export function quarterBlock(id: string, session = "") {
  return ["```quarters", id + (session ? " " + session : ""), "```"].join("\n");
}
export const quarterGuide = `Working group meeting attendance uses a separate active Questionnaire per group and event. Discover with GET Questionnaire?code=${encodeURIComponent(scheduleCode.system + "|" + scheduleCode.code)}. The useContext Group owns this schedule. To embed it in minutes put the Questionnaire id on the only line inside a quarters fence, optionally followed by a space and one session linkId. These views always show live data.
For previous quarter choices, GET ${patternQuery} and match useContext Group. Each retired layout has boolean items such as sun-q0 and tue-q2. These are available checkboxes only. Confirm the dates and actual sessions before creating a schedule.
For a new schedule, use a space:<Group id> token and PUT Questionnaire/wgm-<uuid> with the same id, url ${schedulePrefix}<uuid>, version "1", active status, title and useContext [{"code":{"system":"http://terminology.hl7.org/CodeSystem/usage-context-type","code":"workflow"},"valueReference":{"reference":"Group/<id>"}}]. Give each actual session one item with type group, linkId YYYY-MM-DD-qN (including q0 when applicable) and text for the session title. Stoke fills in the attendance and note questions. Read the resulting Questionnaire before recording marks. To amend, preserve the group and existing session IDs and use If-Match.
Use one in-progress QuestionnaireResponse per participant on this schedule. Set subject.reference to Practitioner/<id>, questionnaire to the full url|version. The id is visit- followed by the first 48 lowercase hex digits of SHA-256 of UTF-8 "<url>|<version>|Practitioner/<id>". GET QuestionnaireResponse/<id>. Only a 404 means a new entry. For each attended session use one item with its group linkId and nested item answers for the -mark (valueCoding copied from the form) and optional -note (valueString). Omit unmarked groups. Use partial for a split quarter. Preserve other groups' independent records, other sessions and manual notes. Never infer absence or voting rights.
The attendee or schedule owner may PUT QuestionnaireResponse/<id> with scope form:<url>. Include If-Match W/"<versionId>" for updates. Re-read on conflict. Merge independent sessions only and ask about competing edits to the same session. Verify the recorded marks by reading back every affected group's response.`;
