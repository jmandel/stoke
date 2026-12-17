// Synthetic public ballot commands on the same application and PostgreSQL
// database as restricted work. Never run against a configured deployment.
import assert from "node:assert/strict";
import { cycleResource, listing, scheduledForm } from "../src/ballot/cycles-resource";
import { submission } from "../src/ballot/model";
import { openVoting } from "./engine-ballot-journey.cjs";
import { ballotRoleResources } from "./seed-ballot-roles";

export function ballotAccessSeed() {
  const people = ["chair", "a", "b", "c"].map((name) => ({
    resourceType: "Practitioner",
    id: "sim-ballot-" + name,
    active: true,
    name: [{ text: "Demo " + name }],
  }));
  const rows: any[] = [...people, ...ballotRoleResources(Date.now())];
  // Match the workspace's FHIR-1 change request. Preserve a legacy signup
  // cap in both stored resources so the second real browser voter crosses it.
  const index = rows.findIndex(r => r.id === "ballot-cycle-demo-Jan");
  const { owner, revision, ...cycle } = listing(rows[index])!;
  const ips = cycle.ballots.find(b => b.code === "ips-cycle")!;
  Object.assign(ips, { specification: "FHIR-core", seats: 1 });
  rows[index] = cycleResource(cycle, owner);
  rows[rows.findIndex(r => r.id === "ballot-ips-cycle")] = scheduledForm(cycle, ips, owner);
  return rows;
}

export async function ballotAccessCheck(root: string, mixed: boolean) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const voter = "sim-ballot-a";
  async function request(path: string, actor: string, status: number | number[], data?: unknown, version?: number) {
    const response = await fetch(root + path, {
      method: version ? "PUT" : data ? "POST" : "GET",
      headers: {
        "x-stoke-acting-as": actor,
        "content-type": "application/fhir+json",
        ...(version ? { "if-match": 'W/"' + version + '"' } : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
    });
    const body = await response.json();
    assert.ok(
      (Array.isArray(status) ? status : [status]).includes(response.status),
      path + " " + response.status + " " + JSON.stringify(body).slice(0, 300)
    );
    return body as any;
  }
  const get = (path: string, status = 200) => request("/fhir/" + path, voter, status);
  const command = (round: string, action: string, extra: object[], status: number | number[] = 200, actor = voter, version = "1") =>
    request("/fhir/Questionnaire/ballot-" + round + "-cycle/$ballot", actor, status, {
      resourceType: "Parameters",
      parameter: [
        { name: "action", valueCode: action },
        { name: "roundVersion", valueString: version },
        ...extra,
      ],
    });
  const cycles = await get("Basic/$cycles");
  assert.ok(cycles.cycles.length >= 1);
  const ips = await get("Questionnaire/ballot-ips-cycle");
  const schedule = ips.extension.find((e: any) => e.url.endsWith("/ballot-schedule"));
  assert.equal(JSON.parse(schedule.valueString).seats, 1);
  assert.ok(cycles.cycles.every((c: any) => c.ballots.every((b: any) => !("seats" in b))));
  const roles = await get("Basic/$ballot-roles");
  const seat = roles.roles.find((r: any) => r.code === "voter");
  assert.ok(seat);
  const sign = (status = 201) =>
    command(
      "ipa",
      "register",
      [
        { name: "authority", valueString: seat.id },
        { name: "authorityVersion", valueString: seat.version },
        { name: "interest", valueString: "General Interest" },
      ],
      status
    );
  const admin = "/api/admin/spaces";
  const policy = {
    managers: ["u-you"],
    people: [voter],
    groups: [],
    chairs: [],
    members: false,
    signedIn: false,
  };
  const space =
    mixed &&
    (await request(admin, "u-you", 201, {
      name: "Ballot staff",
      key: "STAFF",
      visibility: "restricted",
      policy,
    }));
  if (mixed) {
    await get("Group/" + space.id);
    await request(admin, "preview-admin", 200);
    await request("/fhir/Group/" + space.id, "preview-admin", 404);
    await request("/fhir/Task/work-cda-1", "preview-admin", 404);
  }
  const context = () => get("Basic/$ballot-roles?context=issue");
  const before = await context();
  const signup = await sign();
  assert.equal((await sign(200)).status, "Already registered");
  const after = await context();
  assert.equal(after.rows.length, before.rows.length + 1);
  assert.ok(after.eligible.includes(signup.id));
  assert.ok(after.rows.some((s: any) => s.id === signup.id && s.member === voter && s.version === signup.meta.versionId));
  assert.equal(submission(signup).member, voter);
  const active = after.rows.find((s: any) => s.round === "ballot-us-core-cycle" && s.member === voter);
  assert.ok(active);
  const confirmed = [
    { name: "registration", valueString: active.id },
    { name: "submissionVersion", valueString: active.version },
  ];
  // Neither a version-only client nor a second voter with that same version
  // can redirect a confirmation to the wrong registration.
  await command("us-core", "affirmative", confirmed.slice(1), 409);
  await command("us-core", "affirmative", confirmed, 409, "sim-ballot-b");
  await command("us-core", "affirmative", confirmed, 403, "sim-ballot-d");
  await command("us-core", "affirmative", confirmed, 403, "preview-admin");
  if (mixed) {
    // A reader who can open this private Task may not refer to it in a
    // public response. The public command must see it as unavailable.
    const item = await get("Task/work-cda-1");
    await command(
      "us-core",
      "affirmative",
      [
        ...confirmed,
        { name: "feedback", valueReference: { reference: "Task/" + item.id } },
        { name: "feedbackVersion", valueString: item.meta.versionId },
      ],
      409
    );
    await request(admin, "u-you", 200, { id: space.id, policy: { ...policy, people: [] } }, 1);
    await get("Group/" + space.id, 404);
    assert.equal(submission(await get("QuestionnaireResponse/" + signup.id)).member, voter);
    assert.deepEqual((await get("Basic/$ballot-roles")).roles, roles.roles);
    assert.deepEqual(await context(), after);
  }
  const competing = await Promise.all(["affirmative", "abstain"].map(choice =>
    command("us-core", choice, confirmed, [200, 409])
  ));
  assert.equal(competing.filter(r => r.resourceType === "OperationOutcome").length, 1);
  const returned = competing.find(r => r.resourceType === "QuestionnaireResponse");
  assert.equal(returned.id, active.id);
  assert.equal(returned.meta.versionId, "2");
  assert.equal(submission(returned).member, voter);
  assert.equal(submission(returned).explicit, competing[0] === returned ? "affirmative" : "abstain");
  assert.equal(submission(returned).votes.length, 0);
  await command("us-core", "abstain", confirmed, 409);
  const latest = await get("QuestionnaireResponse/" + returned.id);
  assert.deepEqual(submission(latest), submission(returned));
  assert.equal(latest.meta.versionId, "2");
  const signupConfirmation = [
    { name: "registration", valueString: signup.id },
    { name: "submissionVersion", valueString: signup.meta.versionId },
  ];
  await command("ipa", "affirmative", signupConfirmation, 422);
  await openVoting(root, "ipa-cycle");
  await command("ipa", "affirmative", signupConfirmation, 409);
  const reopened = await get("Questionnaire/ballot-ipa-cycle");
  const voted = await command("ipa", "affirmative", signupConfirmation, 200, voter, reopened.meta.versionId);
  assert.equal(voted.id, signup.id);
  assert.equal(voted.meta.versionId, "2");
  assert.deepEqual(submission(voted), { ...submission(signup), explicit: "affirmative" });
  console.log(
    "Ballot signup through voting, competing revisions and stale confirmations passed",
    mixed ? "with restricted reads and revocation" : "in public mode"
  );
}
