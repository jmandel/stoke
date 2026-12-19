// Edits are sparse answers about the version the editor saw. Only the host
// builds the next Task, retaining source extensions, placement and history.
import type { TransactionSQL } from "bun";
import { isDeepStrictEqual as same } from "node:util";
import { COMMUNITY, CS_ISSUE_TYPE, CS_LABEL, EXT, NS, PRIORITIES, supportsState, taskToIssue, type Workflow } from "../model";
import { stampNarrative } from "../narrative";
import { person } from "../engine/access/policy";
import { SearchError } from "../engine/query";
import { isSubsetted, parseResource, validateResource } from "../engine/wire";
import { authorizeEdit } from "./authority";
import { issueContext, issueForm, issueWrites } from "./issueOperation";

export const editIssue = "edit-issue";
const form = NS + "/Questionnaire/" + editIssue;
const title = "Edit issue";
const canClear = (t: any) => !t.note || (t.note.length === 1 && same(t.note[0], { text: t.note[0].text }));
const answer = (linkId: string, ...answer: any[]) => ({ linkId, answer });
const choice = (code: string) => ({ valueCoding: { code } });
const stringAnswer = (valueString: string) => ({ valueString });

export async function populateEdit(tx: TransactionSQL, task: any, scope: string, actor?: string, delegated = false) {
  if (!actor) throw new SearchError("Choose an account before editing", 401);
  const context = await issueContext(tx, task, scope, false);
  const [{ now }] = await tx`select clock_timestamp() as now`;
  await authorizeEdit(tx, actor, task, now, false, delegated);
  const issue = taskToIssue(task);
  const pickableTypes = context.types.filter(t => t.code === issue.type || (t.pickable && supportsState(context, issue.status, t.code)));
  const items = [
    { linkId: "summary", text: "Summary", type: "string" },
    { linkId: "description", text: "Description", type: "text" },
    ...(canClear(task) ? [{ linkId: "clear-description", text: "Clear description", type: "boolean" }] : []),
    ...(pickableTypes.length ? [{ linkId: "type", text: "Type", type: "choice", answerOption: pickableTypes.map(t => ({ valueCoding: { code: t.code, display: t.name } })) }] : []),
    { linkId: "priority", text: "Priority", type: "choice", answerOption: PRIORITIES.map(p => choice(p.id)) },
    { linkId: "assignee", text: "Assignee", type: "reference" },
    { linkId: "clear-assignee", text: "Unassign", type: "boolean" },
    { linkId: "labels", text: "Labels", type: "string", repeats: true },
    { linkId: "clear-labels", text: "Clear labels", type: "boolean" },
  ];
  const answers = [
    answer("summary", { valueString: issue.summary }),
    ...(issue.description ? [answer("description", { valueString: issue.description })] : []),
    ...(pickableTypes.length && issue.type ? [answer("type", choice(issue.type))] : []),
    answer("priority", choice(issue.priority)),
    ...(task.owner?.reference ? [answer("assignee", { valueReference: { reference: task.owner.reference } })] : []),
    ...(issue.labels.length ? [answer("labels", ...issue.labels.map(stringAnswer))] : []),
  ];
  return issueForm(task, form, title, items, answers);
}

function requireAnswer(condition: unknown, message = "Check the changed issue fields"): asserts condition {
  if (!condition) throw new SearchError(message, 422);
}

function text(value: any) {
  requireAnswer(typeof value?.valueString === "string" && value.valueString.trim() &&
    same(value, { valueString: value.valueString }));
  return value.valueString as string;
}

// Never copy actor, workflow state, display strings or nested extensions from
// the request into the recorded amendment.
export function applyIssueEdit(current: any, qr: any, workflow?: Pick<Workflow, "types" | "transitions">) {
  try { validateResource(qr); } catch { throw new SearchError("Invalid edit response", 422); }
  requireAnswer(Array.isArray(qr.item) && qr.item.length && same(qr, {
    resourceType: "QuestionnaireResponse", questionnaire: form + "|" + COMMUNITY.version,
    status: "completed", subject: { reference: "Task/" + current.id }, item: qr.item,
  }));
  const before = taskToIssue(current);
  const next = { ...current };
  const fields = new Set<string>();
  const accepted = [];
  for (const item of qr.item) {
    const id = item?.linkId;
    const values = item?.answer;
    requireAnswer(typeof id === "string" && Array.isArray(values) && values.length &&
      same(item, {linkId: id, answer: values}) && (id === "labels" || values.length === 1));
    const key = id.replace(/^clear-/, "");
    requireAnswer(!fields.has(key));
    fields.add(key);
    const [v] = values;
    const clear = id !== key;
    if (clear) requireAnswer(same(v, { valueBoolean: true }));
    switch (id) {
      case "summary":
        next.description = text(v).trim();
        accepted.push(answer(id, stringAnswer(next.description)));
        break;
      case "description":
        next.note = [{ ...current.note?.[0], text: text(v) }, ...(current.note?.slice(1) ?? [])];
        accepted.push(item);
        break;
      case "clear-description":
        requireAnswer(canClear(current), "Keep the description while it carries additional notes or metadata");
        delete next.note;
        accepted.push(item);
        break;
      case "type": {
        const code = v?.valueCoding?.code;
        const found = workflow?.types.find(t => t.pickable && t.code === code);
        requireAnswer(!!found && same(v, choice(code)), "Choose a valid issue type for this tracker");
        if (found.code !== before.type) {
          requireAnswer(supportsState(workflow!, before.status, found.code),
            `Type ${found.name} does not support the current state ${before.status}`);
        }
        next.code = { coding: [{ system: CS_ISSUE_TYPE, code: found.code, display: found.name }] };
        accepted.push(item);
        break;
      }
      case "priority": {
        const code = v?.valueCoding?.code;
        requireAnswer(PRIORITIES.some(p => p.id === code) && same(v, choice(code)));
        next.priority = code;
        accepted.push(item);
        break;
      }
      case "assignee": {
        const reference = v?.valueReference?.reference;
        requireAnswer(typeof reference === "string" && person.test(reference) && same(v, { valueReference: { reference } }));
        next.owner = { reference };
        accepted.push(item);
        break;
      }
      case "clear-assignee":
        delete next.owner;
        accepted.push(item);
        break;
      case "labels":
      case "clear-labels": {
        const labels: string[] = clear ? [] : values.map(a => text(a).trim());
        requireAnswer(new Set(labels).size === labels.length && labels.every(l => !/\s\s|[^\S ]/u.test(l)),
          "Use distinct labels with single spaces");
        next.extension = current.extension.filter((e: any) => e.url !== EXT.label);
        for (const code of labels) next.extension.push({ url: EXT.label, valueCoding: { system: CS_LABEL, code } });
        accepted.push(clear ? item : answer(id, ...labels.map(stringAnswer)));
        break;
      }
      default: throw new SearchError("Unknown edit field", 422);
    }
  }
  const after = taskToIssue(next);
  requireAnswer(before.summary !== after.summary || before.description !== after.description ||
    before.type !== after.type || before.priority !== after.priority ||
    before.assignee !== after.assignee || !same(before.labels, after.labels),
    "No issue changes");
  if (before.summary !== after.summary || before.description !== after.description) stampNarrative(next);
  return { next, accepted };
}

export async function editWrites(tx: TransactionSQL, current: any, scope: string, actor: string, qr: any, now: Date, delegated = false) {
  const context = await issueContext(tx, current, scope, true);
  await authorizeEdit(tx, actor, current, now, true, delegated);
  const { next, accepted } = applyIssueEdit(current, qr, context);
  if (next.owner && next.owner !== current.owner) {
    const [row] = await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
      where r.key=${next.owner.reference} and r.scope='public' and r.kind='Practitioner' and not r.deleted for share of r`;
    const p = row && parseResource(row.body);
    requireAnswer(p?.active === true && !p._active && !p.modifierExtension && !p.implicitRules && !isSubsetted(p),
      "Select an active account");
  }
  return issueWrites(next, actor, now, context, editIssue, form, title, accepted);
}
