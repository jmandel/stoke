import { NS } from "../model";
import type { Issue, Space, Tracker, TrackerAuthority, Transition } from "../model";
import { CAT_EXT_GROUP } from "../connectathon/model";
import type { Term } from "../wiki/membership";

export const adminGroup = "stoke-issue-admins";
export const grantSystem = NS + "/identifier/issue-access";

export type TrackerGrant = {
  actions: string[];
  assigneeInput?: boolean;
  canEdit?: boolean;
  canReassign?: boolean;
  canClearUnit?: boolean;
};

export type Authority = {
  terms: Term[];
  administrators: string[];
  /** Per-tracker-key grants authorized by server protected policies for the current viewer on this space's homeUnit. */
  verifiedByTracker?: Record<string, TrackerGrant>;
};

export function administrators(group: any): string[] {
  if (group?.id !== adminGroup || group.actual !== true || group.type !== "practitioner" || !group.active) return [];
  return (group.member ?? []).flatMap((member: any) => {
    const id = /^Practitioner\/([A-Za-z0-9.-]{1,64})$/.exec(member.entity?.reference)?.[1];
    return id && !member.inactive ? [id] : [];
  });
}

/** Check whether `who` is an issue/roster administrator (used by Membership roster management). */
export function permitted(access: Authority | undefined, who: string | undefined, action: "manage-terms") {
  return Boolean(action === "manage-terms" && access && who && access.administrators.includes(who));
}

type Subject = Pick<Issue, "status" | "reporter" | "assignee" | "placement">;

export function requiredRole(_tracker: string, _from: string | undefined, move: Transition, placement?: Issue["placement"]) {
  if (placement) return "Co-chair or authorized decision-maker";
  return move.who === "anyone" ? "Signed in" : move.who === "members" ? "Member or lead" : "Lead";
}

/** Whether `who` can edit details of `issue` (server re-verifies on PATCH/PUT inside serializable PG tx). */
export function canEditIssue(
  space: Space | undefined,
  tracker: Pick<Tracker, "key" | "authority"> | undefined,
  who: string | undefined,
  issue: Pick<Issue, "placement">,
): boolean {
  if (!who) return false;
  if (issue.placement || tracker?.authority?.governed) {
    if (tracker?.authority?.canEditAll) return true;
    if (!issue.placement?.responsibleUnit) return Boolean(tracker?.authority?.canEditUnassigned);
    return Boolean(space?.authority?.verifiedByTracker?.[tracker?.key ?? ""]?.canEdit);
  }
  return true;
}

/** Reassignment capabilities and eligible destination units for `issue` (server re-verifies on PATCH/PUT). */
export function reassignmentAccess(
  space: Space | undefined,
  tracker: Pick<Tracker, "key" | "authority"> | undefined,
  who: string | undefined,
  issue: Pick<Issue, "placement">,
): { canReassign: boolean; canClearUnit: boolean; destinations: { reference: string; display: string }[] } {
  if (!who || !issue.placement) return { canReassign: false, canClearUnit: false, destinations: [] };
  const all = tracker?.authority?.reassignUnits ?? [];
  const current = issue.placement.responsibleUnit;
  if (!current) {
    return {
      canReassign: Boolean(tracker?.authority?.canAssignUnassigned) && all.length > 0,
      canClearUnit: false,
      destinations: all,
    };
  }
  const grant = space?.authority?.verifiedByTracker?.[tracker?.key ?? ""];
  const destinations = all.filter((u) => u.reference !== "Organization/" + current);
  const canClearUnit = Boolean(grant?.canClearUnit);
  return {
    canReassign: Boolean(grant?.canReassign) && (destinations.length > 0 || canClearUnit),
    canClearUnit,
    destinations,
  };
}

export function restriction(
  move: Transition,
  space: Space | undefined,
  who: string | undefined,
  tracker: string,
  issue?: Subject,
  trackerAuthority?: TrackerAuthority,
) {
  if (!who) return "Choose an account first";
  const governed = Boolean(issue?.placement || trackerAuthority?.governed);
  if (governed) {
    if (issue?.placement && !issue.placement.responsibleUnit) {
      if (move.code === "triage" && trackerAuthority?.canTriageUnassigned) return "";
      return `“${move.name}” requires an authorized decision-maker.`;
    }
    if (!space) return "Responsible space unavailable";
    const grant = space.authority?.verifiedByTracker?.[tracker];
    if (
      grant?.actions.includes(move.code) ||
      (move.code === "provide-input" && grant?.assigneeInput && issue?.assignee === who)
    ) {
      return "";
    }
    return `“${move.name}” requires a co-chair of ${space.name} or another authorized decision-maker.`;
  }
  if (!space) return "Responsible space unavailable";
  if (move.who === "anyone") return "";
  const member = space.raw?.member?.find((m: any) => m.entity?.reference === "Practitioner/" + who);
  const lead =
    space.lead === who ||
    member?.extension?.some((x: any) => x.url === CAT_EXT_GROUP.memberRole && x.valueCode === "lead");
  if (lead || (move.who === "members" && member)) return "";
  return `“${move.name}” requires ${move.who === "leads" ? "a lead" : "a member"} of ${space.name}.`;
}
