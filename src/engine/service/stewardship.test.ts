import { expect, test } from "bun:test";
import { contactScope, employmentRole, identityStewards, reviewScope, stewardRoster } from "../../community/account";
import { actionSystem, identityDefinitions, reviewForm } from "../../community/identityReview";
import { membershipRoster } from "../../community/membership";
import { unitRoster } from "../../community/unitHome";
import { capacitySystem } from "../../profileMembership";
import { policyResource } from "../access";
import { transaction } from "../commit";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { ScopedService } from "./index";

const base = "http://localhost/fhir";
const party = (id: string) => "Practitioner/" + id;
const period = { start: "2020-01-01" };
const form = "Task/$identity-review-form";
const contacts = "Practitioner/first/$work-contacts";
const review = [
  { name: "questionnaireResponse", resource: {
    resourceType: "QuestionnaireResponse", status: "completed", questionnaire: reviewForm.url + "|" + reviewForm.version,
    item: [
      { linkId: "action", answer: [{ valueCoding: { system: actionSystem, code: "merge-people" } }] },
      ...["retain", "retire", "evidence"].map((linkId, i) => ({ linkId, answer: [{
        valueReference: { reference: ["Practitioner/first", "Practitioner/second", "Task/example"][i] + "/_history/1" },
      }] })),
      { linkId: "reason", answer: [{ valueString: "Review the source credit" }] },
    ],
  } },
];
function request(id: string, path: string, parameter?: any[], headers = {}) {
  return new Request(base + "/" + path, {
    method: parameter ? "POST" : "GET",
    headers: { "x-stoke-acting-as": id, ...headers, ...(parameter && {
      "content-type": "application/fhir+json", "idempotency-key": id + "-" + path,
    }) },
    body: parameter && JSON.stringify({ resourceType: "Parameters", parameter }),
  });
}

test.skipIf(!process.env.ENGINE_TEST_DB)("preview selects independent stewardship rosters, rechecks grants and records picked authorship",
  async () => withRuntimeRoles(async db => {
    const demo = new ScopedService(db, base, "test", undefined, undefined, true, undefined, undefined, undefined, true);
    const roster = (key: string, id: string) => ({
      scope: "authority", resource: { ...identityStewards([party(id), party("inactive")]), id: key.slice(6) },
    });
    const scope = "members";
    await seed(db, [
      ...["identity", "unit", "membership", "inactive", "first", "second", "u-you"].map(id => ({
        scope: "public", resource: { resourceType: "Practitioner", id, active: id !== "inactive" },
      })),
      { scope: "public", resource: { resourceType: "Task", id: "example", status: "requested", intent: "order" } },
      { scope: "public", resource: { resourceType: "Organization", id: "employer", name: "Employer", active: true } },
      { scope: contactScope, resource: employmentRole({ id: "job", person: "first", organization: "employer",
        start: period.start, email: "first@example.invalid" }) },
      ...identityDefinitions().map(resource => ({ resource, scope: reviewScope })),
      roster(stewardRoster, "identity"), roster(unitRoster, "unit"), roster(membershipRoster, "membership"),
      { scope: "authority", resource: policyResource({ id: "members", root: "Group/reports", scope,
        managers: [party("membership")], readers: [{ kind: "person", reference: party("membership") }] }) },
      { scope, resource: { resourceType: "Group", id: "reports", type: "person", actual: true } },
      { scope, resource: { resourceType: "OrganizationAffiliation", id: "basis", active: true, period,
        meta: { tag: [{ system: capacitySystem, code: "self-reported" }] },
        participatingOrganization: { reference: "Organization/employer" },
        organization: { display: "Issuer" }, code: [{ text: "Member organization" }] } },
    ]);
    const call = (id: string, path: string, body?: any[], headers?: Record<string, string>) =>
      demo.handle(request(id, path, body, headers), party(id), "picked");
    for (const id of ["identity", "unit", "membership", "inactive", "u-you"]) {
      const access = await demo.stewardAccess(request(id, "metadata"), party(id), "picked");
      expect(access).toEqual({ practitioner: id, identity: id === "identity", cases: id === "identity",
        units: id === "unit", memberships: id === "membership" });
      const cs = await (await call(id, "metadata")).json();
      const codes = cs.contained.map((op: any) => op.code);
      expect(codes.includes("work-contacts")).toBe(access!.identity);
      expect(codes.includes("identity-review-form")).toBe(access!.cases);
      expect(codes.includes("representative")).toBe(access!.memberships);
      expect(codes.includes("create-with-home")).toBe(access!.units);
      expect((await call(id, contacts)).status).toBe(access!.identity ? 200 : 403);
      expect((await call(id, form)).status).toBe(access!.cases ? 200 : 403);
    }
    for (const headers of [{ authorization: "Bearer test" }, { "sec-fetch-site": "cross-site" },
      { "x-stoke-time": "2000-01-01" }, { "x-stoke-acting-as": "unit" }]) {
      expect((await demo.handle(request("identity", contacts, undefined, headers), party("identity"))).status).toBe(403);
    }
    const signed = new ScopedService(db, base, "test", undefined, undefined, true,
      new Map([[party("identity"), 123]]), undefined, undefined, true);
    expect((await signed.handle(request("identity", contacts), party("identity"))).status).toBe(403);
    const reason = { name: "reason", valueString: "Reviewed change" };
    const actions: [string, string, any[], Record<string, string>?][] = [
      ["identity", "Task/$request-identity-review", review],
      ["identity", "PractitionerRole/job/$correct-contact", [
        { name: "contact", valueContactPoint: { system: "email", use: "work", value: "updated@example.invalid" } }, reason,
      ], { "if-match": 'W/"1"' }],
      ["unit", "Organization/$create-with-home", [
        { name: "kind", valueCode: "workgroup" }, { name: "name", valueString: "Planning" },
        { name: "spaceKey", valueString: "PLAN" }, { name: "audience", valueCode: "public" }, reason,
      ]],
      ["membership", "OrganizationAffiliation/basis/$representative", [
        { name: "action", valueCode: "record" }, { name: "practitioner", valueReference: { reference: party("first") } },
        { name: "capacity", valueCode: "key-contact" }, { name: "period", valuePeriod: period }, reason,
      ], { "if-match": 'W/"1"' }],
    ];
    for (const [id, path, body, headers] of actions) {
      expect((await call("u-you", path, body, headers)).status).toBe(403);
      const response = await call(id, path, body, headers);
      expect(response.ok, await response.text()).toBe(true);
    }
    const proofs = await db`select body from revision where key like 'Provenance/%'`;
    expect(proofs).toHaveLength(actions.length);
    for (const {body} of proofs) expect(JSON.parse(body).agent[0].extension[0].valueCoding.code).toBe("picked");
    await transaction(db, { actor: "operator", scope: "authority" }, {
      resourceType: "Bundle", type: "transaction", entry: [stewardRoster, unitRoster, membershipRoster]
        .map(url => ({ request: { method: "DELETE", url } })),
    });
    for (const action of actions) expect((await call(...action)).status).toBe(403);
  }));
