import { expect, test } from "bun:test";
import { provisionWorkContacts } from "../../../scripts/engine-account-provision";
import { reviewScope, stewardRoster } from "../../community/account";
import { identityTracker } from "../../community/identityReview";
import { taskTrackerId } from "../../model";
import { policyResource } from "../access";
import { transaction } from "../commit";
import { registerConsumer } from "../events";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { validateResource } from "../wire";
import { identityBindings } from "./contact";
import { ScopedService } from "./index";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "signed merge and split investigations are versioned, independent and invisible in ordinary work",
  async () => withRuntimeRoles(async (db, read, workflow) => {
    const actor = "Practitioner/gh-reviewer", base = "http://localhost/fhir";
    const bindings = '{"gh-reviewer":901,"gh-second":902,"alpha":903}';
    const install = { stewards: ["gh-reviewer", "gh-second", "alpha"], identityReview: true, employments: [] };
    const opts = [base, "test", undefined, undefined, true, identityBindings(bindings)] as const;
    const service = new ScopedService(db, ...opts);
    const ordinary = new ScopedService(workflow, ...opts);
    const get = (path: string) => new Request(base + "/" + path);
    const signed = (req: Request) => service.handle(req, actor, "github", 901);
    const reviewer = (req: Request) => service.handle(req, "Practitioner/gh-second", "github", 902);
    const open = "Task/$request-identity-review";
    const formPath = "Task/$identity-review-form";
    const evidence = { resourceType: "Task", id: "observation", status: "requested", intent: "order" };
    await seed(db, [
      ...[...install.stewards, "beta"].map(id => ({
        scope: "public", resource: { resourceType: "Practitioner", id, active: true },
      })),
      { scope: "public", resource: evidence },
      { scope: "restricted", resource: { ...evidence, id: "hidden" } },
    ]);
    expect(await (await signed(get("metadata"))).text()).not.toContain("identity-review");
    await provisionWorkContacts(db, install, bindings);
    await seed(db, [{scope: "authority", resource: policyResource({
      id: "wrong-grant", root: identityTracker, scope: reviewScope, managers: [actor], readers: [{kind:"signed-in"}],
    })}]);
    const consumer = { id: "ordinary", actor, kinds: ["Task", "Provenance", "QuestionnaireResponse"] };
    await registerConsumer(db, consumer);
    const before = await db`select key,body from revision where scope<>${reviewScope} order by key`;
    const cs = await (await signed(get("metadata"))).json();
    validateResource(cs);
    const ops = cs.rest[0].resource.find((r: any) => r.type === "Task").operation;
    for (const name of ["identity-review-form","identity-reviews","request-identity-review","identity-review","identity-impact","request-evidence","supply-evidence","close-review"])
      expect(ops.some((op: any) => op.name === name)).toBe(true);
    expect(await (await service.handle(get("metadata"), actor)).text()).not.toContain("identity-review");
    const form = await (await signed(get(formPath))).json();
    validateResource(form);
    const reason = "Sensitive discrepancy in a historical attribution";
    const queue = "Task/$identity-reviews";
    const list = async (as: (req: Request) => Promise<Response> = reviewer) => {
      const res = await as(get(queue));
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const result = await res.json();
      validateResource(result);
      const serialized = JSON.stringify(result);
      for (const omitted of [reason, "observation", "gh-reviewer", "gh-second", "QuestionnaireResponse", "dated confirmation"])
        expect(serialized).not.toContain(omitted);
      const [total,...items] = result.parameter;
      expect(total).toEqual({name:"count",valueInteger:items.length});
      return items.map((item: any) => {
        const part = (name: string) => item.part.find((p: any) => p.name === name);
        return [part("case").valueReference.reference,part("action").valueCode,part("status").valueCode,part("current").valueBoolean];
      });
    };
    expect(await list()).toEqual([]);
    expect((await service.handle(get(queue), actor)).status).toBe(403);
    expect((await service.handle(get(queue), actor, "github", 902)).status).toBe(403);
    expect((await reviewer(get(queue+"?person=beta"))).status).toBe(400);
    const answer = (split = false, left = "Practitioner/alpha/_history/1", source = "Task/observation/_history/1") => ({
      resourceType: "QuestionnaireResponse", status: "completed", questionnaire: form.url + "|" + form.version,
      item: [
        { linkId: "action", answer: [form.item[0].answerOption[split ? 1 : 0]] },
        { linkId: split ? "source" : "retain", answer: [{ valueReference: { reference: left } }] },
        { linkId: split ? "destination" : "retire", answer: [{ valueReference: { reference: "Practitioner/beta/_history/1" } }] },
        { linkId: "evidence", answer: [{ valueReference: { reference: source } }] },
        { linkId: "reason", answer: [{ valueString: reason }] },
      ],
    });
    const post = (path: string, key: string, parameter: object, match?: string) => new Request(base + "/" + path, {
      method: "POST", headers: { "content-type": "application/fhir+json", "idempotency-key": key,
        ...(match && { "if-match": match }) },
      body: JSON.stringify({ resourceType: "Parameters", parameter: Array.isArray(parameter) ? parameter : [parameter] }),
    });
    const file = (resource: any = answer()) => post(open, "merge", { name: "questionnaireResponse", resource });
    expect((await service.handle(file(), actor)).status).toBe(403);
    expect((await service.handle(file(), actor, "github", 902)).status).toBe(403);
    const token = file();
    token.headers.set("authorization", "Bearer jft_denied");
    expect((await signed(token)).status).toBe(403);
    expect((await signed(file(answer(false, actor + "/_history/1")))).status).toBe(403);
    expect((await signed(file(answer(false, "Practitioner/beta/_history/1")))).status).toBe(422);
    expect((await signed(file(answer(false, "Practitioner/alpha/_history/2")))).status).toBe(412);
    expect((await signed(file({ ...answer(), author: { reference: actor } }))).status).toBe(422);
    expect((await signed(file({ ...answer(), questionnaire: form.url + "|0" }))).status).toBe(422);
    const hidden = await signed(file(answer(false, undefined, "Task/hidden/_history/1")));
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain("hidden");
    const [created, replay] = await Promise.all([signed(file()), signed(file())]);
    expect([created.status, replay.status]).toEqual([200, 200]);
    const task = await created.json();
    expect(await replay.json()).toEqual(task);
    expect(taskTrackerId(task)).toBe(identityTracker.slice(6));
    expect(task.status).toBe("requested");
    expect(task.requester.reference).toBe(actor);
    expect((await signed(file(answer(true)))).status).toBe(409);
    const split = await signed(post(open, "split", {name:"questionnaireResponse", resource:answer(true)}));
    const splitCase = await split.json();
    expect(splitCase.code.coding[0].code).toBe("split-people");
    const target = "Task/" + task.id;
    const view = target + "/$identity-review";
    const initialSplit = ["Task/"+splitCase.id, "split-people", "requested", true];
    expect(await list(signed)).toEqual([initialSplit,[target,"merge-people","requested",true]]);
    expect(await list(request => service.handle(request, "Practitioner/alpha", "github", 903))).toEqual([]);
    const impact = target + "/$identity-impact";
    const comparison = await reviewer(get(impact));
    expect(comparison.status).toBe(200);
    expect(comparison.headers.get("cache-control")).toBe("private, no-store");
    expect(comparison.headers.get("etag")).toBe('W/"1"');
    const inventory = await comparison.json();
    validateResource(inventory);
    const bindingFlags = inventory.parameter.filter((p: any) => p.name === "account")
      .map((p: any) => p.part.find((part: any) => part.name === "configuredBinding").valueBoolean);
    expect(bindingFlags).toEqual([true, false]);
    expect(JSON.stringify(inventory)).not.toContain("Read policies differ.");
    const onVersion = (etag: string) => reviewer(new Request(base + "/" + impact, { headers: { "if-match": etag } }));
    expect((await onVersion('W/"2"')).status).toBe(412);
    expect(await (await service.handle(get("metadata"), actor)).text()).not.toContain("identity-impact");
    expect((await reviewer(get(impact + "?person=alpha"))).status).toBe(400);
    expect((await reviewer(post(impact, "no-execution", []))).status).toBe(405);
    expect((await service.handle(get(impact), actor)).status).toBe(403);
    expect((await service.handle(get(impact), "Practitioner/alpha", "github", 903)).status).toBe(403);
    const readCase = await reviewer(get(view));
    const version = readCase.headers.get("etag")!;
    expect(version).toBe('W/"1"');
    const bundle = await readCase.json();
    validateResource(bundle);
    const qr = bundle.entry[1].resource;
    expect(task.input[0].valueReference.reference).toBe("QuestionnaireResponse/" + qr.id);
    expect(qr.subject.reference).toBe(target);
    expect(qr.author.reference).toBe(actor);
    expect(qr.item).toEqual(answer().item);
    expect((await service.handle(get(view), "Practitioner/alpha", "github", 903)).status).toBe(403);
    const ask = (key = "ask", match = version) => post(target + "/$request-evidence", key,
      { name: "reason", valueString: "Please supply dated confirmation" }, match);
    expect((await reviewer(ask("missing", ""))).status).toBe(428);
    const held = await reviewer(ask());
    expect(held.status).toBe(200);
    expect(held.headers.get("etag")).toBe('W/"2"');
    expect((await reviewer(get(impact))).headers.get("etag")).toBe('W/"2"');
    const changed = await held.json();
    expect(changed.status).toBe("on-hold");
    expect(await list()).toEqual([[target,"merge-people","on-hold",true],initialSplit]);
    expect((await reviewer(ask("other"))).status).toBe(412);
    expect((await reviewer(ask("repeat", 'W/"2"'))).status).toBe(409);
    expect(await (await reviewer(ask())).json()).toEqual(changed);
    expect((await (await signed(get(view))).json()).entry[0].resource).toEqual(changed);
    const proofs = await db`select body from revision where scope=${reviewScope} and key like 'Provenance/%'`;
    expect(proofs).toHaveLength(3);
    expect(proofs.map((r: any) => JSON.parse(r.body)).find((p: any) => p.target[0].reference === target + "/_history/2")
      .agent[0].who.reference).toBe("Practitioner/gh-second");
    expect(await db`select key,body from revision where scope<>${reviewScope} order by key`).toEqual(before);
    await registerConsumer(db, { ...consumer, id:"late" }, true);
    expect(await db`select * from event_delivery`).toHaveLength(0);

    for (const path of [target, view, target + "/_history", "QuestionnaireResponse/" + qr.id, identityTracker]) {
      const res = await ordinary.handle(get(path), actor);
      expect([403,404], path).toContain(res.status);
    }
    for (const path of ["Task","Provenance","QuestionnaireResponse","_history","Basic",
        "Practitioner?_revinclude=Task:requester", "Task?_id=" + task.id + "&_summary=count"]) {
      const response = await ordinary.handle(get(path), actor, "github", 901);
      expect(response.status, path).toBe(200);
      const text = await response.text();
      for (const value of [reason, "needs-evidence", "IDENTITY", qr.id]) expect(text).not.toContain(value);
      if (path === "Task") expect(JSON.parse(text).total).toBe(1);
      if (path.startsWith("Task?")) expect(JSON.parse(text).total).toBe(0);
    }
    const forged = { ...task, status: "completed" };
    for (const type of ["batch", "transaction"]) {
      const req = new Request(base, { method: "POST", headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({ resourceType: "Bundle", type, entry: [
          { resource: forged, request: { method: "PUT", url: target } },
        ] }) });
      expect((await ordinary.handle(req, actor, "github", 901)).status).toBeGreaterThanOrEqual(400);
    }
    await expect(workflow`insert into resource(key,kind,scope,current_version)
      values ('Task/forged','Task',${reviewScope},1)`).rejects.toMatchObject({ errno: "42501" });
    expect(await workflow`select * from revision where scope=${reviewScope}`).toHaveLength(0);
    expect(await workflow`select * from receipt`).toHaveLength(0);
    await read.begin(async tx => {
      await tx`set local role engine_reader`;
      await tx`select set_config('engine.access',${JSON.stringify({ scopes:[reviewScope] })},true)`;
      expect(await tx`select * from task_listing`).toHaveLength(0);
      expect(await tx`select * from task_counts`).toHaveLength(0);
    });
    await expect(transaction(db, { actor, scope: "public" }, {
      resourceType: "Bundle", type: "transaction", entry: [{ resource: { ...evidence, id: "link",
        basedOn: [{ reference: target }] }, request: { method: "PUT", url: "Task/link" } }],
    })).rejects.toMatchObject({status:422});
    // A newer role changes the impact inventory without changing the case version.
    await seed(db, [{ scope: "public", resource: {
      resourceType: "PractitionerRole", id: "new-role", practitioner: { reference: "Practitioner/beta" },
    } }]);
    const current = await onVersion('W/"2"');
    expect(current.status).toBe(200);
    expect(await current.text()).toContain("PractitionerRole/new-role/_history/1");
    expect(JSON.stringify(inventory)).not.toContain("PractitionerRole/new-role");
    // A subsequent change to the evidence blocks a new review decision.
    await transaction(db, {actor:"operator", scope:"public"}, {
      resourceType:"Bundle", type:"transaction", entry:[{
        resource: { ...evidence, status: "completed" },
        request:{ method:"PUT", url:"Task/observation", ifMatch:'W/"1"' },
      }],
    });
    expect((await reviewer(get(impact))).status).toBe(412);
    const splitTask = "Task/" + splitCase.id;
    expect(await list()).toEqual([[target,"merge-people","on-hold",false],[splitTask,"split-people","requested",false]]);
    expect((await reviewer(post(splitTask + "/$request-evidence", "stale-proof",
      {name:"reason", valueString:"Check source"}, 'W/"1"'))).status).toBe(412);
    expect(await (await reviewer(ask())).json()).toEqual(changed);
    const beforeFollowup = await db`select key,body from revision where scope<>${reviewScope} order by key,version`;
    const updated = "Task/observation/_history/2";
    const followup = (resource = answer(false, undefined, updated), key = "followup", match = 'W/"2"') =>
      post(target + "/$supply-evidence", key, { name: "questionnaireResponse", resource }, match);
    expect((await signed(followup(undefined, "missing", ""))).status).toBe(428);
    expect((await signed(followup(undefined, "stale", version))).status).toBe(412);
    expect((await signed(followup(answer()))).status).toBe(412);
    expect((await signed(followup(answer(true, undefined, updated)))).status).toBe(422);
    expect((await signed(followup(answer(false, "Practitioner/gh-second/_history/1", updated)))).status).toBe(422);
    expect((await signed(followup(answer(false, undefined, "Task/hidden/_history/1")))).status).toBe(404);
    expect((await service.handle(followup(), actor)).status).toBe(403);
    const [resumed, retried] = await Promise.all([signed(followup()), signed(followup())]);
    expect(resumed.status).toBe(200);
    expect(resumed.headers.get("etag")).toBe('W/"3"');
    const fresh = await (await reviewer(get(impact))).json();
    expect(fresh.parameter.find((p: any) => p.name === "evidence").valueReference.reference).toBe(updated);
    const pending = await resumed.json();
    expect(await retried.json()).toEqual(pending);
    expect(pending.status).toBe("requested");
    expect(pending.statusReason).toBeUndefined();
    expect(pending.note[0].authorReference.reference).toBe("Practitioner/gh-second");
    expect(pending.note[0].text).toBe(changed.statusReason.text);
    const trail = await (await reviewer(get(view))).json();
    validateResource(trail);
    expect(trail.entry).toHaveLength(3);
    expect(trail.entry[1].resource).toEqual(qr);
    const added = trail.entry[2].resource;
    expect(added.id).not.toBe(qr.id);
    expect(added.author.reference).toBe(actor);
    expect(added.subject.reference).toBe(target);
    expect(added.item).toEqual(answer(false, undefined, updated).item);
    expect(pending.input[1].valueReference.reference).toBe("QuestionnaireResponse/" + added.id);
    const followProof = await db`select v.body from revision v where v.scope=${reviewScope} and v.key like 'Provenance/%'
      and v.body::jsonb#>>'{target,0,reference}'=${target + "/_history/3"}`;
    expect(followProof).toHaveLength(1);
    expect(JSON.parse(followProof[0].body).target[1].reference).toBe("QuestionnaireResponse/" + added.id + "/_history/1");
    expect((await reviewer(ask("more", 'W/"3"'))).status).toBe(200);
    expect((await signed(followup(undefined, "duplicate", 'W/"4"'))).status).toBe(409);

    const close = (id = target, outcome = "rejected", key = "reject", match = 'W/"4"', why = "Insufficient evidence") =>
      post(id + "/$close-review", key, [{ name: "outcome", valueCode: outcome }, { name: "reason", valueString: why }], match);
    expect((await reviewer(close(target, "approved"))).status).toBe(422);
    expect((await reviewer(close(target, "rejected", "empty", 'W/"4"', "  "))).status).toBe(422);
    expect((await reviewer(close(target, "rejected", "stale", 'W/"3"'))).status).toBe(412);
    expect((await service.handle(close(), "Practitioner/alpha", "github", 903)).status).toBe(403);
    const [decision, conflicting] = await Promise.all([reviewer(close()), signed(close(target, "withdrawn", "withdraw"))]);
    expect([decision.status, conflicting.status].sort()).toEqual([200, 412]);
    expect((await reviewer(get(impact))).status).toBe(409);
    const rejected = decision.ok;
    const final = await (rejected ? decision : conflicting).json();
    expect(final.status).toBe(rejected ? "rejected" : "cancelled");
    expect(final.businessStatus.coding[0].code).toBe(rejected ? "rejected" : "withdrawn");
    expect(final.statusReason.text).toBe("Insufficient evidence");
    expect(final.meta.versionId).toBe("5");
    expect(await (await signed(followup())).json()).toEqual(pending);
    expect((await reviewer(ask("reopen", 'W/"5"'))).status).toBe(409);
    expect((await signed(followup(undefined, "after", 'W/"5"'))).status).toBe(409);
    expect((await reviewer(close(target, "rejected", "redo", 'W/"5"'))).status).toBe(409);
    expect((await (await signed(get(view))).json()).entry[0].resource).toEqual(final);
    // Closure is safe even if the earlier public observation has since advanced.
    const alternate = rejected ? "withdrawn" : "rejected";
    const endSplit = (why?: string) => close(splitTask, alternate, "end-split", version, why);
    expect(await list()).toEqual([[splitTask,"split-people","requested",false]]);
    const closed = await (await reviewer(endSplit())).json();
    expect(await list()).toEqual([]);
    expect(closed.status).toBe(rejected ? "cancelled" : "rejected");
    expect(closed.businessStatus.coding[0].code).toBe(alternate);
    expect(await (await reviewer(endSplit())).json()).toEqual(closed);
    expect((await reviewer(endSplit("Changed rationale"))).status).toBe(409);
    expect(await db`select key,body from revision where scope<>${reviewScope} order by key,version`).toEqual(beforeFollowup);
    expect(await workflow`select * from revision where scope=${reviewScope}`).toHaveLength(0);
    expect(await workflow`select * from receipt`).toHaveLength(0);
    expect((await ordinary.handle(get("QuestionnaireResponse/" + added.id), actor)).status).toBe(404);
    // Withdrawing an older observation from public view hides the entire
    // case, even if its latest evidence is current and visible.
    const older = await signed(post(open, "older", {name:"questionnaireResponse",resource:answer(false, undefined, updated)}));
    const oldTarget = "Task/" + (await older.json()).id;
    await seed(db, [{ scope:"public",resource:{ ...evidence,id:"new-proof" } }]);
    expect((await reviewer(post(oldTarget+"/$request-evidence", "old-more", {name:"reason", valueString:"More"}, version))).status).toBe(200);
    expect((await signed(post(oldTarget+"/$supply-evidence", "new-proof", {
      name:"questionnaireResponse",resource:answer(false,undefined,"Task/new-proof/_history/1"),
    },'W/"2"'))).status).toBe(200);
    expect(await list()).toEqual([[oldTarget,"merge-people","requested",true]]);
    await transaction(db, {actor:"operator", scope:"public"}, {resourceType:"Bundle",type:"transaction",
      entry:[{ request:{method:"DELETE",url:"Task/observation",ifMatch:'W/"2"'} }]});
    expect((await reviewer(get(oldTarget+"/$identity-review"))).status).toBe(404);
    expect(await list()).toEqual([]);
    await transaction(db, {actor:"operator", scope:"authority"}, {
      resourceType:"Bundle", type:"transaction", entry:[{ request:{ method:"DELETE", url: stewardRoster } }],
    });
    expect((await reviewer(get(queue))).status).toBe(403);
    expect((await reviewer(get(impact))).status).toBe(403);
    expect((await signed(file())).status).toBe(403);
    expect((await signed(followup())).status).toBe(403);
    expect((await reviewer(endSplit())).status).toBe(403);
    expect((await reviewer(ask())).status).toBe(403);
    expect((await signed(get(view))).status).toBe(403);
    expect(await (await signed(get("metadata"))).text()).not.toContain("identity-review");
  }, 4), 20000
);
