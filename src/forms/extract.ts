// A small, declarative "$extract": how a submitted response becomes an issue.
//
// The mapping lives on the Questionnaire in one complex extension (form-creates-issue):
//
//   space          valueIdentifier   key of a legacy space with a single tracker
//   field (0..*)   complex           one issue field:
//     target         valueCode         summary | description | type | priority | labels
//     linkId         valueString       the question whose answer fills it, or
//     template       valueString       text with {linkId} placeholders (summary, description), or
//     value          valueString       a fixed value (e.g. type = bug)
//     map (0..*)     complex           from (answer code or text) -> to (issue value), e.g. "build-fails" -> "asap"
//   label (0..*)   valueString       labels every created issue gets
//   appendAnswers  valueBoolean      append every answer to the description as a Markdown table
//
// extractIssue() is pure: it reads the mapping, the form and one response, and returns the
// issue fields. Creating the Task (and linking it to the response) is up to the caller.

import { PRIORITIES, SYS_SPACE_KEY, type Priority, type Space, type TrackerType } from "../model";
import { EXT_FORM, answerText, answersByLinkId, findItem, questions, valueOf, type Answer, type Questionnaire, type QuestionnaireResponse } from "./model";

export type IssueField = "summary" | "description" | "type" | "priority" | "labels";
export const ISSUE_FIELDS: { id: IssueField; name: string }[] = [
  { id: "summary", name: "Summary" }, { id: "description", name: "Description" }, { id: "type", name: "Type" },
  { id: "priority", name: "Priority" }, { id: "labels", name: "Labels" },
];
export interface FieldMap { target: IssueField; linkId?: string; template?: string; value?: string; map?: { from: string; to: string }[] }
export interface IssueMapping { space?: string; fields: FieldMap[]; labels?: string[]; appendAnswers?: boolean }
// The legacy mapping specifies a space, never a tracker. Its transaction
// cannot substitute for an authorized tracker intake on a scoped site.
export function formIssueRoute(scoped: boolean, matches: Pick<Space, "id" | "trackers">[]) {
  if (scoped) return { error: "Forms collect responses only in this workspace. File issues separately in the tracker." };
  if (matches.length !== 1) return { error: "Automatic issue creation needs one matching space." };
  const [space] = matches;
  if (!space.trackers.length) return { error: "This space has no tracker for automatic issue creation." };
  if (space.trackers.length > 1) return { error: "This space has multiple trackers. Forms can’t choose between them." };
  const [trackerId] = space.trackers;
  return { spaceId: space.id, trackerId };
}
/** `type` is the answer as given (a type's code or name); the proxy matches it against the tracker the issue goes in. */
export interface ExtractedIssue { space?: string; summary: string; description: string; type?: string; priority?: Priority; labels: string[] }

const sub = (e: any, url: string) => (e?.extension || []).filter((x: any) => x.url === url);
const one = (e: any, url: string) => sub(e, url)[0];

export function readMapping(q: Questionnaire): IssueMapping | undefined {
  const e = (q.extension || []).find((x: any) => x.url === EXT_FORM.createsIssue);
  if (!e) return undefined;
  return {
    space: one(e, "space")?.valueIdentifier?.value,
    fields: sub(e, "field").map((f: any): FieldMap => ({
      target: one(f, "target")?.valueCode,
      ...(one(f, "linkId") ? { linkId: one(f, "linkId").valueString } : {}),
      ...(one(f, "template") ? { template: one(f, "template").valueString } : {}),
      ...(one(f, "value") ? { value: one(f, "value").valueString } : {}),
      ...(sub(f, "map").length ? { map: sub(f, "map").map((m: any) => ({ from: one(m, "from")?.valueString, to: one(m, "to")?.valueString })) } : {}),
    })).filter((f: FieldMap) => f.target),
    labels: sub(e, "label").map((l: any) => l.valueString),
    appendAnswers: one(e, "appendAnswers")?.valueBoolean === true,
  };
}

export function mappingExtension(m: IssueMapping) {
  const str = (url: string, v?: string) => (v ? [{ url, valueString: v }] : []);
  return {
    url: EXT_FORM.createsIssue,
    extension: [
      ...(m.space ? [{ url: "space", valueIdentifier: { system: SYS_SPACE_KEY, value: m.space } }] : []),
      ...m.fields.map((f) => ({
        url: "field",
        extension: [
          { url: "target", valueCode: f.target },
          ...str("linkId", f.linkId), ...str("template", f.template), ...str("value", f.value),
          ...(f.map || []).filter((x) => x.from && x.to).map((x) => ({ url: "map", extension: [{ url: "from", valueString: x.from }, { url: "to", valueString: x.to }] })),
        ],
      })),
      ...(m.labels || []).map((l) => ({ url: "label", valueString: l })),
      ...(m.appendAnswers ? [{ url: "appendAnswers", valueBoolean: true }] : []),
    ],
  };
}

/** Set or clear (m = undefined) the mapping on a form. */
export function withMapping(q: Questionnaire, m?: IssueMapping): Questionnaire {
  const extension = (q.extension || []).filter((e: any) => e.url !== EXT_FORM.createsIssue);
  if (m) extension.push(mappingExtension(m));
  return { ...q, extension: extension.length ? extension : undefined };
}

const keysOf = (a: Answer) => { const v = valueOf(a); return a.valueCoding ? [v.code, v.display].filter(Boolean) : [String(v)]; };
const norm = (s: string) => s.trim().toLowerCase();
/** An answer through the field's map: matched on the coding's code or display, or on the text. */
function mapped(a: Answer, f: FieldMap): string | undefined {
  for (const k of keysOf(a)) {
    const hit = f.map?.find((m) => norm(m.from) === norm(k));
    if (hit) return hit.to;
  }
  return undefined;
}
/** A type answer: the matching type's code when `types` are known, else the text as given. */
const asType = (v?: string, types?: TrackerType[]) => (!v?.trim() ? undefined : types ? types.find((t) => norm(t.code) === norm(v) || norm(t.name) === norm(v))?.code : v.trim());
/** The type an answer names in a tracker: by code or by name. */
export const typeFromAnswer = (v: string | undefined, types: TrackerType[]) => asType(v, types);
const asPriority = (v?: string) => (v ? PRIORITIES.find((p) => norm(p.id) === norm(v) || norm(p.name) === norm(v))?.id : undefined);
const asLabel = (v: string) => v.trim().toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "");
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");

/** Every answered question as a two-column Markdown table, in form order. */
export function answersTable(q: Questionnaire, qr: QuestionnaireResponse): string {
  const answers = answersByLinkId(qr);
  const rows = questions(q).filter(({ item }) => answers.get(item.linkId)?.length)
    .map(({ item }) => `| ${cell(item.text ?? item.linkId)} | ${cell(answers.get(item.linkId)!.map(answerText).join(", "))} |`);
  return rows.length ? ["| Question | Answer |", "| --- | --- |", ...rows].join("\n") : "";
}

export function extractIssue(q: Questionnaire, qr: QuestionnaireResponse, m = readMapping(q)): ExtractedIssue | undefined {
  if (!m) return undefined;
  const answers = answersByLinkId(qr);
  const texts = (linkId: string) => (answers.get(linkId) || []).map(answerText).filter(Boolean);
  const fill = (template: string) => template.replace(/\{([A-Za-z0-9._\-]+)\}/g, (_, id) => texts(id).join(", "));
  /** The values a field takes from its answer (mapped when a map is given), its template or its fixed value. */
  const valuesFor = (f: FieldMap): string[] => {
    if (f.linkId) {
      const as = answers.get(f.linkId) || [];
      const out = as.map((a) => mapped(a, f) ?? (f.map?.length && f.value ? f.value : answerText(a))).filter(Boolean) as string[];
      return out.length ? out : f.value ? [f.value] : [];
    }
    if (f.template) return [fill(f.template)];
    return f.value ? [f.value] : [];
  };
  const field = (t: IssueField) => m.fields.filter((f) => f.target === t);
  const first = (t: IssueField) => field(t).flatMap(valuesFor)[0];

  const summary = (first("summary") ?? "").replace(/\s+/g, " ").trim().slice(0, 255);
  const parts = field("description").flatMap(valuesFor).filter((s) => s.trim());
  if (m.appendAnswers) {
    const table = answersTable(q, qr);
    if (table) parts.push(`**Answers**\n\n${table}`);
  }
  const labels = [...(m.labels || []), ...field("labels").flatMap(valuesFor)].map(asLabel).filter(Boolean);
  return {
    ...(m.space ? { space: m.space } : {}),
    summary: summary || `Response to ${q.title ?? q.name ?? "form"}`,
    description: parts.join("\n\n"),
    ...(asType(first("type")) ? { type: asType(first("type")) } : {}),
    ...(asPriority(first("priority")) ? { priority: asPriority(first("priority")) } : {}),
    labels: [...new Set(labels)],
  };
}

/** Problems with a mapping against its form: unknown questions, bad fixed values. */
export function checkMapping(q: Questionnaire, m: IssueMapping, types?: TrackerType[]): string[] {
  const out: string[] = [];
  for (const f of m.fields) {
    const name = ISSUE_FIELDS.find((x) => x.id === f.target)?.name ?? f.target;
    if (f.linkId && !findItem(q, f.linkId)) out.push(`${name} uses question “${f.linkId}”, which is not in the form`);
    for (const id of f.template?.match(/\{([^}]+)\}/g) ?? []) if (!findItem(q, id.slice(1, -1))) out.push(`${name} template uses “${id}”, which is not a question in the form`);
    const check = f.target === "type" ? (types ? (v: string) => asType(v, types) : undefined) : f.target === "priority" ? asPriority : undefined;
    for (const v of [f.value, ...(f.map || []).map((x) => x.to)]) if (check && v && !check(v)) out.push(`${name} value “${v}” is not a known ${f.target}`);
  }
  if (!m.fields.some((f) => f.target === "summary")) out.push("No question fills the issue summary");
  return out;
}
