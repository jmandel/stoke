// When a response may be saved and how strictly its answers are checked. Saving (writeRules.ts),
// page documents (pageResponse.ts) and $validate share these rules, so that a response $validate
// accepts is not refused on saving for one of these reasons. Who may save it is decided by the writers.
import { isPageSubmission, type Questionnaire, type QuestionnaireResponse } from "./model";
import { isPageDocumentTemplate } from "./pageEligibility";

const STATUS_NEXT: Record<string, string[]> = {
  "in-progress": ["in-progress", "completed"],
  completed: ["amended"],
  amended: ["amended"],
};

// Answers on a page are either submitted at once and then amended, or one shared document that stays in
// progress. A submission never starts as a draft, and a document is never submitted (pageResponse.ts).
const PAGE_STATUS_NEXT: Record<string, string[]> = {
  "in-progress": ["in-progress"],
  completed: ["amended"],
  amended: ["amended"],
};

/** A response, as far as its lifecycle goes. `identifier` marks one given on a page. */
type ResponseStatus = Pick<QuestionnaireResponse, "status"> & Partial<Pick<QuestionnaireResponse, "identifier">>;
export interface LifecycleProblem { message: string; at: "status" | "questionnaire" }

/**
 * Why a response can't be saved in this state. `prior` is the saved response it replaces: null for a
 * new one, "unknown" when there is one that the caller may not read.
 */
export function lifecycleProblem(
  form: Questionnaire | undefined,
  next: ResponseStatus,
  prior: ResponseStatus | "unknown" | null,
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
  const page = isPageResponse(next);
  if (prior !== "unknown") {
    if (isPageResponse(prior) !== page) {
      return { at: "status", message: "A saved response can't become a page's response, or stop being one." };
    }
    const allowed = (page ? PAGE_STATUS_NEXT : STATUS_NEXT)[prior.status] ?? [];
    if (!allowed.includes(next.status)) {
      return { at: "status", message: `A ${prior.status} response can become ${allowed.join(" or ") || "nothing else"}, not ${next.status}` };
    }
  }
  if (page) {
    // Whatever is saved, only these can replace it. A document keeps its form after that is retired,
    // but a draft form, or one that can't be used on a page, never had documents.
    if (!["in-progress", "amended"].includes(next.status)) {
      return { at: "status", message: `A saved page response can become in-progress or amended, not ${next.status}` };
    }
    if (next.status === "in-progress") return form && isPageDocumentTemplate(form) ? undefined : closed;
    return open ? undefined : closed;
  }
  // Only submitting needs an open form. A draft can still be edited, and a submission amended.
  if (next.status === "completed" && !open) return closed;
}

const isPageResponse = (r: ResponseStatus) => isPageSubmission({ resourceType: "QuestionnaireResponse", ...r });

/**
 * Which answer rules apply. A person's own draft is saved as it is, whatever it holds so far. A page's
 * shared document is read while in progress, so what it holds must be valid, though not complete.
 */
export function answerRules(qr: QuestionnaireResponse): "none" | "partial" | "complete" {
  if (qr.status !== "in-progress") return "complete";
  return isPageSubmission(qr) ? "partial" : "none";
}
