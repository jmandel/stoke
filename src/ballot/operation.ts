import { taskToIssue } from "../model";
import { ballotForm, ballotQuery, canonical, definition, response, submission } from "./model";
import { closePositions, revise, type Action, type Feedback } from "./rules";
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
type IO = { read: (path: string) => Promise<any>; send: (writes: Write[]) => Promise<Response> };
const put = (resource: any, current?: any): Write => ({
  type: resource.resourceType,
  id: resource.id,
  method: "PUT",
  resource,
  ballot: true,
  ...(current ? { ifMatch: 'W/"' + current.meta.versionId + '"' } : {}),
});

// The local proxy serializes commands across overlapping rounds. Re-read the
// roster and feedback inside the queue. HAPI also checks the written versions.
let tail = Promise.resolve();
export function ballotCommand(id: string, user: string, params: any, io: IO) {
  const pending = tail.then(() => perform(id, user, params, io));
  tail = pending.then(
    () => {},
    () => {},
  );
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
  const now = Date.now(),
    at = new Date(now).toISOString();
  if (["open", "close", "final"].includes(action)) {
    if (round.owner !== user) throw new BallotError(403, "Only the round coordinator can change the period");
    if (action === "open" && round.phase === "registration")
      return send([
        put(ballotForm({ ...round, phase: "open", opens: at, ends: new Date(now + 7 * 86400000).toISOString() }), q),
      ]);
    if (action === "final" && round.phase === "reconciling")
      return send([put(ballotForm({ ...round, phase: "final" }), q)]);
    if (action !== "close" || round.phase !== "open") throw new BallotError(409, "The ballot phase has changed");
  }
  // Follow and close need the round roster. Other actions need only this
  // member's submissions across rounds to prevent duplicate feedback links.
  const scope =
    action === "close" || action === "follow"
      ? "questionnaire=" + encodeURIComponent(canonical(id))
      : "subject=Practitioner/" + user;
  const raw = await scanAll("QuestionnaireResponse?" + ballotQuery + "&" + scope + "&_count=500", read);
  const rows = raw.filter((r) => !r.id.endsWith("-close"));
  const submissions = rows.map(submission);
  if (action === "close") {
    const issues = new Map<string, Feedback>();
    for (const s of submissions.filter((s) => s.round === id))
      for (const v of s.votes) {
        if (v.removed || issues.has(v.issue)) continue;
        const task = await read("Task/" + v.issue);
        if (!task) throw new BallotError(409, "A feedback item is unavailable");
        issues.set(v.issue, taskToIssue(task));
      }
    // Advancing the clock is an explicit coordinator action in this simulation.
    const ended = { ...round, ends: now < Date.parse(round.ends) ? at : round.ends };
    const closed = closePositions(ended, submissions, issues, now);
    const writes = [put(ballotForm({ ...ended, phase: "reconciling" }), q)];
    for (const s of closed) {
      if (raw.some((r) => r.id === s.id + "-close"))
        throw new BallotError(409, "An original close record already exists");
      writes.push(
        put(response(s, user, at, true)),
        put(
          response(s, user, at),
          rows.find((r) => r.id === s.id),
        ),
      );
    }
    return send(writes);
  }
  const mine = submissions.find((s) => s.round === id && s.member === user);
  if (action === "register") {
    if (round.phase !== "registration" || mine)
      throw new BallotError(409, "Registration is closed or you already have a submission.");
    const registration = {
      id: "ballot-" + crypto.randomUUID(),
      round: id,
      member: user,
      explicit: "no-vote" as const,
      votes: [],
    };
    return send([put(response(registration, user, at))]);
  }
  if (!mine) throw new BallotError(403, "No registration for this ballot");
  const old = rows.find((r) => r.id === mine.id);
  if (arg("submissionVersion")?.valueString !== old.meta.versionId)
    throw new BallotError(409, "Your ballot changed. Review the latest position.");
  let issue: Feedback | undefined;
  if (arg("feedback")) {
    const ref = arg("feedback")?.valueReference?.reference;
    if (typeof ref !== "string" || !/^Task\/[A-Za-z0-9.-]{1,64}$/.test(ref))
      throw new BallotError(400, "Expected a feedback Task reference");
    const task = await read(ref);
    if (!task || arg("feedbackVersion")?.valueString !== task.meta.versionId)
      throw new BallotError(409, "Review the current issue before voting.");
    issue = taskToIssue(task);
  }
  try {
    const next = revise(round, submissions, user, Date.now(), action as Action, issue, arg("follow")?.valueString);
    return send([put(response(next, user, at), old)]);
  } catch (e) {
    throw new BallotError(422, (e as Error).message);
  }
}
