import type { Issue, Space, Tracker, Transition } from "../../src/model";
import { canEditIssue, reassignmentAccess, restriction } from "../../src/workflow/access";
import { officialHome } from "../officialHome";

export { canEditIssue, reassignmentAccess };

export function governingSpace(spaces: Space[], issue: Pick<Issue, "placement" | "space">) {
  return issue.placement ? officialHome(spaces, issue.placement.responsibleUnit) : spaces.find((s) => s.id === issue.space);
}

export function errorMessage(error: unknown) {
  if (typeof error === "string" && error) return error;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string" && error.message)
    return error.message;
  return "Request failed.";
}

export function errorStatus(error: unknown) {
  return error && typeof error === "object" && "status" in error ? error.status : undefined;
}

export function decisionDenial(error: unknown) {
  if (!error || typeof error !== "object") return;
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  if (/permission denied/i.test(message)) return message;
  if (errorStatus(error) === 403) return message ? "Permission denied. " + message : "Permission denied.";
}

export function workflowRestriction(
  spaces: Space[],
  issue: Issue,
  move: Transition,
  me: string,
  tracker: string | Pick<Tracker, "key" | "authority">,
) {
  const key = typeof tracker === "string" ? tracker : tracker.key;
  const authority = typeof tracker === "string" ? undefined : tracker.authority;
  return restriction(move, governingSpace(spaces, issue), me, key, issue, authority);
}
