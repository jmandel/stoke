import { expect, test, setSystemTime } from "bun:test";
import { authoritySystem } from "./authority";
import { accepting, clock, periodLabel, validDates, dates } from "./cycles";
import { cycleCommand, cycleList, validateCycle } from "./cycles-operation";
import { cycleResource, listing, scheduledForm } from "./cycles-resource";
import { demoCycles } from "./cycles-seed";
import { definition, submission } from "./model";
import { ballotCommand, type IO } from "./operation";

const now = Date.now();
const fixture = demoCycles("staff", now);
const cycle = listing({ ...fixture[0], meta: { versionId: "1" } })!;
const q = scheduledForm(cycle, cycle.ballots[1], "staff");
test("synthetic schedule distinguishes exceptions from separate cycles and preserves dates", () => {
  const rounds = fixture.filter((r) => r.resourceType === "Questionnaire").map(definition);
  expect(rounds.map((r) => periodLabel(r, now))).toEqual([
    "Open for voting",
    "Accepting signups",
    "Accepting signups",
    "Accepting signups",
    "Postponed",
    "Accepting signups",
  ]);
  expect(rounds.filter((r) => r.schedule?.outOfCycle).length).toBe(1);
  expect(rounds[1].opens).toBe(cycle.opens);
  expect(rounds[3].opens).not.toBe(cycle.opens);
  const copy = validateCycle(cycle, true);
  expect(copy).toEqual(expect.objectContaining({ name: cycle.name, ballots: cycle.ballots }));
  expect(() => validateCycle({ ...cycle, ballots: [cycle.ballots[0], cycle.ballots[0]] }, true)).toThrow(
    /unique/,
  );
  expect(() =>
    validateCycle({ ...cycle, ballots: [{ ...cycle.ballots[0], packageUrl: "javascript:alert()" }] }, true),
  ).toThrow(/HTTPS/);
});
test("exact windows across both Eastern daylight saving transitions", () => {
  for (const [start, end, first, second] of [
    ["2027-03-14T06:59:59.000Z", "2027-03-14T07:00:00.000Z", "EST", "EDT"],
    ["2027-11-07T05:59:59.000Z", "2027-11-07T06:00:00.000Z", "EDT", "EST"],
  ]) {
    const d = { signup: start, cutoff: end, opens: end, ends: "2027-12-01T00:00:00.000Z" };
    expect(validDates(d)).toBe(true);
    expect(validDates({ ...d, cutoff: start })).toBe(false);
    const round = definition(scheduledForm({ ...cycle, ...d }, cycle.ballots[1], "staff"));
    expect(accepting(round, Date.parse(start) - 1)).toBe(false);
    expect(accepting(round, Date.parse(start))).toBe(true);
    expect(accepting(round, Date.parse(end) - 1)).toBe(true);
    expect(accepting(round, Date.parse(end))).toBe(false);
    expect(clock(start)).toContain(first);
    expect(clock(end)).toContain(second);
  }
});
function demo(voters = ["a", "b"]) {
  const records = new Map<string, any>();
  function add(r: any) {
    const key = r.resourceType + "/" + r.id;
    records.set(key, {
      ...r,
      meta: { ...r.meta, versionId: String(Number(records.get(key)?.meta.versionId || 0) + 1) },
    });
  }
  for (const user of ["staff", ...voters])
    add({
      resourceType: "PractitionerRole",
      id: "sim-ballot-" + user,
      active: true,
      practitioner: { reference: "Practitioner/" + user },
      code: [{ coding: [{ system: authoritySystem, code: user === "staff" ? "coordinator" : "voter" }] }],
      extension: [{ url: authoritySystem + "/capacity", valueCode: "individual" }],
    });
  const io: IO = {
    read: async (path) => {
      if (!path.includes("?")) return records.get(path);
      const [type, query] = path.split("?"),
        params = new URLSearchParams(query);
      const matches = [...records.values()].filter(
        (r) =>
          r.resourceType === type &&
          (!params.has("questionnaire") || r.questionnaire === params.get("questionnaire")),
      );
      return {
        resourceType: "Bundle",
        total: matches.length,
        entry: matches.map((resource) => ({ resource })),
      };
    },
    send: async (writes) => {
      for (const w of writes) add(w.resource);
      return Response.json({ ok: true });
    },
  };
  const command = (action: string, input: unknown, user = "staff") =>
    cycleCommand(
      user,
      {
        resourceType: "Parameters",
        parameter: [
          { name: "action", valueCode: action },
          { name: "cycle", valueString: JSON.stringify(input) },
        ],
      },
      io,
    );
  const signup = (user: string, authority = user, action = "register", registration = "") =>
    ballotCommand(
      q.id,
      user,
      {
        resourceType: "Parameters",
        parameter: [
          { name: "action", valueCode: action },
          { name: "authority", valueString: "sim-ballot-" + authority },
          { name: "authorityVersion", valueString: "1" },
          { name: "roundVersion", valueString: "1" },
          { name: "registration", valueString: registration },
          { name: "submissionVersion", valueString: "1" },
          { name: "interest", valueString: "Consumer" },
        ],
      },
      io,
    );
  return { records, io, add, command, signup };
}
test("only coordinator sees draft, publishes and amends one ballot with a checked revision", async () => {
  const { command, io } = demo();
  const input = validateCycle(cycle, true);
  await expect(command("save", input, "b")).rejects.toThrow(/coordinator/);
  await command("save", input);
  expect((await cycleList("a", io)).cycles).toHaveLength(0);
  const draft = (await cycleList("staff", io)).cycles[0];
  await command("publish", draft);
  await expect(command("save", draft)).rejects.toThrow(/changed/);
  const saved = (await cycleList("", io)).cycles[0];
  const change = {
    code: saved.code,
    revision: saved.revision,
    ballot: cycle.ballots[1].code,
    dates: dates(saved),
    state: "postponed",
  };
  await expect(command("amend", change)).rejects.toThrow(/reason/);
  await command("amend", { ...change, reason: "Test change" });
  expect(definition(await io.read("Questionnaire/" + q.id)).schedule?.state).toBe("postponed");
  expect((await cycleList("", io)).cycles[0].ballots[2].state).toBe("scheduled");
});
test("signup stays open beyond the old demo cutoff of twelve voters", async () => {
  const voters = Array.from({ length: 15 }, (_, i) => "voter-" + i);
  const { signup, add, records } = demo(voters);
  add(q);
  await Promise.all(voters.map(user => signup(user)));
  const active = [...records.values()].filter(r => r.status === "completed").map(submission);
  expect(active.map(s => s.member).sort()).toEqual([...voters].sort());
});

test("legacy limits cannot block eligible voters or persist through cycle edits", async () => {
  const { signup, add, records } = demo();
  const row = { ...cycle.ballots[1], seats: 1 };
  const legacy = { ...cycle, ballots: [row] };
  const form = scheduledForm(legacy, row, "staff");
  expect(JSON.stringify(form)).toContain('seats');
  expect(definition(form).schedule).not.toHaveProperty("seats");
  expect(listing(cycleResource(legacy, "staff"))!.ballots[0]).not.toHaveProperty("seats");
  expect(validateCycle(legacy, true).ballots[0]).not.toHaveProperty("seats");
  add(form);
  await expect(signup("a", "b")).rejects.toThrow(/appointment/);
  await Promise.all([signup("a"), signup("b")]);
  expect(await (await signup("a")).json()).toEqual({ status: "Already registered" });
  const active = () => [...records.values()].filter((r) => r.status === "completed").map(submission);
  expect(active().map((s) => s.member).sort()).toEqual(["a", "b"]);
  const registration = active().find((s) => s.member === "a")!;
  expect(registration).toMatchObject({
    member: "a",
    authority: "sim-ballot-a",
    interest: "Consumer",
    explicit: "no-vote",
  });
  await expect(signup("a", "a", "leave", "stale")).rejects.toThrow(/current registration/);
  await signup("a", "a", "leave", registration.id);
  await signup("b");
  expect(active().map((s) => s.member)).toEqual(["b"]);
});

test("signup rejects stale appointments, future or expired windows, and postponed ballots", async () => {
  for (const state of ["upcoming", "expired", "postponed", "revoked"]) {
    const { signup, add, records } = demo();
    const row = cycle.ballots[1];
    const schedule =
      state === "expired"
        ? cycle.ballots[0].dates
        : state === "upcoming"
          ? { ...dates(cycle), signup: new Date(now + 86400000).toISOString() }
          : undefined;
    add(
      scheduledForm(
        cycle,
        { ...row, dates: schedule, state: state === "postponed" ? "postponed" : "scheduled" },
        "staff",
      ),
    );
    if (state === "revoked") add({ ...records.get("PractitionerRole/sim-ballot-a"), active: false });
    await expect(signup("a")).rejects.toThrow(state === "revoked" ? /appointment/ : /window/);
    expect([...records.values()].some((r) => r.resourceType === "QuestionnaireResponse")).toBe(false);
  }
});

test("one published ballot uses the same registration from signup through final close", async () => {
  const { records, command, signup, io } = demo();
  const round = () => records.get("Questionnaire/" + q.id);
  const returns = () => [...records.values()].filter((r) => r.resourceType === "QuestionnaireResponse");
  const act = (action: string, user = "staff") =>
    ballotCommand(
      q.id,
      user,
      {
        resourceType: "Parameters",
        parameter: [
          { name: "action", valueCode: action },
          { name: "roundVersion", valueString: round().meta.versionId },
          { name: "registration", valueString: returns()[0]?.id },
          { name: "submissionVersion", valueString: returns()[0]?.meta.versionId },
        ],
      },
      io,
    );
  // Move only Bun's test clock. The dates and questionnaire version stay fixed.
  const at = (instant: string, delta = 0) => setSystemTime(new Date(Date.parse(instant) + delta));
  try {
    at(cycle.signup, -1);
    await command("publish", validateCycle(cycle, true));
    await expect(signup("a")).rejects.toThrow("closed");
    at(cycle.signup);
    await signup("a");
    const registered = returns()[0].id;
    expect(submission(returns()[0]).explicit).toBe("no-vote");
    at(cycle.cutoff, -1);
    await expect(act("affirmative", "a")).rejects.toThrow();
    at(cycle.cutoff);
    await expect(signup("b")).rejects.toThrow("closed");
    at(cycle.opens);
    await act("affirmative", "a");
    expect(submission(returns()[0]).explicit).toBe("affirmative");
    at(cycle.ends, -1);
    await expect(act("close")).rejects.toThrow("cutoff");
    at(cycle.ends);
    await expect(act("abstain", "a")).rejects.toThrow();
    await act("close");
    expect(definition(round()).phase).toBe("reconciling");
    const frozen = records.get("QuestionnaireResponse/" + registered + "-close");
    expect(submission(frozen).explicit).toBe("affirmative");
    await act("final");
    expect(definition(round()).phase).toBe("final");
    expect(returns()).toHaveLength(2);
    expect(records.get("QuestionnaireResponse/" + registered + "-close")).toEqual(frozen);
  } finally {
    setSystemTime();
  }
});

test("re-enrollment invalidates the previous confirmation and only one competing vote commits", async () => {
  const { records, signup, io, add } = demo();
  add(q);
  const current = () => [...records.values()].find(r => r.status === "completed");
  const vote = (registration: string, action: string) => ballotCommand(q.id, "a", {
    resourceType: "Parameters",
    parameter: [
      { name: "action", valueCode: action },
      { name: "roundVersion", valueString: "1" },
      { name: "registration", valueString: registration },
      { name: "submissionVersion", valueString: "1" },
    ],
  }, io);
  try {
    setSystemTime(new Date(cycle.signup));
    await signup("a");
    const first = current().id;
    await signup("a", "a", "leave", first);
    await signup("a");
    const second = current().id;
    expect(second).not.toBe(first);
    setSystemTime(new Date(cycle.opens));
    await expect(vote(first, "affirmative")).rejects.toMatchObject({ status: 409 });
    expect(submission(current()).explicit).toBe("no-vote");
    const competing = await Promise.allSettled([vote(second, "affirmative"), vote(second, "abstain")]);
    expect(competing[0].status).toBe("fulfilled");
    expect(competing[1]).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect(current().meta.versionId).toBe("2");
    expect(submission(current()).explicit).toBe("affirmative");
  } finally {
    setSystemTime();
  }
});

test("signup checks the appointment after the final role lookup", async () => {
  const { records, signup, io, add } = demo();
  add(q);
  const expiry = new Date(Date.parse(cycle.signup) + 60000);
  records.get("PractitionerRole/sim-ballot-a").period = { end: expiry.toISOString() };
  const read = io.read;
  io.read = async path => {
    const result = await read(path);
    if (path.startsWith("PractitionerRole?")) setSystemTime(expiry);
    return result;
  };
  try {
    setSystemTime(new Date(cycle.signup));
    await expect(signup("a")).rejects.toMatchObject({ status: 403 });
    expect([...records.values()].some(r => r.resourceType === "QuestionnaireResponse")).toBe(false);
  } finally {
    setSystemTime();
  }
});
