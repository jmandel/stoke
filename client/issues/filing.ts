import { appliesToType, createTransitions, stateOf, type Tracker } from "../../src/model";

// Describes the standalone form only. The server checks the actor’s filing policy.
export function filingOptions(trackers: Tracker[]) {
  return trackers.flatMap(tracker => {
    const creates = createTransitions(tracker).filter(t => t.code === "create");
    if (tracker.requiresPage || creates.length !== 1 || creates[0].who !== "anyone") return [];
    const transition = creates[0];
    const state = stateOf(tracker, transition.to);
    if (!state || state.category === "done" || transition.resolution) return [];
    const types = tracker.types.filter(t => t.pickable && appliesToType(transition, t.code));
    return types.length ? [{ tracker, transition, types: transition.issueTypes?.length ? types : [] }] : [];
  });
}

export function filingLink(trackers: Tracker[], key?: string) {
  const options = filingOptions(trackers);
  if (!key) return options.length ? "/issues/new" : undefined;
  const matches = options.filter(o => o.tracker.key === key);
  return matches.length === 1 ? "/issues/new?tracker=" + encodeURIComponent(key) : undefined;
}

// A standalone Task cannot substitute for an FMG request bound to a page revision.
export const fmgUnavailable = "This workspace can’t submit page versions for FMG review. It only accepts standalone issues.";
export function fmgReviewLink(standalone: boolean, page: string, version: string) {
  if (standalone) return;
  return "/issues/new?" + new URLSearchParams({tracker: "FMG", space: "FMG", type: "ig-proposal", page, version});
}

export function trackerLaunch(trackers: Tracker[], query: URLSearchParams) {
  if (query.get("tracker") === "FMG" && query.has("page"))
    return { error: fmgUnavailable };
  if (["page", "version", "parent", "space", "workgroup", "responsibleUnit"].some(k => query.has(k)) ||
      query.getAll("tracker").length > 1)
    return { error: "This link includes a space, page or other routing information. Start a new issue directly in a tracker." };

  const options = filingOptions(trackers);
  const key = query.get("tracker");
  const targets = key ? options.filter(o => o.tracker.key === key) : options;
  // Never substitute another tracker for a stale or inaccessible target.
  const target = targets.length === 1 ? targets[0] : undefined;
  const invalid = !!key && !target;
  return { options, target, invalid };
}
