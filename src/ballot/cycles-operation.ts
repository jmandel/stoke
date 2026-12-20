import { scanAll } from "../scan";
import { appointmentRows, appointmentsAt, ballotRoles, owned } from "./authority";
import { ballotQuery, canonical, definition, response, submission } from "./model";
import { BallotError, put, serialize, type IO } from "./operation";
import { accepting, dates, interests, levels, states, validDates, type Cycle, type Draft } from "./cycles";
import { cycleId, cycleResource, listing, scheduledForm } from "./cycles-resource";

function check(ok: unknown, message: string, status = 422): asserts ok {
  if (!ok) throw new BallotError(status, message);
}
const validCode = (v: string) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9.-]{0,46}$/.test(v);
const filled = (v: unknown) => typeof v === "string" && !!v.trim() && v.length <= 500;
function safeLink(v: string) {
  if (!filled(v) || !URL.canParse(v)) return false;
  const url = new URL(v);
  return url.protocol === "https:" && !url.username && !url.password;
}
export function validateCycle(input: Cycle, published: boolean): Cycle {
  check(validCode(input?.code), "Use a cycle code with up to 47 letters, digits, dots or hyphens.");
  check([input.name, input.announcement, input.policy].every(filled), "Enter a name, announcement and policy edition.");
  check(
    typeof input.outOfCycle === "boolean" && validDates(input),
    "Check signup and voting dates. Signup must end by the start of voting.",
  );
  check(Array.isArray(input.ballots) && input.ballots.length <= 100, "Expected at most 100 ballots.");
  check(!published || input.ballots.length, "Add a ballot before publishing.");
  const used = new Set<string>();
  const ballots = input.ballots.map((b): Draft => {
    check(validCode(b?.code) && !used.has(b.code), "Each ballot needs a unique code up to 47 characters.");
    used.add(b.code);
    check(
      [b.title, b.specification, b.version, b.scope, b.group].every(filled),
      "Enter the specification, title, version, scope and group for " + b.code,
    );
    check(safeLink(b.packageUrl) && safeLink(b.trackerUrl), "Enter HTTPS package and tracker links for " + b.code);
    check(
      states.includes(b.state) && levels.includes(b.level) && typeof b.outOfCycle === "boolean",
      "Invalid ballot status or level.",
    );
    check(!b.dates || validDates(b.dates), "Invalid dates for " + b.code);
    check(
      typeof b.exception === "string" &&
        b.exception.length <= 500 &&
        (!(b.dates || b.state !== "scheduled" || b.outOfCycle) || filled(b.exception)),
      "Explain the exception for " + b.code,
    );
    const {
      title,
      specification,
      code,
      version,
      scope,
      level,
      group,
      packageUrl,
      trackerUrl,
      state,
      outOfCycle,
      exception,
    } = b;
    return {
      title,
      specification,
      code,
      version,
      scope,
      level,
      group,
      packageUrl,
      trackerUrl,
      state,
      outOfCycle,
      exception,
      ...(b.dates ? { dates: dates(b.dates) } : {}),
    };
  });
  const { code, name, announcement, policy, outOfCycle } = input;
  return { code, name, announcement, policy, outOfCycle, ...dates(input), ballots, published };
}
export async function cycleList(user: string, { read }: IO) {
  const roles = user ? await ballotRoles(user, read, Date.now()) : [];
  const staff = roles.some((r) => r.code === "coordinator");
  const cycles = (await scanAll("Basic?" + ballotQuery, read)).flatMap((b) => {
    const c = listing(b);
    return c && (c.published || (staff && c.owner === user)) ? [c] : [];
  });
  return { cycles, roles };
}
const roster = async (id: string, read: IO["read"]) =>
  (
    await scanAll("QuestionnaireResponse?" + ballotQuery + "&questionnaire=" + encodeURIComponent(canonical(id)), read)
  ).filter((q) => q.questionnaire === canonical(id) && !q.id.endsWith("-close"));

export function cycleCommand(user: string, params: any, { read, send, coordinate }: IO) {
  return serialize(async () => {
    check(
      user && (await ballotRoles(user, read, Date.now())).some((r) => r.code === "coordinator"),
      "A verified ballot coordinator is required.",
      403,
    );
    check(params?.resourceType === "Parameters" && Array.isArray(params.parameter), "Expected Parameters", 400);
    const arg = (key: string) => params.parameter.find((p: any) => p?.name === key);
    const action = arg("action")?.valueCode;
    check(["save", "publish", "amend"].includes(action), "Unknown schedule action", 400);
    let input;
    try {
      input = JSON.parse(arg("cycle")?.valueString);
    } catch {
      throw new BallotError(400, "Expected a cycle");
    }
    check(validCode(input?.code), "Invalid cycle code");
    const existing = await read("Basic/" + cycleId(input.code));
    const previous = listing(existing);
    check(!existing || previous?.owner === user, "Cycle code unavailable.", 409);
    check(previous?.revision === input.revision, "The cycle changed. Reload it before editing.", 409);
    if (action === "amend") {
      check(previous?.published, "Publish the cycle before amending a ballot.");
      const row = previous.ballots.find((b) => b.code === input.ballot);
      check(
        row && filled(input.reason) && validDates(input.dates) && states.includes(input.state),
        "Choose a ballot, dates, status and reason.",
      );
      const q = await read("Questionnaire/ballot-" + row.code);
      const round = definition(q);
      const now = new Date().toISOString();
      check(
        round.owner === user &&
          round.schedule?.cycle === previous.code &&
          round.phase === "open" &&
          row.state !== "cancelled" &&
          (row.state === "postponed" || now < round.ends),
        "The ballot is no longer amendable.",
        409,
      );
      if (row.state === "scheduled" && now >= round.opens)
        check(
          input.state === "scheduled" &&
            input.dates.opens === round.opens &&
            input.dates.signup === round.schedule.signup &&
            input.dates.cutoff === round.schedule.cutoff &&
            input.dates.ends > round.ends,
          "After opening, only an extension is allowed.",
        );
      else check(input.state !== "scheduled" || input.dates.opens > now, "Do not backdate a voting window.");
      const changed = { ...row, dates: dates(input.dates), state: input.state, exception: input.reason };
      const updated = validateCycle(
        { ...previous, ballots: previous.ballots.map((b) => (b === row ? changed : b)) },
        true,
      );
      // Basic and Questionnaire histories retain the prior dates and actor. The
      // affected count is public. Registrants see the reason on their ballot.
      const affected = (await roster(round.id, read)).filter((q) => q.status === "completed").length;
      const resource = cycleResource(updated, user);
      resource.extension.push({
        url: resource.extension[0].url + "-amendment",
        valueString: JSON.stringify({ at: now, actor: user, reason: input.reason, ballot: row.code, affected }),
      });
      return send([put(resource, existing), put(scheduledForm(updated, changed, user), q)]);
    }
    check(!previous?.published, "Published cycles require a schedule amendment.", 409);
    const cycle = validateCycle(input, action === "publish");
    const writes = [put(cycleResource(cycle, user), existing)];
    if (cycle.published)
      for (const row of cycle.ballots) {
        const q = scheduledForm(cycle, row, user);
        check(!(await read("Questionnaire/" + q.id)), "Ballot code already used: " + row.code, 409);
        writes.push(put(q));
      }
    return send(writes);
  }, coordinate);
}

// One committed registration per request gives bulk signups individual receipts.
// Called inside the same serialized queue as voting and schedule changes.
export async function enroll(q: any, user: string, action: string, arg: (key: string) => any, { read, send }: IO) {
  const round = definition(q);
  const raw = await roster(round.id, read);
  const active = raw.filter((r) => r.status === "completed");
  const rows = active.map(submission);
  const mine = rows.find((s) => s.member === user);
  const seats = await appointmentRows(read);
  const now = Date.now(),
    at = new Date(now).toISOString();
  if (action === "leave") {
    const old = active.find((s) => s.id === mine?.id);
    check(
      old &&
        old.id === arg("registration")?.valueString &&
        old.meta.versionId === arg("submissionVersion")?.valueString,
      "Review your current registration.",
      409,
    );
    check(round.schedule?.state === "cancelled" || accepting(round, now), "The signup window is closed.", 409);
    check(!rows.some((s) => s.follows === old.id), "Another voter is following your submission.", 409);
    return send([
      put({ ...old, status: "entered-in-error", authored: at, author: { reference: "Practitioner/" + user } }, old),
    ]);
  }
  check(action === "register", "Unsupported action.");
  const roles = owned(appointmentsAt(seats, now), user);
  const role = roles.find((r) => r.code === "voter" && r.id === arg("authority")?.valueString);
  check(
    role && role.version === arg("authorityVersion")?.valueString && role.capacity,
    "Confirm a current voting appointment with ballot staff.",
    403,
  );
  const interest = arg("interest")?.valueString;
  check(interests.includes(interest), "Select an interest class.");
  if (mine) {
    check(
      mine.authority === role.id && mine.authorityVersion === role.version && mine.interest === interest,
      "Check your existing registration and voting appointment.",
      409,
    );
    return Response.json({ status: "Already registered" });
  }
  check(accepting(round, now), "The signup window is closed.", 409);
  check(!rows.some((s) => s.authority === role.id), "This voting appointment is already registered.", 409);
  return send([
    put(
      response(
        {
          id: "ballot-" + crypto.randomUUID(),
          round: round.id,
          member: user,
          organization: role.organization || undefined,
          capacity: role.capacity,
          authority: role.id,
          authorityVersion: role.version,
          interest,
          explicit: "no-vote",
          votes: [],
        },
        user,
        at,
      ),
    ),
  ]);
}
