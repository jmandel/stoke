import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { personDetails } from "../../../client/profileDetails";
import { communityReader } from "./directory";
import { simulationHost } from "../../simulation";
import { profileDestination } from "../../personLinks";
import { caseApprovals } from "../../../scripts/community-case-navigation";
import { profileNavigation } from "../../../scripts/community-navigation";
import { provisionWorkContacts } from "../../../scripts/engine-account-provision";
import { scan } from "../../../scripts/reconcile-people";
import { reviewScope } from "../../community/account";
import { checkInstalledNavigation, navigationInputs, type Approval } from "../../community/profileNavigation";
import { profileRedirects, reviewedProfiles } from "../../demoProfiles";
import { sourceKey } from "../../port/reconciliation";
import { policyResource } from "../access";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { validateResource } from "../wire";
import { identityBindings } from "./contact";
import { ScopedService } from "./index";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "an independent case approves and retracts one reviewed byline in the existing Community projection",
  async () => withRuntimeRoles(async (db, _read, workflow) => {
    const old = "cf-former", target = "person", sourceId = "private-user-key";
    const records = [old, target, "unrelated", "filer", "reviewer", "other"].map(id => ({
      resourceType: "Practitioner", id, active: id !== old, name: [{ text: "Same Display" }],
    }));
    const heads = records.map(p => ({
      key: "Practitioner/" + p.id, scope: "public", version: 1, body: JSON.stringify(p),
    }));
    const imported = [{ ...heads[0], body: JSON.stringify({ ...records[0],
      identifier: [{ system: "https://confluence.hl7.org/user-key", value: sourceId }] }) }];
    const accounts = records.map(p => p.id);
    const profiles = [target, "unrelated"].map(id => ({ id, contact: "private-contact-" + id, name: "Same Display" }));
    const source = { key: sourceKey("confluence.hl7.org", sourceId), names: ["Same Display"], handles: ["former"], contexts: [] };
    const people = records.map(p => ({ id: p.id, name: p.name[0].text }));
    const ledger = new Database(":memory:");
    const resolved = (() => {
      try {
        const [pending] = scan(ledger, [source], people).pending;
        return scan(ledger, [source], people, [{ key: source.key, action: "link", target,
          version: pending.version, reviewer: "independent", reason: "Verified keyed history" }]).resolved;
      } finally { ledger.close(); }
    })();
    const rebuild = (approvals: readonly Approval[]) => {
      const stage = profileNavigation(heads, resolved, profiles, approvals, { imported });
      const index = reviewedProfiles(profiles, accounts, stage.redirects);
      return { input: navigationInputs(stage.candidates, approvals, index), index,
        links: profileRedirects(index), candidates: stage.candidates };
    };
    const initial = rebuild([]);
    expect(initial.candidates).toHaveLength(1);
    const byline = { resourceType: "Composition", id: "cf-19", status: "final", date: "2025-04-01",
      type: { text: "Minutes" }, title: "Minutes", author: [{ reference: "Practitioner/" + old }] };
    const task = { resourceType: "Task", id: "observed", status: "requested", intent: "order",
      requester: byline.author[0] };
    await seed(db, [
      ...[...records, byline, task].map(resource => ({ scope: "public", resource })),
      { scope: "private", resource: { resourceType: "Group", id: "private", type: "person", actual: true } },
      { scope: "authority", resource: policyResource({ id: "private", scope: "private", root: "Group/private",
        managers: ["Practitioner/" + target], readers: [{ kind: "person", reference: "Practitioner/" + target }] }) },
    ]);
    const config = '{"filer":11,"reviewer":22,"other":33}';
    const bindings = identityBindings(config)!;
    const bound = identityBindings('{"filer":11,"reviewer":22,"other":33,"cf-former":44}')!;
    await provisionWorkContacts(db, { identityReview: true, stewards: ["filer","reviewer","other"], employments: [] }, config);
    const outside = () => db`select key,version,body from revision where scope<>${reviewScope} order by key,version`;
    const before = await outside();
    const base = "http://localhost/fhir";
    const request = (path: string, parameter?: any[], key?: string, etag?: string) => new Request(base + "/" + path,
      parameter ? { method: "POST", body: JSON.stringify({ resourceType: "Parameters", parameter }),
        headers: { "content-type": "application/fhir+json", "idempotency-key": key!, ...(etag && { "if-match": etag }) },
      } : undefined);
    const send = (req: Request, actor = "reviewer", nav = initial.input, subjects = bindings) => {
      const person = "Practitioner/" + actor;
      return new ScopedService(db, base, "test", undefined, undefined, true, subjects, nav)
        .handle(req, person, "github", subjects.get(person));
    };
    const success = async (pending: Promise<Response>) => {
      const response = await pending, body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      validateResource(body);
      return body;
    };
    const meta = await success(send(request("metadata")));
    expect(JSON.stringify(meta)).toContain("confirm-profile-link");
    const form = await success(send(request("Task/$identity-review-form"), "filer"));
    const reference = (linkId: string, id: string) => ({
      linkId, answer: [{ valueReference: { reference: id + "/_history/1" } }],
    });
    const open = async (key: string, split = false, person = target) => {
      const response = await success(send(request("Task/$request-identity-review", [{
        name: "questionnaireResponse", resource: {
          resourceType: "QuestionnaireResponse", status: "completed", questionnaire: form.url + "|" + form.version,
          item: [
            { linkId: "action", answer: [form.item[0].answerOption[split ? 1 : 0]] },
            reference(split ? "source" : "retain", "Practitioner/" + person),
            reference(split ? "destination" : "retire", "Practitioner/" + old),
            reference("evidence", "Task/observed"),
            { linkId: "reason", answer: [{ valueString: "Check the original credit." }] },
          ],
        },
      }], key), "filer"));
      return "Task/" + response.id;
    };
    const preview = async (path: string, actor = "reviewer", nav = initial.input, subjects = bindings) => {
      const data = await success(send(request(path + "/$identity-impact"), actor, nav, subjects));
      expect(JSON.stringify(data)).not.toMatch(/private-user-key|private-contact-|original credit/);
      return data.parameter.find((p: any) => p.name === "profileLink")?.part;
    };
    const confirm = (path: string, plan: any[], key: string, match = 'W/"1"') =>
      request(path + "/$confirm-profile-link", [
        ...plan.filter(p => ["decision","digest","expires"].includes(p.name)),
        { name: "reason", valueString: "Review completed." },
      ], key, match);
    const merge = await open("merge");
    expect(await preview(merge, "filer")).toBeUndefined();
    expect(await preview(merge, "reviewer", initial.input, bound)).toBeUndefined();
    expect(await preview(await open("wrong", false, "unrelated"))).toBeUndefined();
    const stale = structuredClone(initial.input);
    stale.eligible.get(old)!.toPin = "0".repeat(64);
    expect(await preview(merge, "reviewer", stale)).toBeUndefined();
    const publish = await preview(merge);
    expect(publish.find((p: any) => p.name === "decision").valueCode).toBe("publish");
    const apply = () => confirm(merge, publish, "publish");
    expect((await send(apply(), "filer")).status).toBe(409);
    expect((await send(apply(), "other")).status).toBe(412);
    expect((await send(apply(), "reviewer", initial.input, bound)).status).toBe(409);
    expect((await send(confirm(merge, publish, "old", 'W/"3"'))).status).toBe(412);
    const competitor = await open("second");
    const prior = await preview(competitor);
    const [first,retry] = await Promise.all([success(send(apply())), success(send(apply()))]);
    expect(first.status).toBe("completed");
    expect(retry).toEqual(first);
    expect((await send(confirm(competitor, prior, "old-plan"))).status).toBe(409);
    const approved = await caseApprovals(db, initial.input, bindings);
    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({ from: old, to: target, stamp: initial.candidates[0].stamp, action: "publish" });
    const installed = rebuild(approved);
    expect([...installed.links]).toEqual([[old,target]]);
    // Install each reviewed projection into its own preview database. A
    // profile lookup must never change evidence or account heads in the case DB.
    const lookup = async (index: typeof installed.index) => {
      const to = profileRedirects(index).get(old);
      let result: Response;
      await withRuntimeRoles(async preview => {
        await seed(preview, records.map(person => ({
          scope: "public",
          resource: person.id !== old || !to ? person : {
            ...person, extension: [{ url: profileDestination, valueReference: { reference: "Practitioner/" + to } }],
          },
        })));
        expect(await checkInstalledNavigation(preview, initial.candidates, to ? approved : []))
          .toEqual(to ? installed.input : initial.input);
        await expect(checkInstalledNavigation(preview, initial.candidates, to ? [] : approved)).rejects.toThrow();
        const serve = communityReader(preview, async () => ({ method: "picked", practitioner: "filer" }), "https://" + simulationHost, false);
        result = await serve(new Request("https://" + simulationHost + "/fhir/Practitioner/$profile?id=" + old,
          { headers: {host: simulationHost, "sec-fetch-site": "same-origin"} }));
      });
      return result!;
    };
    // An unlinked imported Practitioner still has a profile under its own id.
    const unlinked = async (index: typeof installed.index) => {
      const details = personDetails(await success(lookup(index)), old);
      expect(details?.name).toBe("Same Display");
      expect(details?.redirect).toBeUndefined();
    };
    await unlinked(initial.index);
    const profile = await success(lookup(installed.index));
    expect(personDetails(profile, old)?.redirect).toBe(target);
    expect(JSON.stringify(profile)).not.toMatch(/private-|reviewer|original credit|navigation-|Task\//);
    expect(await caseApprovals(db, installed.input, bindings)).toEqual(approved);
    expect(() => navigationInputs(initial.candidates, approved, initial.index)).toThrow();
    expect(() => navigationInputs(initial.candidates, [], installed.index)).toThrow();
    await expect(caseApprovals(db, initial.input, bound)).rejects.toThrow();
    expect(profileNavigation(heads, [], profiles, approved, { imported }).redirects.size).toBe(0);
    const drift = navigationInputs([], approved, profiles);
    await expect(caseApprovals(db, drift, bindings)).rejects.toThrow();
    await expect(caseApprovals(workflow, installed.input, bindings)).rejects.toThrow();
    const split = await open("split", true);
    expect((await preview(split, "reviewer", drift)).find((p: any) => p.name === "decision").valueCode).toBe("retract");
    const retract = await preview(split, "reviewer", installed.input);
    expect(retract.find((p: any) => p.name === "decision").valueCode).toBe("retract");
    await success(send(confirm(split, retract, "retract"), "reviewer", installed.input));
    const removed = await caseApprovals(db, installed.input, bindings);
    expect(removed).toEqual([]);
    expect(await caseApprovals(db, drift, bindings)).toEqual([]);
    expect(rebuild(removed).links.size).toBe(0);
    await unlinked(rebuild(removed).index);
    expect(await caseApprovals(db, rebuild(removed).input, bindings)).toEqual([]);
    expect((await send(confirm(competitor, prior, "aba"))).status).toBe(412);
    expect(await outside()).toEqual(before);
    expect(await workflow`select key from revision where scope=${reviewScope}`).toHaveLength(0);
  }, 3),
  20000,
);
