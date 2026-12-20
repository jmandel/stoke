import { NS } from "../model";
import type { Issue, Space, Transition } from "../model";
import { CAT_EXT_GROUP } from "../connectathon/model";
import { rosterId, termsOf } from "../wiki/membership";
import type { Term } from "../wiki/membership";

export const adminGroup = "stoke-issue-admins";
export const grantSystem = NS + "/identifier/issue-access";
export type Authority = {
  terms: Term[];
  administrators: string[];
  /** Per-tracker-key action grants authorized by server protected policies for the current viewer on this space's homeUnit. */
  verifiedByTracker?: Record<string, { actions: string[]; assigneeInput?: boolean }>;
};

export function administrators(group: any): string[] {
  if (group?.id !== adminGroup || group.actual !== true || group.type !== "practitioner" || !group.active) return [];
  return (group.member ?? []).flatMap((member: any) => {
    const id = /^Practitioner\/([A-Za-z0-9.-]{1,64})$/.exec(member.entity?.reference)?.[1];
    return id && !member.inactive ? [id] : [];
  });
}

export async function authorityFor(space: string, read: (path: string) => Promise<any>): Promise<Authority> {
  const [roster, admins] = await Promise.all([read("Group/" + rosterId(space)), read("Group/" + adminGroup)]);
  return { terms: roster ? termsOf(roster) : [], administrators: administrators(admins) };
}

// These are application actions. A FHIR interaction alone (e.g. updating
// a Task) does not distinguish an assignment from recording a resolution.
type Action = "edit-text" | "transition" | "assign-group" | "manage-terms" | "delete";
const grants: Record<"chair" | "administrator", readonly Action[]> = {
  chair: ["edit-text", "transition", "assign-group", "delete"],
  administrator: ["edit-text", "transition", "assign-group", "manage-terms", "delete"],
};

export function permitted(
  access: Authority | undefined,
  who: string | undefined,
  action: Action,
  day = new Date().toISOString().slice(0, 10)
) {
  if (!access || !who) return false;
  if (access.administrators.includes(who) && grants.administrator.includes(action)) return true;
  return grants.chair.includes(action) && currentChair(access, who, day);
}

function currentChair(access: Authority | undefined, who: string, day = new Date().toISOString().slice(0, 10)) {
  return access?.terms.some(
    (t) =>
      t.person === who && (t.role === "cochair" || t.role === "chair") && t.start <= day && (!t.end || day <= t.end)
  );
}

export function chairAction(tracker: string, from: string | undefined, move: Transition) {
  return (tracker === "FHIR" || tracker === "CDA") && !!from && from !== move.to;
}

type Subject = Pick<Issue, "status" | "reporter" | "assignee" | "placement">;
// An exception belongs to a particular workflow step, never to all edits
// by a person who happens to be the reporter or assignee.
function exception(move: Transition, from?: string) {
  if (move.code === "withdraw" && move.to === "resolved-no-change") return "reporter";
  if (move.code === "provide-input" && from === "waiting-for-input" && move.to === "triaged") return "assignee";
}

export function requiredRole(tracker: string, from: string | undefined, move: Transition, placement?: Issue["placement"]) {
  if (placement) return "Co-chair or authorized decision-maker";
  if (chairAction(tracker, from, move)) {
    switch (exception(move, from)) {
      case "reporter":
        return "Submitter, co-chair or administrator";
      case "assignee":
        return "Assignee, co-chair or administrator";
      default:
        return "Co-chair or administrator";
    }
  }
  return move.who === "anyone" ? "Signed in" : move.who === "members" ? "Member or lead" : "Lead";
}

export function restriction(
  move: Transition,
  space: Space | undefined,
  who: string | undefined,
  tracker: string,
  issue?: Subject
) {
  if (!who) return "Choose an account first";
  if (!space) return "Responsible space unavailable";
  // Community decisions include same-state proposals. When the server evaluates
  // protected authority policies (`verifiedByTracker`), trust those exact per-tracker/per-action grants;
  // otherwise fall back to public chair terms.
  if (issue?.placement) {
    if (space.authority?.verifiedByTracker !== undefined) {
      const grant = space.authority.verifiedByTracker[tracker];
      if (
        grant?.actions.includes(move.code) ||
        (move.code === "provide-input" && grant?.assigneeInput && issue.assignee === who)
      ) {
        return "";
      }
      return `“${move.name}” requires a co-chair of ${space.name} or another authorized decision-maker.`;
    }
    if (currentChair(space.authority, who)) return "";
    return `“${move.name}” requires a co-chair of ${space.name} or another authorized decision-maker.`;
  }
  if (issue && chairAction(tracker, issue.status, move)) {
    const relation = exception(move, issue.status);
    if ((relation && issue[relation] === who) || permitted(space.authority, who, "transition")) return "";
    const extra =
      relation === "reporter" ? "the original submitter, " : relation === "assignee" ? "the current assignee, " : "";
    return `“${move.name}” requires ${extra}a co-chair of ${space.name} or an issue administrator.`;
  }
  if (move.who === "anyone") return "";
  const member = space.raw?.member?.find((m: any) => m.entity?.reference === "Practitioner/" + who);
  const lead =
    space.lead === who ||
    member?.extension?.some((x: any) => x.url === CAT_EXT_GROUP.memberRole && x.valueCode === "lead");
  if (lead || (move.who === "members" && member)) return "";
  return `“${move.name}” requires ${move.who === "leads" ? "a lead" : "a member"} of ${space.name}.`;
}
