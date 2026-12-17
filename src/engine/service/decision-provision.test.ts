import { test, expect } from "bun:test";
import { provisionDecisions } from "../../../scripts/engine-decision-provision";
import { authorizeReassignment, verifiedChair, authorizeEdit, decisionPolicy, editPolicy, reassignmentPolicy } from "../../community/authority";
import { authorizeIntake, intakePolicy } from "../../community/intake";
import { transaction } from "../commit";
import { CS_KIND, EXT, SYS_ISSUE_KEY } from "../../model";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";

const tracker = "Basic/feedback";
const actor = "Practitioner/operator";
const pc = "Organization/pc";
const oo = "Organization/oo";
const policy = { id: "approve", tracker, eligible: [pc, oo] };
const first = decisionPolicy(policy);
const wider = decisionPolicy({ ...policy, mode: "any-eligible-chair" });
function entry(resource: any, prior = 0) {
  return {
    resource,
    request: {
      method: "PUT", url: resource.resourceType + "/" + resource.id,
      ...(prior ? { ifMatch: 'W/"' + prior + '"' } : { ifNoneMatch: "*" }),
    },
  };
}
const batch = (...entries: ReturnType<typeof entry>[]) =>
  JSON.stringify({ resourceType: "Bundle", type: "transaction", entry: entries });

test.skipIf(!process.env.ENGINE_TEST_DB)("A reviewed transaction updates tracker policies atomically and preserves private evidence", async () => {
  await withRuntimeRoles(async (db, _reader, workflow) => {
    const board = {
      resourceType: "Basic", id: "feedback",
      code: { coding: [{ system: CS_KIND, code: "tracker" }] },
    };
    await seed(db, [
      { scope: "members", resource: board },
      { scope: "public", resource: { ...board, id: "another" } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "operator", active: true } },
      ...["pc", "oo", "retired"].map(id => ({
        scope: "public", resource: { resourceType: "Organization", id, active: id !== "retired" },
      })),
    ]);
    const check = async (changes: number) => {
      const rows: { key: string; body: string }[] = await db`select key,body from revision where scope='authority' order by version`;
      expect(rows.filter(r => r.key === "Basic/approve")).toHaveLength(changes);
      const audit = rows.filter(r => r.key.startsWith("Provenance/")).map(r => JSON.parse(r.body));
      expect(audit).toHaveLength(changes);
      for (let v = 1; v <= changes; v++) {
        const target = "Basic/approve/_history/" + v;
        expect(audit.filter(r => r.target[0].reference === target && r.agent[0].who.reference === actor)).toHaveLength(1);
      }
      expect(await db`select key from outbox where key='Basic/approve'`).toHaveLength(changes);
    };
    const create = batch(entry(first));
    const run = (body: string) => provisionDecisions(db, actor, body, false);
    await provisionDecisions(db, actor, create);
    await check(0);
    await expect(provisionDecisions(workflow, actor, create, false)).rejects.toThrow();
    await expect(provisionDecisions(db, "Practitioner/missing", create, false)).rejects.toThrow();
    await expect(run(batch(entry(first), entry(decisionPolicy({ ...policy, id: "copy" }))))).rejects.toThrow();
    await check(0);
    await run(create);
    await expect(run(create)).rejects.toMatchObject({ status: 412 });
    for (const resource of [
      decisionPolicy({ ...policy, tracker: "Basic/another" }),
      decisionPolicy({ ...policy, action: "withdraw" }),
      decisionPolicy({ ...policy, eligible: [], editors: [actor] }),
      decisionPolicy({ ...policy, editors: [actor, actor] }),
      decisionPolicy({ ...policy, editors: ["Practitioner/missing"] }),
      decisionPolicy({ ...policy, editors: [pc] }),
      decisionPolicy({ ...policy, eligible: ["Organization/retired"] }),
      decisionPolicy({ ...policy, eligible: ["Organization/missing"], enabled: false }),
      reassignmentPolicy({ ...policy, mode: "assigned-unit", triage: false }),
      { ...first, modifierExtension: first.extension },
    ]) await expect(run(batch(entry(resource, 1)))).rejects.toThrow();
    await check(1);
    const change = batch(entry(wider, 1));
    const results = await Promise.allSettled([run(change), run(change)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 412 } });
    await check(2);
    await run(batch(entry(decisionPolicy({ ...policy, mode: "any-eligible-chair", enabled: false }), 2)));
    await check(3);
  }, 3);
}, 30000);

test.skipIf(!process.env.ENGINE_TEST_DB)("Reviewed filing policies are private, conditional and take effect through authorizeIntake", async () => {
  await withRuntimeRoles(async (db, _reader, workflow) => {
    const board = { resourceType: "Basic", id: "feedback", code: { coding: [{ system: CS_KIND, code: "tracker" }] } };
    const pat = "Practitioner/pat";
    const named = intakePolicy(tracker, [pat], "file");
    const open = intakePolicy(tracker, "signed-in", "file");
    const inactive = intakePolicy(tracker, [pat], "file", false);
    const practitioner = (id: string, active = true) => ({ resourceType: "Practitioner", id, active });
    await seed(db, [
      { scope: "members", resource: board },
      { scope: "members", resource: practitioner("hidden") },
      { scope: "public", resource: { ...board, id: "other" } },
      { scope: "public", resource: { ...board, id: "new" } },
      { scope: "public", resource: { ...board, id: "form", code: { text: "Other Basic" } } },
      { scope: "public", resource: practitioner("operator") },
      { scope: "public", resource: practitioner("pat") },
      { scope: "public", resource: practitioner("retired", false) },
      { scope: "public", resource: { resourceType: "Organization", id: "pc", active: true } },
      { scope: "authority", resource: intakePolicy("Basic/other/_history/1", "signed-in", "pinned") },
    ]);
    const run = (...entries: ReturnType<typeof entry>[]) => provisionDecisions(db, actor, batch(...entries), false);
    const check = (who: string) => workflow.begin("isolation level serializable", tx => authorizeIntake(tx, who, tracker, true));
    const deny = (who: string) => expect(check(who)).rejects.toMatchObject({ status: 403 });
    await provisionDecisions(db, actor, batch(entry(named)));
    await deny(pat);
    await expect(provisionDecisions(workflow, actor, batch(entry(named)), false)).rejects.toThrow();
    await expect(provisionDecisions(db, "Practitioner/retired", batch(entry(named)), false)).rejects.toThrow();
    for (const invalid of [
      inactive, intakePolicy(tracker, []), intakePolicy(tracker, [pat, pat]),
      ...["Practitioner/missing", "Practitioner/hidden", "Practitioner/retired", pc, pat + "/_history/1"]
        .map(ref => intakePolicy(tracker, [ref])),
      ...["Basic/missing", "Basic/form", "Basic/other", tracker + "/_history/1"].map(ref => intakePolicy(ref, [pat])),
      { ...named, extension: [...named.extension, open.extension[1]] },
      { ...named, modifierExtension: named.extension },
    ]) await expect(run(entry(invalid))).rejects.toThrow();
    await expect(run(entry(named), entry({ ...open, id: "competitor" }))).rejects.toThrow();
    await deny(pat);
    const decision = decisionPolicy({ ...policy, eligible: [pc] });
    await run(entry(decision), entry(named));
    await check(pat);
    await deny(actor);
    await expect(run(entry(open))).rejects.toMatchObject({ status: 412 });
    await expect(run(entry({ ...open, id: "competitor" }))).rejects.toThrow();
    await expect(run(entry(intakePolicy("Basic/new", [pat], "file"), 1))).rejects.toThrow();
    await expect(run(entry({ ...open, id: decision.id }, 1))).rejects.toThrow();
    await expect(run(entry({ ...decision, id: named.id }, 1))).rejects.toThrow();
    await expect(run(entry(intakePolicy(tracker, "signed-in", "file", false), 1))).rejects.toThrow();
    const results = await Promise.allSettled([run(entry(open, 1)), run(entry(open, 1))]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 412 } });
    await check(actor);
    await deny("Practitioner/retired");
    await expect(run(entry(named, 1))).rejects.toMatchObject({ status: 412 });
    await run(entry(named, 2));
    await deny(actor);
    const setActive = (active: boolean) => transaction(db, { scope: "public", actor }, {
      resourceType: "Bundle", type: "transaction", entry: [
        { request: { method: "PUT", url: pat }, resource: practitioner("pat", active) },
      ],
    });
    await setActive(false);
    await run(entry(inactive, 3));
    await setActive(true);
    await deny(pat);
    await deny(actor);
    const proofs = await db`select body from revision where scope='authority' and key like 'Provenance/%'`;
    expect(proofs).toHaveLength(4);
    const targets = proofs.flatMap(({ body }: any) => JSON.parse(body).target.map((t: any) => t.reference));
    expect(targets.sort()).toEqual(["Basic/approve/_history/1", ...[1, 2, 3, 4].map(v => "Basic/file/_history/" + v)]);

    // Even competing inserts at distinct URLs must agree on one tracker policy.
    const creates = await Promise.allSettled(["file-a", "file-b"].map(id =>
      run(entry(intakePolicy("Basic/new", [pat], id)))));
    expect(creates.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(creates.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 403 } });
    await workflow.begin("isolation level serializable", tx => authorizeIntake(tx, pat, "Basic/new", true));
  }, 3);
}, 30000);

test.skipIf(!process.env.ENGINE_TEST_DB)("The operator can install and revoke one edit policy alongside separate filing and decision grants", async () => {
  await withRuntimeRoles(async (db, _reader, workflow) => {
    const pat = "Practitioner/pat";
    const spec = { id: "edit", tracker, editors: [pat] };
    const named = editPolicy(spec);
    const combined = { ...spec, eligible: [pc] };
    await seed(db, [
      { scope: "members", resource: {
        resourceType: "Basic", id: "feedback", code: { coding: [{ system: CS_KIND, code: "tracker" }] },
      } },
      { scope: "members", resource: {
        resourceType: "Task", id: "review", status: "requested", intent: "order", priority: "routine",
        code: { text: "Issue" }, businessStatus: { text: "Submitted" }, description: "Review",
        identifier: [{ system: SYS_ISSUE_KEY, value: "TEST-1" }],
        extension: [{ url: EXT.issueTracker, valueReference: { reference: tracker } }],
      } },
      ...["operator", "pat", "retired", "hidden"].map(id => ({
        scope: id === "hidden" ? "members" : "public",
        resource: { resourceType: "Practitioner", id, active: id !== "retired" },
      })),
      { scope: "public", resource: { resourceType: "Organization", id: "pc", active: true } },
    ]);
    const [row] = await db`select body from revision where key='Task/review'`;
    const task = JSON.parse(row.body);
    const edit = (who: string) => workflow.begin("isolation level serializable",
      tx => authorizeEdit(tx, who, task, new Date(), true));
    const run = (...items: ReturnType<typeof entry>[]) => provisionDecisions(db, actor, batch(...items), false);
    await provisionDecisions(db, actor, batch(entry(named)));
    await expect(edit(pat)).rejects.toMatchObject({ status: 403 });
    for (const invalid of [
      editPolicy({ ...spec, editors: [] }), editPolicy({ ...spec, editors: [pat, pat] }),
      editPolicy({ ...spec, enabled: false }), editPolicy({ ...spec, eligible: [oo] }),
      ...[pc, pat + "/_history/1", "Practitioner/hidden", "Practitioner/retired", "Practitioner/missing"]
        .map(editor => editPolicy({ ...combined, editors: [editor] })),
    ]) await expect(run(entry(invalid))).rejects.toThrow();
    await run(entry(intakePolicy(tracker, [actor])), entry(decisionPolicy({ ...policy, eligible: [pc] })), entry(named));
    await edit(pat);
    await expect(edit(actor)).rejects.toMatchObject({ status: 403 });
    await expect(run(entry({ ...named, id: "second" }))).rejects.toThrow();
    await expect(run(entry({ ...named, id: policy.id }, 1))).rejects.toThrow();
    await expect(run(entry(intakePolicy(tracker, [actor], spec.id), 1))).rejects.toThrow();
    const update = entry(editPolicy(combined), 1);
    const results = await Promise.allSettled([run(update), run(update)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 412 } });
    await expect(run(entry(editPolicy({ ...spec, enabled: false }), 2))).rejects.toThrow();
    await edit(pat);
    await run(entry(editPolicy({ ...combined, enabled: false }), 2));
    await expect(edit(pat)).rejects.toMatchObject({ status: 403 });
    await workflow.begin("isolation level serializable", tx => authorizeIntake(tx, actor, tracker, true));
  }, 3);
}, 30000);

test.skipIf(!process.env.ENGINE_TEST_DB)("The installer checks routing and dated appointments atomically, including revocation", async () => {
  await withRuntimeRoles(async (db, _reader, workflow) => {
    const pat = "Practitioner/pat";
    const spec = { id: "pat-pc", practitioner: pat, unit: pc, start: "2026-01-01", end: "2026-12-31" };
    const role = verifiedChair(spec);
    const route = reassignmentPolicy({ id: "route", tracker, eligible: [pc, oo], mode: "any-eligible-chair", triage: true });
    await seed(db, [
      { scope: "public", resource: {
        resourceType: "Basic", id: "feedback", code: { coding: [{ system: CS_KIND, code: "tracker" }] },
      } },
      { scope: "public", resource: {
        resourceType: "Task", id: "review", status: "requested", intent: "order", priority: "routine",
        code: { text: "Issue" }, businessStatus: { text: "Submitted" }, description: "Review",
        identifier: [{ system: SYS_ISSUE_KEY, value: "TEST-1" }],
        extension: [{ url: EXT.issueTracker, valueReference: { reference: tracker } }],
      } },
      ...["operator", "pat", "inactive"].map(id => ({ scope: "public",
        resource: { resourceType: "Practitioner", id, active: id !== "inactive" } })),
      ...["pc", "oo", "hidden"].map(id => ({ scope: id === "hidden" ? "review" : "public",
        resource: { resourceType: "Organization", id, active: true } })),
      { scope: "public", resource: { ...role, id: "listed" } },
    ]);
    const [row] = await db`select body from revision where key='Task/review'`;
    const task = JSON.parse(row.body);
    const routeTo = (at = "2026-05-10") => workflow.begin("isolation level serializable",
      tx => authorizeReassignment(tx, pat, task, oo, new Date(at)));
    const run = async (...items: ReturnType<typeof entry>[]) => provisionDecisions(db, actor, batch(...items), false);
    const changes = batch(entry(route), entry(role));
    await provisionDecisions(db, actor, changes);
    await expect(routeTo()).rejects.toMatchObject({ status: 403 });
    await expect(provisionDecisions(workflow, actor, changes, false)).rejects.toThrow();
    for (const invalid of [
      verifiedChair({ ...spec, start: "2026-02-29" }), verifiedChair({ ...spec, unit: "Organization/hidden" }),
      verifiedChair({ ...spec, practitioner: "Practitioner/inactive" }), { ...role, extension: undefined },
      { ...role, active: false }, { ...role, id: "listed" }, { ...role, code: [{text:"chair"}] },
    ]) await expect(run(entry(route), entry(invalid))).rejects.toThrow();
    await expect(run(entry({ ...route, extension: [...route.extension.slice(0, -1), {url:"urn:test",valueBoolean:true}] }))).rejects.toThrow();
    await run(entry(route), entry(role));
    await routeTo();
    await expect(routeTo("2027-01-01")).rejects.toMatchObject({ status: 403 });
    await expect(run(entry(verifiedChair({ ...spec, unit: oo }), 1))).rejects.toThrow();
    await expect(run(entry(verifiedChair({ ...spec, id: "another", start: spec.end })))).rejects.toThrow();
    await run(entry(verifiedChair({ ...spec, id: "next", start:"2027-01-01",end:"2027-12-31" })));
    await routeTo("2027-01-01");
    const revoke = entry({ ...role, active: false }, 1);
    const outcomes = await Promise.allSettled([run(revoke), run(revoke)]);
    expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find(o => o.status === "rejected")).toMatchObject({ reason: { status: 412 } });
    await expect(routeTo()).rejects.toMatchObject({ status: 403 });
    await routeTo("2027-01-01");
    const disabled = { ...route, extension: route.extension.map((e,i) => i ? e : {...e,valueBoolean:false}) };
    await run(entry(disabled, 1));
    await expect(routeTo("2027-01-01")).rejects.toMatchObject({ status: 403 });
    const [proof] = await db`select body from revision where scope='authority' and key like 'Provenance/%'
      and body like '%PractitionerRole/pat-pc/_history/2%'`;
    expect(JSON.parse(proof.body).agent[0].who.reference).toBe(actor);
  }, 3);
}, 30000);
