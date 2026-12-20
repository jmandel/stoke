// Forms on plain FHIR R4: a form is a Questionnaire, a filled-in form a QuestionnaireResponse.
//
//   Form            -> Questionnaire (url + version; status draft | active | retired)
//   Space of a form -> Questionnaire.useContext.valueReference = Group/<space id>
//   Owner           -> extension form-owner (Reference(Practitioner)); publisher = their name
//   Public fill     -> extension form-public (boolean): anonymous responses are accepted
//   Help text       -> a `display` child item of the question (core R4, no itemControl)
//   Response        -> QuestionnaireResponse (questionnaire = url|version, author)
//   Request it answers -> extension form-request (Reference(Task)) on the response. R4 limits
//                      QuestionnaireResponse.basedOn to CarePlan | ServiceRequest, and HAPI enforces it.
//   Issue it became -> extension response-issue (Reference(Task)) on the response, set by the proxy
//
// Every version of a form is its own Questionnaire resource with the same url, so the
// canonical url|version in a response always resolves to the exact form that was filled.

import { NS } from "../model";
import {sessionQuestionnaire, slotErrors} from "../connectathon/schedule";
import { ExprError, evaluateIn, itemExpression, itemScope, optionsFrom, rootScope, spend, toAnswerValues, truthy, type LaunchContext, type Meter, type VarScope } from "./sdc";

// Conditional creates for page responses use their own identifier namespace.
// The Composition subject identifies the owner. Only the server resolves its audience.
export const pageSubmissionSystem = NS + "/identifier/page-form-submission";
export const isPageSubmission = (qr: any) => qr?.resourceType === "QuestionnaireResponse" && qr.identifier?.system === pageSubmissionSystem;

export const EXT_FORM = {
  owner: `${NS}/StructureDefinition/form-owner`,
  public: `${NS}/StructureDefinition/form-public`,
  createsIssue: `${NS}/StructureDefinition/form-creates-issue`,
  /** On a QuestionnaireResponse: the issue (Task) its submission created. Written only by the proxy. */
  responseIssue: `${NS}/StructureDefinition/response-issue`,
  /** On a QuestionnaireResponse: the form request (fill-form Task) it answers. */
  request: `${NS}/StructureDefinition/form-request`,
  /** On a Questionnaire: the workflow (Basic) whose transition it is the form of. */
  workflow: `${NS}/StructureDefinition/form-workflow`,
};
/** UsageContext.code for "this form belongs to this space". */
export const USAGE_CONTEXT_TYPE = "http://terminology.hl7.org/CodeSystem/usage-context-type";
export const SPACE_CONTEXT_CODE = "workflow";

export type ItemType = "group" | "display" | "boolean" | "decimal" | "integer" | "date" | "dateTime" | "time" | "string" | "text" | "url" | "choice" | "open-choice" | "reference";
export const ITEM_TYPES: { id: ItemType; name: string; hint: string }[] = [
  { id: "string", name: "Short text", hint: "One line" },
  { id: "text", name: "Long text", hint: "Several lines" },
  { id: "choice", name: "Choice", hint: "Pick from a list" },
  { id: "open-choice", name: "Choice or other", hint: "Pick from a list, or type another answer" },
  { id: "boolean", name: "Yes / no", hint: "" },
  { id: "integer", name: "Whole number", hint: "" },
  { id: "decimal", name: "Decimal number", hint: "" },
  { id: "date", name: "Date", hint: "" },
  { id: "time", name: "Time", hint: "Local time of day" },
  { id: "dateTime", name: "Date and time", hint: "" },
  { id: "url", name: "Web address", hint: "" },
  { id: "display", name: "Text block", hint: "Instructions, not a question" },
  { id: "group", name: "Section", hint: "Groups questions under a heading" },
];
export const typeName = (t: string) => ITEM_TYPES.find((x) => x.id === t)?.name ?? t;

export type Operator = "exists" | "=" | "!=" | ">" | "<" | ">=" | "<=";
export interface Coding { system?: string; code?: string; display?: string }
export interface AnswerOption { valueReference?: { reference: string; display?: string }; valueCoding?: Coding; valueString?: string; valueInteger?: number; valueDate?: string; valueTime?: string; initialSelected?: boolean }
export interface EnableWhen {
  question: string; operator: Operator;
  answerBoolean?: boolean; answerDecimal?: number; answerInteger?: number; answerDate?: string; answerDateTime?: string;
  answerTime?: string; answerString?: string; answerCoding?: Coding;
}
export interface QItem {
  linkId: string; text?: string; type: ItemType; required?: boolean; repeats?: boolean; readOnly?: boolean; maxLength?: number;
  answerOption?: AnswerOption[]; answerValueSet?: string; enableWhen?: EnableWhen[]; enableBehavior?: "all" | "any"; item?: QItem[];
  extension?: any[]; [k: string]: any;
}
export interface Questionnaire {
  resourceType: "Questionnaire"; id?: string; meta?: any; url?: string; version?: string; name?: string; title?: string;
  status: "draft" | "active" | "retired" | "unknown"; date?: string; publisher?: string; description?: string;
  useContext?: any[]; extension?: any[]; item?: QItem[]; [k: string]: any;
}
/** One answer value: exactly one value[x] key, e.g. { valueString: "x" } or { valueCoding: {...} }. */
export type Answer = { [valueX: string]: any };
export interface QRItem { linkId: string; text?: string; answer?: (Answer & { item?: QRItem[] })[]; item?: QRItem[] }
export interface QuestionnaireResponse {
  resourceType: "QuestionnaireResponse"; id?: string; meta?: any; questionnaire?: string;
  status: "in-progress" | "completed" | "amended" | "entered-in-error" | "stopped"; authored?: string;
  author?: { reference?: string; display?: string }; basedOn?: { reference: string }[]; item?: QRItem[]; [k: string]: any;
}

// ---------- form-level helpers ----------
export const canonicalOf = (q: Questionnaire) => (q.version ? `${q.url}|${q.version}` : q.url ?? "");
export const formTitle = (q?: Questionnaire) => q?.title || q?.name || q?.id || "Untitled form";
const ext = (r: any, url: string) => (r?.extension || []).find((e: any) => e.url === url);
/** Space (Group id, e.g. "cat44-pct") the form belongs to. */
export const spaceOf = (q: Questionnaire) =>
  q.useContext?.find((u: any) => u.valueReference?.reference?.startsWith("Group/"))?.valueReference.reference.slice(6) as string | undefined;
export function withSpace(q: Questionnaire, spaceId?: string): Questionnaire {
  const others = (q.useContext || []).filter((u: any) => !u.valueReference?.reference?.startsWith("Group/"));
  const useContext = [...others, ...(spaceId ? [{ code: { system: USAGE_CONTEXT_TYPE, code: SPACE_CONTEXT_CODE }, valueReference: { reference: `Group/${spaceId}` } }] : [])];
  return { ...q, useContext: useContext.length ? useContext : undefined };
}
export const ownerOf = (q: Questionnaire) => ext(q, EXT_FORM.owner)?.valueReference?.reference?.replace("Practitioner/", "") as string | undefined;
export const isPublic = (q: Questionnaire) => ext(q, EXT_FORM.public)?.valueBoolean === true;
export function setExtension(r: any, url: string, value?: Record<string, any>) {
  const extension = (r.extension || []).filter((e: any) => e.url !== url);
  if (value) extension.push({ url, ...value });
  return { ...r, extension: extension.length ? extension : undefined };
}
/** Code system for a form's own answer options (codes stay stable across versions, so $validate can check them). */
export const optionSystem = (q: Questionnaire) => `${q.url}/answers`;
export const versionNumber = (q: Questionnaire) => parseInt(q.version ?? "1", 10) || 1;

/** FHIR `name` must look like a computer name: [A-Z][A-Za-z0-9_]*. */
export function computerName(title: string) {
  const s = title.replace(/[^A-Za-z0-9 ]/g, " ").split(/\s+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join("");
  return /^[A-Z]/.test(s) ? s.slice(0, 120) : `Form${s}`.slice(0, 120);
}
export const slug = (s: string, max = 40) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");

// ---------- items ----------
export const isQuestion = (i: QItem) => i.type !== "group" && i.type !== "display";
/** A display child of a question is its help text (core R4: no itemControl needed). */
export const helpOf = (i: QItem) => (isQuestion(i) ? i.item?.find((c) => c.type === "display")?.text : undefined);
export function withHelp(i: QItem, help: string): QItem {
  const rest = (i.item || []).filter((c) => c.type !== "display");
  const old = i.item?.find((c) => c.type === "display");
  const item = help.trim() ? [{ linkId: old?.linkId ?? `${i.linkId}-help`, type: "display" as const, text: help }, ...rest] : rest;
  return { ...i, item: item.length ? item : undefined };
}
/** Items to show as their own fields: for questions, the children except the help text. */
export const childItems = (i: QItem) => (isQuestion(i) ? (i.item || []).filter((c) => c.type !== "display") : i.item || []);

export function walkItems(items: QItem[] | undefined, fn: (i: QItem, parents: QItem[]) => void, parents: QItem[] = []) {
  for (const i of items || []) { fn(i, parents); walkItems(i.item, fn, [...parents, i]); }
}
export function findItem(q: Questionnaire, linkId: string): { item: QItem; parents: QItem[] } | undefined {
  let out: { item: QItem; parents: QItem[] } | undefined;
  walkItems(q.item, (item, parents) => { if (!out && item.linkId === linkId) out = { item, parents }; });
  return out;
}
/** Every question (not groups, display items or help text), in form order, with the sections it sits in. */
export function questions(q: Questionnaire): { item: QItem; sections: string[] }[] {
  const out: { item: QItem; sections: string[] }[] = [];
  walkItems(q.item, (item, parents) => {
    if (isQuestion(item)) out.push({ item, sections: parents.filter((p) => p.type === "group").map((p) => p.text ?? p.linkId) });
  });
  return out;
}
export function allLinkIds(q: Questionnaire) { const s = new Set<string>(); walkItems(q.item, (i) => s.add(i.linkId)); return s; }

// ---------- answers ----------
export const VALUE_KEY: Record<string, string> = {
  boolean: "valueBoolean", decimal: "valueDecimal", integer: "valueInteger", date: "valueDate", dateTime: "valueDateTime", time: "valueTime",
  string: "valueString", text: "valueString", url: "valueUri", choice: "valueCoding", "open-choice": "valueCoding", reference: "valueReference",
};
export const valueKeyOf = (a: Answer | AnswerOption) => Object.keys(a).find((k) => k.startsWith("value"));
export const valueOf = (a: Answer | AnswerOption) => { const k = valueKeyOf(a); return k ? (a as any)[k] : undefined; };
/** The answer value an option produces, e.g. { valueCoding: {...} }. */
export const optionAnswer = (o: AnswerOption): Answer => { const k = valueKeyOf(o)!; return { [k]: (o as any)[k] }; };
export function optionLabel(o: AnswerOption) {
  if (o.valueReference) return o.valueReference.display ?? o.valueReference.reference;
  const v = valueOf(o);
  return o.valueCoding ? v.display ?? v.code ?? "" : String(v ?? "");
}
export function answerText(a: Answer | undefined): string {
  if (!a) return "";
  const k = valueKeyOf(a), v = k ? a[k] : undefined;
  if (v == null) return "";
  if (k === "valueBoolean") return v ? "Yes" : "No";
  if (k === "valueCoding") return v.display ?? v.code ?? "";
  if (k === "valueQuantity") return `${v.value ?? ""} ${v.unit ?? v.code ?? ""}`.trim();
  if (k === "valueReference") return v.display ?? v.reference ?? "";
  if (k === "valueAttachment") return v.title ?? v.url ?? "attachment";
  return String(v);
}
export function sameAnswer(a: Answer, b: Answer) {
  const ka = valueKeyOf(a), kb = valueKeyOf(b);
  if (ka === "valueCoding" && kb === "valueCoding") {
    const x = a.valueCoding, y = b.valueCoding;
    return x.code === y.code && (!x.system || !y.system || x.system === y.system);
  }
  if (ka === "valueReference" && kb === ka && a.valueReference.reference)
    return a.valueReference.reference === b.valueReference.reference;
  return ka === kb && valueOf(a) === valueOf(b);
}

// ---------- fill state ----------
// Answers are held in a flat map keyed by an instance path: "linkId" at the top level,
// "section#0/linkId" inside the first instance of a section, "section#1/linkId" in the
// second instance of a repeating section. `groups` holds how many instances each
// repeating section has (absent = 1).
export interface FillState {
  answers: Record<string, Answer[]>; groups: Record<string, number>;
  /** Why the calculated answers are out of date. While set, validateState refuses the form. */
  calculationError?: { linkId: string; message: string };
}
export const emptyState = (): FillState => ({ answers: {}, groups: {} });
export const keyOf = (prefix: string, linkId: string) => (prefix ? `${prefix}/${linkId}` : linkId);
export const instancePrefix = (key: string, n: number) => `${key}#${n}`;
export const instanceCount = (s: FillState, key: string) => s.groups[key] ?? 1;
export const linkIdOf = (key: string) => key.slice(key.lastIndexOf("/") + 1);

/**
 * An instance path after the answers or sections on it moved. `indexOf` gives the new index of each one
 * (undefined: it is gone, and the entry with it), by its key before the move and its key after.
 */
function movePath(path: string, indexOf: (key: string, index: number, movedKey: string) => number | undefined): string | undefined {
  let moved = "", end = 0;
  for (const match of path.matchAll(/#(\d+)(?=\/)/g)) {
    moved += path.slice(end, match.index);
    const index = indexOf(path.slice(0, match.index), +match[1], moved);
    if (index === undefined) return undefined;
    moved = instancePrefix(moved, index);
    end = match.index + match[0].length;
  }
  return moved + path.slice(end);
}

export function moveEntries<T>(entries: Record<string, T>, locate: (path: string) => string | undefined): Record<string, T> {
  const moved: Record<string, T> = {};
  for (const [path, value] of Object.entries(entries)) {
    const to = locate(path);
    if (to !== undefined) moved[to] = value;
  }
  return moved;
}

/** Entries without those under one answer or section. Those under the later ones move up. */
export const withoutOccurrence = <T>(entries: Record<string, T>, key: string, index: number) =>
  moveEntries(entries, (path) => movePath(path, (at, i) => {
    if (at !== key || i < index) return i;
    return i > index ? i - 1 : undefined;
  }));

export function removeAnswer(state: FillState, key: string, index: number): FillState {
  const answers = withoutOccurrence(state.answers, key, index);
  answers[key] = answers[key].filter((_, i) => i !== index);
  return { answers, groups: withoutOccurrence(state.groups, key, index) };
}

/** Initial answers (answerOption.initialSelected, item.initial[x]) for a new response. */
export function initialState(q: Questionnaire): FillState {
  const s = emptyState();
  const visit = (items: QItem[] | undefined, prefix: string) => {
    for (const i of items || []) {
      const key = keyOf(prefix, i.linkId);
      if (i.type === "group") { visit(i.item, instancePrefix(key, 0)); continue; }
      const sel = (i.answerOption || []).filter((o) => o.initialSelected).map(optionAnswer);
      const init = (i.initial || []).map((v: any) => { const k = valueKeyOf(v)!; return { [k]: v[k] }; });
      if (sel.length || init.length) s.answers[key] = [...sel, ...init];
      visit(childItems(i), instancePrefix(key, 0));
    }
  };
  visit(q.item, "");
  return s;
}

/** Read a saved response back into a fill state. */
export function stateFromResponse(q: Questionnaire, qr: QuestionnaireResponse): FillState {
  const s = emptyState();
  const visit = (defs: QItem[] | undefined, items: QRItem[] | undefined, prefix: string) => {
    for (const d of defs || []) {
      const key = keyOf(prefix, d.linkId);
      const matches = (items || []).filter((x) => x.linkId === d.linkId);
      if (d.type === "group") {
        if (matches.length > 1) s.groups[key] = matches.length;
        matches.forEach((m, n) => visit(d.item, m.item, instancePrefix(key, n)));
        continue;
      }
      const answers = matches.flatMap((m) => m.answer || []);
      if (answers.length) s.answers[key] = answers.map(({ item: _i, ...a }) => a);
      answers.forEach((a, n) => visit(childItems(d), a.item, instancePrefix(key, n)));
      // Preserve legacy direct children so an unanswered parent is reported on save.
      for (const m of matches) if (m.item) visit(childItems(d), m.item, instancePrefix(key, 0));
    }
  };
  visit(q.item, qr.item, "");
  return s;
}

/** Where a question's answers live, as seen from an item at `prefix` (shares the instance numbers of common sections). */
function questionKey(found: Found | undefined, linkId: string, prefix: string): string | undefined {
  if (!found) return undefined;
  const have = new Map(prefix.split("/").filter(Boolean).map((seg) => { const [id, n] = seg.split("#"); return [id, n ?? "0"] as const; }));
  const parts = found.parents.map((p) => `${p.linkId}#${have.get(p.linkId) ?? "0"}`);
  return [...parts, linkId].join("/");
}
function parentPrefix(key: string) { const i = key.lastIndexOf("/"); return i < 0 ? "" : key.slice(0, i); }

function compare(a: Answer, ew: EnableWhen): boolean {
  const k = Object.keys(ew).find((x) => x.startsWith("answer"))!;
  const want = (ew as any)[k];
  const have = valueOf(a);
  if (k === "answerCoding") {
    const eq = a.valueCoding != null && sameAnswer(a, { valueCoding: want });
    return ew.operator === "=" ? eq : ew.operator === "!=" ? !eq : false;
  }
  if (have == null) return false;
  switch (ew.operator) {
    case "=": return have === want;
    case "!=": return have !== want;
    case ">": return have > want;
    case "<": return have < want;
    case ">=": return have >= want;
    case "<=": return have <= want;
    default: return false;
  }
}

/**
 * What SDC expressions see while a form is filled: the launch context (%issue, %user, %space) and the
 * response as answered so far (every answer, shown or not), computed once per state by fillEnv.
 */
export interface FillEnv { ctx: LaunchContext; qr: QuestionnaireResponse }
export const fillEnv = (q: Questionnaire, s: FillState, ctx: LaunchContext = {}): FillEnv => ({ ctx, qr: { resourceType: "QuestionnaireResponse", questionnaire: canonicalOf(q), status: "in-progress", item: rawItems(q, s) } });
type Found = { item: QItem; parents: QItem[] };
/** What has been worked out for one env. An env describes one state, so none of this changes. */
interface Evaluation {
  q: Questionnaire;
  meter: Meter;
  items: Map<string, Found>;
  root?: VarScope;
  /** Results that are the same for every instance of an item. */
  shared: Map<string, any[]>;
  /** Settled enableWhen answers for `state`, and how often a cycle cut one short. */
  state?: FillState;
  enabled: Map<string, boolean>;
  cycles: number;
}
const evaluations = new WeakMap<FillEnv, Evaluation>();
function indexItems(q: Questionnaire) {
  const items = new Map<string, Found>();
  walkItems(q.item, (item, parents) => { if (!items.has(item.linkId)) items.set(item.linkId, { item, parents }); });
  return items;
}
function countNodes(items: QRItem[] | undefined): number {
  let n = 0;
  for (const i of items || []) {
    n += 1 + countNodes(i.item);
    for (const a of i.answer || []) n += 1 + countNodes(a.item);
  }
  return n;
}
function evaluationOf(q: Questionnaire, env: FillEnv): Evaluation {
  let found = evaluations.get(env);
  if (found?.q !== q) {
    found = { q, meter: { nodes: 1 + countNodes(env.qr.item), spent: 0 }, items: indexItems(q), shared: new Map(), enabled: new Map(), cycles: 0 };
    evaluations.set(env, found);
  }
  return found!;
}
const lookup = (q: Questionnaire, linkId: string, env?: FillEnv) => (env ? evaluationOf(q, env).items.get(linkId) : findItem(q, linkId));

function rootOf(q: Questionnaire, env: FillEnv) {
  const e = evaluationOf(q, env);
  return (e.root ??= rootScope(q, env.qr, env.ctx, e.meter));
}
const sharedKey = (item: QItem, expr: string, row?: QRItem) => `${row ? "row" : "all"}\n${item.linkId}\n${expr}`;
/** Evaluate an item's expression, once per env unless the result depends on the row it is in. */
function evaluateAt(q: Questionnaire, item: QItem, env: FillEnv, expr: string, row?: QRItem): any[] {
  const e = evaluationOf(q, env);
  // The row matters to the key: without one, the whole response is the focus.
  const id = sharedKey(item, expr, row);
  const known = e.shared.get(id);
  if (known) return known;
  const root = rootOf(q, env);
  // A row is the local focus. Keep %resource bound to the full response and supply
  // the R4 root type so FHIRPath can resolve item.answer.value[x] on the row.
  const focus = row ? { resourceType: "QuestionnaireResponse" as const, ...row } : env.qr;
  const scope = itemScope(root, [...(e.items.get(item.linkId)?.parents ?? []), item], focus, e.meter, Boolean(row));
  const { values, local } = evaluateIn(expr, focus, scope, e.meter, Boolean(row));
  if (!local) e.shared.set(id, values);
  return values;
}

/** R4 enableWhen / enableBehavior, and SDC enableWhenExpression. Answers to a question that is itself hidden count as no answer. */
function settleEnabled(q: Questionnaire, item: QItem, key: string, s: FillState, seen = new Set<string>(), env?: FillEnv): boolean {
  const expr = itemExpression(item, "enableWhenExpression");
  if (expr) {
    const e = env ?? fillEnv(q, s);
    if (!truthy(evaluateAt(q, item, e, expr))) return false;
  }
  if (!item.enableWhen?.length) return true;
  // Conditions can fan out through earlier conditions, so settle each question once.
  const work = env && evaluationOf(q, env);
  if (work) {
    if (work.state !== s) { work.state = s; work.enabled.clear(); }
    const known = work.enabled.get(key);
    if (known !== undefined) return known;
  }
  if (seen.has(key)) {
    if (work) work.cycles++;
    return true;
  }
  if (work) spend(work.meter, item.enableWhen.length);
  const cycles = work?.cycles;
  seen.add(key);
  const prefix = parentPrefix(key);
  const results = item.enableWhen.map((ew) => {
    const found = lookup(q, ew.question, env);
    const qk = questionKey(found, ew.question, prefix);
    const target = found?.item;
    const answers = qk && target && enabledPath(q, qk, s, seen, env) ? (s.answers[qk] || []).filter((a) => valueOf(a) !== "" && valueOf(a) != null) : [];
    if (ew.operator === "exists") return ew.answerBoolean ? answers.length > 0 : answers.length === 0;
    // "!=" with no answer at all counts as "not equal" (SDC's reading of R4).
    if (!answers.length) return ew.operator === "!=";
    return ew.operator === "!=" ? answers.every((a) => compare(a, ew)) : answers.some((a) => compare(a, ew));
  });
  seen.delete(key);
  const enabled = item.enableBehavior === "any" ? results.some(Boolean) : results.every(Boolean);
  // An answer inside a cycle depends on where the walk started.
  if (work && work.cycles === cycles) work.enabled.set(key, enabled);
  return enabled;
}
/**
 * Whether to show an item. A condition that fails or costs too much hides it: rendering must not
 * throw, and validateState reports the failure and refuses the form.
 */
export function isEnabled(...args: Parameters<typeof settleEnabled>): boolean {
  return orElse(false, () => settleEnabled(...args));
}
function orElse<T>(fallback: T, run: () => T): T {
  try { return run(); }
  catch (e) { if (e instanceof ExprError) return fallback; throw e; }
}
/** An item is shown only if it and every section around it are enabled. Throws when a condition fails. */
export function enabledPath(q: Questionnaire, key: string, s: FillState, seen = new Set<string>(), env?: FillEnv): boolean {
  const segs = key.split("/");
  for (let n = 1; n <= segs.length; n++) {
    const k = segs.slice(0, n).join("/");
    const linkId = segs[n - 1].split("#")[0];
    const item = lookup(q, linkId, env)?.item;
    if (item && !settleEnabled(q, item, k.replace(/#\d+$/, ""), s, seen, env)) return false;
  }
  return true;
}

const filled = (a: Answer) => { const v = valueOf(a); return v != null && (typeof v === "string" ? v.trim() !== "" : true) && !(typeof v === "number" && Number.isNaN(v)); };

/** Turn the fill state into QuestionnaireResponse items. Hidden questions and empty answers are left out. */
export const buildItems = (q: Questionnaire, s: FillState, env?: FillEnv, all = false): QRItem[] => projectItems(q, s, env, all);

interface Instance { item: QItem; key: string; row?: QRItem }

// Record row objects before empty groups are omitted, preserving their original indices.
function projectItems(q: Questionnaire, s: FillState, env?: FillEnv, all = false, instances?: Instance[]): QRItem[] {
  // A removed repeated answer may leave descendants beyond the current array.
  const nestedIndices = new Map<string, Set<number>>();
  if (!all && !instances) for (const path of Object.keys(s.answers)) {
    for (const match of path.matchAll(/#(\d+)\//g)) {
      const parent = path.slice(0, match.index);
      if (!nestedIndices.has(parent)) nestedIndices.set(parent, new Set());
      nestedIndices.get(parent)!.add(Number(match[1]));
    }
  }
  const e = all ? undefined : env ?? (needsEnv(q) ? fillEnv(q, s) : undefined);
  const visit = (defs: QItem[] | undefined, prefix: string, row?: QRItem): QRItem[] => {
    const out: QRItem[] = [];
    for (const d of defs || []) {
      if (d.type === "display") continue;
      const key = keyOf(prefix, d.linkId);
      if (!all && !settleEnabled(q, d, key, s, new Set(), e)) continue;
      if (d.type === "group") {
        const n = d.repeats ? instanceCount(s, key) : 1;
        for (let k = 0; k < n; k++) {
          const group: QRItem = { linkId: d.linkId, ...(d.text ? { text: d.text } : {}) };
          group.item = visit(d.item, instancePrefix(key, k), d.repeats ? group : row);
          if (group.item.length) out.push(group);
        }
        continue;
      }
      instances?.push({ item: d, key, row });
      const values = s.answers[key] || [];
      const answer: Answer[] = [];
      const indices = new Set(values.keys());
      for (const n of nestedIndices.get(key) ?? []) indices.add(n);
      for (const n of indices) {
        const a = values[n];
        if (instances && (!a || !filled(a))) continue;
        const nested = visit(childItems(d), instancePrefix(key, n), row);
        if (a && filled(a)) answer.push(nested.length ? { ...a, item: nested } : a);
        else if (nested.length && !all && !instances) throw Error(`Answer “${d.text || key}” before its child questions`);
      }
      if (answer.length) out.push({ linkId: d.linkId, ...(d.text ? { text: d.text } : {}), answer });
    }
    return out;
  };
  return visit(q.item, "");
}

/** Every answer, shown or not: what %resource holds while expressions decide what is shown. */
export const rawItems = (q: Questionnaire, s: FillState) => buildItems(q, s, undefined, true);
const someItem = (q: Questionnaire, test: (i: QItem) => boolean) => { let any = false; walkItems(q.item, (i) => { if (test(i)) any = true; }); return any; };
const needsEnv = (q: Questionnaire) => someItem(q, (i) => Boolean(itemExpression(i, "enableWhenExpression")));
const hasAnswerExpr = (q: Questionnaire) => someItem(q, (i) => Boolean(itemExpression(i, "answerExpression")));

/** A question's choices: its answerOptions, or what its answerExpression gives. None if that fails. */
export const optionsOf = (q: Questionnaire, item: QItem, env?: FillEnv): AnswerOption[] => orElse([], () => settleOptions(q, item, env));
function settleOptions(q: Questionnaire, item: QItem, env?: FillEnv): AnswerOption[] {
  const expr = itemExpression(item, "answerExpression");
  if (!expr) return item.answerOption || [];
  const e = env ?? { ctx: {}, qr: { resourceType: "QuestionnaireResponse", status: "in-progress" } as QuestionnaireResponse };
  return optionsFrom(evaluateAt(q, item, e, expr));
}

const isShared = (q: Questionnaire, env: FillEnv, { item, row }: Instance, expr: string) =>
  evaluationOf(q, env).shared.has(sharedKey(item, expr, row));
const expressionAnswers = (q: Questionnaire, env: FillEnv, { item, row }: Instance, expr: string) =>
  toAnswerValues(item.type, evaluateAt(q, item, env, expr, row));

/**
 * Bring every calculatedExpression up to date. Calculations that fail, do not settle or cost too much
 * leave the answers as given, never partly calculated, with `calculationError` set. Opening or editing
 * a form must not throw, and the form cannot be submitted until the calculations work again.
 */
export function applyCalculated(q: Questionnaire, s: FillState, ctx: LaunchContext = {}): FillState {
  const { calculationError: earlier, ...base } = s;
  try { return calculate(q, earlier ? base : s, ctx); }
  catch (e) {
    if (!(e instanceof ExprError)) throw e;
    let linkId = "";
    walkItems(q.item, (i) => {
      const expr = itemExpression(i, "calculatedExpression");
      if (!linkId && expr && e.expression && expr.startsWith(e.expression)) linkId = i.linkId;
    });
    return { ...base, calculationError: { linkId, message: e.message } };
  }
}

/** Calculate for a form being filled in. If that fails, keep the answers as they were and say why. */
export function tryCalculation(previous: FillState, calculate: () => FillState) {
  try {
    const next = calculate();
    if (next.calculationError) return { state: previous, calculationError: next.calculationError.message };
    return { state: next, calculationError: "" };
  } catch (error) {
    if (!(error instanceof ExprError)) throw error;
    return { state: previous, calculationError: error.message };
  }
}

/** applyCalculated for callers that refuse a response outright: throws an ExprError. */
export const calculate = (q: Questionnaire, s: FillState, ctx: LaunchContext = {}): FillState => calculateFrom(q, s, ctx).state;

/** Repeating calculated questions with questions under them. Their answers can move, and those below move along. */
export function calculatedParents(q: Questionnaire): Set<string> {
  const parents = new Set<string>();
  walkItems(q.item, (i) => {
    if (i.repeats && isQuestion(i) && childItems(i).length && itemExpression(i, "calculatedExpression")) parents.add(i.linkId);
  });
  return parents;
}

/**
 * Calculate, and keep the answers under a calculated repeating question with the answer they were given
 * for. Children are indexed by their parent's position, so when the calculated answers are reordered,
 * added to or removed, their children move along, and those of an answer that is gone are dropped.
 *
 * `occurrences` holds the answers as they were when the children were filled in: by default `s`
 * itself, or for a submitted response everything that was sent, including calculated values that must
 * not be in `s`. It is returned with the same moves applied, so its keys say where each answer went.
 */
export function calculateFrom(
  q: Questionnaire, s: FillState, ctx: LaunchContext = {}, occurrences: Record<string, Answer[]> = s.answers,
): { state: FillState; occurrences: Record<string, Answer[]> } {
  const parents = calculatedParents(q);
  const budget = { spent: 0 };
  let next = settleCalculations(q, s, ctx, budget);
  for (let pass = 0; parents.size; pass++) {
    const moves = new Map<string, Map<number, number>>();
    for (const [key, old] of Object.entries(occurrences)) {
      if (!parents.has(linkIdOf(key))) continue;
      const now = next.answers[key] ?? [];
      if (JSON.stringify(old) === JSON.stringify(now)) continue;
      spend({ nodes: 1, spent: budget.spent += old.length + now.length }, 0);
      moves.set(key, answerMoves(old, now));
    }
    if (!moves.size) break;
    if (pass > parents.size) throw new ExprError("Calculated repeating answers did not converge", "");
    /** Where an entry goes: no path if the answer it belongs to is gone. Moves the outermost changed parent. */
    const target = (path: string) => {
      let moved = false;
      const to = movePath(path, (key, index) => {
        const indices = moved ? undefined : moves.get(key);
        if (!indices) return index;
        moved = true;
        return indices.get(index);
      });
      return { path: to, moved };
    };
    // Children calculated so far may have been worked out beside the wrong parent: move them as they
    // were given, and calculate again.
    const remap = <T>(given: Record<string, T>, settled: Record<string, T>) => {
      const out: Record<string, T> = {};
      for (const [source, wanted] of [[settled, false], [given, true]] as const) {
        for (const path of Object.keys(source)) {
          const to = target(path);
          if (to.moved === wanted && to.path !== undefined) out[to.path] = source[path];
        }
      }
      return out;
    };
    const before: FillState = { answers: remap(s.answers, next.answers), groups: remap(s.groups, next.groups) };
    occurrences = remap(occurrences, occurrences);
    for (const key of moves.keys()) if (!target(key).moved) occurrences[key] = next.answers[key] ?? [];
    s = before;
    next = settleCalculations(q, s, ctx, budget);
  }
  return { state: next, occurrences };
}

/**
 * Where each answer of one list is in another: its first unused equal, as sameAnswer compares them. A
 * Coding without a system equals one with any, so each Coding is listed by its code alone and by its
 * code and system. Every list is read once, so the work grows with the number of answers.
 */
export function answerMoves(was: Answer[], now: Answer[]): Map<number, number> {
  const key = (a: Answer, system?: string) => {
    const kind = valueKeyOf(a), value = valueOf(a);
    if (kind === "valueCoding") return JSON.stringify([kind, value.code, system]);
    return JSON.stringify([kind, kind === "valueReference" ? value.reference ?? value : value]);
  };
  const systemOf = (a: Answer): string => a.valueCoding?.system || "";
  // Positions in `was`, last first, so that the first is popped first.
  const places = new Map<string, number[]>();
  const list = (k: string, i: number) => { const at = places.get(k); if (at) at.push(i); else places.set(k, [i]); };
  for (let i = was.length - 1; i >= 0; i--) {
    list(key(was[i]), i);
    if (was[i].valueCoding) list(key(was[i], systemOf(was[i])), i);
  }
  const moves = new Map<number, number>();
  const first = (k: string) => {
    const at = places.get(k);
    while (at?.length && moves.has(at.at(-1)!)) at.pop();
    return at?.at(-1) ?? Infinity;
  };
  now.forEach((answer, index) => {
    const system = systemOf(answer);
    const prior = system ? Math.min(first(key(answer, system)), first(key(answer, ""))) : first(key(answer));
    if (prior < Infinity) moves.set(prior, index);
  });
  return moves;
}

/**
 * Paths of entries under calculated parents, as the parents' answers stand in `now` instead of `was`.
 * Undefined if the answer an entry belongs to is gone.
 */
export function followParents(parents: Set<string>, was: Record<string, Answer[]>, now: Record<string, Answer[]>) {
  const moves = new Map<string, Map<number, number>>();
  return (path: string) => movePath(path, (key, index, to) => {
    if (!parents.has(linkIdOf(key))) return index;
    if (!moves.has(key)) moves.set(key, answerMoves(was[key] ?? [], now[to] ?? []));
    return moves.get(key)!.get(index);
  });
}

/** One run of every calculatedExpression until nothing changes. `budget` is shared by the runs of one form. */
function settleCalculations(q: Questionnaire, s: FillState, ctx: LaunchContext, budget: { spent: number }): FillState {
  const calculated = new Map<QItem, string>();
  walkItems(q.item, i => { const expr = itemExpression(i, "calculatedExpression"); if (expr) calculated.set(i, expr); });
  if (!calculated.size) return s;
  const out: FillState = { answers: { ...s.answers }, groups: s.groups };
  const stuck = () => new ExprError("Calculated expressions did not converge (possible cycle)", [...calculated.values()][0]);
  // Compare with the state at the last power-of-two round, so that an oscillation
  // of any period stops soon after it starts repeating, not after `size` rounds.
  let checkpoint: string | undefined, next = 1;
  for (let round = 0; round <= calculated.size; round++) {
    const raw = fillEnv(q, out, ctx);
    const rawMeter = evaluationOf(q, raw).meter;
    rawMeter.spent = budget.spent;
    spend(rawMeter, rawMeter.nodes);
    const instances: Instance[] = [];
    const item = projectItems(q, out, raw, false, instances);
    const env = { ctx, qr: { ...raw.qr, item } };
    const meter = evaluationOf(q, env).meter;
    meter.spent = rawMeter.spent;

    rootOf(q, env); // charge the form's own variables once, not to the first row
    const rows = new Map<QItem, number>();
    for (const { item: i } of instances) if (calculated.has(i)) rows.set(i, (rows.get(i) ?? 0) + 1);

    let changed = false;
    for (const x of instances) {
      const expr = calculated.get(x.item);
      if (!expr) continue;
      const before = meter.spent;
      const vals = expressionAnswers(q, env, x, expr);
      const left = rows.get(x.item);
      if (left) {
        // On the first row of an item, refuse at once if the remaining rows
        // cannot fit, rather than after doing most of the work.
        const at = meter.spent;
        if (left > 1 && !isShared(q, env, x, expr)) {
          spend(meter, (at - before) * (left - 1), expr);
          meter.spent = at;
        }
        rows.delete(x.item);
      }
      const value = x.item.repeats ? vals : vals.slice(0, 1);
      if (JSON.stringify(value) === JSON.stringify(out.answers[x.key] ?? [])) continue;
      changed = true;
      if (value.length) out.answers[x.key] = value;
      else delete out.answers[x.key];
    }
    budget.spent = meter.spent;
    if (!changed) return out;
    const state = JSON.stringify(instances.flatMap((x) => (calculated.has(x.item) ? [[x.key, out.answers[x.key]]] : [])));
    if (state === checkpoint) throw stuck();
    if (round + 1 === next) { checkpoint = state; next *= 2; }
  }
  throw stuck();
}

export function populateState(q: Questionnaire, ctx: LaunchContext, base: FillState = initialState(q)): FillState {
  const s: FillState = { answers: { ...base.answers }, groups: { ...base.groups } };
  const instances: Instance[] = [];
  const item = projectItems(q, s, undefined, true, instances);
  const env: FillEnv = { ctx, qr: { resourceType: "QuestionnaireResponse", questionnaire: canonicalOf(q), status: "in-progress", item } };
  for (const x of instances) {
    const i = x.item;
    const expr = itemExpression(i, "initialExpression");
    if (!expr) continue;
    // A starting value is a convenience. Leave the question as it was if it cannot be worked out.
    let vals = orElse([], () => expressionAnswers(q, env, x, expr));
    if (i.type === "choice" || i.type === "open-choice") vals = vals.map((v) => toAnswer(i, v.valueString ?? v.valueCoding ?? valueOf(v)) ?? v);
    if (vals.length) s.answers[x.key] = i.repeats ? vals : vals.slice(0, 1);
  }
  return applyCalculated(q, s, ctx);
}

export interface FillError { key: string; linkId: string; label: string; message: string }
/** Required questions and sections that are shown but unanswered, and malformed values. */
export function validateState(q: Questionnaire, s: FillState, env?: FillEnv, options: {partial?: boolean} = {}): FillError[] {
  const errs: FillError[] = [];
  const e = env ?? (needsEnv(q) || hasAnswerExpr(q) ? fillEnv(q, s) : undefined);
  const visit = (defs: QItem[] | undefined, prefix: string): boolean => {
    let any = false;
    for (const d of defs || []) {
      if (d.type === "display") continue;
      const key = keyOf(prefix, d.linkId);
      if (!settleEnabled(q, d, key, s, new Set(), e)) continue;
      const label = d.text || d.linkId;
      const report = (message: string) => errs.push({ key, linkId: d.linkId, label, message });
      if (d.type === "group") {
        const n = d.repeats ? instanceCount(s, key) : 1;
        let answered = false;
        for (let k = 0; k < n; k++) answered = visit(d.item, instancePrefix(key, k)) || answered;
        if (!options.partial && d.required && !answered) report(`Answer at least one question in “${label}”`);
        any ||= answered;
        continue;
      }
      const answers = (s.answers[key] || []).filter(filled);
      if (answers.length) any = true;
      if ((s.answers[key] || []).some((a) => Number.isNaN(valueOf(a)))) report(`“${label}” must be a number`);
      if (!options.partial && d.required && !answers.length) report(`“${label}” is required`);
      for (const a of answers) {
        const v = valueOf(a);
        if (d.type === "time" && !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?$/.test(a.valueTime || "")) report("Enter a valid time.");
        if (d.type === "integer" && !Number.isInteger(v)) report(`“${label}” must be a whole number`);
        if (d.type === "url" && !/^[a-z][a-z0-9+.-]*:\S+$/i.test(String(v))) report(`“${label}” must be a web address, like https://example.org`);
        if (d.maxLength && typeof v === "string" && v.length > d.maxLength) report(`“${label}” must be at most ${d.maxLength} characters`);
      }
      // A choice answer must be one of the choices (answerOption or answerExpression); "choice or other" also takes text.
      if (d.type === "choice" || d.type === "open-choice") {
        const opts = settleOptions(q, d, e);
        if (opts.length || itemExpression(d, "answerExpression")) for (const a of answers) {
          if (d.type === "open-choice" && a.valueString != null) continue;
          const hit = opts.some((o) => sameAnswer(a, optionAnswer(o)));
          if (!hit) report(`“${answerText(a)}” is not one of the choices for “${label}”`);
        }
      }
      const values = s.answers[key] || [];
      for (let n = 0; n < values.length; n++) {
        if (filled(values[n])) visit(childItems(d), instancePrefix(key, n));
      }
    }
    return any;
  };
  if (s.calculationError) {
    const { linkId, message } = s.calculationError;
    errs.push({ key: linkId, linkId, label: (linkId && findItem(q, linkId)?.item.text) || linkId || formTitle(q), message });
  }
  try { visit(q.item, ""); }
  catch (err) {
    if (!(err instanceof ExprError)) throw err;
    errs.push({ key: "", linkId: "", label: formTitle(q), message: err.message });
  }
  if (!options.partial && sessionQuestionnaire(q)) errs.push(...slotErrors(s.answers));
  return errs;
}

/** Flatten a response's answers by linkId (all instances of repeating sections merged). */
export function answersByLinkId(qr: QuestionnaireResponse): Map<string, Answer[]> {
  const m = new Map<string, Answer[]>();
  const visit = (items: QRItem[] | undefined) => {
    for (const i of items || []) {
      if (i.answer?.length) m.set(i.linkId, [...(m.get(i.linkId) || []), ...i.answer.map(({ item: _x, ...a }) => a)]);
      visit(i.item);
      for (const a of i.answer || []) visit(a.item);
    }
  };
  visit(qr.item);
  return m;
}

/** The form request a response answers ("Task/<id>"), if any. */
export const requestOf = (qr: QuestionnaireResponse) => ext(qr, EXT_FORM.request)?.valueReference?.reference as string | undefined;
/** The issue a submitted response created ("Task/<id>"), if any. */
export const issueOf = (qr: QuestionnaireResponse) => ext(qr, EXT_FORM.responseIssue)?.valueReference?.reference as string | undefined;
export const authorOf = (qr: QuestionnaireResponse) => qr.author?.reference?.replace("Practitioner/", "") as string | undefined;

// ---------- prefill ----------
/**
 * Values to start a form with, by linkId (a client-side `$populate`). A question takes one value
 * or a list (for repeating questions); a value is a plain string / number / boolean, a Coding-like
 * { code, display, system }, or an answer such as { valueString: "x" }. Plain values for a choice
 * question are matched against its options by code, then by label. A section takes an object of
 * its own values, or a list of objects for a repeating section (one per instance).
 *
 *   prefillState(q, { org: "Acme", roles: ["client", "server"], scenario: [{ name: "Read" }, { name: "Search" }] })
 */
export type PrefillValue = string | number | boolean | Coding | Answer | PrefillValues;
export interface PrefillValues { [linkId: string]: PrefillValue | PrefillValue[] | undefined }

const isAnswerShape = (v: any) => v && typeof v === "object" && Object.keys(v).some((k) => k.startsWith("value"));
/** One supplied value as an answer for this question, or undefined if it doesn't fit. */
export function toAnswer(item: QItem, v: any): Answer | undefined {
  if (v == null || v === "") return undefined;
  if (isAnswerShape(v)) return v;
  const choice = item.type === "choice" || item.type === "open-choice";
  if (choice) {
    const opts = item.answerOption || [];
    const code = typeof v === "object" ? v.code : String(v);
    const label = typeof v === "object" ? v.display : String(v);
    const hit = opts.find((o) => (o.valueCoding ? o.valueCoding.code === code : String(valueOf(o)) === code))
      ?? opts.find((o) => label != null && optionLabel(o).toLowerCase() === String(label).toLowerCase());
    if (hit) return optionAnswer(hit);
    if (typeof v === "object" && (v.code || v.display)) return { valueCoding: v };
    return item.type === "open-choice" ? { valueString: String(v) } : undefined;
  }
  switch (item.type) {
    case "boolean": return { valueBoolean: v === true || v === "true" || v === "yes" };
    case "integer": { const n = Number(v); return Number.isInteger(n) ? { valueInteger: n } : undefined; }
    case "decimal": { const n = Number(v); return Number.isFinite(n) ? { valueDecimal: n } : undefined; }
    default: return { [VALUE_KEY[item.type] ?? "valueString"]: String(v) };
  }
}

/** A fill state from the form's own initial values, overlaid with supplied values. */
export function prefillState(q: Questionnaire, values: PrefillValues, base: FillState = initialState(q)): FillState {
  const s: FillState = { answers: { ...base.answers }, groups: { ...base.groups } };
  const visit = (items: QItem[] | undefined, vals: PrefillValues, prefix: string) => {
    for (const i of items || []) {
      const key = keyOf(prefix, i.linkId);
      const v = vals[i.linkId];
      if (i.type === "display") continue;
      if (i.type === "group") {
        const list = (Array.isArray(v) ? v : v != null ? [v] : []) as PrefillValues[];
        if (list.length > 1 && i.repeats) s.groups[key] = list.length;
        list.slice(0, i.repeats ? undefined : 1).forEach((sub, n) => visit(i.item, sub && typeof sub === "object" ? sub : {}, instancePrefix(key, n)));
        continue;
      }
      if (v !== undefined) {
        const answers = (Array.isArray(v) ? v : [v]).map((x) => toAnswer(i, x)).filter(Boolean) as Answer[];
        s.answers[key] = i.repeats ? answers : answers.slice(0, 1);
      }
      visit(childItems(i), vals, instancePrefix(key, 0));
    }
  };
  visit(q.item, values, "");
  return s;
}

/** A complete response from values (e.g. for seeding or a one-click result), without the UI. */
export function responseFrom(q: Questionnaire, values: PrefillValues, fields: Partial<QuestionnaireResponse> = {}): QuestionnaireResponse {
  return { resourceType: "QuestionnaireResponse", questionnaire: canonicalOf(q), status: "completed", ...fields, item: buildItems(q, prefillState(q, values, emptyState())) };
}
