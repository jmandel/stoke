import { appointmentAsOf, appointmentRows, appointmentsAt, ballotRoles, appointments, owned, type BallotRole } from "./authority";
import { enroll } from "./cycles-operation";
import { taskToIssue } from "../model";
import { ballotForm, ballotQuery, definition, response, submission } from "./model";
import { closePositions, revise, type Action, type Submission, type Feedback } from "./rules";
import { scanAll } from "../scan";

export class BallotError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
type Write = { type: string; id: string; method: "PUT"; resource: any; ballot: true; ifMatch?: string };
export type IO = {
  read: (path: string) => Promise<any>;
  send: (writes: Write[]) => Promise<Response>;
  coordinate?: <T>(job: () => Promise<T>, scope?: string) => Promise<T>;
};
export const put = (resource: any, current?: any): Write => ({
  type: resource.resourceType,
  id: resource.id,
  method: "PUT",
  resource,
  ballot: true,
  ...(current ? { ifMatch: 'W/"' + current.meta.versionId + '"' } : {}),
});

// Keep only one local contender per lock scope in the native scheduling pool.
// All ballot mutations (votes, follows, register/leave, close, open, final,
// org seat designations, and cycles) share the "ballot-commands" scope so
// cross-round duplicate-vote checks and seat-revocation guards never race.
const tails = new Map<string, Promise<void>>();
export function ballotCommand(id: string, user: string, params: any, io: IO) {
  return serialize(() => perform(id, user, params, io), io.coordinate, "ballot-commands");
}
export function serialize<T>(action: () => Promise<T>, coordinate?: IO["coordinate"], scope = "ballot-commands") {
  const prev = tails.get(scope) ?? Promise.resolve();
  const pending = prev.then(() => (coordinate ? coordinate(action, scope) : action()));
  const next = pending.then(
    () => {},
    () => {},
  );
  tails.set(scope, next);
  next.finally(() => {
    if (tails.get(scope) === next) tails.delete(scope);
  });
  return pending;
}
async function perform(id: string, user: string, params: any, { read, send }: IO) {
  if (!user) throw new BallotError(401, "Choose an account");
  if (params?.resourceType !== "Parameters" || !Array.isArray(params.parameter))
    throw new BallotError(400, "Expected FHIR Parameters");
  const arg = (key: string) => params.parameter.find((p: any) => p.name === key);
  const action = arg("action")?.valueCode;
  const q = await read("Questionnaire/" + id);
  if (!q?.url || !q?.meta?.tag?.some((t: any) => t.code === "ballot")) throw new BallotError(404, "Ballot unavailable");
  const round = definition(q);
  if (arg("roundVersion")?.valueString !== q.meta.versionId) throw new BallotError(409, "Reload the current ballot");
  if (action === "register" || action === "leave") return enroll(q, user, action, arg, { read, send });
  const now = Date.now();
  const at = new Date(now).toISOString();
  if (["open", "close", "final"].includes(action)) {
    if (
      round.owner !== user ||
      (round.schedule && !(await ballotRoles(user, read, now)).some((r) => r.code === "coordinator"))
    )
      throw new BallotError(403, "Only the ballot coordinator can change the period");
    if (action === "open" && !round.schedule && round.phase === "registration" && now < Date.parse(round.ends))
      return send([put(ballotForm({ ...round, phase: "open" }), q)]);
    if (action === "final" && round.phase === "reconciling")
      return send([put(ballotForm({ ...round, phase: "final" }), q)]);
    if (action !== "close" || round.phase !== "open" || now < Date.parse(round.ends))
      throw new BallotError(409, "Check the ballot phase and scheduled cutoff before continuing.");
  }
  // Other rounds can already hold a vote on the same item, including an
  // effective vote via a source. This collection only covers demo responses.
  const raw = await registrations(read);
  const rows = raw.filter((r) => !r.id.endsWith("-close"));
  const submissions = rows.map(submission);
  const current = new Map(rows.map((r) => [r.id, r]));
  const authorized = (s: Submission, seats: any[]) => {
    if (!round.schedule && !s.authority) return;
    if (!activeSeat(s, seats))
      throw new BallotError(403, "A voting appointment changed. Contact the ballot coordinator.");
  };
  if (action === "close") {
    const pool = submissions.filter((s) => s.round === id);
    if (new Set(pool.map((s) => s.member)).size !== pool.length)
      throw new BallotError(409, "Resolve duplicate registrations before closing.");
    const issues = new Map<string, Feedback>();
    for (const s of pool) {
      for (const v of s.votes) {
        if (v.removed || issues.has(v.issue)) continue;
        const task = await read("Task/" + v.issue);
        if (!task) throw new BallotError(409, "A feedback item is unavailable");
        issues.set(v.issue, taskToIssue(task));
      }
    }
    const rowsAtClose = await appointmentRows(read);
    if (round.schedule && !owned(appointmentsAt(rowsAtClose, Date.now()), user).some(r => r.code === "coordinator"))
      throw new BallotError(403, "A current ballot coordinator appointment is required.");
    // Neither the voter nor the coordinator can repair a lapsed seat after the
    // cutoff. Record it instead of refusing to close the ballot for everyone.
    const cutoff = Date.parse(round.ends);
    const seats = new Map<string, any>();
    for (const s of pool) {
      const row = s.authority && !seats.has(s.authority) && rowsAtClose.find((r: any) => r.id === s.authority);
      if (!row) continue;
      try {
        seats.set(s.authority!, await appointmentAsOf(row, cutoff, read));
      } catch (e) {
        throw new BallotError(503, (e as Error).message);
      }
    }
    const ineligible = new Map<string, string>();
    for (const s of pool) {
      const reason = round.schedule || s.authority ? seatProblem(s, seats.get(s.authority ?? ""), cutoff) : undefined;
      if (reason) ineligible.set(s.id, reason);
    }
    let closed;
    try {
      closed = closePositions(round, submissions, issues, now, ineligible);
    } catch (e) {
      throw new BallotError(409, (e as Error).message);
    }
    const writes = [put(ballotForm({ ...round, phase: "reconciling" }), q)];
    for (const s of closed) {
      if (raw.some((r) => r.id === s.id + "-close"))
        throw new BallotError(409, "An original close record already exists");
      const original = current.get(s.id);
      const frozen = {
        ...s,
        policy: round.schedule?.policy || "Demo 1",
        returnVersion: original.meta.versionId,
        sourceVersion: s.follows ? current.get(s.follows)?.meta.versionId : undefined,
      };
      writes.push(put(response(frozen, user, at, true)), put(response(frozen, user, at), original));
    }
    return send(writes);
  }
  const mine = submissions.find((s) => s.round === id && s.member === user);
  if (!mine) throw new BallotError(403, "No registration for this ballot");
  const old = current.get(mine.id);
  // A replacement registration (or a different signed-in voter) can have
  // the same version. Never infer the confirmed registration from the actor.
  if (arg("registration")?.valueString !== mine.id || arg("submissionVersion")?.valueString !== old.meta.versionId)
    throw new BallotError(409, "Your ballot changed. Review the latest position.");
  const target = arg("follow")?.valueString;
  let source: Submission | undefined;
  if (action === "follow") {
    source = submissions.find(
      (s) => s.round === id && s.id === target && mine.organization && s.organization === mine.organization,
    );
    if (!source || arg("sourceVersion")?.valueString !== current.get(source.id).meta.versionId)
      throw new BallotError(409, "Review the current source before following.");
  }
  const refs = params.parameter.filter((p: any) => p.name === "feedback");
  const versions = params.parameter.filter((p: any) => p.name === "feedbackVersion");
  if (refs.length !== versions.length || refs.length > 100)
    throw new BallotError(400, "Provide up to 100 feedback items with their versions.");
  const issues: Feedback[] = [];
  for (const [index, param] of refs.entries()) {
    const ref = param?.valueReference?.reference;
    if (typeof ref !== "string" || !/^Task\/[A-Za-z0-9.-]{1,64}$/.test(ref))
      throw new BallotError(400, "Expected a feedback Task reference");
    const task = await read(ref);
    if (!task || versions[index]?.valueString !== task.meta.versionId)
      throw new BallotError(409, "Review the current issue before voting.");
    issues.push(taskToIssue(task));
  }
  // The authenticated member and confirmed registration above own the
  // frozen return even after the appointment expires or is reassigned.
  const adjusting = round.phase === "reconciling" && mine.returnVersion &&
    (action === "withdraw" || action === "retract");
  const seatRows = adjusting ? undefined : await appointmentRows(read);
  const commit = Date.now();
  if (seatRows) {
    const seats = appointmentsAt(seatRows, commit);
    authorized(mine, seats);
    if (source) authorized(source, seats);
  }
  const index = submissions.indexOf(mine);
  let next = mine;
  try {
    for (const issue of issues.length ? issues : [undefined]) {
      next = revise(round, submissions, user, commit, action as Action, issue, target);
      submissions[index] = next;
    }
  } catch (e) {
    throw new BallotError(422, (e as Error).message);
  }
  return send([put(response(next, user, new Date(commit).toISOString()), old)]);
}

async function registrations(read: IO["read"]) {
  const raw = await scanAll("QuestionnaireResponse?" + ballotQuery + "&_count=500", read);
  return raw.filter((q) => q.status !== "entered-in-error");
}
/** Why a seat gave its voter no vote at the cutoff, or undefined if it did. */
function seatProblem(s: Submission, seat: any, cutoff: number) {
  if (!seat) return "The voting appointment is no longer on record.";
  if (seat.active !== true) return "The voting seat was cancelled before voting closed.";
  if (!appointmentsAt([seat], cutoff).length) return "The voting appointment was not in effect when voting closed.";
  // Editing a seat gives it a new version. Only a change of voter, organization
  // or capacity takes away the vote.
  if (!owned([seat], s.member).some((r) => holdsSeat(s, r))) return "The voting seat was reassigned before voting closed.";
}
const holdsSeat = (s: Submission, r: BallotRole) =>
  r.code === "voter" &&
  r.id === s.authority &&
  (r.organization || undefined) === s.organization &&
  r.capacity === s.capacity;
function activeSeat(s: Submission, seats: any[]) {
  return owned(seats, s.member).some((r) => r.version === s.authorityVersion && holdsSeat(s, r));
}
// The issue workflow needs my submissions and cross-round duplicate checks.
// An immediate follower may have voted elsewhere through another source.
// effectiveSubmission follows a single edge, so retain those sources too.
function issueRows<T extends Submission>(user: string, rows: T[]) {
  const mine = new Set(rows.filter(s => s.member === user).map(s => s.id));
  const members = new Set([user]);
  for (const s of rows) if (s.follows && mine.has(s.follows)) members.add(s.member);
  const sources = new Set(rows.filter(s => members.has(s.member)).map(s => s.follows));
  return rows.filter(s => members.has(s.member) || sources.has(s.id));
}

export async function ballotAccess(user: string, read: IO["read"], issue = false) {
  if (issue) {
    // Only a hint to avoid loading every registration for a nonparticipant.
    // Never use the probe as authority for a command.
    const subject = encodeURIComponent("Practitioner/" + user);
    const result = await read("QuestionnaireResponse?" + ballotQuery +
      "&subject=" + subject + "&_count=1&_total=none&_elements=id");
    if (result?.resourceType !== "Bundle") throw Error("Ballot registration lookup failed");
    if (!result.entry?.length) return { roles: [], eligible: [], rows: [] };
  }
  const seats = await appointments(read, Date.now());
  const roles = owned(seats, user);
  const eligible: string[] = [];
  const voters = roles.filter(r => r.code === "voter");
  const orgs = new Set(voters.filter(r => r.organization).map(r => r.organization));
  const rows = (await registrations(read)).filter(q => !q.id.endsWith("-close"))
    .map(q => ({ ...submission(q), version: q.meta.versionId, authored: q.authored }));
  const relevant = issue ? issueRows(user, rows) : rows;
  for (const s of relevant) {
    const ownReturn = s.member === user && s.returnVersion;
    if (ownReturn || ((s.member === user || (s.organization && orgs.has(s.organization))) && activeSeat(s, seats)))
      eligible.push(s.id);
  }
  return issue ? { roles, eligible, rows: relevant } : { roles, eligible };
}
