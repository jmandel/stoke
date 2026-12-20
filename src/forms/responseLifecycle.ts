// When a response may be saved and how strictly its answers are checked. Saving (writeRules.ts),
// page documents (pageResponse.ts) and $validate share these rules, so that a response $validate
// accepts is not refused on saving for one of these reasons. Who may save it is decided by the writers.
import { isPageSubmission, type Questionnaire, type QuestionnaireResponse } from "./model";

const STATUS_NEXT: Record<string, string[]> = {
  "in-progress": ["in-progress", "completed"],
  completed: ["amended"],
  amended: ["amended"],
};

export interface LifecycleProblem { message: string; at: "status" | "questionnaire" }

/**
 * Why a response can't be saved in this state. `prior` is the saved response it replaces: null for a
 * new one, "unknown" when there is one that the caller may not read.
 */
export function lifecycleProblem(
  form: Questionnaire | undefined,
  next: Pick<QuestionnaireResponse, "status">,
  prior: Pick<QuestionnaireResponse, "status"> | "unknown" | null,
): LifecycleProblem | undefined {
  const closed: LifecycleProblem = { at: "questionnaire", message: "This form is no longer open for responses." };
  const open = form?.status === "active";
  if (!prior) {
    if (!open) return closed;
    if (!["in-progress", "completed"].includes(next.status)) {
      return { at: "status", message: `A new response is in-progress or completed, not ${next.status}` };
    }
    return;
  }
  if (prior !== "unknown") {
    const allowed = STATUS_NEXT[prior.status] ?? [];
    if (!allowed.includes(next.status)) {
      return { at: "status", message: `A ${prior.status} response can become ${allowed.join(" or ") || "nothing else"}, not ${next.status}` };
    }
  }
  // Only submitting needs an open form. A draft can still be edited, and a submission amended.
  if (next.status === "completed" && !open) return closed;
}

/**
 * Which answer rules apply. A person's own draft is saved as it is, whatever it holds so far. A page's
 * shared document is read while in progress, so what it holds must be valid, though not complete.
 */
export function answerRules(qr: QuestionnaireResponse): "none" | "partial" | "complete" {
  if (qr.status !== "in-progress") return "complete";
  return isPageSubmission(qr) ? "partial" : "none";
}
