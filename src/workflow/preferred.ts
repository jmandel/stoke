import { transitionsFrom, type Issue, type Tracker, type Transition } from "../model";
import counts from "./counts.json";

// The vote settles a disposition. Implementation and publication can still
// be outstanding, so Task.status and the derived done flag cannot decide this.
export function dispositionHeading(t: Pick<Tracker, "key"> & { workflowKey?: string }, i: Pick<Issue, "resolution" | "status">) {
  if ((t.workflowKey ? t.workflowKey !== "fhir-feedback" : t.key !== "FHIR") || !i.resolution) return;
  switch (i.status) {
    case "submitted":
    case "triaged":
    case "waiting-for-input":
      return "Proposed disposition";
    case "resolved-change-required":
    case "resolved-no-change":
    case "deferred":
    case "duplicate":
    case "applied":
    case "published":
      return "Disposition";
  }
}

// Only when there is an explicit proposal. Never infer the substance of a
// decision from its frequency. These codes match the FHIR disposition forms.
export function proposedAction(t: Tracker, i: Issue): Transition | undefined {
  if (dispositionHeading(t, i) !== "Proposed disposition") return;
  const moves = transitionsFrom(t, i.status, i.type);
  const byDisposition: Record<string, string[]> = {
    persuasive: ["resolve-change", "will-fix", "auto-approve"],
    "persuasive-with-modification": ["resolve-change", "will-fix", "auto-approve"],
    "not-persuasive-with-modification": ["resolve-change", "will-fix", "auto-approve"],
    "not-persuasive": ["resolve-no-change", "reject-fix"],
    "considered-question-answered": ["answer-question", "resolve-no-change"],
    "considered-no-action-required": ["acknowledge-comment", "resolve-no-change"],
    "considered-for-future-use": ["defer", "defer-fix"],
    duplicate: ["duplicate"],
    retracted: ["withdraw"],
  };
  const candidates = byDisposition[i.resolution!] ?? [];
  for (const code of candidates) {
    const match = moves.find((m) => m.code === code);
    if (match) return match;
  }
  return undefined;
}

// Changelogs measure movement between states. A form that edits in place
// cannot be compared to those counts. Keep the proposal editor available.
export function preferredActions(t: Tracker, i: Issue): Transition[] {
  const moves = transitionsFrom(t, i.status, i.type);
  // Show the complete sampled choice sets without ranking the outcomes.
  // Historical alternatives are still available through the action list.
  if(t.workflowKey==="fmg" && i.status==="forwarded")return moves.filter(m=>m.code==="tsc-open"||m.code==="tsc-discuss");
  if(t.workflowKey==="fmg" && i.status==="tsc-poll")return moves.filter(m=>m.code==="tsc-vote");
  if (t.workflowKey === "fmg" && moves.length <= 3) return moves;
  if (t.key === "PSS") {
    const destinations =
      i.status === "review" && i.type === "pss-approval"
        ? ["agreed", "disagreed", "opted-out"]
        : i.status === "tsc-review"
          ? ["approved", "rejected"]
          : i.status === "draft"
            ? ["qc-review", "wg-approval"]
            : i.status === "review" && i.type === "normative-notification"
              ? ["done"]
              : [];
    return destinations.flatMap((to) => moves.filter((m) => m.to === to));
  }
  const matching = proposedAction(t, i);
  if (matching) return [matching];
  if (t.workflowKey === "fhir-feedback") {
    if (i.status === "submitted") return moves.filter(m => m.code === "triage");
    if (i.status === "triaged") return moves.filter(m => m.code === "propose");
    if (i.status === "waiting-for-input") return moves.filter(m => m.code === "provide-input");
  }
  const key = (t.workflowKey === "fhir-feedback" ? "FHIR" : t.key) + "/" + i.status;
  const observed: Record<string, Record<string, number>> = counts;
  const row = observed[key + "/" + i.resolution] ?? observed[key];
  if (!row) return [];
  const sum = Object.values(row).reduce((a, b) => a + b, 0);
  // Only promote an unambiguous procedural step with a majority of the
  // observed exits. Other workflows keep their full, unranked action menu.
  const procedural = new Set(["triage", "provide-input", "apply", "publish", "request-input"]);
  return moves.filter(
    (m) =>
      t.workflowKey === "fhir-feedback" && procedural.has(m.code) && (row[m.to] || 0) > Math.max(30, sum / 2) && moves.filter((x) => x.to === m.to).length === 1,
  );
}
