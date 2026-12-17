import type { QuestionnaireResponse } from "../../src/forms/model";
import type { Issue } from "../../src/model";
import { write } from "../api";

export function guard(i: Issue) {
  if (!i.versionId) throw Error("Missing revision. Reload this issue before editing.");
  return { "If-Match": 'W/"' + i.versionId + '"' };
}
export function params(parts: any[]) {
  return { resourceType: "Parameters", parameter: parts };
}
export const qrParam = (resource: QuestionnaireResponse) => ({ name: "questionnaireResponse", resource });

export function transitionRequest(i: Issue, code: string, qr: QuestionnaireResponse, preview = false, key = crypto.randomUUID()) {
  return [
    "POST",
    "Task/" + i.id + (preview ? "/$validate-transition" : "/$transition"),
    params([{ name: "transition", valueCode: code }, qrParam(qr)]),
    { ...guard(i), "Idempotency-Key": key },
  ] as const;
}

export function transition(i: Issue, move: { code: string }, qr: QuestionnaireResponse, preview = false, key?: ReturnType<typeof crypto.randomUUID>) {
  return write(...transitionRequest(i, move.code, qr, preview, key));
}
