// Shared by the Jira mirror and frozen import audit. Jira sometimes rounds a
// parent's update time down to the second but preserves child milliseconds.
import { isDeepStrictEqual as same } from "node:util";
import type { Facts } from "../workflow/replay";

export function ambiguousCutoff(since: string, next: Facts) {
  if (!since.endsWith(".000Z")) return false;
  const end = since.slice(0, -4) + "999Z";
  return [...next.comments, ...(next.history ?? [])].some(c => c.time > since && c.time <= end);
}

// Facts contain the full issue at its new revision. Slice only the event
// streams. Never trim the raw comments before calculating the deterministic
// IDs, which include an ordinal when a user posts twice at the same instant.
export function suffixFacts(prior: Facts, next: Facts, since: string) {
  const past = prior.history ?? [], current = next.history ?? [];
  if (prior.key !== next.key || prior.taskId !== next.taskId || prior.created !== next.created ||
      prior.updated !== since || next.updated <= since ||
      !same(prior.comments, next.comments.slice(0, prior.comments.length)) ||
      !same(past, current.slice(0, past.length)) ||
      current.some(h => !h.sourceId) || new Set(current.map(h => h.sourceId)).size !== current.length ||
      new Set(next.comments.map(c => c.id)).size !== next.comments.length)
    throw Error("Jira refresh does not extend the original revision");
  return {
    ...next,
    history: next.history?.slice(past.length),
    comments: next.comments.slice(prior.comments.length),
  };
}
