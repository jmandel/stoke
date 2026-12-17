import type { Issue } from "../../src/model";
import { transitionsFrom } from "../../src/model";
import { restriction } from "../../src/workflow/access";
import { hasReviewData, reviewOf } from "../../src/workflow/review";
import type { Directory } from "./query";

export const unknownRecipient = "No confirmed receiving group";

// The receiving group is the approval's own Group, checked against the
// original roster when present. The project sponsor, responsible unit,
// assignee and summary cannot identify who was asked to reply.
export function reviewAccess(issue: Issue, d: Pick<Directory, "spaces" | "trackers" | "me">) {
  if (issue.type !== "pss-approval") return;
  const round = reviewOf(issue.raw);
  const space = d.spaces.find((s) => s.id === issue.space);
  const group =
    !issue.space || issue.space === "jira-other"
      ? undefined
      : hasReviewData(issue.raw)
      ? round?.groups.find((g) => g.id === issue.space)
      : space;
  const recipient = group?.name || unknownRecipient;
  const readOnly = (reason: string) => ({ round, group, recipient, canReply: false, label: "Read only", reason });
  if (issue.done || issue.status !== "review") return readOnly("This request is closed.");
  if (!group) return readOnly("A group reply needs a confirmed recipient.");
  if (!space) return readOnly("The receiving group is unavailable.");
  if (!d.me) return readOnly("Choose an account to check reply access.");
  const tracker = d.trackers.find((t) => t.id === issue.tracker);
  if (
    !tracker ||
    !transitionsFrom(tracker, issue.status, issue.type).some(
      (m) => ["agreed", "disagreed", "opted-out"].includes(m.to) && !restriction(m, space, d.me, tracker.key, issue)
    )
  )
    return readOnly("No group reply is available for this account.");
  // The issue's workflow still checks each form with the server before
  // offering an action. Lists never request forms for every visible row.
  return { round, group, recipient, canReply: true, label: "Review requested", reason: "" };
}
