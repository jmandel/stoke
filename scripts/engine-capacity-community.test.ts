import { expect, test } from "bun:test";
import { COMMUNITY } from "../src/model";
import { intakePolicy } from "../src/community/intake";
import { ScopedService } from "../src/engine/service";
import { withRuntimeRoles } from "../src/engine/roles/fixture";
import { decisionFixtures } from "../src/engine/decisions";
import { seed } from "../src/engine/store";
import { checkCapacityPolicies, checkPreviewHomes, trackerSubmission, unitFilter } from "./engine-capacity-community";

test("converted fixture accepts only private homes and same-scope units", () => {
  const home = { key: "Group/cf-pc", scope: "home-pc", body: JSON.stringify({
    resourceType: "Group", id: "cf-pc", type: "practitioner", actual: true,
    extension: [{ url: COMMUNITY.homeUnit, valueReference: { reference: "Organization/pc" } }],
  }) };
  const unit = { key: "Organization/pc", scope: "home-pc", body: JSON.stringify({
    resourceType: "Organization", id: "pc", active: true,
  }) };
  expect(checkPreviewHomes([home])).toEqual({ homes: 1, restrictedUnits: 0 });
  expect(checkPreviewHomes([home, unit])).toEqual({ homes: 1, restrictedUnits: 1 });
  for (const bad of [[], [unit], [home, home], [{ ...home, scope: "home-other" }],
    [home, { ...unit, scope: "authority" }]]) expect(() => checkPreviewHomes(bad)).toThrow();
  expect(unitFilter("Organization/pc")).toBe("responsible-unit=Organization%2Fpc");
  expect(() => unitFilter("Group/pc")).toThrow();
});

test.skipIf(!process.env.ENGINE_TEST_DB)("capacity submission files against the projected native tracker form", async () => {
  await withRuntimeRoles(async (owner, _read, write) => {
    const { seed: resources } = await decisionFixtures();
    const actor = "Practitioner/drew";
    for (const r of resources) if (r.resourceType === "Practitioner") r.active = true;
    await seed(owner, [
      ...resources.map(resource => ({ resource, scope: "public" })),
      { resource: intakePolicy("Basic/tracker-fhir", [actor], "load-filing"), scope: "authority" },
    ]);
    const base = "http://localhost/fhir";
    const service = new ScopedService(write, base, crypto.randomUUID());
    const form = await service.handle(new Request(base + "/Task/$populate?tracker=FHIR"), actor);
    expect(form.status).toBe(200);
    const payload = trackerSubmission(await form.json(), { summary: "Test change", description: "New example." });
    const response = await service.handle(new Request(base + "/Task/$create", {
      method: "POST", headers: { "content-type": "application/fhir+json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify(payload),
    }), actor);
    expect(response.status, await response.clone().text()).toBe(200);
    const bundle: any = await response.json();
    expect(bundle.type).toBe("transaction-response");
    expect(bundle.entry[0].resource).toMatchObject({ resourceType: "Task", description: "Test change" });
  });
});

test("reviewed simulation requires exact policies, version-one appointments and the installer evidence", () => {
  const file = intakePolicy("Basic/tracker-fhir", "signed-in", "preview-file-fhir");
  const appointment = { resourceType: "PractitionerRole", id: "preview-chair-example",
    practitioner: { reference: "Practitioner/a" }, organization: { reference: "Organization/pc" } };
  const bundle = [file, appointment];
  const row = (resource: any, versionId = "1") => ({
    key: resource.resourceType + "/" + resource.id, scope: "authority",
    body: JSON.stringify({ ...resource, meta: { versionId, lastUpdated: "2026-01-02T00:00:00Z" } }),
  });
  const targets = [{ reference: "Practitioner/a/_history/2" },
    ...bundle.map(r => ({ reference: r.resourceType + "/" + r.id + "/_history/1" }))];
  const proof = { resourceType: "Provenance", id: "setup", recorded: "2026-01-02T00:00:00Z",
    target: targets, activity: {text: "Simulation participants and tracker permissions"},
    agent: [{who: {reference: "Practitioner/u-you"}}] };
  const valid = [row(appointment), row(proof), row(file)];
  expect(checkCapacityPolicies(valid, bundle)).toEqual({ participants: 1, policiesAndAppointments: 2 });
  for (const bad of [
    valid.slice(1), [row(appointment), row(file)], [...valid, row(proof)],
    [...valid, row(intakePolicy("Basic/tracker-fhir", ["Practitioner/a"], "load-filing"))],
    [row(appointment, "2"), ...valid.slice(1)],
    [row({...appointment, active: false}), ...valid.slice(1)],
    [row(appointment), row({...proof, target: targets.slice(0, 2)}), row(file)],
    [row(appointment), row(proof), row({...file, extension: []})],
  ]) expect(() => checkCapacityPolicies(bad, bundle)).toThrow();
});
