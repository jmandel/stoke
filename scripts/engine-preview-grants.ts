// Fixture only. Print a FHIR transaction for an isolated copy, never apply it.
import assert from "node:assert/strict";
import { decisionPolicy, editPolicy, reassignmentPolicy, verifiedChair } from "../src/community/authority";
import { intakePolicy } from "../src/community/intake";

export function previewGrants(chairUnit?: string) {
  const actor = "Practitioner/u-you";
  const resources = [
    ...["cda", "fhir", "hta", "pss", "request", "up"].map(key =>
      intakePolicy("Basic/tracker-" + key, [actor], "fixture-filing-" + key)),
    editPolicy({ id: "fixture-edit-fhir", tracker: "Basic/tracker-fhir", editors: [actor] }),
  ];
  // Only the throwaway test account, and only the nominated unit. Never
  // infer authority from anyone's imported leadership or a home space.
  if (chairUnit) {
    assert(/^Organization\/[a-zA-Z0-9.-]{1,64}$/.test(chairUnit));
    for (const key of ["cda", "fhir"]) {
      const board = { tracker: "Basic/tracker-" + key, eligible: [chairUnit] };
      resources.push(
        reassignmentPolicy({ ...board, id: "fixture-route-" + key, mode: "any-eligible-chair", triage: true }),
        decisionPolicy({ ...board, id: "fixture-triage-" + key, action: "triage" }),
      );
    }
  }
  const appointments = chairUnit ? [verifiedChair({
    id: "fixture-office", practitioner: actor, unit: chairUnit, start: "2000-01-01", end: "2099-12-31",
  })] : [];
  const entry = [...resources, ...appointments].map(resource => ({
    resource, request: { method: "PUT", url: resource.resourceType + "/" + resource.id, ifNoneMatch: "*" },
  }));
  return { resourceType: "Bundle", type: "transaction", entry };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  assert(!args.length || (args.length === 2 && args[0] === "--test-chair" && args[1]));
  console.log(JSON.stringify(previewGrants(args[1])));
}
