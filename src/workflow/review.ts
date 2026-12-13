import { requestDate } from "../forms/requests";
import { NS, taskSpaceId, taskToIssue, type Issue } from "../model";

export const reviewIdentifier = NS + "/sid/review-request";
const system = NS + "/CodeSystem/task-input";
const versionPattern = /^Task\/([A-Za-z0-9.-]{1,64})\/_history\/([A-Za-z0-9.-]{1,64})$/;
const segment = (x: string) => /^[A-Za-z0-9.-]{1,64}$/.test(x) && x !== "." && x !== "..";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function scopeVersion(uri: unknown) {
  const m = typeof uri === "string" && versionPattern.exec(uri);
  if (m && segment(m[1]) && segment(m[2])) return { id: m[1], version: m[2], uri: uri as string };
}
export type ScopeVersion = NonNullable<ReturnType<typeof scopeVersion>>;
export interface ReviewRound {
  id: string;
  scope: ScopeVersion;
  groups: { id: string; name: string }[];
  question: string;
}
export function readReviewRequest(body: any) {
  if (body?.resourceType === "Parameters" && !Array.isArray(body.parameter)) throw Error("Expected review parameters.");
  const values = (name: string, key: string): any[] =>
    body?.resourceType === "Parameters"
      ? (body.parameter ?? []).filter((p: any) => p.name === name).map((p: any) => p[key])
      : body?.[name] === undefined
        ? []
        : [body[name]].flat();
  const one = (name: string, key: string) => {
    const xs = values(name, key);
    if (xs.length !== 1) throw Error("Supply one " + name + ".");
    return xs[0];
  };
  const id = one("reviewRound", "valueUuid");
  const scope = scopeVersion(one("reviewScope", "valueUri"));
  const question = one("reviewQuestion", "valueString");
  if (typeof id !== "string" || !id.startsWith("urn:uuid:") || !uuid.test(id.slice(9))) throw Error("A review needs a UUID request identifier.");
  if (!scope) throw Error("Choose an exact Task version for review.");
  if (typeof question !== "string" || !question.trim()) throw Error("Enter a review question.");
  const groups = values("reviewGroup", "valueReference")
    .map((g) => {
      const ref = g?.reference;
      if (typeof ref !== "string" || !ref.startsWith("Group/") || !segment(ref.slice(6)))
        throw Error("Each reviewer must be a Group reference.");
      return ref.slice(6) as string;
    })
    .sort();
  if (!groups.length || new Set(groups).size !== groups.length) throw Error("Choose one or more distinct review groups.");
  const dates = values("reviewDue", "valueDate");
  const due = dates.length ? requestDate(one("reviewDue","valueDate")) : undefined;
  if (dates.length && !due) throw Error("Supply reviewDue as a date.");
  return { id: id.slice(9), scope, question: question.trim(), groups, ...(due && {due}) };
}

// A HAPI Reference loses the version suffix. Keep the exact URI on each
// child alongside the original roster so even a missing Task is visible.
const kind = (code: string) => ({ coding: [{ system, code }] });
export const reviewInputs = (round: ReviewRound) => [
  { type: kind("review-round"), valueUuid: "urn:uuid:" + round.id },
  { type: kind("review-scope"), valueUri: round.scope.uri },
  { type: kind("review-question"), valueString: round.question },
  ...round.groups.map((g) => ({ type: kind("review-group"), valueReference: { reference: "Group/" + g.id, display: g.name } })),
];
const reviewCodes = new Set(["review-round", "review-scope", "review-question", "review-group"]);
const inputs = (task: any, code?: string): any[] =>
  (task?.input ?? []).filter(
    (i: any) => i.type?.coding?.some((c: any) => c.system === system && (code ? c.code === code : reviewCodes.has(c.code))),
  );
const ids = (task: any) => (task?.identifier ?? []).filter((x: any) => x.system === reviewIdentifier);
export function hasReviewData(task: any) {
  return inputs(task).length > 0 || ids(task).length > 0;
}
export function reviewOf(task: any): ReviewRound | undefined {
  const token = inputs(task, "review-round")[0]?.valueUuid;
  if (typeof token !== "string" || !token.startsWith("urn:uuid:")) return;
  const id = token.slice(9);
  const scope = scopeVersion(inputs(task, "review-scope")[0]?.valueUri);
  const question = inputs(task, "review-question")[0]?.valueString;
  const groups = inputs(task, "review-group").map((x) => ({ id: x.valueReference?.reference?.slice(6), name: x.valueReference?.display }));
  if (groups.some((g) => !g.id || !g.name)) return;
  if (!id || !uuid.test(id) || !scope || !groups.length || !question) return;
  return { id, scope, question, groups };
}
export function changedReview(before: any, after: any) {
  if (!hasReviewData(before) && !hasReviewData(after)) return false;
  const protectedFields = (t: any) => [ids(t), inputs(t), t.partOf, taskSpaceId(t), taskToIssue(t).type, t.requester?.reference];
  return JSON.stringify(protectedFields(before)) !== JSON.stringify(protectedFields(after));
}
export function groupedReviews(issues: Issue[]) {
  const rounds = new Map<string, { round: ReviewRound; requests: Map<string, Issue>; created: string }>();
  const separate: Issue[] = [];
  for (const issue of issues) {
    const round = reviewOf(issue.raw);
    if (!round) {
      separate.push(issue);
      continue;
    }
    const row = rounds.get(round.id) ?? { round, requests: new Map<string, Issue>(), created: issue.created };
    row.requests.set(issue.space, issue);
    rounds.set(round.id, row);
  }
  return { separate, rounds: Array.from(rounds.values()).sort((a, b) => b.created.localeCompare(a.created)) };
}
