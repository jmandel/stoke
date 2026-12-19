import { actingAsId } from "../../src/fhir";
import { PRIORITIES, taskToIssue } from "../../src/model";
import type { Issue } from "../../src/model";
import type { QRItem } from "../../src/forms/model";
import { ApiError, read, write } from "../api";
import { transitionRequest } from "./transition";

const code = "edit-issue";
const kinds = {
  summary: "string",
  description: "text",
  type: "choice",
  assignee: "reference",
  priority: "choice",
  labels: "string",
  "clear-description": "boolean",
  "clear-assignee": "boolean",
  "clear-labels": "boolean",
};
const validId = (id: string) =>
  typeof id === "string" && /^[A-Za-z0-9.-]{1,64}$/.test(id) && ![".", ".."].includes(id);
const invalid = () => Error("The edit form does not match this issue.");
const priorityCode = (value: string) => PRIORITIES.some((p) => p.id === value);
type Optional = "description" | "assignee" | "labels";
const editable = ["summary", "description", "type", "assignee", "priority", "labels"] as const;
export type EditField = typeof editable[number];
type Get = (path: string, signal: AbortSignal) => Promise<unknown>;
export type EditTypeOption = { code: string; name: string };
export type EditDraft = {
  summary: string;
  description: string;
  type: string;
  priority: string;
  assignee: string;
  labels: string;
  clear: Partial<Record<Optional, boolean>>;
};

export async function loadEdit(issue: Issue, actor: string, signal: AbortSignal, get: Get = read) {
  if (!issue.placement || !actor || !issue.versionId || !validId(issue.id)) return;
  try {
    return editForm(issue, actor, await get("Task/" + issue.id + "/$populate?transition=" + code, signal));
  } catch (e) {
    if (e instanceof ApiError && [401, 403, 404, 409].includes(e.status)) return;
    throw e;
  }
}

export type EditForm = ReturnType<typeof editForm>;
export function editForm(issue: Issue, actor: string, params: any) {
  function resource(name: string) {
    const matches = params?.parameter?.filter((p: any) => p.name === name);
    if (matches?.length !== 1) throw invalid();
    return matches[0].resource;
  }
  const q = resource("questionnaire"),
    qr = resource("response");
  const task = "Task/" + issue.id;
  if (
    !issue.placement ||
    !validId(actor) ||
    !validId(issue.id) ||
    !issue.versionId ||
    params.resourceType !== "Parameters" ||
    q?.resourceType !== "Questionnaire" ||
    q.status !== "active" ||
    q.modifierExtension ||
    !q.url?.endsWith("/Questionnaire/edit-issue") ||
    !q.version ||
    !Array.isArray(q.item) ||
    qr?.resourceType !== "QuestionnaireResponse" ||
    qr.status !== "in-progress" ||
    qr.modifierExtension ||
    qr.subject?.reference !== task ||
    qr.questionnaire !== q.url + "|" + q.version
  )
    throw invalid();

  const fields = new Set<string>();
  let types: EditTypeOption[] = [];
  for (const item of q.item) {
    if (
      !Object.hasOwn(kinds, item.linkId) ||
      fields.has(item.linkId) ||
      item.type !== kinds[item.linkId as keyof typeof kinds] ||
      item.readOnly ||
      item.modifierExtension
    )
      throw invalid();
    if (item.linkId === "type") {
      types = (item.answerOption ?? [])
        .map((o: any) => ({ code: o.valueCoding?.code, name: o.valueCoding?.display || o.valueCoding?.code }))
        .filter((o: EditTypeOption) => typeof o.code === "string" && o.code.length > 0);
    }
    fields.add(item.linkId);
  }
  for (const field of Object.keys(kinds)) if (field !== "clear-description" && field !== "type" && !fields.has(field)) throw invalid();
  // An unanswered question never clears a field. Only explicit clear controls
  // below can remove a value that was present when the form opened.
  const initial: EditDraft = {
    summary: issue.summary,
    description: issue.description,
    type: issue.type,
    priority: issue.priority,
    assignee: issue.assignee ?? "",
    labels: issue.labels.join("\n"),
    clear: {},
  };
  const seen = new Set<string>();
  for (const { linkId, answer = [] } of qr.item ?? []) {
    if (!fields.has(linkId) || seen.has(linkId) || !Array.isArray(answer)) throw invalid();
    seen.add(linkId);
    if (!answer.length) continue;
    if (linkId !== "labels" && answer.length !== 1) throw invalid();
    const a = answer[0];
    if (linkId === "assignee") {
      const id = /^Practitioner\/([A-Za-z0-9.-]{1,64})$/.exec(a.valueReference?.reference)?.[1];
      if (!id || !validId(id)) throw invalid();
      initial.assignee = id;
    } else if (linkId === "type") {
      if (typeof a.valueCoding?.code !== "string" || !a.valueCoding.code) throw invalid();
      initial.type = a.valueCoding.code;
    } else if (linkId === "priority") {
      if (!priorityCode(a.valueCoding?.code)) throw invalid();
      initial.priority = a.valueCoding.code;
    } else if (linkId === "labels") {
      initial.labels = answer
        .map((x: any) => {
          if (typeof x.valueString !== "string" || /[\r\n]/.test(x.valueString)) throw invalid();
          return x.valueString;
        })
        .join("\n");
    } else if (linkId === "summary" || linkId === "description") {
      if (typeof a.valueString !== "string") throw invalid();
      initial[linkId as "summary" | "description"] = a.valueString;
    } else throw invalid();
  }

  // Reject a populate response racing a different Task revision. In
  // particular we must not assume an older value for any changed field.
  if (
    initial.summary !== issue.summary ||
    initial.description !== issue.description ||
    initial.type !== issue.type ||
    initial.priority !== issue.priority ||
    initial.assignee !== (issue.assignee ?? "") ||
    initial.labels !== issue.labels.join("\n")
  )
    throw invalid();

  function canClear(field: Optional) {
    return fields.has("clear-" + field) && !!initial[field];
  }
  return {
    issue,
    actor,
    types,
    initial,
    canClear,
    begin(draft: EditDraft) {
      const items: QRItem[] = [];
      for (const field of editable) {
        const value = draft[field];
        if (field !== "summary" && field !== "type" && field !== "priority" && draft.clear[field]) {
          if (!canClear(field)) throw invalid();
          items.push({ linkId: "clear-" + field, answer: [{ valueBoolean: true }] });
          continue;
        }
        if (value === initial[field]) continue;
        if (!value.trim()) {
          if (field === "summary") throw Error("Enter a summary.");
          if (field === "description" && !canClear(field))
            throw Error("This description must be kept. Enter text or restore the original.");
          throw Error(
            field === "assignee"
              ? "Choose Unassign to remove the assignee."
              : "Choose Clear " + field + " to remove it."
          );
        }
        switch (field) {
          case "summary":
            if (value.trim() !== initial.summary)
              items.push({ linkId: field, answer: [{ valueString: value.trim() }] });
            break;
          case "description":
            items.push({ linkId: field, answer: [{ valueString: value }] });
            break;
          case "type":
            if (!types.some((t) => t.code === value)) throw Error("Choose an issue type.");
            items.push({ linkId: field, answer: [{ valueCoding: { code: value } }] });
            break;
          case "assignee":
            if (!validId(value)) throw Error("Select a person from the directory.");
            items.push({ linkId: field, answer: [{ valueReference: { reference: "Practitioner/" + value } }] });
            break;
          case "priority":
            if (!priorityCode(value)) throw Error("Choose a priority.");
            items.push({ linkId: field, answer: [{ valueCoding: { code: value } }] });
            break;
          case "labels": {
            const labels = value.split("\n").map((l) => l.trim());
            if (labels.some((l) => !l || /\s\s|[^\S ]/u.test(l)) || new Set(labels).size !== labels.length)
              throw Error("Use one distinct label per line, with single spaces and no blank lines.");
            if (labels.join("\n") !== initial.labels)
              items.push({ linkId: field, answer: labels.map((valueString) => ({ valueString })) });
          }
        }
      }
      if (!items.length) throw Error("Change at least one field before saving.");
      const request = transitionRequest(issue, code, {
        resourceType: "QuestionnaireResponse",
        status: "completed",
        subject: { reference: task },
        questionnaire: qr.questionnaire,
        item: items,
      });
      return async (send: (...args: typeof request) => Promise<any> = write, who = actingAsId) => {
        if (who() !== actor) throw Error("Account changed. Reopen the issue.");
        const result = await send(...request);
        if (who() !== actor) return;
        const raw =
          result?.resourceType === "Bundle" && result.type === "transaction-response"
            ? result.entry?.[0]?.resource
            : result;
        if (raw?.resourceType !== "Task" || raw.id !== issue.id) return;
        const next = taskToIssue(raw);
        if (
          next.tracker !== issue.tracker ||
          next.key !== issue.key ||
          !next.placement ||
          next.status !== issue.status ||
          next.placement.responsibleUnit !== issue.placement?.responsibleUnit ||
          Number(next.versionId) !== Number(issue.versionId) + 1
        )
          return;
        for (const { linkId, answer } of items) {
          const a = answer![0];
          switch (linkId) {
            case "summary":
              if (next.summary !== a.valueString) return;
              break;
            case "description":
              if (next.description !== a.valueString) return;
              break;
            case "assignee":
              if (raw.owner?.reference !== a.valueReference.reference) return;
              break;
            case "type":
              if (next.type !== a.valueCoding.code) return;
              break;
            case "priority":
              if (raw.priority !== a.valueCoding.code) return;
              break;
            case "labels":
              if (JSON.stringify(next.labels) !== JSON.stringify(answer!.map((a) => a.valueString))) return;
              break;
            case "clear-description":
              if (next.description) return;
              break;
            case "clear-labels":
              if (next.labels.length) return;
              break;
            case "clear-assignee":
              if (raw.owner) return;
              break;
          }
        }
        return next;
      };
    },
  };
}

export type EditReview = { form: EditForm; draft: EditDraft; conflicts: EditField[] };

export function cleared(draft: EditDraft, field: EditField) {
  return field !== "priority" && field !== "summary" && field !== "type" && draft.clear[field];
}

// Use the same comparison as submission. The presence of a clear control
// alone never clears anything. Labels are one ordered, replaceable field.
function intended(draft: EditDraft, field: EditField) {
  if (cleared(draft, field)) return "";
  if (field === "summary") return draft.summary.trim();
  if (field === "labels")
    return draft.labels
      .split("\n")
      .map((l) => l.trim())
      .join("\n");
  return draft[field];
}

export async function reviewEdit(
  before: EditForm,
  mine: EditDraft,
  signal: AbortSignal,
  get: Get = read,
  who = actingAsId
): Promise<EditReview> {
  const { actor, issue } = before;
  function check() {
    if (signal.aborted || who() !== actor) throw Error("Account changed. Reopen the issue.");
  }
  check();
  const raw: any = await get("Task/" + issue.id, signal);
  check();
  if (raw?.resourceType !== "Task" || raw.id !== issue.id) throw invalid();
  const latest = taskToIssue(raw);
  if (
    !latest.placement ||
    latest.key !== issue.key ||
    latest.tracker !== issue.tracker ||
    !(Number(latest.versionId) > Number(issue.versionId))
  )
    throw invalid();
  const form = await loadEdit(latest, actor, signal, get);
  check();
  if (!form) throw Error("Edit access is no longer available. Your draft is still here.");
  const conflicts: EditField[] = [];
  const draft: EditDraft = { ...form.initial, clear: {} };
  for (const field of editable) {
    const old = before.initial[field],
      value = intended(mine, field);
    const remove = cleared(mine, field);
    if ((!remove && mine[field] === old) || value === old || value === form.initial[field]) continue;
    draft[field] = mine[field];
    if (remove) draft.clear[field as Optional] = true;
    if (form.initial[field] !== old || (field === "type" && !form.types.some(t => t.code === value)) || (remove && !form.canClear(field as Optional))) conflicts.push(field);
  }
  return { form, draft, conflicts };
}

export function resolveEdit(state: EditReview, field: EditField, choice: "mine" | "latest"): EditReview {
  const { form, draft, conflicts } = state;
  if (!conflicts.includes(field)) throw invalid();
  if (choice === "mine" && field === "type" && !form.types.some(t => t.code === draft.type)) throw invalid();
  if (choice === "mine" && cleared(draft, field) && !form.canClear(field as Optional)) throw invalid();
  const selected =
    choice === "mine" ? draft : { ...draft, [field]: form.initial[field], clear: { ...draft.clear } };
  if (choice === "latest" && field !== "summary" && field !== "type" && field !== "priority") delete selected.clear[field];
  return { form, draft: selected, conflicts: conflicts.filter((key) => key !== field) };
}
