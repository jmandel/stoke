import { expect, test } from "bun:test";
import { collectPages } from "../../../client/api";
import { loadRecordedRoles } from "../../../client/profileRoles";
import { appointmentsAt, owned } from "../../ballot/authority";
import { capacitySystem, membershipBasis, type Capacity } from "../../profileMembership";
import { policyResource } from "../access";
import { transaction } from "../commit";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { identityStewards } from "../../community/account";
import { membershipRoster } from "../../community/membership";
import { validateResource } from "../wire";
import { ScopedService } from "./index";

const org = (id: string) => ({ resourceType: "Organization", id, name: "Org " + id });
const ref = (id: string) => ({ reference: "Organization/" + id, display: "Untrusted display" });
const meta = { tag: [{ system: capacitySystem, code: "self-reported" }] };
const period = { start: "2000-01-01" };
const basis = (id: string, issuer = "grantor") => ({
  resourceType: "OrganizationAffiliation", id, active: true, period, meta,
  organization: ref(issuer), participatingOrganization: ref(id), code: [{ text: "Member organization" }],
});
const person = "Practitioner/holder";
const role = (id: string, kind: Capacity) => ({
  resourceType: "PractitionerRole", id: id + "-" + kind, active: true, period, meta,
  practitioner: { reference: person }, organization: ref(id), code: [{ coding: [{ system: capacitySystem, code: kind }] }],
  ...(kind !== "individual" && { extension: [{ url: membershipBasis,
    valueReference: { reference: "OrganizationAffiliation/" + id } }] }),
});

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "FHIR profile memberships retain separate issuer, organization and holder terms without granting access or a vote",
  async () => withRuntimeRoles(async (db, _reader, workflow) => {
    const service = new ScopedService(workflow, "http://localhost/fhir", "test");
    const observer = "Practitioner/observer";
    const key = role("a", "key-contact");
    const orgB = basis("b");
    const rows = [
      { resourceType: "Practitioner", id: "holder", active: true },
      { resourceType: "Practitioner", id: "observer", active: true },
      org("a"), org("b"), org("grantor"), org("individual-issuer"), org("c"), org("d"),
      basis("a"), orgB, basis("c", "protected-issuer"),
      role("individual-issuer", "individual"), key, role("a", "voting-representative"),
      role("b", "key-contact"), role("b", "voting-representative"),
      role("c", "representative"), role("d", "representative"),
    ];
    await seed(db, [
      ...rows.map(resource => ({ scope: "public", resource })),
      ...[org("protected-issuer"), basis("d"), role("a", "representative"),
        { resourceType: "Group", id: "private", type: "person", actual: true },
      ].map(resource => ({ scope: "private", resource })),
      { scope: "authority", resource: policyResource({
        id: "protected", scope: "private", root: "Group/private",
        managers: [observer], readers: [{ kind: "person", reference: observer }],
      }) },
    ]);
    const read = (path: string, actor: string) =>
      service.handle(new Request("http://localhost/fhir/" + path), actor);
    const search = (actor: string) => (path: string) => collectPages<any>(path, async p => {
      const result = await read(p, actor);
      const data = await result.json();
      expect(result.status, JSON.stringify(data)).toBe(200);
      return data;
    }, "http://localhost");
    const facts = async (actor = person) =>
      (await loadRecordedRoles("holder", new AbortController().signal, search(actor))).memberships;
    const unchanged = async () => {
      expect((await read("Group/private", person)).status).toBe(404);
      expect((await read("Group/private", observer)).status).toBe(200);
      const claims = await search(person)("PractitionerRole?practitioner=" + person);
      expect(owned(claims, "holder")).toEqual([]);
      expect(appointmentsAt(claims, Date.now())).toEqual([]);
    };
    const check = async (keyA: string, bothB: string) => {
      const result = await facts();
      expect(JSON.stringify(result)).not.toMatch(/Untrusted|protected-issuer|Org c|Org d/);
      expect(result.map(r => [r.issuer, r.via, r.title, r.state])).toEqual(expect.arrayContaining([
        ["Org individual-issuer", undefined, "Individual member", "reported"],
        ["Org grantor", "Org a", "Key contact", keyA],
        ["Org grantor", "Org a", "Voting representative", "reported"],
        ["Org grantor", "Org b", "Key contact", bothB],
        ["Org grantor", "Org b", "Voting representative", bothB],
      ]));
      expect(result).toHaveLength(5);
      await unchanged();
    };
    await check("reported", "reported");
    const extra = (await facts(observer)).filter(r => r.title === "Member");
    expect(extra.map(r => [r.issuer, r.via])).toEqual(expect.arrayContaining([
      ["Org protected-issuer", "Org c"], ["Org grantor", "Org d"], ["Org grantor", "Org a"],
    ]));
    const update = (resource: any) => transaction(db, { actor: "operator", scope: "public" }, {
      resourceType: "Bundle", type: "transaction", entry: [{ resource,
        request: { method: "PUT", url: resource.resourceType + "/" + resource.id, ifMatch: 'W/"1"' } }],
    });
    await update({ ...key, period: { ...period, end: "2001-12-31" } });
    await check("past", "reported");
    await update({ ...orgB, active: false });
    await check("past", "inactive");
    expect((await (await read("PractitionerRole/" + key.id + "/_history/1", person)).json()).period).toEqual(period);
    expect((await (await read("OrganizationAffiliation/b/_history/1", person)).json()).active).toBe(true);
  }),
  20000,
);

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "a signed membership steward can record, correct and end one of several private reported roles",
  async () => withRuntimeRoles(async (db, _read, workflow) => {
    const base = "http://localhost/fhir";
    const actor = "Practitioner/steward", other = "Practitioner/other";
    const service = new ScopedService(db, base, "test", undefined, undefined, true,
      new Map([[actor, 101], [other, 102], [person, 103]]));
    const roster = { ...identityStewards([actor, other]), id: membershipRoster.slice(6) };
    const scope = "member-reports";
    const policy = policyResource({
      id: "member-reports", root: "Group/reports", scope, managers: [actor],
      readers: [actor, person].map(reference => ({ kind: "person", reference })),
    });
    const imported = { ...basis("b"), active: undefined, organization: { display: "Reported issuer" } };
    await seed(db, [
      ...[actor, other, person].map(ref => ({ scope: "public", resource: {
        resourceType: "Practitioner", id: ref.slice(13), active: true,
      } })),
      ...[org("grantor"), org("b"), basis("public"), org("public")].map(resource => ({ scope: "public", resource })),
      ...[org("a"), basis("a"), imported, { resourceType: "Group", id: "reports", type: "person", actual: true },
        { ...role("b", "representative"), id: "imported", active: undefined, period: undefined },
        { ...role("a", "representative"), id: "augmented", identifier: [{ value: "other purpose" }] },
        { ...basis("unavailable"), participatingOrganization: ref("elsewhere") },
      ].map(resource => ({ scope, resource })),
      { scope: "different", resource: org("elsewhere") },
      ...[roster, policy, identityStewards([person])].map(resource => ({ scope: "authority", resource })),
    ]);

    const reader = new ScopedService(workflow, base, "test");
    const read = (path: string, who = actor, id = 101) =>
      (path === "metadata" ? service : reader).handle(new Request(base + "/" + path), who, "github", id);
    const advertised = async (who = actor, id = 101) => {
      const data = await (await read("metadata", who, id)).json();
      validateResource(data);
      return data.contained.some((o: any) => o.code === "representative");
    };
    expect(await advertised()).toBe(true);
    expect(await advertised(person, 103)).toBe(false);
    const input = (capacity = "key-contact", role?: string, end?: string, holder = person) => ({
      resourceType: "Parameters", parameter: [
        { name: "action", valueCode: end ? "end" : role ? "correct" : "record" },
        { name: "practitioner", valueReference: { reference: holder } },
        ...(role ? [{ name: "role", valueReference: { reference: role } }] : []),
        ...(end ? [{ name: "end", valueDate: end }] : [
          { name: "capacity", valueCode: capacity }, { name: "period", valuePeriod: period },
        ]),
        { name: "reason", valueString: "Reported by the holder" },
      ],
    });
    const write = (key: string, payload = input(), id = "a", etag = 'W/"1"', extra = {}) =>
      new Request(base + "/OrganizationAffiliation/" + id + "/$representative", {
        method: "POST", headers: { "content-type": "application/fhir+json", "idempotency-key": key,
          "if-match": etag, ...extra }, body: JSON.stringify(payload),
      });
    const send = (req: Request) => service.handle(req, actor, "github", 101);
    const action = async (req: Request, status = 201) => {
      const res = await send(req);
      const value = await res.json();
      expect(res.status, JSON.stringify(value)).toBe(status);
      validateResource(value);
      expect(res.headers.get("etag")).toBe('W/"' + value.meta.versionId + '"');
      expect(res.headers.get("cache-control")).toContain("no-store");
      return value;
    };
    const guide = await Bun.file(new URL("../../../docs/community-roles.md", import.meta.url)).text();
    const examples = [...guide.matchAll(/`{3}http\nPOST \/fhir\/OrganizationAffiliation\/a\/\$representative[^`]+?\n\n([^`]+)`{3}/g)]
      .map(m => JSON.parse(m[1]));
    expect(examples).toEqual([input(), input("", "PractitionerRole/role-a/_history/2", "2001-10-10")]);
    expect((await service.handle(write("picked"), actor)).status).toBe(403);
    expect((await send(write("delegated", input(), "a", 'W/"1"', { authorization: "Bearer agent" }))).status).toBe(403);
    expect((await service.handle(write("unbound"), actor, "github", 102)).status).toBe(403);
    expect((await service.handle(write("wrong-roster"), person, "github", 103)).status).toBe(403);
    expect((await service.handle(write("no-read"), other, "github", 102)).status).toBe(404);
    expect((await send(write("no-public", input(), "public"))).status).toBe(404);
    expect((await send(write("no-org", input(), "unavailable"))).status).toBe(404);
    expect((await send(write("bad-version", input(), "a", 'W/"2"'))).status).toBe(412);
    expect((await send(write("no-version", input(), "a", ""))).status).toBe(428);
    expect((await send(write(""))).status).toBe(400);
    expect((await send(write("forged", input("voter")))).status).toBe(422);
    const unknown = input();
    unknown.parameter.push({ name: "extra", valueString: "unsupported" });
    expect((await send(write("unknown", unknown))).status).toBe(422);
    expect((await send(write("foreign", input("key-contact", "PractitionerRole/augmented/_history/1")))).status).toBe(404);

    const [first, replay] = await Promise.all([action(write("key-a")), action(write("key-a"))]);
    expect(replay).toEqual(first);
    expect((await send(write("key-a", input("representative")))).status).toBe(409);
    const duplicate = await Promise.all(["x", "y"].map(k => send(write(k, input("voting-representative")))));
    expect(duplicate.map(v => v.status).sort()).toEqual([201, 409]);
    await action(write("key-b", input(), "b"));
    await action(write("vote-b", input("voting-representative"), "b"));
    const legacy = await action(write("import-end", input("", "PractitionerRole/imported/_history/1", "2010-02-10"), "b"), 200);
    expect(legacy.period).toEqual({ end: "2010-02-10" });
    expect(legacy.code).toEqual(role("b", "representative").code);
    const extend = input("", "PractitionerRole/imported/_history/2", "2010-02-11");
    expect((await send(write("extend", extend, "b"))).status).toBe(422);
    const refKey = "PractitionerRole/" + first.id;
    const version = (v: number) => refKey + "/_history/" + v;
    const change = input("representative", version(1));
    expect((await send(write("move-basis", change, "b"))).status).toBe(404);
    expect((await send(write("move-person", input("representative", version(1), undefined, other)))).status).toBe(404);
    expect((await send(write("bad-end", input("", version(1), "1999-10-10")))).status).toBe(422);
    const corrected = await action(write("correct", change), 200);
    expect(corrected).toMatchObject({ id: first.id, meta: { versionId: "2" }, code: [{ text: "Member" }] });
    expect((await send(write("stale", change))).status).toBe(412);
    expect(await action(write("correct", change), 200)).toEqual(corrected);
    const ended = await action(write("end", input("", version(2), "2001-10-10")), 200);
    expect(ended).toMatchObject({ id: first.id, meta: { versionId: "3" }, period: { ...period, end: "2001-10-10" } });
    expect((await (await read(version(1))).json()).code[0].text).toBe("Key contact");
    const visible = await loadRecordedRoles("holder", new AbortController().signal, path =>
      collectPages<any>(path, async p => (await read(p, person, 103)).json(), "http://localhost"));
    expect(visible.memberships.map(m => [m.via, m.title, m.state])).toEqual(expect.arrayContaining([
      ["Org a", "Member", "past"], ["Org a", "Voting representative", "reported"],
      ["Org b", "Key contact", "reported"], ["Org b", "Voting representative", "reported"],
      ["Org b", "Member", "past"],
    ]));
    expect((await read(refKey, other, 102)).status).toBe(404);
    expect(owned([first, corrected, ended], "holder")).toEqual([]);
    expect(appointmentsAt([first, corrected, ended], Date.now())).toEqual([]);
    const proof = await (await read("Provenance?target=" + refKey)).json();
    expect(proof.entry).toHaveLength(3);
    expect(proof.entry.map((e: any) => e.resource.entity[0].what.reference))
      .toEqual(Array(3).fill("OrganizationAffiliation/a/_history/1"));
    expect(JSON.stringify(proof)).toContain(version(2));
    expect(JSON.stringify(proof)).toContain("Reported by the holder");
    expect(JSON.stringify(proof)).toContain(actor);
    await transaction(db, { actor: "operator", scope: "authority" }, {
      resourceType: "Bundle", type: "transaction", entry: [{ request: { method: "DELETE", url: "Basic/" + policy.id } }],
    });
    expect(await advertised()).toBe(true);
    expect((await send(write("key-a"))).status).toBe(404);
    await transaction(db, { actor: "operator", scope: "authority" }, {
      resourceType: "Bundle", type: "transaction", entry: [{ request: { method: "DELETE", url: membershipRoster } }],
    });
    expect(await advertised()).toBe(false);
    expect((await send(write("key-a"))).status).toBe(403);
  }, 4), 20000
);
