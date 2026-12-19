import { expect, test } from "bun:test";
import { approvedPolicies, simulationPolicies } from "./engine-preview-policies";
import { parseDecisions } from "./engine-decision-provision";
import { protectedPolicy, routesUnassigned, policyFor } from "../src/community/authority";
import { protectedIntake } from "../src/community/intake";
import { FHIR_FEEDBACK_ACTIONS as decisions } from "../src/workflow/hl7";

const unit = (id: string, ...trackers: string[]) => ({
  id, name: id, kind: "workgroup", routes: trackers.map(tracker => ({ tracker, code: id })),
});
const units = [unit("shared", "FHIR", "CDA"), unit("only", "FHIR"), unit("other")];
const observed = "2026-12-14T23:30:11.004Z";
const role = (id: string, end?: string, text = "Co-Chair") => ({
  resourceType: "PractitionerRole", practitioner: { reference: "Practitioner/person" },
  meta: { tag: [{ code: "directory-reported" }] }, organization: { reference: "Organization/" + id },
  code: [{ text }], period: { end },
});

test("the simulation grants round-trip through the live policy readers", () => {
  const plan = simulationPolicies(units, [role("shared", "2027-02")], observed);
  const entries = parseDecisions(plan.transaction);
  expect(entries.every(({version}) => version === 0)).toBeTrue();
  for (const key of ["fhir", "cda", "hta", "up", "pss", "request", "baldef", "ballot", "fmg"]) {
    const tracker = "Basic/tracker-" + key;
    const bodies = entries.map(e => e.resource).filter(r => r.subject?.reference === tracker);
    if (["baldef", "ballot", "fmg"].includes(key)) {
      expect(bodies).toHaveLength(0);
      continue;
    }
    expect(protectedIntake(bodies, tracker).signedIn).toBeTrue();
    if (key !== "fhir" && key !== "cda") {
      expect(bodies).toHaveLength(1);
      continue;
    }
    const route = policyFor(bodies, tracker);
    expect(routesUnassigned(route)).toBeTrue();
    expect(route.eligible).toEqual(key === "fhir" ? ["Organization/only", "Organization/shared"] : ["Organization/shared"]);
    for (const action of [...decisions, "edit-issue" as const]) {
      const p = protectedPolicy(bodies, tracker, action);
      expect(p.eligible).toEqual([...route.eligible]);
      expect(p.mode).toBe(action === "triage" ? "any-eligible-chair" : "assigned-unit");
    }
  }
  expect(() => approvedPolicies("woodear", plan)).toThrow(/Review changed/);
  expect(() => approvedPolicies("example", plan)).toThrow();
});

test("only dated leadership on eligible units enters review and parallel terms stay separate", () => {
  const roles = [role("shared", "2028-02"), role("only", "2026-12", "Interim Co-Chair"),
    role("other", "2027-01"), role("only", "2026-11"), role("only"), role("only", "2027-01", "Member")];
  const plan = simulationPolicies(units, roles, observed);
  expect(plan.appointments.map(a => a.period.end).sort()).toEqual(["2026-12-31", "2028-02-29"]);
  expect(plan.appointments.every(a => a.period.start === "2026-12-14")).toBeTrue();
  expect(simulationPolicies(units.slice().reverse(), roles.slice().reverse(), observed).sha256).toBe(plan.sha256);
  expect(() => simulationPolicies(units, [...roles, roles[0]], observed)).toThrow(/overlapping/);
  expect(() => simulationPolicies(units, [role("shared", "2027-13")], observed)).toThrow();
});
