import type { Issue, Space, Transition } from "../../src/model";
import { restriction } from "../../src/workflow/access";
import { officialHome } from "../officialHome";

export function governingSpace(spaces: Space[], issue: Pick<Issue, "placement" | "space">) {
  return officialHome(spaces, issue.placement?.responsibleUnit) ?? spaces.find(s => s.id === issue.space);
}

export function decisionDenial(error: { status?: number; message?: string }) {
  if (/permission denied/i.test(error.message ?? "")) return error.message;
  if (error.status === 403) return error.message ? "Permission denied. " + error.message : "Permission denied.";
}

export function workflowRestriction(spaces: Space[], issue: Issue, move: Transition, me: string, tracker: string) {
  return restriction(move, governingSpace(spaces, issue), me, tracker, issue);
}
