// Imported only by the isolated release fixture. Keep the two identity
// stewards distinct from the tested unit and membership administrator.
import type { SQL } from "bun";
import assert from "node:assert/strict";
import { statSync, writeFileSync } from "node:fs";
import { profilePin } from "../src/community/profileNavigation";
import { sourcePin } from "../src/community/sourceRepair";
import { seed } from "../src/engine/store";
import { matcher, sourceKey } from "../src/port/reconciliation";
import { attributionResolver } from "../src/port/reviewedPeople";
import { authorCredits } from "../src/port/sourceCredits";
import { provisionWorkContacts } from "./engine-account-provision";
import { testSourceEnvironment, testStewardCookies } from "./engine-test-identity";

const from = "p-original", to = "p-replacement", name = "Alex Example";
const system = "jira.hl7.org/account", user = "test-account-key";
const source = { key: sourceKey(system, user), names: [name], handles: ["test-handle"], contexts: ["author"] };
const bindings = [{ ...source, target: from, targetName: name }];
const people = [from, to].map(id => ({ resourceType: "Practitioner", active: false, id, name: [{ text: name }] }));
const profiles = people.map(p => ({ key: "Practitioner/" + p.id, version: 1, scope: "public", body: JSON.stringify(p) }));
const review = matcher(people.map(p => ({ id: p.id, name })));
const baseline = review.review(source, [review.decide(source, [], {
  key: source.key, action: "link", target: from, version: review.review(source, []).version,
  reviewer: "Test operator", reason: "First recorded attribution",
})]);
const proposal = {
  pin: sourcePin(source.key), stamp: baseline.version, from, to, evidence: "Task/observed/_history/1",
  fromPin: profilePin(1, profiles[0].body), toPin: profilePin(1, profiles[1].body),
};

export async function seedSourceReview(db: SQL) {
  const stewards = ["gh-filer", "gh-reviewer"];
  const evidence = { resourceType: "Task", id: "observed", status: "completed", intent: "order",
    requester: { reference: "Practitioner/" + from }, owner: { reference: "Practitioner/" + from } };
  await seed(db, [...people, evidence, ...stewards.map(id => ({
    resourceType: "Practitioner", id, active: true, name: [{ text: id }],
  }))].map(resource => ({ scope: "public", resource })));
  await provisionWorkContacts(db, { stewards, employments: [], identityReview: true },
    testSourceEnvironment.STOKE_IDENTITY_BINDINGS);
  writeFileSync(testSourceEnvironment.STOKE_SOURCE_REPAIRS, JSON.stringify([proposal]), { mode: 0o600, flag: "wx" });
}

type Api = (path: string, headers: Record<string, string>, status?: number,
  write?: { key: string; parameter: unknown[]; etag?: string }) => Promise<{ value: any; etag: string | null }>;

export async function checkSourceReview(url: string, secret: string, api: Api) {
  const identity = (as: "admin" | "filer" | "reviewer") =>
    ({ cookie: "stoke_session=" + testStewardCookies(secret, as)[0] });
  const filer = identity("filer"), reviewer = identity("reviewer"), other = identity("admin");
  const picked = { "x-stoke-acting-as": "gh-reviewer" };
  for (const headers of [reviewer, other, picked, {}]) {
    const metadata = (await api("metadata", headers)).value;
    const task = metadata.rest[0].resource.find((r: any) => r.type === "Task");
    const op = task.operation.find((o: any) => o.name === "confirm-source-repair");
    const def = metadata.contained.find((d: any) => d.code === "confirm-source-repair");
    if (headers === reviewer) assert(def && def.instance && op?.definition === "#" + def.id);
    else assert(!def && !op);
  }
  const form = (await api("Task/$identity-review-form", filer)).value;
  const original = (await api("Task/observed", {})).value;
  const reference = (linkId: string, ref: string) => ({ linkId, answer: [{ valueReference: { reference: ref } }] });
  let previous: string | undefined;
  for (const decision of ["apply", "reverse"]) {
    const split = decision === "reverse";
    const { value: opened } = await api("Task/$request-identity-review", filer, 200, {
      key: decision + "-request", parameter: [{ name: "questionnaireResponse", resource: {
        resourceType: "QuestionnaireResponse", status: "completed", questionnaire: form.url + "|" + form.version,
        item: [
          { linkId: "action", answer: [form.item[0].answerOption[split ? 1 : 0]] },
          reference(split ? "source" : "retain", "Practitioner/" + to + "/_history/1"),
          reference(split ? "destination" : "retire", "Practitioner/" + from + "/_history/1"),
          reference("evidence", proposal.evidence), { linkId: "reason", answer: [{ valueString: "Check historical credit" }] },
        ],
      } }],
    });
    const path = "Task/" + opened.id;
    const impact = path + "/$identity-impact", action = path + "/$confirm-source-repair";
    const { value, etag } = await api(impact, reviewer);
    assert(etag);
    const plan = value.parameter.find((p: any) => p.name === "sourceRepair").part;
    assert.equal(plan.find((p: any) => p.name === "decision").valueCode, decision);
    assert.equal(plan.find((p: any) => p.name === "pin").valueString, proposal.pin);
    assert(!JSON.stringify(value).includes(user));
    const confirm = { key: decision + "-confirm", etag, parameter: [
      ...plan.filter((p: any) => ["decision","digest","expires"].includes(p.name)),
      { name: "reason", valueString: "Independent review" },
    ] };
    for (const headers of [other, picked, {}]) await api(action, headers, 403, confirm);
    await api(action, filer, 409, confirm);
    await api(action, reviewer, 412, { ...confirm, etag: 'W/"3"' });
    const { value: completed } = await api(action, reviewer, 200, confirm);
    assert.equal(completed.status, "completed");
    assert.deepEqual((await api(action, reviewer, 200, confirm)).value, completed);
    if (previous) assert.equal(completed.basedOn[0].reference, previous);
    previous = path + "/_history/" + completed.meta.versionId;
    await api(path, reviewer, 404);
    await api(completed.output[0].valueReference.reference, {}, 404);
    const file = "/tmp/" + decision + "-decisions.json";
    const run = Bun.spawn([process.execPath, "--no-env-file", "scripts/community-case-source.ts", file], {
      env: { STOKE_ENGINE_REHEARSAL: url, STOKE_SOURCE_REPAIRS: testSourceEnvironment.STOKE_SOURCE_REPAIRS },
      stdout: "ignore", stderr: "inherit",
    });
    assert.equal(await run.exited, 0);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const rows = await Bun.file(file).json();
    assert.deepEqual(rows, [{ ...proposal, decision, version: split ? 2 : 1,
      reviewer: "Practitioner/gh-reviewer", approvalCase: previous }]);
    const { credits } = authorCredits(rows, [baseline], bindings, profiles);
    const resolve = attributionResolver(bindings, people, credits);
    assert.equal(resolve.author(system, user).id, split ? from : to);
    assert.equal(resolve(system, user).id, from);
    assert.deepEqual((await api("Task/observed", {})).value, original);
    assert.equal((await api("Provenance?_summary=count", reviewer)).value.total, 0);
  }
  console.log("Signed source approval and split, private CLI exports and importer attribution passed with original ownership intact.");
}
