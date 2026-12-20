import { checkGuard } from "../../src/workflow/engine";
import { pollBlock } from "../../src/workflow/poll";
import { decisionDenial, errorMessage, errorStatus, workflowRestriction } from "./issueAccess";
import { followParents, reconcileCalculated } from "./repeatedAnswers";
import {
  buildItems,
  calculatedParents,
  fillEnv,
  instanceCount,
  instancePrefix,
  keyOf,
  stateFromResponse,
  validateState,
  valueOf,
  type Answer,
  type FillState,
  type QItem,
  type Questionnaire,
  type QuestionnaireResponse,
} from "../../src/forms/model";
import { itemExpression, type LaunchContext } from "../../src/forms/sdc";
import { transitionsFrom, type Issue, type Space, type Tracker, type Transition } from "../../src/model";
import { proposedAction } from "../../src/workflow/preferred";
import { changedFields, FIELD_LABEL } from "../../src/issuePatch";
import type { DecisionForm } from "./workflowDecisions";

export function batchAction(t: Tracker, i: Issue, selected?: Transition) {
  return selected ? transitionsFrom(t, i.status, i.type).find((m) => m.code === selected.code) : proposedAction(t, i);
}

export async function loadBatchForm(
  issue: Issue, tracker: Tracker, selected: Transition | undefined, spaces: Space[], me: string,
  populate: (action: Transition) => Promise<DecisionForm>,
) {
  const move = batchAction(tracker, issue, selected);
  const row = { issue, tracker, move };
  if (!move) return { ...row, skipped: selected ? "Action unavailable" : "No proposed action" };
  const blocked = checkGuard(move, issue) || pollBlock(issue, move.code, Date.now()) ||
    workflowRestriction(spaces, issue, move, me, tracker.key);
  if (blocked) return { ...row, skipped: blocked };
  if (!issue.versionId) throw Error("Missing issue revision.");
  try {
    return { ...row, form: await populate(move) };
  } catch (error) {
    const skipped = decisionDenial(error);
    if (skipped) return { ...row, skipped };
    throw error;
  }
}

function compatible(a: QItem, b: QItem) {
  return (
    a.linkId === b.linkId &&
    a.definition === b.definition &&
    a.type === b.type &&
    !!a.repeats === !!b.repeats &&
    !!a.required === !!b.required &&
    a.maxLength === b.maxLength &&
    a.answerValueSet === b.answerValueSet &&
    JSON.stringify(a.answerOption) === JSON.stringify(b.answerOption)
  );
}
function localOnly(i: QItem) {
  return (
    /^(resolution|resolutiondescription)(-|$)/i.test(i.linkId) ||
    /(?:Task\.statusReason|\/resolutiondescription|\/resolution)$/i.test(i.definition ?? "") ||
    i.readOnly ||
    i.hidden ||
    i.linkId === "responsible-unit" ||
    i.linkId === "subject" ||
    (i.type === "reference" && (!!i.answerOption || !!i.answerValueSet || i.definition?.includes("issueLink"))) ||
    i.type === "display" ||
    i.extension?.some((e) => /hidden|answerExpression|calculatedExpression/i.test(e.url))
  );
}

// Missing questions are fine (e.g. a vote-free action). A conflicting
// definition at the same path suppresses sharing for that entire path.
export function sharedQuestionnaire(forms: Questionnaire[]): Questionnaire {
  function common(lists: QItem[][]): QItem[] {
    const result: QItem[] = [];
    for (const id of new Set(lists.flat().map((i) => i.linkId))) {
      const matches = lists.flatMap((list) => list.filter((i) => i.linkId === id));
      const first = matches[0];
      if (matches.length < 2 || matches.some((i) => !compatible(first, i))) continue;
      // MotionEvidence needs the calculated summary in the form. Its
      // answer is ignored during merge and recomputed in each row.
      const summary = id === "resolutionvote" && matches.every((i) => itemExpression(i, "calculatedExpression"));
      if (!summary && matches.some(localOnly)) continue;

      const children = first.type === "group" ? common(matches.map((i) => i.item ?? [])) : undefined;
      if (children && !children.length) continue;
      result.push({
        ...first,
        item: children,
        initial: undefined,
        enableWhen: undefined,
        extension: first.extension?.filter((e) => !/(initial|enableWhen)Expression/.test(e.url)),
      });
    }
    return result;
  }
  return { resourceType: "Questionnaire", status: "active", item: common(forms.map((q) => q.item ?? [])) };
}

export type Shared = { q: Questionnaire; qr: QuestionnaireResponse };
/**
 * One row's own edits. Those under a calculated repeating question are stored by its position, and
 * `parents` has its answers as they were then, to find the same answers after shared ones reorder them.
 */
export type RowOverrides = FillState & { parents: Record<string, Answer[]> };
type BatchDraft = QuestionnaireResponse & Pick<FillState, "calculationError">;
export function effectiveAnswers(
  form: DecisionForm,
  shared?: Shared,
  overrides?: RowOverrides,
  context: LaunchContext = {},
): BatchDraft {
  const { q, qr } = form;
  const state = stateFromResponse(q, qr);
  if (shared) {
    const sourceState = stateFromResponse(shared.q, shared.qr);
    const values = sourceState.answers;
    function merge(items: QItem[], source: QItem[], prefix = "") {
      for (const i of items) {
        const match = source.find((x) => compatible(x, i));
        if (!match || localOnly(i) || localOnly(match)) continue;
        const key = keyOf(prefix, i.linkId);
        if (i.type === "group") {
          const count = i.repeats ? instanceCount(sourceState, key) : 1;
          if (count > instanceCount(state, key)) state.groups[key] = count;
          for (let n = 0; n < count; n++) merge(i.item ?? [], match.item ?? [], instancePrefix(key, n));
        } else {
          const answers = values[key]?.filter((answer) => {
            const v = valueOf(answer);
            return v != null && (typeof v !== "string" || v.trim().length > 0);
          });
          if (answers?.length) state.answers[key] = structuredClone(answers);
        }
      }
    }
    merge(q.item ?? [], shared.q.item ?? []);
  }
  const calculated = overrides ? applyOverrides(q, state, overrides, context) : reconcileCalculated(q, state, context);
  if (calculated.calculationError) {
    const item = buildItems(q, calculated, undefined, true);
    return { ...qr, status: "in-progress", item: item.length ? item : undefined, calculationError: calculated.calculationError };
  }
  const item = buildItems(q, calculated, fillEnv(q, calculated, context));
  return { ...qr, status: "completed" as const, item: item.length ? item : undefined };
}

// Outermost first: an edit may change the calculated answers that deeper ones belong to.
function applyOverrides(q: Questionnaire, state: FillState, overrides: RowOverrides, context: LaunchContext): FillState {
  const parents = calculatedParents(q);
  const { depth } = followParents(parents, {}, {});
  const deepest = Math.max(0, ...[...Object.keys(overrides.answers), ...Object.keys(overrides.groups)].map(depth));
  for (let level = 0; level <= deepest; level++) {
    const { locate } = followParents(parents, overrides.parents, state.answers);
    const next: FillState = { answers: { ...state.answers }, groups: { ...state.groups } };
    for (const kind of ["answers", "groups"] as const) {
      for (const [path, value] of Object.entries<any>(overrides[kind])) {
        const to = depth(path) === level ? locate(path) : undefined;
        if (to !== undefined) next[kind][to] = value;
      }
    }
    state = reconcileCalculated(q, next, context);
  }
  return state;
}

// Store only edits, including explicit clears, so later shared changes
// still reach untouched fields.
export function rowOverrides(q: Questionnaire, base: QuestionnaireResponse, edited: QuestionnaireResponse): RowOverrides {
  const before = stateFromResponse(q, base),
    after = stateFromResponse(q, edited);
  const parents = calculatedParents(q);
  const isParent = (key: string) => parents.has(key.slice(key.lastIndexOf("/") + 1));
  // An edit can reorder the calculated answers too. Compare what is under the same one.
  const { locate } = followParents(parents, before.answers, after.answers);
  const moved = <T>(entries: Record<string, T>) =>
    Object.fromEntries(Object.entries(entries).flatMap(([path, value]) => {
      const to = locate(path);
      return to === undefined ? [] : [[to, value]];
    })) as Record<string, T>;
  const answers = moved(before.answers), groups = moved(before.groups);
  const delta: RowOverrides = { answers: {}, groups: {}, parents: {} };
  for (const k of new Set([...Object.keys(answers), ...Object.keys(after.answers)])) {
    if (isParent(k)) {
      if (after.answers[k]) delta.parents[k] = after.answers[k];
    } else if (JSON.stringify(answers[k]) !== JSON.stringify(after.answers[k])) delta.answers[k] = after.answers[k] ?? [];
  }
  for (const k of new Set([...Object.keys(groups), ...Object.keys(after.groups)]))
    if (groups[k] !== after.groups[k]) delta.groups[k] = after.groups[k] ?? 1;
  return delta;
}

export type Progress = { withdrawn?: boolean; saved?: string; checked?: string; conflict?: boolean; skipped?: string; error?: string };
export function pending(r: Progress) {
  return !r.withdrawn && !r.saved && !r.skipped;
}
// Rows are immutable. A revision, withdrawal or preview replaces the object,
// so a lookup started before that change must not replace the new row.
export function stageUnchanged<T>(eligible: T[], stage: (row: T) => T) {
  const staged = new Map(eligible.map((row) => [row, stage(row)]));
  return (current: T[]) => current.map((row) => staged.get(row) ?? row);
}

type DraftRow = Progress & Pick<FillState, "calculationError"> & { draft?: BatchDraft; form?: { q: Questionnaire } };
export function rowNeedsInput(row: DraftRow, context: LaunchContext = {}): boolean {
  if (!row.draft || row.calculationError || row.draft.calculationError) return true;
  if (!row.form) return false;
  const { q } = row.form;
  const state = stateFromResponse(q, row.draft);
  return validateState(q, state, fillEnv(q, state, context)).length > 0;
}
export function batchPlan<T extends DraftRow>(rows: T[], context: (row: T) => LaunchContext = () => ({}), unapplied = false) {
  const remaining = rows.filter(pending);
  const missing = new Set(remaining.filter((row) => !row.conflict && rowNeedsInput(row, context(row))));
  const ready = !unapplied && remaining.length > 0 && !missing.size && !remaining.some((row) => row.conflict);
  const checked = ready && remaining.every((row) => row.checked);
  return { remaining, ready, checked, missing };
}
export function failure(e: unknown): Progress {
  const status = errorStatus(e);
  return { checked: undefined, error: errorMessage(e), conflict: status === 409 || status === 412 };
}
export function receipt(i: Issue, result: any, preview: boolean): Progress {
  if (preview) {
    if (
      result?.resourceType !== "OperationOutcome" ||
      result.issue?.[0]?.severity !== "information" ||
      result.issue.some((x: any) => ["error", "fatal"].includes(x.severity))
    )
      throw Error("Could not confirm this change.");
    return { checked: result.issue[0].diagnostics || "Ready" };
  }
  if (result?.resourceType !== "Task" || result.id !== i.id || !result.meta?.versionId)
    throw Error("Check the issue history before retrying.");
  return { saved: result.meta.versionId };
}
export function revisionChanges(prior: Issue, current: Issue, tracker: Tracker) {
  const labels = changedFields(prior, current).map((k) => FIELD_LABEL[k]);
  for (const { key, name } of tracker.fields)
    if (JSON.stringify(prior.fields[key]) !== JSON.stringify(current.fields[key])) labels.push(name);
  if (JSON.stringify(prior.labels) !== JSON.stringify(current.labels)) labels.push("Labels");
  if (JSON.stringify(prior.links) !== JSON.stringify(current.links)) labels.push("Links");
  return labels.length
    ? "Changed fields include " + labels.join(", ") + "."
    : "Check the latest issue and workflow before continuing.";
}
