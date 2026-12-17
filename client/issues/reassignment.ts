import { taskToIssue, type Issue, type Space } from "../../src/model";
import { ApiError, read, write } from "../api";
import { transitionRequest } from "./transition";
import { noResponsibleGroup } from "./query";

import { officialHome } from "../officialHome";
export { officialHome };

export function groupHistory(issue: Issue, spaces: Space[]) {
  if (!issue.placement) return "";
  const id = issue.placement.responsibleUnit;
  if (!id) return noResponsibleGroup;
  const name = officialHome(spaces, id)?.name;
  return name ? name + " (" + id + ")" : "Organization/" + id;
}

const code = "reassign-unit";
export async function loadGroups(issue: Issue, signal: AbortSignal, get: (path: string, signal: AbortSignal) => Promise<unknown> = read) {
  try {
    const result = await get("Task/" + issue.id + "/$populate?transition=" + code, signal);
    return groupForm(issue, result);
  } catch (e) {
    if (e instanceof ApiError && [401, 403, 404].includes(e.status)) return;
    throw e;
  }
}

export type GroupForm = ReturnType<typeof groupForm>;
export function groupForm(issue: Issue, result: any) {
  const resource = (name: string) => result?.parameter?.find((p: any) => p.name === name)?.resource;
  const q = resource("questionnaire"), qr = resource("response");
  const task = "Task/" + issue.id;
  const invalid = Error("Could not load the responsible groups.");
  if (!issue.placement || !issue.versionId || result?.resourceType !== "Parameters" ||
      q?.resourceType !== "Questionnaire" || !q.url || !q.version || !Array.isArray(q.item) ||
      qr?.resourceType !== "QuestionnaireResponse" || qr.questionnaire !== q.url + "|" + q.version ||
      qr.status !== "in-progress" || qr.subject?.reference !== task) throw invalid;

  const choices = new Map<string, string>();
  for (const item of q.item) {
    if (item.linkId === "triage" && item.type === "boolean") {
      choices.set("triage", "Clear responsible group");
    } else if (item.linkId === "responsible-unit" && item.type === "reference") {
      for (const option of item.answerOption ?? []) {
        const { reference, display } = option.valueReference ?? {};
        if (typeof reference !== "string" || !/^Organization\/[A-Za-z0-9.-]{1,64}$/.test(reference) || choices.has(reference)) throw invalid;
        choices.set(reference, typeof display === "string" && display || reference);
      }
    } else throw invalid;
  }
  if (!choices.size) throw invalid;
  // Keep the id visible if two eligible organizations share a name.
  const labels = [...choices.values()];
  for (const [value, label] of choices)
    if (labels.indexOf(label) !== labels.lastIndexOf(label)) choices.set(value, label + " · " + value);

  return {
    choices,
    begin(value: string) {
      if (!choices.has(value)) throw invalid;
      const item = value === "triage"
        ? { linkId: "triage", answer: [{ valueBoolean: true }] }
        : { linkId: "responsible-unit", answer: [{ valueReference: { reference: value } }] };
      const request = transitionRequest(issue, code, {
        resourceType: "QuestionnaireResponse", questionnaire: qr.questionnaire,
        status: "completed", subject: { reference: task }, item: [item],
      });
      return async (send: (...args: typeof request) => Promise<unknown> = write) =>
        confirmedGroup(issue, value, await send(...request));
    },
  };
}

// A lost reply or a 2xx without the requested Task is ambiguous. Only
// publish a new version of this issue with the selected assignment.
function confirmedGroup(issue: Issue, value: string, task: any) {
  if (task?.resourceType !== "Task" || task.id !== issue.id) return;
  const next = taskToIssue(task);
  const unit = next.placement?.responsibleUnit;
  if (next.key === issue.key && next.tracker === issue.tracker && next.status === issue.status &&
      next.assignee === issue.assignee && Number(next.versionId) > Number(issue.versionId) &&
      next.placement && (unit ? "Organization/" + unit : "triage") === value) return next;
}
