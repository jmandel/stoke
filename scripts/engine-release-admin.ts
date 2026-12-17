// Run via engine-release-admin.sh in the isolated package test container.
// Load only synthetic inputs. All operations and readback use the public HTTP entry point.
import { seedSourceReview, checkSourceReview } from "./engine-release-admin-source";
import { SQL } from "bun";
import assert from "node:assert/strict";
import { loadRecordedRoles, loadRepresentation } from "../client/profileRoles";
import { base, origin, servePackage } from "./engine-test-worker";
import { testStewardCookies } from "./engine-test-identity";
import { membershipRoster } from "../src/community/membership";
import { unitRoster } from "../src/community/unitHome";
import { capacitySystem, membershipBasis } from "../src/profileMembership";
import { authorityScope, policyResource } from "../src/engine/access";
import { installEvents } from "../src/engine/events";
import { initialize, seed } from "../src/engine/store";
import { validateResource } from "../src/engine/wire";
import { COMMUNITY, groupToSpace } from "../src/model";

const [build] = process.argv.slice(2);
assert(process.cwd() === "/app" && /^[a-f0-9]{64}$/.test(build) && await Bun.file("/.dockerenv").exists());
const address = "postgres://postgres@127.0.0.1:5432/";
const name = "journey_" + crypto.randomUUID().replaceAll("-", "");
const site = { build, url: address + name, objects: "/tmp/objects" };
const actor = "Practitioner/gh-admin", person = "Practitioner/holder";
const basis = "OrganizationAffiliation/reported", scope = "reports";
const admin = new SQL(address + "postgres");
try {
  await admin.unsafe("create database " + name);
} finally { await admin.close(); }
const db = new SQL(site.url);
try {
  await initialize(db);
  await installEvents(db);
  const roster = (key: string) => ({
    resourceType: "Group", id: key.slice(6), active: true, actual: true, type: "practitioner",
    member: [{ entity: { reference: actor } }],
  });
  const policy = policyResource({
    scope, id: "private-reports", root: "Group/reports", managers: [actor],
    readers: [{ kind: "person", reference: actor }],
  });
  await seed(db, [
    ...[actor, person].map(key => ({ scope: "public", resource: {
      resourceType: "Practitioner", id: key.slice(13), active: true, name: [{ text: key.slice(13) }],
    } })),
    ...[policy, roster(unitRoster), roster(membershipRoster)].map(resource => ({ scope: authorityScope, resource })),
    { scope, resource: { resourceType: "Group", id: "reports", actual: true, type: "person" } },
    ...["issuer", "participant"].map(id => ({ scope, resource: { resourceType: "Organization", id, name: id } })),
    { scope, resource: {
      resourceType: "OrganizationAffiliation", id: "reported", active: true,
      meta: { tag: [{ system: capacitySystem, code: "self-reported" }] },
      organization: { reference: "Organization/issuer" }, participatingOrganization: { reference: "Organization/participant" },
      code: [{ text: "Member organization" }], period: { start: "2020-01-01" },
    } },
  ]);
  await seedSourceReview(db);
} finally { await db.close(); }

const secret = crypto.randomUUID();
await servePackage(site, async () => {
  const [current, legacy] = testStewardCookies(secret);
  const signed = { cookie: "stoke_session=" + current };
  const old = { cookie: "stoke_session=" + legacy };
  const picked = { "x-stoke-acting-as": "gh-admin" };
  const me = await (await fetch(origin + "/auth/me", { headers: signed })).json();
  assert.equal(me.user.practitioner, "gh-admin");
  assert.equal(me.canCorrectContacts, false);

  type Write = { key: string; parameter: unknown[]; etag?: string };
  async function api(path: string, headers: Record<string, string>, status = 200, write?: Write) {
    const response = await fetch(base + "/" + path, {
      method: write ? "POST" : "GET", signal: AbortSignal.timeout(10000), redirect: "error",
      headers: { ...headers, accept: "application/fhir+json",
        ...(write && { "content-type": "application/fhir+json", "idempotency-key": write.key }),
        ...(write?.etag && { "if-match": write.etag }),
      },
      body: write && JSON.stringify({ resourceType: "Parameters", parameter: write.parameter }),
    });
    assert.equal(response.status, status, path + " returned " + response.status + ", expected " + status);
    if (write || path === "metadata") assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const value = await response.json();
    validateResource(value);
    if (status >= 400) assert.equal(value.resourceType, "OperationOutcome");
    return { value, etag: response.headers.get("etag") };
  }

  for (const headers of [signed, old, picked, {}]) {
    const { value } = await api("metadata", headers);
    assert.equal(value.resourceType, "CapabilityStatement");
    for (const [type, code] of [["Organization", "create-with-home"], ["OrganizationAffiliation", "representative"]]) {
      const resource = value.rest[0].resource.find((r: any) => r.type === type);
      const op = resource.operation?.find((o: any) => o.name === code);
      const definition = value.contained.find((d: any) => d.code === code);
      if (headers !== signed) {
        assert(!op && !definition);
      } else {
        assert(definition && op?.definition === "#" + definition.id);
        assert.equal(definition.affectsState, true);
        assert.equal(definition.instance, type === "OrganizationAffiliation");
        assert.equal(definition.type, type === "Organization");
      }
    }
  }

  const createPath = "Organization/$create-with-home";
  const create = { key: "new-unit", parameter: [
    { name: "kind", valueCode: "workgroup" }, { name: "name", valueString: "Planning" },
    { name: "spaceKey", valueString: "PLAN" }, { name: "audience", valueCode: "public" },
    { name: "reason", valueString: "Reviewed public home" },
  ] };
  for (const headers of [old, picked, {}]) await api(createPath, headers, 403, create);
  const { value: receipt } = await api(createPath, signed, 200, create);
  assert.deepEqual((await api(createPath, signed, 200, create)).value, receipt);
  assert.deepEqual(receipt.parameter.map((p: any) => p.name), ["unit", "home"]);
  const [unit, home] = receipt.parameter.map((p: any) => p.valueReference.reference);
  const org = (await api(unit, {})).value;
  const group = (await api(home, {})).value;
  assert.equal(org.type[0].coding[0].system, COMMUNITY.unitKind);
  assert.equal(org.type[0].coding[0].code, "workgroup");
  assert.equal(org.name, "Planning");
  assert.equal(groupToSpace(group).homeUnit, org.id);
  assert.equal(groupToSpace(group).key, "PLAN");
  const found = (await api("Group?home-unit=Organization/" + org.id, {})).value;
  assert.deepEqual(found.entry.map((e: any) => e.resource.id), [group.id]);

  // Exercise the same typed projections, included organizations and
  // dependent reads used by both screens against the real HTTP gateway.
  async function checkHolder(title: string, start: string, end?: string) {
    for (const headers of [signed, {}]) {
      const signal = AbortSignal.timeout(10000);
      const read = async (path: string) => {
        const { value } = await api(path, headers);
        assert.equal(value.resourceType, "Bundle");
        assert(!value.link?.some((l: any) => l.relation === "next"));
        return (value.entry ?? []).map((e: any) => e.resource);
      };
      const profile = await loadRecordedRoles("holder", signal, read);
      const community = await loadRepresentation(signal, read);
      const expected = headers === signed ? [{
        issuer: "issuer", via: "participant", title, start, end, state: end ? "past" : "reported",
      }] : [];
      assert.deepEqual(profile.memberships, expected);
      assert.deepEqual(community.get("holder") ?? [], expected);
    }
  }

  const action = basis + "/$representative";
  const { etag } = await api(basis, signed);
  assert(etag);
  const common = [
    { name: "practitioner", valueReference: { reference: person } },
    { name: "reason", valueString: "Reported by the holder" },
  ];
  const record = { key: "representative", etag, parameter: [
    ...common, { name: "action", valueCode: "record" },
    { name: "capacity", valueCode: "key-contact" }, { name: "period", valuePeriod: { start: "2021-01-01" } },
  ] };
  for (const headers of [old, picked, {}]) await api(action, headers, 403, record);
  await api(action, signed, 412, { ...record, etag: 'W/"2"' });
  const { value: role } = await api(action, signed, 201, record);
  assert.deepEqual((await api(action, signed, 201, record)).value, role);
  assert.equal(role.practitioner.reference, person);
  assert.equal(role.organization.reference, "Organization/participant");
  assert.equal(role.extension[0].url, membershipBasis);
  assert.equal(role.extension[0].valueReference.reference, basis);
  assert.equal(role.code[0].coding[0].code, "key-contact");
  const key = "PractitionerRole/" + role.id;
  await checkHolder("Key contact", "2021-01-01");
  const correct = { key: "correct-term", etag, parameter: [
    ...common, { name: "action", valueCode: "correct" },
    { name: "role", valueReference: { reference: key + "/_history/1" } },
    { name: "capacity", valueCode: "representative" }, { name: "period", valuePeriod: { start: "2021-03-01" } },
  ] };
  const { value: corrected } = await api(action, signed, 200, correct);
  assert.equal(corrected.meta.versionId, "2");
  assert.equal(corrected.id, role.id);
  assert.equal(corrected.code[0].coding[0].code, "representative");
  assert.equal(corrected.period.start, "2021-03-01");
  await checkHolder("Member", "2021-03-01");
  const end = { key: "end-term", etag, parameter: [
    ...common, { name: "action", valueCode: "end" }, { name: "end", valueDate: "2025-02-01" },
    { name: "role", valueReference: { reference: key + "/_history/2" } },
  ] };
  const { value: ended } = await api(action, signed, 200, end);
  assert.equal(ended.meta.versionId, "3");
  await checkHolder("Member", "2021-03-01", "2025-02-01");
  assert.equal(ended.period.end, "2025-02-01");
  assert.deepEqual((await api(key, signed)).value, ended);
  assert.deepEqual((await api(key + "/_history/1", signed)).value, role);
  assert.deepEqual((await api(key + "/_history/2", signed)).value, corrected);
  await api(action, signed, 412, { ...end, key: "stale-term" });
  for (const path of [basis, key, key + "/_history/1", key + "/_history/2"]) await api(path, {}, 404);
  const search = "PractitionerRole?practitioner=" + person + "&_total=accurate";
  assert.equal((await api(search, signed)).value.total, 1);
  assert.equal((await api(search, {})).value.total, 0);
  // Each of the three membership actions has one private proof. The unit
  // command's separate authority proof must stay out of both result sets.
  assert.equal((await api("Provenance?_summary=count", signed)).value.total, 3);
  assert.equal((await api("Provenance?_summary=count", {})).value.total, 0);
  console.log("Signed metadata, public unit and home, private representative history, replay, stale version and denied writes passed.");
  await checkSourceReview(site.url, secret, api);
}, { secret, testSteward: "sourceReview" });
