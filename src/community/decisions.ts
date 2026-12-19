// The server and client share a closed list. Each action also requires its
// own protected policy, an assigned unit and the current workflow state.
const proposals = ["propose", "propose-submitted", "propose-waiting"] as const;
export const isProposal = (code: string) => proposals.some(action => action === code);

const exceptions = ["defer", "defer-fix", "duplicate", "withdraw"] as const;
const corrections = ["duplicate-resolution", "published-resolution"] as const;
export const isException = (code: string) => exceptions.some(action => action === code);
export const isCorrection = (code: string) => corrections.some(action => action === code);

export const decisions = [
  ...proposals, ...exceptions, ...corrections,
  "triage", "request-input", "provide-input", "back-to-submitted",
  "resolve-change", "resolve-no-change",
  "auto-approve", "will-fix", "reject-fix", "answer-question", "acknowledge-comment",
  "reopen", "apply", "publish", "not-published", "unapply",
] as const;
export type DecisionCode = typeof decisions[number];
export const isDecision = (code: unknown): code is DecisionCode =>
  decisions.some(action => action === code);

// The imported workflow can replay direct Triaged → Applied or Published →
// Applied moves. The scoped workflow starts only from a recorded decision.
export function scopedAction(code: string, state: string) {
  // Only the state-preserving proposal can be used in each open state.
  // A proposal never doubles as triage or an answer to a question.
  switch (code) {
    case "propose": return state === "triaged";
    case "propose-submitted": return state === "submitted";
    case "propose-waiting": return state === "waiting-for-input";
    case "apply": return state === "resolved-change-required";
    case "not-published": return state === "published";
    default: return isDecision(code);
  }
}
