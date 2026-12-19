// The ordinary feedback graph can replay withdrawn or no-change dispositions
// under other action names. A scoped action has only its own policy.
import { isCorrection, type DecisionCode } from "../community/decisions";
import { checkCommunityIssue } from "../engine/validation/community";
import type { QItem, Questionnaire } from "../forms/model";
import { CS_STATE, CS_RESOLUTION, taskToIssue, type Issue } from "../model";
import { communityFormUrl, formUrl, item } from "./forms";
import { FHIR_FEEDBACK, VOTE_FIELDS } from "./hl7";

const change = FHIR_FEEDBACK.forms.find(f => f.url === formUrl("fhir-feedback", "resolve-change"))!
  .item!.find(i => i.linkId === "resolution")!.answerOption!;
export const changeDisposition = (code: string | undefined) =>
  !!code && change.some(o => o.valueCoding?.code === code);

export function compatibleOutcome(code: string, resolution: string | undefined) {
  switch (code) {
    case "defer":
    case "defer-fix": return resolution === "considered-for-future-use";
    case "withdraw": return resolution === "retracted";
    case "duplicate":
    case "duplicate-resolution": return resolution === "duplicate";
    case "published-resolution": return changeDisposition(resolution);
    default: return false;
  }
}

export function exceptionAvailable(task: any, code: string) {
  const i = taskToIssue(task);
  const state = FHIR_FEEDBACK.workflow.states.find(s => s.code === i.status);
  const reasons = task.statusReason?.coding?.filter((c: any) => c.system === CS_RESOLUTION);
  const reason = FHIR_FEEDBACK.workflow.resolutions.find(r => r.code === i.resolution);
  if (!state || task.businessStatus.coding?.filter((c: any) => c.system === CS_STATE).length !== 1 ||
      (task.statusReason && (reasons?.length !== 1 || !reason))) return false;
  const links = i.links.filter(l => l.type === "duplicates");
  if (isCorrection(code)) {
    if (!i.resolved || !reason || reason.taskStatus !== task.status) return false;
    if (code === "published-resolution")
      return i.status === "published" && changeDisposition(i.resolution) && !!i.fields.appliedforversion?.length;
    // Some old duplicates have an unrelated cancellation reason. Only
    // correct those to Duplicate, without changing completion or the link.
    return i.status === "duplicate" && task.status === "cancelled" &&
      i.resolution !== "duplicate" && links.length === 1;
  }
  return !i.resolved && !i.done && task.status === state.taskStatus &&
    !VOTE_FIELDS.some(key => i.fields[key]?.length) && (code !== "duplicate" || !links.length);
}

// Project the known form under a distinct tracker-bound canonical. Keep the
// original version and reject additional questions or extraction targets.
export function exceptionForm(source: Questionnaire, approved: Questionnaire, tracker: string, code: DecisionCode) {
  const sameShape = (items: QItem[] = [], expected: QItem[] = []): boolean =>
    items.length === expected.length && items.every((i, n) => {
      const a = expected[n];
      return i.linkId === a.linkId && i.type === a.type && i.definition === a.definition &&
        !!i.required === !!a.required && !!i.repeats === !!a.repeats && sameShape(i.item, a.item);
    });
  if (!sameShape(source.item, approved.item)) return;
  const option = (o: typeof change[number]) => ({ code: o.valueCoding!.code!, display: o.valueCoding!.display! });
  const { id, meta, text, description, ...form } = source;
  return {
    ...form, url: communityFormUrl(source.url!, tracker, code),
    item: approved.item!.map(i => {
      if (i.linkId === "note" && (code === "withdraw" || isCorrection(code)))
        return item("note", code === "withdraw" ? "Why withdraw?" : "Reason for correction", "text", { required: true });
      if (i.linkId !== "resolution") return i;
      if (code === "published-resolution")
        return item("resolution", "Corrected disposition", "choice", {
          required: true, fills: "Task.statusReason", options: change.map(option),
        });
      const options = i.answerOption!.filter(o => compatibleOutcome(code, o.valueCoding?.code)).map(option);
      return item("resolution", "Disposition", "choice", {
        required: true, readOnly: true, fills: "Task.statusReason", options, initial: "'" + options[0].code + "'",
      });
    }),
  };
}

// A reference in the response and the current link must be readable to all
// readers of the source, including an issue-only delegate. Reject chains.
export async function publicDuplicate(
  source: Issue, reference: string, read?: (key: string) => Promise<any>
) {
  if (!read || !/^Task\/[a-zA-Z0-9.-]{1,64}$/.test(reference) || reference === "Task/" + source.id) return false;
  const target = await read(reference);
  try {
    checkCommunityIssue(target);
    const other = taskToIssue(target);
    return !target.implicitRules && !target._implicitRules && !!other.placement &&
      reference === "Task/" + other.id && source.key !== other.key &&
      target.businessStatus.coding?.filter((c: any) => c.system === CS_STATE).length === 1 &&
      !!other.status && other.status !== "duplicate" && !other.links.some(l => l.type === "duplicates");
  } catch {
    return false;
  }
}
