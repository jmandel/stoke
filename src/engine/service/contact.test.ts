import { expect, test } from "bun:test";
import {
  employmentRole, contactScope, identityStewards, stewardRoster,
} from "../../community/account";
import { policyResource } from "../access";
import { transaction } from "../commit";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { validateResource } from "../wire";
import { identityBindings } from "./contact";
import { ScopedService } from "./index";

const base = "http://localhost/fhir/";
const actor = "Practitioner/gh-steward";
const subject = "Practitioner/rivera";
const old = "old@example.invalid", replacement = "new@example.invalid";
const job = "PractitionerRole/job-one";
const listing = subject + "/$work-contacts";
const role = (id: string, organization = "first", email = old) =>
  employmentRole({ id, person: "rivera", organization, start: "2020-01-01", email });
const reason = "Correct work contact after a job change";
const input = (value = replacement) => ({
  resourceType: "Parameters",
  parameter: [
    { name: "contact", valueContactPoint: { system: "email", use: "work", value } },
    { name: "reason", valueString: reason },
  ],
});
const update = (key: string, ifMatch = 'W/"1"', data: unknown = input(), target = job) =>
  new Request(base + target + "/$correct-contact", {
    method: "POST",
    headers: { "content-type": "application/fhir+json", "if-match": ifMatch, "idempotency-key": key },
    body: JSON.stringify(data),
  });

test("subject bindings are explicit and unambiguous", () => {
  for (const invalid of ['{"x":123,"y":123}', '{"x":"123"}', '{"x":0}', '[]', 'null', 'bad'])
    expect(() => identityBindings(invalid)).toThrow("Invalid STOKE_IDENTITY_BINDINGS");
  expect(identityBindings()).toBeUndefined();
});

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "work contact stewardship preserves identity, history and rights under contention, replay and revocation",
  async () => withRuntimeRoles(async (db, read, workflow) => {
    const one = role("job-one");
    const existing = {
      ...one,
      organization: { ...one.organization, display: "Outdated employer name" },
      identifier: [{ system: "urn:private", value: "employment-proof" }],
      extension: [{ url: "urn:private-note", valueString: "private annotation" }],
      telecom: [
        { use: "home", system: "email", value: "home@example.invalid" },
        { ...one.telecom![0], rank: 2, period: { start: "2025-01-01" } },
        { use: "work", system: "phone", value: "555-5555" },
      ],
    };
    const second = role("job-two", "second", "other@example.invalid");
    const historical = role("ended", "first", "withheld@example.invalid");
    const readOnly = [
      { ...historical, period: { start: "2020-01-01", end: "2021-12-31" } },
      { ...historical, id: "future", period: { start: "2099-01-01" } },
      { ...historical, id: "inactive", active: false },
      { ...historical, id: "retired", active: false, telecom: undefined,
        period: { start: "2015-01-01", end: "2017-12-31" } },
    ];
    const excluded = [
      { ...historical, id: "malformed", active: false, period: { start: "2020-01-01", end: "2017-12-31" } },
      { ...historical, id: "ambiguous", active: false, telecom: [...one.telecom!, ...second.telecom!] },
      { ...historical, id: "private-org", active: false, organization: { reference: "Organization/restricted" } },
      { ...historical, id: "other-capacity", active: false, code: [{ text: "Director" }] },
      { ...historical, id: "unknown-state", active: undefined },
      { ...one, id: "undated", period: undefined },
      { ...one, id: "multiple", telecom: [...one.telecom!, ...second.telecom!] },
      { ...one, id: "old", telecom: [{ ...one.telecom![0], period: { end: "2021-12-31" } }] },
      { ...one, id: "office", code: [{ text: "Chair" }] },
      { ...one, id: "missing", organization: { reference: "Organization/missing" } },
      { ...one, id: "closed", organization: { reference: "Organization/closed" } },
    ];
    const inactive = "Practitioner/gh-inactive";
    const other = "Practitioner/gh-other";
    const long = "r".repeat(64);
    await seed(db, [
      ...["gh-steward", "gh-inactive", "gh-other", "rivera", long].map(id => ({
        scope: "public", resource: { resourceType: "Practitioner", id, active: id !== "gh-inactive",
          ...(id === "rivera" && { telecom: [{ system: "email", use: "work", value: "direct@example.org" }] }) },
      })),
      ...["first", "second", "closed"].map(id => ({ scope: "public", resource: {
        resourceType: "Organization", id, active: id !== "closed", name: "Company " + id,
      } })),
      { scope: "public", resource: {
        resourceType: "Task", id: "issue", intent: "order", status: "requested", requester: { reference: subject },
      } },
      { scope: "public", resource: {
        resourceType: "PractitionerRole", id: "prior-office", practitioner: { reference: subject },
        period: { start: "2022-01-01", end: "2024-12-31" },
      } },
      { scope: "authority", resource: identityStewards([actor, inactive]) },
      // Even a policy naming this private scope cannot publish it to a picker.
      { scope: "authority", resource: policyResource({
        id: "mistake", root: job, scope: contactScope, managers: [actor], readers: [{ kind: "signed-in" }],
      }) },
      { scope: contactScope, resource: existing },
      { scope: contactScope, resource: second },
      { scope: "restricted", resource: { resourceType: "Organization", id: "restricted", name: "Hidden employer" } },
      ...[...excluded, ...readOnly].map(resource => ({ scope: contactScope, resource })),
      { scope: contactScope, resource: employmentRole({
        id: long, person: long, organization: "first", start: "2020-01-01", email: old,
      }) },
    ]);
    const before = await db`select key,body from revision where scope <> ${contactScope} order by key`;
    const bindings = identityBindings('{"gh-steward":123,"gh-other":456,"gh-inactive":789}');
    const disabled = new ScopedService(workflow, base.slice(0,-1), "test");
    const reader = new ScopedService(workflow, base.slice(0,-1), "test", undefined, undefined, true, bindings);
    const service = new ScopedService(db, base.slice(0,-1), "test", undefined, undefined, true, bindings);
    const linked = new ScopedService(db, base.slice(0,-1), "test", undefined, undefined, true,
      identityBindings('{"rivera":101,"gh-steward":123,"gh-inactive":789,"missing":987}'));
    expect(await linked.githubAccount(101, "gh-previous-name")).toBe("rivera");
    expect(await linked.githubAccount(101, "gh-renamed")).toBe("rivera");
    expect(await linked.githubAccount(123, "gh-steward")).toBe("gh-steward");
    expect(await linked.githubAccount(777, "gh-new")).toBeUndefined();
    for (const id of [0, 789, 987]) await expect(linked.githubAccount(id, "gh-new")).rejects.toMatchObject({status:401});
    await expect(linked.githubAccount(777, "gh-steward")).rejects.toMatchObject({status:401});
    const request = (path = listing) => new Request(base + path);
    const asSteward = (req: Request) => service.handle(req, actor, "github", 123);
    const capability = async (s: ScopedService, type = "PractitionerRole", name = "correct-contact") => {
      const cs = await (await s.handle(request("metadata"))).json();
      validateResource(cs);
      const target = cs.rest[0].resource.find((r: any) => r.type === type);
      const op = target.operation?.find((o: any) => o.name === name);
      return cs.contained.find((o: any) => "#" + o.id === op?.definition);
    };
    expect(await capability(disabled)).toBeUndefined();
    expect((await disabled.handle(update("disabled"), actor, "github", 123)).status).toBe(404);
    expect(await capability(service)).toMatchObject({ instance: true, resource: ["PractitionerRole"], affectsState: true });
    expect(await capability(service, "Practitioner", "work-contacts")).toMatchObject({
      instance: true, resource: ["Practitioner"], affectsState: false,
    });
    expect((await service.stewardAccess(request(), actor, "github", 123))?.identity).toBe(true);
    expect((await service.stewardAccess(request(), other, "github", 456))?.identity).toBe(false);
    for (const attempt of [
      (req: Request) => service.handle(req),
      (req: Request) => service.handle(req, actor),
      (req: Request) => service.handle(req, actor, "picked", 123),
      (req: Request) => service.handle(req, actor, "github"),
      (req: Request) => service.handle(req, actor, "github", 456),
      (req: Request) => service.handle(req, other, "github", 456),
      (req: Request) => service.handle(req, inactive, "github", 789),
      (req: Request) => { req.headers.set("authorization", "Bearer jft_test"); return asSteward(req); },
      (req: Request) => { req.headers.set("x-stoke-acting-as", "gh-steward"); return asSteward(req); },
      (req: Request) => { req.headers.set("x-stoke-time", new Date().toISOString()); return asSteward(req); },
    ]) {
      for (const req of [request(), update("denied")]) {
        const res = await attempt(req);
        expect(res.status).toBe(403);
        const body = await res.text();
        expect(body).toContain("OperationOutcome");
        expect(body).not.toContain("@example.invalid");
      }
    }
    expect((await (await asSteward(request("Practitioner/" + long + "/$work-contacts"))).json())
      .entry[0].resource.id).toBe(long);
    expect(await (await asSteward(request(actor + "/$work-contacts"))).json())
      .toEqual({ resourceType: "Bundle", type: "collection", timestamp: expect.any(String) });
    for (const id of [...excluded.map(r => r.id), ...readOnly.map(r => r.id), "prior-office"])
      expect((await asSteward(update("deny-" + id, 'W/"1"', input(), "PractitionerRole/" + id))).status, id).toBe(404);
    const first = await asSteward(request());
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toContain("no-store");
    const bundle = await first.json();
    validateResource(bundle);
    expect(bundle.type).toBe("collection");
    expect(new Date(bundle.timestamp).toISOString()).toBe(bundle.timestamp);
    const roles = bundle.entry.map((entry: any) => entry.resource);
    expect(roles.map((r: any) => r.id)).toEqual(["ended","future","inactive","job-one","job-two","retired"]);
    for (const source of readOnly) {
      const projection = roles.find((r: any) => r.id === source.id);
      expect(projection).toMatchObject({
        active: source.active, period: source.period, meta: { tag: [{ code: "SUBSETTED" }] },
        organization: { reference: "Organization/first", display: "Company first" },
      });
      expect(projection).not.toHaveProperty("telecom");
    }
    expect(roles.find((r: any) => r.id === "job-one")).toMatchObject({
      meta: { versionId: "1", tag: [{ code: "SUBSETTED" }] },
      practitioner: { reference: subject },
      organization: { reference: "Organization/first", display: "Company first" },
      period: { start: "2020-01-01" },
      telecom: one.telecom,
    });
    for (const hidden of ["withheld@example", "Hidden employer", "555-5555", "home@example", "private annotation", "employment-proof", "Outdated"])
      expect(JSON.stringify(bundle)).not.toContain(hidden);
    expect((await asSteward(update("missing", ""))).status).toBe(428);
    expect((await asSteward(update(""))).status).toBe(400);
    for (const bad of [
      input(old), input("name"), input("a@b,c@d"), input("a b@c"), input("a@.bad"),
      { ...input(), parameter: [...input().parameter, input().parameter[0]] },
      { ...input(), parameter: [input().parameter[0], { name: "reason", valueString: " " }] },
      ...[{ system: "phone" }, { use: "home" }, { rank: 1 }].map(change => {
        const data = input();
        Object.assign(data.parameter[0].valueContactPoint!, change);
        return data;
      }),
    ]) expect((await asSteward(update("invalid", 'W/"1"', bad))).status).toBe(422);
    expect((await reader.handle(new Request(base + job, {
      method: "PUT", headers: { "content-type": "application/fhir+json" }, body: JSON.stringify(existing),
    }), actor, "github", 123)).status).toBeGreaterThanOrEqual(400);
    for (const type of ["transaction", "batch"]) {
      const res = await reader.handle(new Request(base.slice(0, -1), {
        method: "POST", headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({ resourceType: "Bundle", type, entry: [
          { resource: existing, request: { method: "PUT", url: job } },
        ] }),
      }), actor, "github", 123);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    expect(await db`select * from receipt`).toHaveLength(0);

    const replies = await Promise.all([asSteward(update("same")), asSteward(update("same"))]);
    expect(replies.map(r => r.status)).toEqual([200, 200]);
    expect(replies[0].headers.get("etag")).toBe('W/"2"');
    const saved = await replies[0].json();
    expect(saved).toEqual(await replies[1].json());
    expect(saved.telecom).toEqual([input().parameter[0].valueContactPoint]);
    expect(saved.extension).toBeUndefined();
    expect(saved.identifier).toBeUndefined();
    expect((await asSteward(update("same", 'W/"1"', input(), "PractitionerRole/job-two"))).status).toBe(409);
    expect((await asSteward(update("same", 'W/"1"', input("changed@example.invalid")))).status).toBe(409);
    expect((await asSteward(update("same", 'W/"2"'))).status).toBe(409);
    const concurrent = await Promise.all(["a", "b"].map(id =>
      asSteward(update(id, 'W/"2"', input(id + "@example.invalid")))));
    expect(concurrent.map(r => r.status).sort()).toEqual([200, 412]);
    expect(await (await asSteward(update("same"))).json()).toEqual(saved);
    const history = await db`select version,body from revision where key=${job} order by version`;
    expect(history.map((r: any) => r.version)).toEqual([1,2,3]);
    expect(JSON.parse(history[0].body)).toMatchObject(existing);
    const { meta, ...corrected } = JSON.parse(history[1].body);
    const expected = structuredClone(existing);
    expected.telecom[1].value = replacement;
    expect(corrected).toEqual(expected);
    expect(meta.versionId).toBe("2");
    const otherRole = await db`select body from revision where key='PractitionerRole/job-two'`;
    expect(otherRole).toHaveLength(1);
    expect(JSON.parse(otherRole[0].body)).toMatchObject(second);
    const proofs = await db`select body from revision where key like 'Provenance/%' and scope=${contactScope}`;
    expect(proofs).toHaveLength(2);
    const proof = proofs.map((r: any) => JSON.parse(r.body)).find((p: any) => p.target[0].reference === job + "/_history/2");
    expect(proof).toMatchObject({
      entity: [{ role: "revision", what: { reference: job + "/_history/1" } }],
      reason: [{ text: reason }], agent: [{ who: { reference: actor } }],
    });
    expect(await db`select * from outbox`).toHaveLength(4);
    expect(await db`select * from receipt`).toHaveLength(2);
    expect(await db`select key,body from revision where scope <> ${contactScope} order by key`).toEqual(before);

    expect((await reader.handle(request(job), actor, "github", 123)).status).toBe(404);
    expect((await reader.handle(request("PractitionerRole/prior-office"), actor)).status).toBe(200);
    for (const path of [job + "/_history", job + "/_history/1", "PractitionerRole", "Provenance", "_history",
        "Practitioner?_id=rivera&_revinclude=PractitionerRole:practitioner",
        "PractitionerRole?practitioner=Practitioner/rivera&_include=PractitionerRole:organization"]) {
      const response = await reader.handle(request(path), actor);
      expect([200,404],path).toContain(response.status);
      const text = await response.text();
      expect(text).not.toContain("@example.invalid");
      expect(text).not.toContain(reason);
    }
    const count = await reader.handle(request("PractitionerRole?organization=Organization/first&_summary=count"), actor);
    expect((await count.json()).total).toBe(0);
    expect(await workflow`select * from revision where scope=${contactScope}`).toHaveLength(0);
    expect(await workflow`select * from receipt`).toHaveLength(0);
    await expect(workflow`insert into resource(key,kind,scope,current_version)
      values ('Provenance/forged','Provenance',${contactScope},1)`).rejects.toMatchObject({errno:"42501"});
    await read.begin(async tx => {
      await tx`set local role engine_reader`;
      await tx`select set_config('engine.access',${JSON.stringify({scopes:[contactScope]})},true)`;
      expect(await tx`select * from revision where scope=${contactScope}`).toHaveLength(0);
    });
    // Ending this exact term makes even its previously authorized receipt unavailable.
    await transaction(db, { actor: "fixture", scope: contactScope }, {
      resourceType: "Bundle", type: "transaction",
      entry: [{ resource: { ...existing, period: { start: "2020-01-01", end: "2024-01-01" } },
        request: { method: "PUT", url: job, ifMatch: 'W/"3"' } }],
    });
    expect((await asSteward(update("same"))).status).toBe(404);
    expect((await asSteward(update("expired", 'W/"4"'))).status).toBe(404);
    const afterExpiry = (await (await asSteward(request())).json()).entry.map((e: any) => e.resource);
    expect(afterExpiry.filter((r: any) => r.telecom).map((r: any) => r.id)).toEqual(["job-two"]);
    const former = afterExpiry.find((r: any) => r.id === "job-one");
    expect(former).toMatchObject({ active: true, period: { end: "2024-01-01" }, meta: { versionId: "4" } });
    expect(former).not.toHaveProperty("telecom");
    await transaction(db, { actor: "fixture", scope: "authority" }, {
      resourceType: "Bundle", type: "transaction",
      entry: [{ request: { method: "DELETE", url: stewardRoster } }],
    });
    expect((await service.stewardAccess(request(), actor, "github", 123))?.identity).toBe(false);
    expect((await asSteward(request())).status).toBe(403);
    expect((await asSteward(update("same"))).status).toBe(403);
  }, 4), 20000
);
