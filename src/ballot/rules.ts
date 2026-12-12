// Local simulation of HJ 19136734, 19136736, 19136742 and test matrix
// 104574648. The supplied exports do not contain BALDEF or BALLOT records.
import type { Issue } from "../model";

export type Choice = "affirmative" | "negative";
export type Position = Choice | "abstain" | "no-vote";
export type Removal = "unvote" | "retract" | "withdraw";
export interface Round {
  id: string;
  phase: "registration" | "open" | "reconciling" | "final";
  opens: string;
  ends: string;
  specification: string;
  artifacts: string[];
  pages: string[];
}
export interface Vote {
  issue: string;
  choice: Choice;
  version: string;
  removed?: Removal;
}
export interface Submission {
  id: string;
  round: string;
  member: string;
  organization?: string;
  follows?: string;
  explicit: Exclude<Position, "negative">;
  votes: Vote[];
}
export type Feedback = Pick<Issue, "id" | "versionId" | "type" | "status" | "tracker" | "fields">;
export function inScope(r: Round, i: Feedback) {
  if (i.tracker !== "tracker-fhir" || !i.fields.specification?.includes(r.specification)) return false;
  if (!r.artifacts.length && !r.pages.length) return true;
  return !!(
    i.fields.relatedartifacts?.some((x) => r.artifacts.includes(x)) ||
    i.fields.relatedpages?.some((x) => r.pages.includes(x))
  );
}
export function voting(r: Round, now: number) {
  return r.phase === "open" && Date.parse(r.opens) <= now && now < Date.parse(r.ends);
}
export function position(s: Submission): Position {
  const active = s.votes.filter((v) => !v.removed);
  if (active.some((v) => v.choice === "negative")) return "negative";
  return active.length ? "affirmative" : s.explicit;
}
export function eligibleChoices(
  r: Round,
  submissions: Submission[],
  member: string,
  issue: Feedback,
  now: number,
): Choice[] {
  if (!voting(r, now) || !inScope(r, issue) || !["submitted", "triaged", "waiting-for-input"].includes(issue.status))
    return [];
  const mine = submissions.filter((s) => s.member === member);
  if (!mine.some((s) => s.round === r.id)) return [];
  if (mine.some((s) => s.round !== r.id && s.votes.some((v) => v.issue === issue.id && !v.removed))) return [];
  return issue.type === "change-request" ? ["affirmative", "negative"] : ["affirmative"];
}
export function removeAction(r: Round, s: Submission, i: Feedback, now: number): Removal | undefined {
  if (s.round !== r.id || !s.votes.some((v) => v.issue === i.id && !v.removed)) return;
  if (voting(r, now)) return "unvote";
  if (r.phase !== "reconciling" || !s.votes.some((v) => v.issue === i.id && !v.removed && v.choice === "negative"))
    return;
  if (["submitted", "triaged", "waiting-for-input"].includes(i.status)) return "retract";
  if (
    ["resolved-change-required", "resolved-no-change", "applied", "published", "duplicate", "deferred"].includes(
      i.status,
    )
  )
    return "withdraw";
}

export type Action = Choice | Removal | "abstain" | "no-vote" | "follow";
// Re-evaluate at commit with current resources, authenticated member and server time.
// A preview is only a projection. Never accept a client-computed overall vote.
export function revise(
  r: Round,
  submissions: Submission[],
  member: string,
  now: number,
  action: Action,
  issue?: Feedback,
  follows?: string,
): Submission {
  const mine = submissions.filter((s) => s.member === member && s.round === r.id);
  if (mine.length !== 1) throw Error("A unique registration is required for this ballot.");
  const s = mine[0];
  if (issue) {
    if (!issue.versionId) throw Error("The feedback version is missing.");
    if (action === "affirmative" || action === "negative") {
      if (!eligibleChoices(r, submissions, member, issue, now).includes(action))
        throw Error("This ballot choice is unavailable for this issue.");
      const vote = { issue: issue.id, version: issue.versionId, choice: action };
      return { ...s, follows: undefined, votes: [...s.votes.filter((v) => v.issue !== issue.id), vote] };
    }
    if (
      (action !== "unvote" && action !== "withdraw" && action !== "retract") ||
      action !== removeAction(r, s, issue, now)
    )
      throw Error("This action is unavailable for the current ballot and disposition.");
    const votes = s.votes.map((v) => (v.issue === issue.id && !v.removed ? { ...v, removed: action } : v));
    return { ...s, votes, explicit: votes.every((v) => v.removed) ? "abstain" : s.explicit };
  }
  if (!voting(r, now)) throw Error("Voting is closed.");
  if (s.votes.some((v) => !v.removed)) throw Error("The overall position comes from the active comments.");
  if (action === "follow") {
    const leader = submissions.find((t) => t.round === r.id && t.id === follows);
    if (
      position(s) !== "no-vote" ||
      submissions.some((other) => other.round === s.round && other.follows === s.id) ||
      !leader ||
      leader.follows ||
      !s.organization ||
      s.organization !== leader.organization ||
      position(leader) === "no-vote"
    )
      throw Error("Select a participating member of the same voting organization.");
    return { ...s, follows: leader.id };
  }
  if (action === "negative") throw Error("A negative position requires a change request.");
  if (action !== "affirmative" && action !== "abstain" && action !== "no-vote")
    throw Error("Choose an overall position.");
  return { ...s, follows: undefined, explicit: action };
}

// The close snapshot and each subsequent submission are independent copies.
// Keep the link as evidence of the choice at close, never as a live dependency.
export function closePositions(r: Round, submissions: Submission[], feedback: Map<string, Feedback>, now: number) {
  if (r.phase !== "open" || !(now >= Date.parse(r.ends))) throw Error("The voting period has not ended.");
  const pool = submissions.filter((s) => s.round === r.id);
  return pool.map((s) => {
    const source = s.follows ? pool.find((t) => t.id === s.follows) : s;
    if (!source || source.follows || (s.follows && (!s.organization || s.organization !== source.organization)))
      throw Error("Check the linked submission before closing.");
    const votes = source.votes
      .filter((v) => !v.removed)
      .map((v) => {
        const version = feedback.get(v.issue)?.versionId;
        if (!version) throw Error("A feedback revision is missing at close.");
        return { ...v, version };
      });
    return { ...s, explicit: source.explicit, votes };
  });
}
