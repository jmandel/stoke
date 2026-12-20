// Demo rules based on HJ 19136734, 19136736, 19136742 and 104574648.
// Imported ballot evidence is never an entitlement.
import type { Schedule } from "./cycles";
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
  schedule?: Schedule;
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
  authority?: string;
  authorityVersion?: string;
  capacity?: string;
  interest?: string;
  follows?: string;
  sourceVersion?: string;
  returnVersion?: string;
  policy?: string;
  /** Why this return was not counted at close. `returnVersion` still identifies what was cast. */
  ineligible?: string;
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
  return (
    (!r.schedule || r.schedule.state === "scheduled") &&
    r.phase === "open" &&
    Date.parse(r.opens) <= now &&
    now < Date.parse(r.ends)
  );
}
export function position(s: Submission): Position {
  const active = s.votes.filter((v) => !v.removed);
  if (active.some((v) => v.choice === "negative")) return "negative";
  return active.length ? "affirmative" : s.explicit;
}
// An unresolved live link has no effective position. A copied vote remains
// independent of its source throughout reconciliation, including after edits.
function linkedSubmission(s: Submission, rows: Submission[]): Submission | undefined {
  if (!s.follows || s.returnVersion) return s;
  const source = rows.find((t) => t.id === s.follows && t.round === s.round);
  if (
    !source ||
    source.member === s.member ||
    source.follows ||
    !s.organization ||
    s.organization !== source.organization ||
    position(source) === "no-vote"
  )
    return;
  return { ...s, explicit: source.explicit, votes: source.votes.filter((v) => !v.removed) };
}

// Direct and frozen votes take precedence over live copies. If two live
// links acquire the same item, use round id to break ties regardless of
// scan or close order. Inspect raw links to avoid recursive resolution.
export function effectiveSubmission(s: Submission, rows: Submission[]): Submission | undefined {
  const linked = linkedSubmission(s, rows);
  if (!linked || !s.follows || s.returnVersion) return linked;
  const conflicts = new Set<string>();
  for (const other of rows) {
    if (other.member !== s.member || other.round === s.round) continue;
    if (other.follows && !other.returnVersion && other.round > s.round) continue;
    for (const vote of linkedSubmission(other, rows)?.votes ?? [])
      if (!vote.removed) conflicts.add(vote.issue);
  }
  const votes = linked.votes.filter((v) => !conflicts.has(v.issue));
  // The source took part through its comments alone. A follower whose own votes
  // elsewhere displace all of them still took part, without a position.
  const explicit = linked.votes.length && !votes.length && linked.explicit === "no-vote" ? "abstain" : linked.explicit;
  return { ...linked, explicit, votes };
}

function duplicate(submissions: Submission[], row: Submission, issue: string) {
  return submissions.some(
    (other) =>
      other.member === row.member &&
      other.round !== row.round &&
      effectiveSubmission(other, submissions)?.votes.some((v) => v.issue === issue && !v.removed),
  );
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
  const mine = submissions.filter((s) => s.member === member && s.round === r.id);
  if (mine.length !== 1 || mine[0].follows || duplicate(submissions, mine[0], issue.id)) return [];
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

export type Action = Choice | Removal | "abstain" | "no-vote" | "follow" | "stop-follow";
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
  if (action === "stop-follow") {
    if (issue || !s.follows || !voting(r, now)) throw Error("There is no active link to stop.");
    return { ...s, follows: undefined, explicit: "no-vote" };
  }
  if (s.follows && r.phase === "open") throw Error("Stop following before voting independently.");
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
    // GOM review ballot withdrawal converts the last negative to affirmative.
    // A retraction removes the objection. An earlier withdrawal still counts.
    const last = votes.some((v) => v.removed === "withdraw") ? "affirmative" : "abstain";
    return { ...s, votes, explicit: votes.every((v) => v.removed) ? last : s.explicit };
  }
  if (!voting(r, now)) throw Error("Voting is closed.");
  if (s.votes.some((v) => !v.removed)) throw Error("The overall position comes from the active comments.");
  if (action === "follow") {
    const leader = submissions.find((t) => t.round === r.id && t.id === follows);
    if (
      s.member === leader?.member ||
      submissions.some((other) => other.round === s.round && other.follows === s.id) ||
      !leader ||
      leader.follows ||
      !s.organization ||
      s.organization !== leader.organization ||
      position(leader) === "no-vote"
    )
      throw Error("Select a participating member of the same voting organization.");
    if (leader.votes.some((v) => !v.removed && duplicate(submissions, s, v.issue)))
      throw Error("An item from this source already has your vote on another ballot.");
    return { ...s, follows: leader.id, explicit: "no-vote" };
  }
  if (action === "negative") throw Error("A negative position requires a change request.");
  if (action !== "affirmative" && action !== "abstain" && action !== "no-vote")
    throw Error("Choose an overall position.");
  if (action === "no-vote" && submissions.some((other) => other.round === s.round && other.follows === s.id))
    throw Error("Another voter is following your submission.");
  return { ...s, follows: undefined, explicit: action };
}

// The close snapshot and each subsequent submission are independent copies.
// Keep the link as evidence of the choice at close, never as a live dependency.
// A voter without a valid seat at the cutoff closes as no-vote, with the reason.
// Followers of that voter hold their own seats and keep the position they copied.
export function closePositions(
  r: Round,
  submissions: Submission[],
  feedback: Map<string, Feedback>,
  now: number,
  ineligible: ReadonlyMap<string, string> = new Map(),
): Submission[] {
  if (!voting(r, Date.parse(r.opens)) || !(now >= Date.parse(r.ends))) throw Error("The voting period has not ended.");
  const pool = submissions.filter((s) => s.round === r.id);
  return pool.map((s) => {
    const reason = ineligible.get(s.id);
    if (reason) return { ...s, explicit: "no-vote" as const, votes: [], ineligible: reason };
    const source = effectiveSubmission(s, submissions);
    if (!source) return { ...s, explicit: "no-vote" as const, votes: [] };
    if (!s.follows && source.votes.some((v) => !v.removed && duplicate(submissions, s, v.issue)))
      throw Error("Resolve duplicate votes across ballots before closing.");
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

// Report counts independently of the decision. Member composition, variances
// and unsupported negatives require staff review before any official result.
export function tally(pool: Submission[], level?: string) {
  const counts: Record<Position, number> = { affirmative: 0, negative: 0, abstain: 0, "no-vote": 0 };
  const interests = new Map<string, number>();
  for (const s of pool) {
    counts[position(s)]++;
    const interest = s.interest || "Unspecified";
    interests.set(interest, (interests.get(interest) || 0) + 1);
  }
  const returned = pool.length - counts["no-vote"];
  const deciding = counts.affirmative + counts.negative;
  const normative = level === "Normative" || level === "Reaffirmation";
  const threshold = normative ? 75 : level === "STU" || level === "Informative" ? 60 : undefined;
  return {
    counts,
    returned,
    deciding,
    interests,
    total: pool.length,
    threshold,
    approval: threshold && deciding ? (100 * counts.affirmative) / deciding : undefined,
    majority: normative ? returned * 2 > pool.length : undefined,
  };
}
