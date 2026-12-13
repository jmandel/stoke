// Form requests: "please fill in this form" as a Task (SDC's Task-based form request, on the
// issue Task so it shows on boards and in the Inbox).
//
//   Task.code           issue-type | fill-form ("Form request")
//   Task.input          type sdc-temp | questionnaire, valueCanonical = the form's url|version
//   Task.owner          the person asked; Task.requester who asked
//   issue-space         the form's space; issue-tracker the space's first tracker, whose key it gets (SIA-17) like any issue
//   Task.output         type sdc-temp | questionnaire-response, valueReference = the response
//
// A completed QuestionnaireResponse whose form-request extension names the Task moves the Task
// to its tracker's first done state (R4 QuestionnaireResponse.basedOn cannot point at a Task). The
// Stoke proxy does that in the same transaction as the response write (server.ts), so it
// holds for any client. Pure functions: used by the browser and by the proxy.
import { CS_ISSUE_TYPE, issueToTask, taskToIssue, type Tracker } from "../model";

/** A calendar deadline in Task.restriction.period.end. Never shift it by a browser timezone. */
export function requestDate(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) ||
      value.startsWith("0000") || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0,10) !== value)
    throw Error("Choose a valid due date in YYYY-MM-DD format.");
  return value;
}

export const FILL_FORM = "fill-form";
/** SDC's temporary code system for Task-based form requests (questionnaire, questionnaire-response). */
export const SDC_TEMP = "http://hl7.org/fhir/uv/sdc/CodeSystem/temp";

export const isFillForm = (t: any) => Boolean(t?.code?.coding?.some((c: any) => c.system === CS_ISSUE_TYPE && c.code === FILL_FORM));
/** The canonical (url|version) of the form a request asks for. */
export const requestedForm = (t: any) => t?.input?.find((i: any) => i.valueCanonical)?.valueCanonical as string | undefined;
/** The responses that answered a request ("QuestionnaireResponse/<id>"). */
export const requestResponses = (t: any) => (t?.output || []).map((o: any) => o.valueReference?.reference).filter(Boolean) as string[];

export const requestInput = (canonical: string) => [
  { type: { coding: [{ system: SDC_TEMP, code: "questionnaire", display: "Questionnaire" }], text: "Form to fill in" }, valueCanonical: canonical },
];
export const responseOutput = (reference: string) =>
  ({ type: { coding: [{ system: SDC_TEMP, code: "questionnaire-response", display: "QuestionnaireResponse" }], text: "Response" }, valueReference: { reference } });

/** The request Task moved to its tracker's first done state (first resolution), with the response as its output. */
export function completeRequest(task: any, tracker: Tracker, responseRef: string, who: string | undefined, now = new Date().toISOString()) {
  const i = taskToIssue(task);
  const done = tracker.states.find((s) => s.category === "done");
  if (!done) throw new Error(`Tracker ${tracker.key} has no done state`);
  const t = issueToTask({ ...i, status: done.code, done: true, resolution: tracker.resolutions[0]?.code, resolved: now, updated: now, modifiedBy: who }, tracker);
  t.meta = task.meta;
  t.output = [...(task.output || []).filter((o: any) => o.valueReference?.reference !== responseRef), responseOutput(responseRef)];
  return t;
}
