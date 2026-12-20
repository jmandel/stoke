import { test, expect, setSystemTime } from "bun:test";
import { CS_STATE, CS_ISSUE_TYPE, EXT, taskToIssue } from "../model";
import { authoritySystem, designate } from "./authority";
import { demoCycles } from "./cycles-seed";
import { response, submission, definition } from "./model";
import { ballotCommand, ballotAccess, type IO } from "./operation";
import { effectiveSubmission, eligibleChoices, position, tally } from "./rules";

function fixture() {
  const now = Date.now();
  const db = new Map<string, any>();
  function add(resource: any) {
    const key = resource.resourceType + "/" + resource.id;
    const meta = { ...resource.meta, versionId: String(Number(db.get(key)?.meta.versionId || 0) + 1) };
    db.set(key, { ...resource, meta });
  }
  const id = "ballot-us-core-cycle";
  add(demoCycles("chair", now).find((q) => q.id === id));
  const form = db.get("Questionnaire/" + id);
  for (const member of ["chair", "a", "b", "c"]) {
    const authority = "sim-ballot-" + member;
    const organization = member === "c" ? "other" : "example";
    add({
      resourceType: "PractitionerRole",
      id: authority,
      active: true,
      practitioner: { reference: "Practitioner/" + member },
      organization: { reference: "Organization/" + organization },
      code: [{ coding: [{ system: authoritySystem, code: member === "chair" ? "coordinator" : "voter" }] }],
      extension: [{ url: authoritySystem + "/capacity", valueCode: "affiliate" }],
    });
    if (member !== "chair")
      add(
        response(
          {
            id: "ballot-" + member,
            member,
            round: id,
            authority,
            authorityVersion: "1",
            capacity: "affiliate",
            organization,
            interest: "Producer",
            explicit: "no-vote",
            votes: [],
          },
          "chair",
          new Date(now).toISOString(),
        ),
      );
  }
  for (const key of ["x", "y"]) {
    add({
      resourceType: "Task",
      id: key,
      code: { coding: [{ system: CS_ISSUE_TYPE, code: "change-request" }] },
      businessStatus: { coding: [{ system: CS_STATE, code: "triaged" }] },
      extension: [
        { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } },
        {
          url: EXT.issueField,
          extension: [
            { url: "key", valueCode: "specification" },
            { url: "value", valueString: "FHIR-us-core" },
          ],
        },
      ],
    });
  }
  const io: IO = {
    read: async (path) => {
      if (!path.includes("?")) return db.get(path);
      const entry = [...db.values()]
        .filter((r) => r.resourceType === path.split("?")[0])
        .map((resource) => ({ resource }));
      return { resourceType: "Bundle", total: entry.length, entry };
    },
    send: async (writes) => {
      for (const w of writes) {
        const old = db.get(w.type + "/" + w.id);
        expect(w.ifMatch).toBe(old ? 'W/"' + old.meta.versionId + '"' : undefined);
        add(w.resource);
      }
      return Response.json({ ok: true });
    },
  };
  const raw = (member: string) => db.get("QuestionnaireResponse/ballot-" + member);
  const row = (member: string) => submission(raw(member));
  function act(user: string, action: string, issues: string[] = [], params: Record<string, string> = {}) {
    const values = {
      roundVersion: db.get("Questionnaire/" + id).meta.versionId,
      registration: raw(user)?.id,
      submissionVersion: raw(user)?.meta.versionId,
      ...params,
    };
    return ballotCommand(
      id,
      user,
      {
        resourceType: "Parameters",
        parameter: [
          { name: "action", valueCode: action },
          ...Object.entries(values).map(([name, valueString]) => ({ name, valueString })),
          ...issues.flatMap((i) => [
            { name: "feedback", valueReference: { reference: "Task/" + i } },
            { name: "feedbackVersion", valueString: db.get("Task/" + i)?.meta.versionId },
          ]),
        ],
      },
      io,
    );
  }
  return { db, io, act, form, row, raw };
}

test("bulk revisions commit atomically and stale appointments fail closed", async () => {
  const { act, row, db, io } = fixture();
  expect((await ballotAccess("a", io.read)).eligible).toEqual(["ballot-a", "ballot-b"]);
  await expect(act("a", "negative", ["x", "missing"])).rejects.toThrow("current issue");
  expect(row("a").votes).toHaveLength(0);
  await act("a", "negative", ["x", "y"]);
  expect(row("a").votes).toHaveLength(2);
  await expect(act("a", "unvote", ["x"], { submissionVersion: "1" })).rejects.toThrow("changed");
  db.get("PractitionerRole/sim-ballot-a").meta.versionId = "2";
  await expect(act("a", "unvote", ["x"])).rejects.toThrow("appointment");
  expect((await ballotAccess("b", io.read)).eligible).toEqual(["ballot-b"]);
});

test("a source cannot return to no-vote until the follower stops", async () => {
  const { act, row, form } = fixture();
  await act("a", "affirmative");
  await expect(act("b", "follow", [], { follow: "ballot-a", sourceVersion: "1" })).rejects.toThrow("current source");
  await expect(act("c", "follow", [], { follow: "ballot-a", sourceVersion: "2" })).rejects.toThrow();
  await act("b", "follow", [], { follow: "ballot-a", sourceVersion: "2" });
  await expect(act("b", "negative", ["x"])).rejects.toThrow("Stop following");
  await act("b", "stop-follow");
  expect(row("b").follows).toBeUndefined();
  await act("b", "follow", [], { follow: "ballot-a", sourceVersion: "2" });
  await expect(act("a", "no-vote")).rejects.toThrow("following");
  expect(position(row("a"))).toBe("affirmative");
  await act("b", "stop-follow");
  await act("a", "no-vote");
  expect(position(row("a"))).toBe("no-vote");
});

function schedule(form: any, changes: object) {
  const ext = form.extension.find((e: any) => e.url.endsWith("ballot-schedule"));
  ext.valueString = JSON.stringify({ ...JSON.parse(ext.valueString), ...changes });
}

test("leave cannot strand an active follower during signup", async () => {
  const { act, form, raw } = fixture();
  await act("a", "affirmative");
  await act("b", "follow", [], { follow: "ballot-a", sourceVersion: "2" });
  schedule(form, { cutoff: new Date(Date.now() + 60000).toISOString() });
  await expect(act("a", "leave")).rejects.toThrow("following");
  expect(raw("a").status).toBe("completed");
  await act("b", "leave");
  await act("a", "leave");
  expect(raw("a").status).toBe("entered-in-error");
});

for (const missing of [true, false]) {
  test("close freezes a legacy link as no-vote when its source " + (missing ? "left" : "returned to no-vote"), async () => {
    const { act, raw, row, form } = fixture();
    const original = raw("a");
    await act("a", "affirmative");
    await act("b", "follow", [], { follow: "ballot-a", sourceVersion: "2" });
    if (missing) raw("a").status = "entered-in-error";
    else raw("a").item = original.item;
    form.effectivePeriod.end = new Date().toISOString();
    await act("chair", "close");
    for (const member of ["b", "b-close"]) {
      expect(row(member)).toMatchObject({ follows: "ballot-a", explicit: "no-vote", votes: [], returnVersion: "2" });
      expect(row(member).sourceVersion).toBe(missing ? undefined : "2");
    }
  });
}

test("delayed close checks voter seats at cutoff and coordinator authority at close", async () => {
  const { act, db, form, row } = fixture();
  await act("a", "affirmative");
  const end = Date.now();
  form.effectivePeriod.end = new Date(end).toISOString();
  const voter = db.get("PractitionerRole/sim-ballot-a");
  const chair = db.get("PractitionerRole/sim-ballot-chair");
  chair.period = { end: new Date(end + 1000).toISOString() };
  try {
    setSystemTime(new Date(end + 2000));
    await expect(act("chair", "close")).rejects.toThrow("coordinator");
    chair.period = undefined;
    voter.period = { end: new Date(end - 1000).toISOString() };
    voter.period = { end: new Date(end + 1000).toISOString() };
    await act("chair", "close");
    expect(position(row("a-close"))).toBe("affirmative");
    expect(row("a-close").ineligible).toBeUndefined();
  } finally {
    setSystemTime();
  }
});

for (const [name, change] of Object.entries<(seat: any, end: number) => void>({
  "not in effect": (seat, end) => (seat.period = { end: new Date(end - 1000).toISOString() }),
  cancelled: (seat) => (seat.active = false),
  reassigned: (seat) => (seat.practitioner.reference = "Practitioner/c"),
  "no longer on record": (seat) => (seat.id = "sim-ballot-elsewhere"),
})) {
  test(`a seat ${name} at the cutoff closes as an auditable no-vote without blocking others`, async () => {
    const { act, db, form, row, raw } = fixture();
    await act("a", "negative", ["x"]);
    await act("b", "follow", [], { follow: "ballot-a", sourceVersion: "2" });
    await act("c", "affirmative");
    const end = Date.now();
    form.effectivePeriod.end = new Date(end).toISOString();
    const seat = db.get("PractitionerRole/sim-ballot-a");
    change(seat, end);
    // The voter still cannot act, and only the coordinator can close.
    await expect(act("a", "close")).rejects.toMatchObject({ status: 403 });
    await act("chair", "close");
    for (const id of ["a", "a-close"]) {
      expect(position(row(id))).toBe("no-vote");
      expect(row(id).votes).toEqual([]);
      expect(row(id).ineligible).toContain(name);
      expect(row(id).returnVersion).toBe("2");
    }
    // The follower holds a valid seat and keeps the position it copied.
    expect(position(row("b-close"))).toBe("negative");
    expect(row("b-close").ineligible).toBeUndefined();
    expect(position(row("c-close"))).toBe("affirmative");
    expect(tally(["a-close", "b-close", "c-close"].map(row)).counts["no-vote"]).toBe(1);
    expect(definition(db.get("Questionnaire/" + form.id)).phase).toBe("reconciling");
    await expect(act("a", "withdraw", ["x"])).rejects.toMatchObject({ status: 422 });
    expect(raw("a").meta.versionId).toBe("3");
  });
}

test("a seat changed after the cutoff, or edited without changing its holder, still counts", async () => {
  const { act, db, io, form, row } = fixture();
  await act("a", "affirmative");
  await act("b", "affirmative");
  const end = Date.now();
  form.effectivePeriod.end = new Date(end).toISOString();
  const time = (offset: number) => new Date(end + offset).toISOString();
  const a = db.get("PractitionerRole/sim-ballot-a");
  const cancelled = { ...a, active: false, meta: { versionId: "2", lastUpdated: time(1000) } };
  db.set("PractitionerRole/sim-ballot-a", cancelled);
  db.get("PractitionerRole/sim-ballot-b").meta = { versionId: "2", lastUpdated: time(-1000) };
  // Failing to read the earlier seat must not cost the voter the vote.
  await expect(act("chair", "close")).rejects.toMatchObject({ status: 503 });
  const read = io.read;
  io.read = async (path) =>
    path.startsWith("PractitionerRole/sim-ballot-a/_history")
      ? { resourceType: "Bundle", type: "history", entry: [
          { resource: cancelled, response: { lastModified: time(1000) } },
          { resource: a, response: { lastModified: time(-9000) } },
        ] }
      : read(path);
  await act("chair", "close");
  for (const id of ["a-close", "b-close"]) {
    expect(position(row(id))).toBe("affirmative");
    expect(row(id).ineligible).toBeUndefined();
  }
});

test("reassignment preserves the original voter's frozen withdrawal rights", async () => {
  const { act, db, io, form, row } = fixture();
  await act("a", "negative", ["x", "y"]);
  form.effectivePeriod.end = new Date().toISOString();
  await act("chair", "close");
  const seat = db.get("PractitionerRole/sim-ballot-a");
  seat.practitioner.reference = "Practitioner/replacement";
  seat.meta.versionId = "2";
  db.get("Task/x").businessStatus.coding[0].code = "applied";
  for (const issue of [true, false])
    expect((await ballotAccess("a", io.read, issue)).eligible).toContain("ballot-a");
  await expect(act("replacement", "withdraw", ["x"], { registration: "ballot-a" })).rejects.toMatchObject({ status: 403 });
  await expect(act("a", "withdraw", ["x"], { submissionVersion: "1" })).rejects.toThrow("changed");
  await act("a", "withdraw", ["x"]);
  await act("a", "retract", ["y"]);
  expect(position(row("a"))).toBe("affirmative");
  expect(position(row("a-close"))).toBe("negative");
});

test("cancellation releases a registered seat without requiring leave", async () => {
  const { db, io, form, act, raw } = fixture();
  const contact = structuredClone(db.get("PractitionerRole/sim-ballot-chair"));
  contact.id = "sim-ballot-contact";
  contact.code[0].coding[0].code = "key-contact";
  db.set("PractitionerRole/" + contact.id, contact);
  const release = () => designate("chair", { parameter: [
    { name: "seat", valueString: "sim-ballot-a" },
    { name: "version", valueString: "1" },
    { name: "member", valueString: "" },
  ] }, io.read, Date.now());
  expect((await release()).error).toContain("active registration");
  schedule(form, { state: "postponed" });
  expect((await release()).error).toContain("active registration");
  schedule(form, { state: "cancelled" });
  expect((await release()).write?.id).toBe("sim-ballot-a");
  await act("a", "leave");
  expect(raw("a").status).toBe("entered-in-error");
});

test("close retains the schedule and freezes each participant's original return before independent adjustments", async () => {
  const { act, row, db, form } = fixture();
  await expect(act("chair", "close")).rejects.toThrow("cutoff");
  await act("a", "negative", ["x", "y"]);
  await act("b", "follow", [], { follow: "ballot-a", sourceVersion: "2" });
  form.effectivePeriod.end = new Date().toISOString();
  await act("chair", "close");
  const atClose = definition(db.get("Questionnaire/" + form.id));
  expect(atClose.schedule).toEqual(definition(form).schedule);
  expect(atClose.ends).toBe(form.effectivePeriod.end);
  expect(row("b-close").sourceVersion).toBe("2");
  expect(row("b-close").returnVersion).toBe("2");
  expect(row("b-close").policy).toBe(atClose.schedule!.policy);
  expect(tally(["a-close", "b-close", "c-close"].map(row), "STU").counts).toEqual({
    negative: 2,
    affirmative: 0,
    "no-vote": 1,
    abstain: 0,
  });
  for (const i of ["x", "y"]) {
    db.get("Task/" + i).businessStatus.coding[0].code = "resolved-change-required";
    await act("b", "withdraw", [i]);
    expect(position(row("b"))).toBe(i === "x" ? "negative" : "affirmative");
  }
  expect(position(row("a"))).toBe("negative");
  expect(position(row("b-close"))).toBe("negative");
  expect(position(effectiveSubmission(row("b"), [row("a")])!)).toBe("affirmative");
  const report = tally(["a", "b", "c"].map(row), "Normative");
  expect(report.approval).toBe(50);
  expect(report.majority).toBeTrue();
  expect(tally(["a", "b", "c"].map(row), "Comment-only").approval).toBeUndefined();
  await act("chair", "final");
  await expect(act("a", "withdraw", ["x"])).rejects.toThrow("unavailable");
});

test("postponed and cancelled rounds reject voting and administrative close", async () => {
  for (const state of ["postponed", "cancelled"]) {
    const { act, form } = fixture();
    const extension = form.extension.find((e: any) => e.url.endsWith("ballot-schedule"));
    extension.valueString = JSON.stringify({ ...JSON.parse(extension.valueString), state });
    await expect(act("a", "affirmative")).rejects.toThrow("closed");
    form.effectivePeriod.end = new Date().toISOString();
    await expect(act("chair", "close")).rejects.toThrow();
  }
});

test("a follower with another live source cannot block negatives or copy duplicate items", async () => {
  const { act, db, io, row, form } = fixture();
  await act("a", "affirmative");
  await act("b", "follow", [], {follow:"ballot-a", sourceVersion:"2"});
  const other = "ballot-else";
  const leader = {...row("a"), member:"d", id:"else-d", round:other,
    votes:[{issue:"x",version:"1",choice:"negative" as const}]};
  const follower = {...row("b"), id:"else-b", round:other, follows:leader.id};
  for (const s of [leader, follower]) {
    const q = response(s, "chair", new Date().toISOString());
    db.set("QuestionnaireResponse/" + s.id, {...q, meta: {...q.meta, versionId:"1"}});
  }
  const access = await ballotAccess("a", io.read, true);
  expect(access.rows?.map(s => s.id).sort()).toEqual(["ballot-a","ballot-b","else-b","else-d"]);
  const feedback = (id: string) => taskToIssue(db.get("Task/" + id));
  const choices = (id: string) => eligibleChoices(definition(form), access.rows!, "a", feedback(id), Date.now());
  expect(choices("x")).toContain("negative");
  expect(choices("y")).toEqual(["affirmative","negative"]);
  await act("a", "negative", ["x", "y"]);
  const asFollower = await ballotAccess("b", io.read, true);
  expect(asFollower.rows?.find(s => s.id === "ballot-a")?.explicit).toBe("affirmative");
  expect(asFollower.eligible).toContain("ballot-a");
  expect(effectiveSubmission(row("b"), asFollower.rows!)?.votes.map(v => v.issue)).toEqual(["y"]);
  form.effectivePeriod.end = new Date().toISOString();
  await act("chair", "close");
  expect(row("a-close").votes.map(v => v.issue)).toEqual(["x", "y"]);
  expect(row("b-close").votes.map(v => v.issue)).toEqual(["y"]);
});

test("empty registration probe skips full scans, but a transport failure is an error", async () => {
  let calls = 0;
  const context = await ballotAccess("nonparticipant", async path => {
    calls++;
    const query = new URLSearchParams(path.split("?")[1]);
    expect(query.get("subject")).toBe("Practitioner/nonparticipant");
    expect(query.get("_count")).toBe("1");
    return {resourceType:"Bundle",type:"searchset"};
  }, true);
  expect(calls).toBe(1);
  expect(context).toEqual({roles:[],eligible:[],rows:[]});
  await expect(ballotAccess("a", async () => undefined, true)).rejects.toThrow("lookup failed");
});

test("changing participants cannot reuse another registration at the same version", async () => {
  const { act, raw, row } = fixture();
  expect(raw("a").meta.versionId).toBe(raw("b").meta.versionId);
  await expect(act("b", "affirmative", [], { registration: raw("a").id })).rejects.toMatchObject({ status: 409 });
  await expect(act("b", "abstain", [], { registration: "" })).rejects.toMatchObject({ status: 409 });
  expect(row("b").explicit).toBe("no-vote");
});

test("a seat expiring while feedback is loaded cannot authorize the vote", async () => {
  const { act, io, db, raw } = fixture();
  const expiry = new Date(Date.now() + 60000);
  db.get("PractitionerRole/sim-ballot-a").period = { end: expiry.toISOString() };
  const read = io.read;
  io.read = async path => {
    const result = await read(path);
    if (path === "Task/x") setSystemTime(expiry);
    return result;
  };
  try {
    await expect(act("a", "negative", ["x"])).rejects.toMatchObject({ status: 403 });
    expect(raw("a").meta.versionId).toBe("1");
  } finally {
    setSystemTime();
  }
});
