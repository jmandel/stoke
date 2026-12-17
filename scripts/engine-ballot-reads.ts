// Compare issue-panel reads with and without a subject probe. Run only via
// scripts/engine-check.sh --ballot-reads in a disposable PostgreSQL fixture.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { collectPages } from "../client/api";
import { issueBallots } from "../client/process/issueBallots";
import { authoritySystem, ballotRoles } from "../src/ballot/authority";
import { ballotAccess } from "../src/ballot/operation";
import { ballotForm, ballotQuery, response, submission } from "../src/ballot/model";
import { effectiveSubmission } from "../src/ballot/rules";
import { Engine, initialize, seed } from "../src/engine/store";

const db = new SQL(process.env.ENGINE_TEST_DB!);
const base = "http://localhost/fhir";
const engine = new Engine(db, base);
const at = "2026-10-01T00:00:00Z";
const members = 100;
const rounds = 4;
const records: any[] = [];
for (let n = 0; n < rounds; n++) {
  const round = "ballot-test-" + n;
  records.push(ballotForm({
    id: round, owner: "chair", opens: at, ends: "2027-01-01T00:00:00Z",
    phase: "open", specification: "FHIR-core", title: "Test " + n, artifacts: [], pages: [],
  }));
  for (let i = 0; i < members; i++) {
    const member = "p" + i, organization = "org" + Math.floor(i / 5);
    const authority = "sim-ballot-" + member;
    if (!n) records.push({
      resourceType: "PractitionerRole", id: authority, active: true,
      meta: {tag: [{system: authoritySystem, code: "demo"}]},
      practitioner: {reference: "Practitioner/" + member},
      organization: {reference: "Organization/" + organization},
      code: [{coding: [{system: authoritySystem, code: "voter"}]}],
      extension: [{url: authoritySystem + "/capacity", valueCode: "organization"}],
    });
    const follower = i % 5 === 1;
    records.push(response({
      id: round + "-" + i, round, member, organization, authority, authorityVersion: "1",
      explicit: "no-vote", capacity: "organization",
      follows: follower ? round + "-" + (i - 1) : undefined,
      votes: follower ? [] : [{issue: "issue-" + n, version: "1", choice: "negative"}],
    }, member, at));
  }
}
async function issue(user: string, probe: boolean) {
  const grant = {actor: user, scopes: ["public"], epoch: "1"};
  const start = performance.now();
  let calls = 0, bytes = 0;
  async function read(path: string, direct = false) {
    calls++;
    const res = await engine.handle(new Request(base + "/" + path), grant);
    const body = await res.text();
    assert.equal(res.status, 200);
    if (direct) bytes += Buffer.byteLength(body);
    return JSON.parse(body);
  }
  const get = (path: string) => read(path, true);
  const all = (path: string) => collectPages(path, get, "http://localhost");
  if (probe) {
    const context = await issueBallots(null, async () => {
      const data = await ballotAccess(user, read, true);
      bytes += Buffer.byteLength(JSON.stringify(data));
      return data;
    }, all);
    assert.equal(context.forms.length, user === "none" ? 0 : rounds);
    const mine = context.rows.filter(row => row.member === user);
    assert.equal(mine.length, user === "none" ? 0 : rounds);
    for (const s of mine) {
      assert(context.access.eligible.includes(s.id));
      assert.equal(effectiveSubmission(s, context.rows)?.votes[0].choice, "negative");
    }
  } else {
    const [forms, answers, access] = await Promise.all([
      all("Questionnaire?" + ballotQuery),
      all("QuestionnaireResponse?" + ballotQuery),
      (async () => {
        // Before the change, the role endpoint scanned appointments twice.
        const roles = await ballotRoles(user, read, Date.now());
        const value = await ballotAccess(user, read);
        assert.deepEqual(roles, value.roles);
        return value;
      })(),
    ]);
    bytes += Buffer.byteLength(JSON.stringify(access));
    const rows = answers.map(submission);
    const mine = rows.filter(row => row.member === user);
    assert.equal(forms.length, rounds);
    assert.equal(rows.length, members * rounds);
    assert.equal(mine.length, user === "none" ? 0 : rounds);
    for (const s of mine) {
      assert(access.eligible.includes(s.id));
      assert.equal(effectiveSubmission(s, rows)?.votes[0].choice, "negative");
    }
  }
  return {calls, bytes, ms: Math.round(performance.now() - start)};
}
try {
  await initialize(db);
  await seed(db, records.map(resource => ({scope:"public", resource})));
  // A link to a specific ballot needs its definition before registration.
  const linked = await issueBallots(records[0].id, async path => {
    assert.equal(path, "Basic/$ballot-roles?context=issue");
    return {rows: [], roles: [], eligible: []};
  }, async path => {
    assert.equal(path, "Questionnaire?" + ballotQuery);
    return [records[0]];
  });
  assert.deepEqual(linked.forms, [records[0]]);
  for (const user of ["none", "p0", "p1"]) {
    const samples = [];
    for (const probe of [false, true, true, false, true, false, false, true])
      samples.push({probe, ...await issue(user, probe)});
    console.log(JSON.stringify({user,samples}));
  }
} finally {
  await db.close();
}
