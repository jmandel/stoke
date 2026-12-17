// bash scripts/engine-check.sh --ballot-race
// Two independent application processes. One disposable PG16 database, real
// loopback FHIR transactions, synthetic appointments and ballots only.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { ballotAccessSeed } from "./engine-ballot-access";
import { startBridge } from "./engine-bridge";
import { initialize, seed } from "../src/engine/store";
import { listing } from "../src/ballot/cycles-resource";
import { dates } from "../src/ballot/cycles";
import { ballotForm, definition, response, submission } from "../src/ballot/model";
import { CS_STATE, CS_ISSUE_TYPE, EXT } from "../src/model";

const dsn = new URL(process.env.ENGINE_TEST_DB!);
assert.equal(dsn.hostname, "127.0.0.1");
const admin = new SQL(dsn.href, { max: 1 });
const name = "journey_" + crypto.randomUUID().replaceAll("-", "");
await admin.unsafe("create database " + name);
dsn.pathname = "/" + name;
const db = new SQL(dsn.href, { max: 4 });
const children: Bun.Subprocess[] = [];
const secret = crypto.randomUUID();
const roots: string[] = [];
const member = (id: string) => "sim-ballot-" + id;
const round = (key: string) => "ballot-" + key + "-cycle";
const original = round("us-core");
const overlapping = round("alternate");
const originalId = original + "-0";
const alternateId = overlapping + "-0";

async function prepare() {
  await initialize(db);
  const rows: any[] = ballotAccessSeed();
  const second = definition(rows.find(r => r.id === original));
  const voter = submission(rows.find(r => r.id === originalId));
  rows.push(
    ballotForm({ ...second, id: overlapping, schedule: { ...second.schedule!, code: "alternate-cycle" } }),
    response({ ...voter, id: alternateId, round: overlapping }, member("a"), new Date().toISOString()),
    { resourceType: "Task", id: "feedback", status: "requested", intent: "order",
      code: { coding: [{ system: CS_ISSUE_TYPE, code: "change-request" }] },
      businessStatus: { coding: [{ system: CS_STATE, code: "triaged" }] },
      extension: [
        { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } },
        { url: EXT.issueField, extension: [
          { url: "key", valueCode: "specification" }, { url: "value", valueString: "FHIR-us-core" },
        ] },
      ] },
  );
  await seed(db, rows.map(resource => ({ scope: "public", resource })));
}

async function launch(upstream: string) {
  const port = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const root = port.url.origin;
  await port.stop(true);
  const child = Bun.spawn([process.execPath, "--no-env-file", "server.ts"], {
    stdout: "ignore", stderr: "inherit",
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      STOKE_DEMO: "1", STOKE_DEMO_BIND: "127.0.0.1", STOKE_BINARY_SWEEP: "off",
      STOKE_ENGINE_REHEARSAL: dsn.href, STOKE_ENGINE_MIXED: "1",
      STOKE_ENGINE_POOL_SIZE: "2", SESSION_SECRET: secret, FHIR_UPSTREAM: upstream,
      PUBLIC_URL: root, PORT: new URL(root).port,
    },
  });
  children.push(child);
  for (let n = 0; n < 100 && child.exitCode === null; n++) {
    if (await fetch(root + "/auth/me").then(r => r.ok).catch(() => false)) return root;
    await Bun.sleep(75);
  }
  throw Error("Could not start ballot worker");
}

type Result = { status: number; body: any };
async function post(worker: number, person: string, path: string, fields: Record<string, string>, item = false): Promise<Result> {
  const result = await fetch(roots[worker] + "/fhir/" + path, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/fhir+json", "x-stoke-acting-as": member(person) },
    body: JSON.stringify({ resourceType: "Parameters", parameter: [
      ...Object.entries(fields).map(([name, value]) => name === "action" ? { name, valueCode: value } : { name, valueString: value }),
      ...(item ? [{ name: "feedback", valueReference: { reference: "Task/feedback" } },
        { name: "feedbackVersion", valueString: "1" }] : []),
    ] }),
  });
  return { status: result.status, body: await result.json() };
}
const command = (key: string) => "Questionnaire/" + round(key) + "/$ballot";
const signup = (worker: number, person: string, key: string, seat: number, version = "1") =>
  post(worker, person, command(key), { action: "register", roundVersion: "1", interest: "Consumer",
    authority: member("seat-" + seat), authorityVersion: version });
const vote = (worker: number, action: string, version: string, alternate = false, item = false) =>
  post(worker, "a", command(alternate ? "alternate" : "us-core"), { action, roundVersion: "1",
    registration: alternate ? alternateId : originalId, submissionVersion: version }, item);

const readRows = async () => {
  const rows = await db`select v.body from resource r join revision v
    on r.key=v.key and r.current_version=v.version where r.kind='QuestionnaireResponse' and not r.deleted`;
  return rows.map((row: { body: string }) => JSON.parse(row.body));
};

async function race(label: string, first: () => Promise<Result>, second: () => Promise<Result>, expected: number[]) {
  // Pause commits while allowing all preflight reads. Without coordination
  // both workers arrive at the write gate with the same obsolete roster.
  let a!: Promise<Result>, b!: Promise<Result>;
  await db.begin(async tx => {
    await tx`lock table write_gate in share mode`;
    for (let i = 0; i < 2; i++) {
      if (!i) a = first(); else b = second();
      for (let n = 0; ; n++) {
        const [counts] = await tx`select
          count(*) filter (where not granted and relation='write_gate'::regclass)::int as pending,
          count(*) filter (where not granted and locktype='advisory')::int as waiting
          from pg_locks where database=(select oid from pg_database where datname=current_database())`;
        if (counts.pending + counts.waiting >= i + 1) break;
        assert.ok(n < 400, label + " failed to reach contention");
        await Bun.sleep(10);
      }
    }
  });
  const results = await Promise.all([a, b]);
  const status = results.map(r => r.status);
  console.log(label, status);
  assert.deepEqual(status, expected, JSON.stringify(results.map(r => r.body.issue || r.body.id)));
}

// The scheduled command has already dispatched its write to the bridge.
// Disconnect just its own scheduling session while the write is blocked.
async function loseSchedulingConnection(afterCheck: boolean) {
  const person = afterCheck ? "b" : "c";
  const submit = (worker: number) => signup(worker, person, "special", afterCheck ? 1 : 2);
  let first!: Promise<Result>, retry!: Promise<Result>;
  await db.begin(async tx => {
    // write_gate is acquired before the owner check, resource just after.
    if (afterCheck) await tx`lock table resource in share mode`;
    else await tx`lock table write_gate in share mode`;
    first = submit(0);
    for (let count = 1; count <= 2; count++) {
      for (let n = 0; ; n++) {
        const [row] = await tx`select
          count(*) filter (where relation='write_gate'::regclass)::int as pending,
          count(*) filter (where relation='resource'::regclass)::int as writing,
          count(*) filter (where locktype='advisory' and classid=188493 and objid=1)::int as waiting
          from pg_locks where not granted
          and database=(select oid from pg_database where datname=current_database())`;
        if (afterCheck ? row.writing === 1 && row.waiting === count - 1 : row.pending === count) break;
        assert.ok(n < 400, "Signup did not reach the expected lock");
        await Bun.sleep(10);
      }
      if (count === 1) {
        const owners = await tx`select pid from pg_locks where locktype='advisory' and granted
          and classid=188492 and objid=hashtext('ballot-commands')::oid and objsubid=2
          and database=(select oid from pg_database where datname=current_database())`;
        assert.equal(owners.length, 1);
        const [killed] = await tx`select pg_terminate_backend(${owners[0].pid}, 1000) as ok`;
        assert.ok(killed.ok);
        retry = submit(1);
      }
    }
  });
  const results = await Promise.all([first, retry]);
  const rows: ReturnType<typeof submission>[] = (await readRows()).map(submission);
  const saved = rows.filter(s => s.round === round("special") && s.member === member(person));
  const statuses = results.map(r => r.status);
  console.log("Lost scheduler", afterCheck ? "after" : "before", "owner check", statuses, "registrations", saved.length);
  assert.equal(saved.length, 1);
  assert.deepEqual(statuses, afterCheck ? [201, 200] : [409, 201]);
  assert.equal((await submit(0)).status, 200);
}

async function check() {
  await race("distinct eligible voters", () => signup(0, "a", "ipa", 0), () => signup(1, "b", "ipa", 1), [201, 201]);
  const registrations: ReturnType<typeof submission>[] = (await readRows()).map(submission);
  const registered = registrations.filter(s => s.round === round("ipa"));
  assert.deepEqual(registered.map(s => s.member).sort(), [member("a"), member("b")]);
  await race("same voter", () => signup(0, "a", "ips", 0), () => signup(1, "a", "ips", 0), [201, 200]);
  assert.equal((await readRows()).filter((r: any) => submission(r).round === round("ips")).length, 1);
  assert.equal((await signup(1, "d", "ips", 0)).status, 403);
  const [stored] = await db`select body from revision where key='Basic/ballot-cycle-demo-Jan' and version=1`;
  const cycle = listing(JSON.parse(stored.body))!;
  const postpone = () => post(0, "chair", "Basic/$cycles", { action: "amend", cycle: JSON.stringify({
    code: cycle.code, revision: cycle.revision, ballot: "smart-cycle", state: "postponed",
    dates: dates(cycle), reason: "Synthetic schedule race",
  }) });
  await race("schedule amended before signup", postpone, () => signup(1, "c", "smart", 2), [200, 409]);
  assert.ok(!(await readRows()).some((r: any) => submission(r).round === round("smart")));
  const designate = (worker: number, who: string, version: string) => post(worker, "contact", "Basic/$ballot-seats", {
    seat: member("seat-3"), member: member(who), version,
  });
  assert.equal((await designate(1, "d", "1")).status, 200);
  await race("seat reassigned before signup", () => designate(1, "e", "2"), () => signup(0, "d", "ips", 3, "2"), [200, 403]);
  await race("seat in use", () => signup(0, "e", "ips", 3, "3"), () => designate(1, "d", "3"), [201, 409]);
  await race("competing positions", () => vote(0, "affirmative", "1"), () => vote(1, "abstain", "1"), [200, 409]);
  await race("cross-round item", () => vote(1, "negative", "2", false, true), () => vote(0, "affirmative", "1", true, true), [200, 422]);
  // Return to the worker that cached revision 2, after its peer committed 3.
  const latest = await vote(0, "unvote", "3", false, true);
  assert.equal(latest.status, 200, JSON.stringify(latest.body.issue));
  // With many requests, only one local contender per server should hold
  // or wait for a scheduling lock. Inspect while the first commit is stalled.
  let requests!: Promise<Result[]>;
  await db.begin(async tx => {
    await tx`lock table write_gate in share mode`;
    requests = Promise.all(Array.from({ length: 20 }, (_, i) => vote(i % 2, "affirmative", "4")));
    for (let n = 0; ; n++) {
      const [locks] = await tx`select count(*) filter (where granted)::int as holding,
        count(*) filter (where not granted)::int as waiting
        from pg_locks where locktype='advisory' and classid=188492
        and database=(select oid from pg_database where datname=current_database())`;
      if (locks.waiting) {
        assert.equal(locks.holding, 1);
        assert.equal(locks.waiting, 1);
        console.log("Ballot scheduling locks during burst", locks);
        break;
      }
      assert.ok(n < 400, "No second ballot worker contended for the lock");
      await Bun.sleep(10);
    }
  });
  const burst = await requests;
  assert.equal(burst.filter(r => r.status === 200).length, 1);
  assert.equal(burst.filter(r => r.status === 409).length, 19);
  const rows = await readRows();
  const saved = rows.find((r: any) => r.id === originalId);
  assert.equal(saved.meta.versionId, "5");
  assert.equal(submission(saved).explicit, "affirmative");
  assert.equal(submission(rows.find((r: any) => r.id === alternateId)).votes.length, 0);
  console.log("One of 20 competing votes committed");
  await loseSchedulingConnection(false);
  await loseSchedulingConnection(true);
  const [stats] = await db`select count(*)::int as connections, count(*) filter (where state='idle in transaction')::int as paused
    from pg_stat_activity where datname=current_database() and backend_type='client backend'`;
  assert.equal(stats.paused, 0);
  const [held] = await db`select count(*)::int as count from pg_locks where locktype='advisory'
    and database=(select oid from pg_database where datname=current_database())`;
  assert.equal(held.count, 0);
  console.log("No locks or paused transactions remain. Sessions including test bridge:", stats.connections);
}

try {
  await prepare();
  const { backend, engine } = startBridge(db);
  try {
    roots.push(...await Promise.all([launch(engine.base), launch(engine.base)]));
    assert.notEqual(children[0].pid, children[1].pid);
    await check();
  } finally {
    for (const child of children) child.kill();
    await Promise.all(children.map(c => c.exited));
    await backend.stop(true);
  }
} finally {
  await db.close();
  await admin.unsafe("drop database " + name + " with (force)");
  await admin.close();
}
