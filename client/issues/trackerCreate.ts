import { canonicalOf, type Questionnaire, type QuestionnaireResponse } from "../../src/forms/model";
import { taskToIssue, type Tracker } from "../../src/model";
import { communityFormUrl } from "../../src/workflow/forms";
import { ApiError, write } from "../api";
import { params, qrParam } from "./transition";

import { trackerLaunch } from "./filing";
export { trackerLaunch };

export type CreateTarget = NonNullable<ReturnType<typeof trackerLaunch>["target"]>;

export function trackerForm(target: CreateTarget, result: any) {
  const get = (name: string) => result?.parameter?.find((p: any) => p.name === name)?.resource;
  const q: Questionnaire = get("questionnaire"), qr: QuestionnaireResponse = get("response");
  if (result?.resourceType !== "Parameters" || q?.resourceType !== "Questionnaire" ||
      q.url !== communityFormUrl(target.transition.form, target.tracker.id, "create") || !q.version ||
      !Array.isArray(q.item) || qr?.resourceType !== "QuestionnaireResponse" ||
      qr.status !== "in-progress" || qr.subject || qr.questionnaire !== canonicalOf(q))
    throw Error("Couldn’t load the current tracker form. Reopen the issue creator.");
  return { q, qr };
}

// A transport failure or an incomplete reply can happen after commit. Retain
// the exact authored QR and key together until the user can confirm the issue.
export function beginCreate(tracker: Tracker, issueType: string | undefined, response: QuestionnaireResponse) {
  const request = [
    "POST", "Task/$create",
    params([
      { name: "tracker", valueString: tracker.key },
      { name: "transition", valueCode: "create" },
      ...(issueType ? [{ name: "issueType", valueCode: issueType }] : []),
      qrParam(structuredClone(response)),
    ]),
    { "Idempotency-Key": crypto.randomUUID() },
  ] as const;
  return async (send: (...args: typeof request) => Promise<any> = write) => {
    try {
      const bundle = await send(...request);
      const task = bundle?.entry?.[0]?.resource;
      if (bundle?.resourceType !== "Bundle" || bundle.type !== "transaction-response" ||
          task?.resourceType !== "Task" || !task.id) return;
      const issue = taskToIssue(task);
      if (issue.placement && !issue.placement.responsibleUnit && issue.tracker === tracker.id &&
          issue.key.startsWith(tracker.key + "-") && /^\d+$/.test(issue.key.slice(tracker.key.length + 1))) return issue;
    } catch (error) {
      if (error instanceof TypeError || (error instanceof ApiError && (error.status >= 500 || error.status === 408))) return;
      throw error;
    }
  };
}
