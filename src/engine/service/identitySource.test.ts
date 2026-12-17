import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { provisionWorkContacts } from "../../../scripts/engine-account-provision";
import { scan } from "../../../scripts/reconcile-people";
import { reviewScope, stewardRoster } from "../../community/account";
import { profilePin } from "../../community/profileNavigation";
import { sourceDecisionRows, sourcePin, sourceRepairs } from "../../community/sourceRepair";
import { sourceKey } from "../../port/reconciliation";
import { authorCredits } from "../../port/sourceCredits";
import { transaction } from "../commit";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { validateResource } from "../wire";
import { identityBindings } from "./contact";
import { sourceDecisions } from "./identitySource";
import { ScopedService } from "./index";

const source = { key: sourceKey("jira.hl7.org/account", "private-user-key"), handles: ["private-handle"],
  names: ["Same Name"], contexts: ["authorship"] };
const from = "p-old", to = "p-target";
const people = [from, to, "other", "filer", "reviewer", "second"].map(id => ({
  resourceType: "Practitioner", id, active: ![from, to].includes(id), name: [{ text: "Same Name" }],
}));
const heads = people.map(p => ({ key: "Practitioner/" + p.id, scope: "public", version: 1, body: JSON.stringify(p) }));
const pin = sourcePin(source.key);
const proposal = {
  from, to, pin, stamp: "a".repeat(64), evidence: "Task/observed/_history/1",
  fromPin: profilePin(1, heads[0].body), toPin: profilePin(1, heads[1].body),
};

test("private source inputs require unambiguous account keys and pinned, typed decisions", () => {
  expect(sourcePin(sourceKey("confluence.hl7.org", "private-user-key"))).not.toBe(pin);
  for (const invalid of ["Same Name", sourceKey("jira.hl7.org","handle"), sourceKey("directory","registration")])
    expect(() => sourcePin(invalid)).toThrow();
  for (const rows of [[proposal, { ...proposal, to: "other" }], [proposal, { ...proposal, pin: "b".repeat(64) }],
    [{ ...proposal, evidence: "Task/unversioned" }], [{ ...proposal, sourceKey: source.key }]])
    expect(() => sourceRepairs(rows)).toThrow();
  const result = { ...proposal, version: 1, reviewer: "Practitioner/reviewer", approvalCase: "Task/approved/_history/2", decision: "apply" as const };
  expect(sourceDecisionRows([result])).toEqual([result]);
  for (const invalid of [{ ...result, version: 2 }, { ...result, reviewer: "Practitioner/" + to }, { ...result, reason: "private" }])
    expect(() => sourceDecisionRows([invalid])).toThrow();
});

test.skipIf(!process.env.ENGINE_TEST_DB)("a second steward approves one import source and a new case restores original credit",
  async () => withRuntimeRoles(async (db, _, workflow) => {
    const ledger = new Database(":memory:");
    const targets = people.map(p => ({ id: p.id, name: p.name[0].text }));
    const [pending] = scan(ledger, [source], targets).pending;
    const packet = scan(ledger, [source], targets, [{ key: source.key, version: pending.version, action: "link",
      target: from, reviewer: "operator", reason: "Checked keyed evidence" }]);
    ledger.close();
    const row = { ...proposal, stamp: packet.resolved[0].version };
    const inputs = sourceRepairs([row]);
    const changed = sourceRepairs([{ ...row, stamp: "c".repeat(64) }]);
    const base = "http://localhost/fhir";
    const config = '{"filer":11,"reviewer":22,"second":33}';
    const subjects = identityBindings(config)!;
    const evidence = { resourceType: "Task", id: "observed", status: "completed", intent: "order",
      owner: { reference: "Practitioner/" + from }, requester: { reference: "Practitioner/" + from } };
    await seed(db, [...people, evidence].map(resource => ({ scope: "public", resource })));
    await provisionWorkContacts(db, { identityReview: true, stewards: ["filer","reviewer","second"], employments: [] }, config);
    const outside = () => db`select key,version,body from revision where scope<>${reviewScope} order by key,version`;
    const before = await outside();
    const request = (path: string, parameter?: any[], key?: string, etag?: string) => new Request(base + "/" + path,
      parameter ? { method: "POST", body: JSON.stringify({ resourceType: "Parameters", parameter }),
        headers: { "content-type": "application/fhir+json", "idempotency-key": key!, ...(etag && { "if-match": etag }) },
      } : undefined);
    const send = (req: Request, actor = "reviewer", repairs = inputs) => {
      const person = "Practitioner/" + actor;
      return new ScopedService(db, base, "test", undefined, undefined, true, subjects, undefined, repairs)
        .handle(req, person, "github", subjects.get(person));
    };
    const success = async (pending: Promise<Response>) => {
      const res = await pending, body = await res.json();
      expect(res.status, JSON.stringify(body)).toBe(200);
      validateResource(body);
      expect(JSON.stringify(body)).not.toMatch(/private-user-key|private-handle/);
      return body;
    };
    const meta = await success(send(request("metadata")));
    expect(JSON.stringify(meta)).toContain("confirm-source-repair");
    expect(JSON.stringify(await success(send(request("metadata"), "reviewer", new Map())))).not.toContain("confirm-source-repair");
    const form = await success(send(request("Task/$identity-review-form"), "filer"));
    const reference = (linkId: string, key: string) => ({ linkId, answer: [{ valueReference: { reference: key + "/_history/1" } }] });
    const open = async (key: string, split = false, other = to) => {
      const response = await success(send(request("Task/$request-identity-review", [{
        name: "questionnaireResponse", resource: {
          resourceType: "QuestionnaireResponse", status: "completed", questionnaire: form.url + "|" + form.version,
          item: [
            { linkId: "action", answer: [form.item[0].answerOption[split ? 1 : 0]] },
            reference(split ? "source" : "retain", "Practitioner/" + other),
            reference(split ? "destination" : "retire", "Practitioner/" + from),
            reference("evidence", "Task/observed"), { linkId: "reason", answer: [{ valueString: "Check source history" }] },
          ],
        },
      }], key), "filer"));
      return "Task/" + response.id;
    };
    const preview = async (path: string, actor = "reviewer", repairs = inputs) => {
      const data = await success(send(request(path + "/$identity-impact"), actor, repairs));
      return data.parameter.find((p: any) => p.name === "sourceRepair")?.part;
    };
    const confirm = (path: string, plan: any[], key: string, etag = 'W/"1"', reason = "Independent review completed") =>
      request(path + "/$confirm-source-repair", [
        ...plan.filter(p => ["decision","digest","expires"].includes(p.name)), { name: "reason", valueString: reason },
      ], key, etag);
    const first = await open("merge");
    expect(await preview(first, "filer")).toBeUndefined();
    expect(await preview(await open("wrong", false, "other"))).toBeUndefined();
    expect(await preview(await open("early", true))).toBeUndefined();
    expect(await preview(first, "reviewer", sourceRepairs([{ ...row, toPin: "0".repeat(64) }]))).toBeUndefined();
    const plan = await preview(first);
    expect(plan.find((p: any) => p.name === "pin").valueString).toBe(pin);
    const commit = () => confirm(first, plan, "apply");
    expect((await send(commit(), "filer")).status).toBe(409);
    expect((await send(commit(), "second")).status).toBe(412);
    expect((await send(commit(), "reviewer", changed)).status).toBe(412);
    expect((await send(confirm(first, plan, "apply", 'W/"3"'))).status).toBe(412);
    const expired = plan.map((p: any) => p.name === "expires" ? { ...p, valueInstant: "2000-01-01T00:00:00Z" } : p);
    expect((await send(confirm(first, expired, "apply"))).status).toBe(412);
    const competitor = await open("other-case");
    const competingPlan = await preview(competitor);
    const [applied, replay] = await Promise.all([success(send(commit())), success(send(commit()))]);
    expect(replay).toEqual(applied);
    expect(applied.status).toBe("completed");
    expect((await send(confirm(first, plan, "apply", 'W/"1"', "Different request"))).status).toBe(409);
    expect((await send(confirm(competitor, competingPlan, "competing"))).status).toBe(409);
    const exported = await sourceDecisions(db, inputs);
    expect(exported).toEqual([{ ...row, decision: "apply", version: 1, reviewer: "Practitioner/reviewer",
      approvalCase: first + "/_history/2" }]);
    expect(await sourceDecisions(db, inputs)).toEqual(exported);
    expect(JSON.stringify(exported)).not.toMatch(/private-|Independent review/);
    expect(authorCredits(exported, packet.resolved, packet.bindings, heads).credits.get(source.key)?.to).toBe(to);
    await expect(sourceDecisions(db, changed)).rejects.toThrow();
    await expect(sourceDecisions(db, new Map())).rejects.toThrow();
    const read = new ScopedService(workflow, base, "test");
    const decisionRef = applied.output[0].valueReference.reference;
    for (const key of [first, decisionRef, decisionRef.split("/_history/")[0]])
      expect((await read.handle(request(key), "Practitioner/reviewer")).status).toBe(404);
    expect((await success(read.handle(request("Basic?_id=" + decisionRef.split("/")[1])))).entry ?? []).toHaveLength(0);
    const split = await open("split", true);
    const undo = await preview(split);
    const reverse = () => confirm(split, undo, "reverse");
    const reversed = await success(send(reverse()));
    expect(reversed.basedOn).toEqual([{ reference: first + "/_history/2" }]);
    expect(await success(send(reverse()))).toEqual(reversed);
    const restored = await sourceDecisions(db, inputs);
    expect(restored).toEqual([{ ...row, decision: "reverse", version: 2, reviewer: "Practitioner/reviewer",
      approvalCase: split + "/_history/2" }]);
    expect(authorCredits(restored, packet.resolved, packet.bindings, heads).credits.size).toBe(0);
    // After reversal the original competing plan still targets an older
    // version. A fresh pair of approvals must again have only one winner.
    expect((await send(confirm(competitor, competingPlan, "stale"))).status).toBe(412);
    const rival = await open("reapply");
    const race = await Promise.all([competitor, rival].map(async path =>
      confirm(path, await preview(path), "race-" + path)));
    expect((await Promise.all(race.map(req => send(req)))).map(r => r.status).sort()).toEqual([200,409]);
    expect((await sourceDecisions(db, inputs))[0]).toMatchObject({ version: 3, decision: "apply" });
    expect(await outside()).toEqual(before);
    const proofs = await db`select body from revision where scope=${reviewScope} and key like 'Provenance/%'
      and jsonb_array_length(body::jsonb->'target')=2`;
    expect(proofs.some((r: any) => JSON.parse(r.body).target.some((t: any) => t.reference === decisionRef))).toBe(true);
    await transaction(db, { actor: "fixture", scope: "authority" }, { resourceType: "Bundle", type: "transaction",
      entry: [{ request: { method: "DELETE", url: stewardRoster } }] });
    expect((await send(reverse())).status).toBe(403);
    await transaction(db, { actor: "fixture", scope: "public" }, { resourceType: "Bundle", type: "transaction",
      entry: [{ request: { method: "PUT", url: "Task/observed" }, resource: { ...evidence, description: "Changed" } }] });
    await expect(sourceDecisions(db, inputs)).rejects.toThrow();
  }, 4), 20000);
