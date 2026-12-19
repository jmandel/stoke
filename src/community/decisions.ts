// Pure transition-code predicate for Community authority policies.
// Non-transition operations ("create-issue", "edit-issue", "reassign") are
// handled separately; any valid workflow transition code can carry a policy.
const RESERVED = new Set(["create-issue", "edit-issue", "reassign"]);

export type DecisionCode = string;

export function isTransitionAction(code: unknown): code is string {
  return typeof code === "string" && !RESERVED.has(code) && /^[a-z][a-z0-9-]{0,60}$/.test(code);
}
