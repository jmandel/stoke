import { parseScheduleJson } from "./cycles";
import { NS } from "../model";
import { EXT_FORM, ownerOf } from "../forms/model";
import { position, type Round, type Submission } from "./rules";

// A round is a versioned ballot Questionnaire. Every registered entitlement
// has its own response, including a person who never votes. Each repeated
// comment group has a stable element id and cites an exact feedback revision.
export const ballotBase = NS + "/Questionnaire/";
const tag = { system: NS + "/CodeSystem/workspace", code: "ballot" };
export const ballotQuery = "_tag=" + encodeURIComponent(tag.system + "|" + tag.code);
const codeSystem = NS + "/CodeSystem/ballot";
const coding = (code: string) => ({ system: codeSystem, code });
const choice = (linkId: string, text: string, options: string[]) => ({
  linkId,
  text,
  type: "choice",
  answerOption: options.map((code) => ({ valueCoding: coding(code) })),
});
export const canonical = (id: string) => ballotBase + id + "|1";
export const protectedBallot = (r: any) =>
  !!r &&
  (r.url?.startsWith(ballotBase + "ballot-") ||
    r.questionnaire?.startsWith(ballotBase + "ballot-") ||
    r.meta?.tag?.some((t: any) => t.system === tag.system && t.code === tag.code));
/** Where a ballot's own form is filled in: its round. Undefined for other forms. */
export const ballotLink = (q: any) =>
  protectedBallot(q) ? "/ballots" + (q.id ? "?round=" + encodeURIComponent(q.id) : "") : undefined;
export interface Definition extends Round {
  title: string;
  owner: string;
}
const scheduleUrl = NS + "/StructureDefinition/ballot-schedule";
const metadata = [
  "authority",
  "authorityVersion",
  "capacity",
  "interest",
  "sourceVersion",
  "returnVersion",
  "policy",
  "ineligible",
] as const;
export function ballotForm(r: Definition) {
  const scope = (key: string, values: string[]) =>
    values.map((text) => ({ code: coding(key), valueCodeableConcept: { text } }));
  return {
    resourceType: "Questionnaire",
    id: r.id,
    url: ballotBase + r.id,
    version: "1",
    meta: { tag: [tag] },
    title: r.title,
    extension: [
      { url: EXT_FORM.owner, valueReference: { reference: "Practitioner/" + r.owner } },
      ...(r.schedule ? [{ url: scheduleUrl, valueString: JSON.stringify(r.schedule) }] : []),
    ],
    status: r.phase === "final" ? "retired" : "active",
    subjectType: ["Practitioner"],
    code: [coding(r.phase)],
    effectivePeriod: { start: r.opens, end: r.ends },
    useContext: [
      ...scope("specification", [r.specification]),
      ...scope("page", r.pages),
      ...scope("artifact", r.artifacts),
    ],
    item: [
      { linkId: "organization", text: "Voting organization", type: "string" },
      ...metadata.map((linkId) => ({ linkId, type: "string", readOnly: true })),
      choice("explicit", "Explicit position", ["no-vote", "affirmative", "abstain"]),
      { linkId: "follows", text: "Follow submission", type: "reference" },
      { ...choice("overall", "Overall position", ["no-vote", "affirmative", "abstain", "negative"]), readOnly: true },
      {
        linkId: "comment",
        text: "Feedback",
        type: "group",
        repeats: true,
        item: [
          { linkId: "issue", text: "Feedback version", type: "reference", required: true },
          { linkId: "revision", text: "Feedback version id", type: "string", required: true },
          { ...choice("choice", "Position", ["affirmative", "negative"]), required: true },
          choice("removed", "Removal", ["unvote", "retract", "withdraw"]),
        ],
      },
    ],
  };
}
export function definition(q: any): Definition {
  const values = (key: string) =>
    q.useContext?.filter((c: any) => c.code.code === key).map((c: any) => c.valueCodeableConcept.text) ?? [];
  const owner = ownerOf(q);
  if (!owner || !q.id?.startsWith("ballot-") || q.url !== ballotBase + q.id) throw Error("Unknown ballot definition");
  return {
    id: q.id,
    title: q.title,
    schedule: parseScheduleJson(q.extension?.find((e: any) => e.url === scheduleUrl)?.valueString || "null") ?? undefined,
    owner,
    phase: q.code[0].code,
    opens: q.effectivePeriod.start,
    ends: q.effectivePeriod.end,
    specification: values("specification")[0],
    artifacts: values("artifact"),
    pages: values("page"),
  };
}
const answer = (linkId: string, value: object) => ({ linkId, answer: [value] });
const ref = (reference: string) => ({ valueReference: { reference } });
const code = (c: string) => ({ valueCoding: coding(c) });
export function response(s: Submission, actor: string, at: string, snapshot = false) {
  return {
    resourceType: "QuestionnaireResponse",
    id: s.id + (snapshot ? "-close" : ""),
    meta: { tag: [tag] },
    questionnaire: canonical(s.round),
    status: "completed",
    subject: { reference: "Practitioner/" + s.member },
    author: { reference: "Practitioner/" + actor },
    authored: at,
    item: [
      ...(s.organization ? [answer("organization", { valueString: s.organization })] : []),
      ...metadata.flatMap((key) => (s[key] ? [answer(key, { valueString: s[key] })] : [])),
      answer("explicit", code(s.explicit)),
      answer("overall", code(position(s))),
      ...(s.follows ? [answer("follows", ref("QuestionnaireResponse/" + s.follows))] : []),
      ...s.votes.map((v) => ({
        linkId: "comment",
        id: v.issue,
        item: [
          answer("issue", ref("Task/" + v.issue)),
          answer("revision", { valueString: v.version }),
          answer("choice", code(v.choice)),
          ...(v.removed ? [answer("removed", code(v.removed))] : []),
        ],
      })),
    ],
  };
}
export function submission(qr: any): Submission {
  const get = (key: string, items = qr.item) => items.find((x: any) => x.linkId === key)?.answer?.[0];
  return {
    id: qr.id,
    round: qr.questionnaire.slice(ballotBase.length).split("|")[0],
    member: qr.subject.reference.split("/")[1],
    ...Object.fromEntries(metadata.flatMap((key) => (get(key)?.valueString ? [[key, get(key).valueString]] : []))),
    organization: get("organization")?.valueString,
    explicit: get("explicit").valueCoding.code,
    follows: get("follows")?.valueReference.reference.split("/")[1],
    votes: qr.item
      .filter((i: any) => i.linkId === "comment")
      .map((i: any) => {
        const [, issue] = get("issue", i.item).valueReference.reference.split("/");
        return {
          issue,
          version: get("revision", i.item).valueString,
          choice: get("choice", i.item).valueCoding.code,
          removed: get("removed", i.item)?.valueCoding.code,
        };
      }),
  };
}
