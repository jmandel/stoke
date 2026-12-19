import { publicationConstraint } from "./poll";
// Making a transition, as one pure function the proxy, the browser (for its preview) and the Jira
// import (bulk mode) all run: check the response against the transition's form (src/forms: required,
// enableWhen, SDC expressions, choices), extract its answers into the issue (SDC definition-based
// extraction: each item's `definition` names the issue element or custom field it fills), and set the
// new state, resolution and Task.status.
//
// Definitions:
//   <issue profile>#Task.description        summary            #Task.note            description (Markdown)
//   <issue profile>#Task.statusReason       resolution         #Task.priority        priority
//   <issue profile>#Task.code               issue type         #Task.owner           assignee (Practitioner)
//   <issue profile>#Task.restriction.period.end  due date      #Task.extension:label labels
//   <issue profile>#Task.extension:issueLink     links of the item's code (link type, default "relates to")
//   <base>/field/<key>                      custom field <key> (of the tracker's field set)
// Every item with a definition is authoritative for what it fills: answered sets it, unanswered or
// hidden (enableWhen) clears it. Answers to hidden items, or to items the form does not have, are refused.

import {
  appliesToType, CS_ISSUE_TYPE, CS_RESOLUTION, NS, PRIORITIES, PROFILE_ISSUE, fieldSystem, fieldToken, stateOf, type FieldDef, type Issue, type IssueLink, type Priority, type Tracker, type Transition,
} from "../model";
import {
  answerText, applyCalculated, buildItems, fillEnv, findItem, isEnabled, isQuestion, populateState, sameAnswer, stateFromResponse, valueOf, validateState, walkItems,
  type Answer, type FillError, type FillState, type QItem, type Questionnaire, type QuestionnaireResponse,
} from "../forms/model";
import { itemExpression, type LaunchContext } from "../forms/sdc";

export const issueDefinition = (path: string) => `${PROFILE_ISSUE}#${path}`;
export const fieldDefinition = (key: string) => fieldSystem(key);
/** The issue elements a form item can fill, by element path, with how people name them. */
export const CORE_TARGETS: Record<string, string> = {
  "Task.description": "Summary", "Task.note": "Description", "Task.statusReason": "Resolution", "Task.priority": "Priority", "Task.code": "Type",
  "Task.owner": "Assignee", "Task.restriction.period.end": "Due", "Task.extension:label": "Labels", "Task.extension:issueLink": "Links",
};
export type Target = { kind: "core"; path: string } | { kind: "field"; key: string };
/** What an item's definition fills, if anything Stoke knows. */
export function targetOf(definition: string | undefined): Target | undefined {
  if (!definition) return undefined;
  if (definition.startsWith(`${PROFILE_ISSUE}#`)) {
    const path = definition.slice(PROFILE_ISSUE.length + 1);
    return CORE_TARGETS[path] ? { kind: "core", path } : undefined;
  }
  const m = definition.startsWith(`${NS}/field/`) ? definition.slice(NS.length + 7) : undefined;
  return m && /^[a-z][a-z0-9]{0,63}$/.test(m) ? { kind: "field", key: m } : undefined;
}
/** Every item of a form that fills something, with its target. */
export function definitionItems(q: Questionnaire): { item: QItem; target: Target }[] {
  const out: { item: QItem; target: Target }[] = [];
  walkItems(q.item, (item) => { const target = isQuestion(item) ? targetOf(item.definition) : undefined; if (target) out.push({ item, target }); });
  return out;
}

export interface Change { label: string; from: string; to: string }
export interface Checked { state: FillState; errors: FillError[] }

/** The flat key of an item outside repeating sections (workflow forms do not repeat sections). */
const keyOfItem = (q: Questionnaire, linkId: string) => [...(findItem(q, linkId)?.parents ?? []).map((p) => `${p.linkId}#0`), linkId].join("/");

/**
 * Check a response against its form: every answer belongs to an item of the form that is shown; the
 * calculations are recomputed (what was sent for a calculated item is replaced); required items,
 * types and choices are checked with the same code the fill page runs.
 */
export function checkResponse(q: Questionnaire, qr: QuestionnaireResponse, ctx: LaunchContext): Checked {
  const errors: FillError[] = [];
  const known = new Map<string, QItem>();
  walkItems(q.item, (i) => known.set(i.linkId, i));
  const visit = (items: any[] | undefined) => {
    for (const it of items || []) {
      const def = known.get(it.linkId);
      if (!def) errors.push({ key: it.linkId, linkId: it.linkId, label: it.linkId, message: `The form has no item “${it.linkId}”` });
      else if (def.type === "display" && it.answer?.length) errors.push({ key: it.linkId, linkId: it.linkId, label: def.text ?? it.linkId, message: `“${def.text ?? it.linkId}” is text, not a question` });
      visit(it.item);
      for (const a of it.answer || []) visit(a.item);
    }
  };
  visit(qr.item);
  let state = applyCalculated(q, stateFromResponse(q, qr), ctx);
  const env = fillEnv(q, state, ctx);
  // Answers to items the form does not show (enableWhen, enableWhenExpression) are refused, not dropped:
  // the response is the transition's record, so it holds only what the person was asked.
  walkItems(q.item, (i) => {
    if (!isQuestion(i)) return;
    const key = keyOfItem(q, i.linkId);
    if ((state.answers[key] || []).length && !isEnabled(q, i, key, state, new Set(), env)) {
      errors.push({ key, linkId: i.linkId, label: i.text ?? i.linkId, message: `“${i.text ?? i.linkId}” is not asked with these answers; leave it out` });
    }
  });
  errors.push(...validateState(q, state, env));
  return { state, errors };
}

/** The response the proxy stores: the form's own items (text from the form), calculations as computed, hidden items left out. */
export function normalizedItems(q: Questionnaire, state: FillState, ctx: LaunchContext) {
  const items = buildItems(q, state, fillEnv(q, state, ctx));
  // R4 requires empty repeating elements to be absent, including forms with no answers.
  return items.length ? items : undefined;
}

const show = (vs: string[] | undefined) => (vs && vs.length ? vs.join(", ") : "(none)");
/** An answer as a field value (the text written into issue-field), or undefined when it does not fit the field. */
function fieldValue(f: FieldDef, a: Answer): string | undefined {
  const v = valueOf(a);
  if (v == null || v === "") return undefined;
  switch (f.type) {
    case "date": return typeof v === "string" ? v.slice(0, 10) : undefined;
    case "number": { const n = Number(v); return Number.isFinite(n) ? String(n) : undefined; }
    case "choice": {
      const text = a.valueCoding ? (a.valueCoding.display ?? a.valueCoding.code) : String(v);
      // A code such as persuasive-with-modification matches the option "Persuasive with Modification".
      const code = a.valueCoding?.code ?? String(v);
      return f.options?.find((o) => o === text || fieldToken(o) === fieldToken(code)) ?? text;
    }
    default: return a.valueCoding ? (a.valueCoding.display ?? a.valueCoding.code) : String(v);
  }
}

/**
 * Write the answers of every item with a definition into the issue. `state` must already be checked.
 * Refs are references as stored (Task/<id>, Practitioner/<id>); a key typed for a link must have been
 * resolved to a reference by the caller.
 */
export function extractInto(issue: Issue, q: Questionnaire, state: FillState, ctx: LaunchContext, tracker: Tracker): { issue: Issue; changes: Change[]; errors: FillError[]; setResolution: boolean } {
  const out: Issue = { ...issue, fields: { ...issue.fields }, labels: [...issue.labels], links: [...issue.links] };
  const env = fillEnv(q, state, ctx);
  const changes: Change[] = [];
  const errors: FillError[] = [];
  let setResolution = false;
  const change = (label: string, from: string, to: string) => { if (from !== to) changes.push({ label, from, to }); };
  // Several items may fill one target (a conditional requirement is two items with complementary
  // enableWhenExpressions): a hidden one then leaves it to the one shown.
  const items = definitionItems(q);
  const tkey = (t: Target) => (t.kind === "field" ? `f:${t.key}` : `c:${t.path}`);
  const shownOf = new Map(items.map(({ item }) => [item.linkId, isEnabled(q, item, keyOfItem(q, item.linkId), state, new Set(), env)]));
  const covered = new Set(items.filter(({ item }) => shownOf.get(item.linkId)).map(({ target }) => tkey(target)));
  for (const { item, target } of items) {
    const key = keyOfItem(q, item.linkId);
    const shown = shownOf.get(item.linkId)!;
    if (!shown && covered.has(tkey(target))) continue;
    const answers = shown ? (state.answers[key] || []).filter((a) => valueOf(a) != null && valueOf(a) !== "") : [];
    const label = item.text ?? item.linkId;
    const bad = (message: string) => errors.push({ key, linkId: item.linkId, label, message });
    if (target.kind === "field") {
      const f = tracker.fields.find((x) => x.key === target.key);
      if (!f) { bad(`${tracker.key} has no field ${target.key} (its field set is ${tracker.fieldSetName}); the form's item “${label}” cannot be saved`); continue; }
      const vals = answers.map((a) => fieldValue(f, a)).filter((v): v is string => v != null);
      if (vals.length < answers.length) bad(`“${label}” does not fit field ${f.name} (${f.type})`);
      const next = f.multiple ? vals : vals.slice(0, 1);
      change(f.name, show(out.fields[f.key]), show(next));
      if (next.length) out.fields[f.key] = next; else delete out.fields[f.key];
      continue;
    }
    const first = answers[0];
    const text = first ? answerText(first) : "";
    switch (target.path) {
      case "Task.description":
        change("Summary", out.summary, text);
        if (!text.trim()) bad("An issue needs a summary"); else out.summary = text.trim();
        break;
      case "Task.note": change("Description", out.description ? "(text)" : "(none)", text ? "(text)" : "(none)"); out.description = first ? String(valueOf(first)) : ""; break;
      case "Task.statusReason": {
        setResolution = true;
        if (!first) { change("Resolution", out.resolution ?? "(none)", "(none)"); out.resolution = undefined; break; }
        const code = first.valueCoding?.code ?? String(valueOf(first));
        const res = tracker.resolutions.find((r) => r.code === code || r.name === (first.valueCoding?.display ?? code) || fieldToken(r.name) === fieldToken(code));
        if (!res) { bad(`${code} is not a resolution of workflow ${tracker.workflowName} (${tracker.resolutions.map((r) => r.code).join(", ")})`); break; }
        change("Resolution", tracker.resolutions.find((r) => r.code === out.resolution)?.name ?? out.resolution ?? "(none)", res.name);
        out.resolution = res.code;
        break;
      }
      case "Task.priority": {
        if (!first) break;
        const code = first.valueCoding?.code ?? String(valueOf(first));
        const p = PRIORITIES.find((x) => x.id === code || x.name.toLowerCase() === (first.valueCoding?.display ?? code).toLowerCase());
        if (!p) { bad(`${code} is not a priority (${PRIORITIES.map((x) => x.id).join(", ")})`); break; }
        change("Priority", out.priority, p.id); out.priority = p.id as Priority;
        break;
      }
      case "Task.code": {
        if (!first) break;
        const code = first.valueCoding?.code ?? String(valueOf(first));
        const t = tracker.types.find((x) => x.code === code || x.name === (first.valueCoding?.display ?? code));
        if (!t) { bad(`${code} is not an issue type of workflow ${tracker.workflowName}`); break; }
        change("Type", out.type, t.code); out.type = t.code;
        break;
      }
      case "Task.owner": {
        const ref = first?.valueReference?.reference ?? (first?.valueString ? `Practitioner/${first.valueString}` : undefined);
        if (ref && !/^Practitioner\/[A-Za-z0-9.-]{1,64}$/.test(ref)) { bad(`The assignee is a person (Practitioner/<id>), not ${ref}`); break; }
        const id = ref?.slice(13);
        change("Assignee", out.assignee ?? "(none)", id ?? "(none)"); out.assignee = id;
        break;
      }
      case "Task.restriction.period.end": {
        const d = first ? String(valueOf(first)).slice(0, 10) : undefined;
        change("Due", out.due ?? "(none)", d ?? "(none)"); out.due = d;
        break;
      }
      case "Task.extension:label": {
        const ls = [...new Set(answers.map((a) => answerText(a).trim().toLowerCase()).filter(Boolean))];
        change("Labels", show(out.labels), show(ls)); out.labels = ls;
        break;
      }
      case "Task.extension:issueLink": {
        const type = (item.code?.[0]?.code ?? "relates to") as IssueLink["type"];
        const targets: string[] = [];
        for (const a of answers) {
          const ref = a.valueReference?.reference;
          if (!ref || !/^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}$/.test(ref)) { bad(`“${answerText(a)}” is not an issue here`); continue; }
          targets.push(ref.startsWith("Task/") ? ref.slice(5) : ref);
        }
        const before = out.links.filter((l) => l.type === type).map((l) => l.target);
        change(`Links (${type})`, show(before), show(targets));
        out.links = [...out.links.filter((l) => l.type !== type), ...targets.map((target) => ({ type, target }))];
        break;
      }
    }
  }
  return { issue: out, changes, errors, setResolution };
}

export interface TransitionInput {
  tracker: Tracker; transition: Transition; q: Questionnaire; qr: QuestionnaireResponse;
  /** The issue as it is (undefined for a Create transition). */
  issue?: Issue;
  /** For a Create transition: the new issue's space, parent, links… (everything its form does not fill). */
  draft?: Partial<Issue>;
  ctx: LaunchContext;
  /** Who makes it (Practitioner id) and when (ISO time). */
  who?: string; now: string;
  /**
   * The importer replays history made under another system's rules (HL7 Jira did not always require
   * what the forms require now): unanswered required items are waived and named in `waived`, which the
   * transition's Provenance records. Nothing else is waived: the move, choices and hidden items are checked.
   */
  waiveRequired?: boolean;
}
export interface TransitionResult { issue: Issue; errors: FillError[]; changes: Change[]; state: FillState; status: number; /** The response set the resolution (shown in the summary). */ resolved?: boolean; /** Required items left unanswered by the importer (waiveRequired). */ waived?: string[] }

/** Where a transition may start: its from-states ("*": any state). */
export const allowedFrom = (t: Transition, state: string, type?: string) => appliesToType(t,type) && (t.from.includes(state) || t.from.includes("*"));

/** Pure state-machine precondition check on a transition's `when` guard. Returns an error message when unsatisfied. */
export function checkGuard(t: Transition, issue: Pick<Issue, "resolution" | "fields" | "links">): string | undefined {
  const g = t.when;
  if (!g) return undefined;
  if (g.resolutions?.length && (!issue.resolution || !g.resolutions.includes(issue.resolution)))
    return `${t.name} is not available for the current disposition`;
  if (g.notResolutions?.length && issue.resolution && g.notResolutions.includes(issue.resolution))
    return `${t.name} is not available for the current disposition`;
  const missing = g.hasFields?.filter((k) => !issue.fields[k]?.some((v) => v.trim()));
  if (missing?.length) return `${t.name} requires a value for ${missing.join(", ")}`;
  if (g.emptyFields?.some((k) => issue.fields[k]?.some((v) => v.trim())))
    return `${t.name} is not available while existing decision fields are recorded`;
  if (g.hasLinks?.some((type) => !issue.links.some((l) => l.type === type)))
    return `${t.name} requires an existing ${g.hasLinks.join(", ")} link`;
  if (g.emptyLinks?.some((type) => issue.links.some((l) => l.type === type)))
    return `${t.name} is not available while an existing ${g.emptyLinks.join(", ")} link is present`;
  return undefined;
}

function sameAnswerList(a: Answer[], b: Answer[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    if (sameAnswer(x, y)) return true;
    const vx = valueOf(x), vy = valueOf(y);
    return vx != null && vy != null && String(vx).trim() === String(vy).trim();
  });
}

/** Make a transition: the issue it leaves, with its errors (status 409 when not allowed from here, 422 for answers). */
export function applyTransition(x: TransitionInput): TransitionResult {
  const { tracker: tr, transition: t } = x;
  const fail = (status: number, message: string): TransitionResult => ({ issue: x.issue as Issue, errors: [{ key: "", linkId: "", label: t.name, message }], changes: [], state: { answers: {}, groups: {} }, status });
  const create = !t.from.length;
  if (create && x.issue) return fail(409, `${t.name} creates an issue; ${x.issue.key} exists already`);
  if (!create && !x.issue) return fail(422, `${t.name} needs an issue`);
  if (!create && !appliesToType(t,x.issue!.type)) return fail(409, `${t.name} is not available for ${x.issue!.type}`);
  if (!create && !allowedFrom(t, x.issue!.status)) {
    const from = t.from.map((s) => stateOf(tr, s)?.name ?? s).join(", ");
    const here = tr.transitions.filter((o) => o.from.length && allowedFrom(o, x.issue!.status, x.issue!.type)).map((o) => o.name);
    return fail(409, `${t.name} is not available from ${stateOf(tr, x.issue!.status)?.name ?? x.issue!.status} (it starts from ${from}); from here: ${here.join(", ") || "no transitions"}`);
  }
  if (!create && !x.waiveRequired) {
    const blocked = checkGuard(t, x.issue!);
    if (blocked) return fail(409, blocked);
  }
  const to = stateOf(tr, t.to);
  if (!to) return fail(422, `Workflow ${tr.workflowName} has no state ${t.to} (transition ${t.code})`);
  const base: Issue = x.issue ?? {
    id: "", key: "", tracker: tr.id, space: "", summary: "", description: "", type: t.issueTypes?.[0] ?? tr.types.find((y) => y.pickable)?.code ?? tr.types[0]?.code ?? "",
    status: t.to, done: false, priority: "urgent", labels: [], fields: {}, links: [], created: x.now, updated: x.now, reporter: x.who, ...x.draft,
  };
  const checked = checkResponse(x.q, x.qr, x.ctx);
  const { state } = checked;
  const isRequired = (e: FillError) => /” is required$/.test(e.message) || /^Answer at least one question in/.test(e.message);
  const waived = x.waiveRequired ? checked.errors.filter(isRequired).map((e) => e.label) : [];
  const errors = x.waiveRequired ? checked.errors.filter((e) => !isRequired(e)) : [...checked.errors];
  // Enforce readOnly on enabled, non-calculated items against their populated initial values.
  if (!x.waiveRequired) {
    const env = fillEnv(x.q, state, x.ctx);
    let initial: FillState | undefined;
    walkItems(x.q.item, (i) => {
      if (!isQuestion(i) || !i.readOnly || itemExpression(i, "calculatedExpression")) return;
      const key = keyOfItem(x.q, i.linkId);
      if (!isEnabled(x.q, i, key, state, new Set(), env)) return;
      initial ??= populateState(x.q, x.ctx);
      const got = (state.answers[key] || []).filter((a) => valueOf(a) != null && valueOf(a) !== "");
      const exp = (initial.answers[key] || []).filter((a) => valueOf(a) != null && valueOf(a) !== "");
      if (!sameAnswerList(got, exp)) {
        errors.push({ key, linkId: i.linkId, label: i.text ?? i.linkId, message: `“${i.text ?? i.linkId}” is read-only and cannot be changed` });
      }
    });
  }
  if (errors.length) return { issue: base, errors, changes: [], state, status: 422 };
  const ex = extractInto(base, x.q, state, x.ctx, tr);
  if (ex.errors.length) return { issue: base, errors: ex.errors, changes: [], state, status: 422 };
  const issue = ex.issue;
  if (!appliesToType(t,issue.type)) return fail(422, `${t.name} cannot produce type ${issue.type}. Expected ${t.issueTypes?.join(" or ")}.`);
  if (!x.waiveRequired && t.resolutions?.length && (!issue.resolution || !t.resolutions.includes(issue.resolution)))
    return fail(422, `${t.name} does not allow resolution ${issue.resolution ?? "(none)"}`);
  if (!create && !x.waiveRequired && t.when?.resolutionChanged && issue.resolution === x.issue!.resolution)
    return fail(422, "Choose a different disposition for this correction");
  if (tr.workflowKey === "fmg") {
    const violation = publicationConstraint(issue, t.code, Date.parse(x.now));
    if (violation) return fail(violation.status, violation.message);
  }
  const changes = [...ex.changes];
  const fromState = x.issue ? stateOf(tr, x.issue.status) : undefined;
  if (!create && x.issue!.status !== t.to) changes.unshift({ label: "Status", from: fromState?.name ?? x.issue!.status, to: to.name });
  issue.status = t.to;
  for (const c of t.clears ?? []) {
    if (c === "resolution") {
      if (issue.resolution) changes.push({ label: "Resolution", from: tr.resolutions.find((r) => r.code === issue.resolution)?.name ?? issue.resolution, to: "(none)" });
      issue.resolution = undefined;
    } else if (c.startsWith("link:")) {
      const linkType = c.slice(5);
      const removed = issue.links.filter((l) => l.type === linkType);
      if (removed.length) {
        changes.push({ label: `Links (${linkType})`, from: show(removed.map((l) => l.target)), to: "(none)" });
        issue.links = issue.links.filter((l) => l.type !== linkType);
      }
    } else if (issue.fields[c]?.length) {
      changes.push({ label: tr.fields.find((f) => f.key === c)?.name ?? c, from: show(issue.fields[c]), to: "(none)" });
      delete issue.fields[c];
    }
  }
  if (t.resolution) {
    if (!tr.resolutions.some((r) => r.code === t.resolution)) return fail(422, `Transition ${t.code} sets resolution ${t.resolution}, which workflow ${tr.workflowName} does not have`);
    if (issue.resolution !== t.resolution) changes.push({ label: "Resolution", from: tr.resolutions.find((r) => r.code === issue.resolution)?.name ?? "(none)", to: tr.resolutions.find((r) => r.code === t.resolution)!.name });
    issue.resolution = t.resolution;
  }
  // A done state without a resolution is allowed (HL7 Jira has them); a form that needs one says so with a required item.
  issue.done = to.category === "done";
  if (issue.done && !(fromState?.category === "done")) issue.resolved = x.now;
  if (!issue.done) issue.resolved = undefined;
  issue.updated = x.now;
  if (x.who) issue.modifiedBy = x.who;
  return { issue, errors: [], changes, state, status: 200, resolved: Boolean(t.resolution || (ex.setResolution && issue.resolution)), ...(waived.length ? { waived } : {}) };
}

/** The resolution and Coding helpers the proxy uses to write a record. */
export const resolutionCoding = (tr: Tracker, code: string) => ({ system: CS_RESOLUTION, code, display: tr.resolutions.find((r) => r.code === code)?.name ?? code });
export const typeCoding = (tr: Tracker, code: string) => ({ system: CS_ISSUE_TYPE, code, display: tr.types.find((t) => t.code === code)?.name ?? code });

/** One line for Provenance and History: "Resolve by Lloyd: Persuasive with Modification". */
export function transitionSummary(tr: Tracker, t: Transition, r: Pick<TransitionResult, "issue" | "resolved" | "waived">, who: string) {
  const res = r.resolved && r.issue.resolution ? tr.resolutions.find((x) => x.code === r.issue.resolution)?.name : undefined;
  return `${t.name} by ${who}${res ? `: ${res}` : ""}${r.waived?.length ? ` (imported without ${r.waived.join(", ")}, which the source did not require)` : ""}`;
}
