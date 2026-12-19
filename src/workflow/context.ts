import { EXT, isDoneState, type Workflow } from "../model";
import { isProposalTransition } from "./preferred";

// History is ordered most recent first. Never reach across a completed
// decision, reopening, or a different workflow for proposal context.
export function previousNote(
  rows: any[],
  workflow: Pick<Workflow, "id" | "states" | "transitions">,
  action: string,
) {
  const current = workflow.transitions.find((t) => t.code === action);
  const hasProposals = workflow.transitions.some((t) => isProposalTransition(workflow, t));
  const reviewing =
    hasProposals &&
    !!current &&
    !isDoneState(workflow, current.from[0] ?? "") &&
    Boolean(current.resolution || current.resolutions?.length);
  for (const qr of rows) {
    if (qr.status !== "completed") continue;
    const record = qr.extension?.find((e: any) => e.url === EXT.transitionRecord);
    if (!record) continue;
    const part = (name: string) => record.extension?.find((e: any) => e.url === name);
    if (part("workflow")?.valueReference?.reference !== "Basic/" + workflow.id) return;
    const code = part("code")?.valueCode || "";
    const past = workflow.transitions.find((t) => t.code === code);
    if (reviewing && (!past || !isProposalTransition(workflow, past))) {
      // Skip non-resolution open-to-open procedural steps (e.g. triage, request/provide input).
      if (past && !past.resolution && !past.resolutions?.length && !past.clears?.includes("resolution") && !isDoneState(workflow, past.to)) continue;
      return;
    }
    if (qr.item?.some((i: any) => i.linkId === "note" && i.answer?.some((a: any) => a.valueString?.trim()))) return qr;
    return;
  }
}
