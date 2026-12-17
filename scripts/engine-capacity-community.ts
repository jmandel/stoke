// The converted archive contains protected home Groups. Each is paired with
// a public Organization or one in the same scope. Preinstalled grants must match
// the separately reviewed simulation transaction, including appointments.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { parseDecisions } from "./engine-decision-provision";
import { newHomeScope } from "../src/port/communityResources";
import { checkCommunitySpace } from "../src/engine/validation/community";
import { responseFrom } from "../src/forms/model";

type Row = { key: string; scope: string; body: string };
export function checkPreviewHomes(rows: readonly Row[]) {
  const homes = new Set<string>();
  const units = new Set<string>();
  for (const { key, scope, body } of rows) {
    const resource = JSON.parse(body);
    assert(key === resource.resourceType + "/" + resource.id);
    if (resource.resourceType === "Group") {
      const ref = checkCommunitySpace(resource).homeUnit;
      assert(ref && scope === newHomeScope(ref.slice("Organization/".length)) &&
        !resource.member && !resource.managingEntity && !homes.has(scope), "Unexpected private home");
      homes.add(scope);
    } else {
      assert(resource.resourceType === "Organization" && scope === newHomeScope(resource.id) &&
        !units.has(scope), "Unexpected private resource");
      units.add(scope);
    }
  }
  assert(homes.size && [...units].every(scope => homes.has(scope)), "Incomplete preview homes");
  return { homes: homes.size, restrictedUnits: units.size };
}

export function unitFilter(unit: string) {
  assert(/^Organization\/[A-Za-z0-9.-]+$/.test(unit));
  return "responsible-unit=" + encodeURIComponent(unit);
}

export function trackerSubmission(form: any, sample?: { summary: string; description: string }) {
  const question = form.parameter.find((p: any) => p.name === "questionnaire").resource;
  return { resourceType: "Parameters", parameter: [
    { name: "tracker", valueString: "FHIR" },
    { name: "transition", valueCode: "create" },
    { name: "questionnaireResponse", resource: responseFrom(question, {
      type: "change-request", specification: ["FHIR-core"],
      summary: sample?.summary ?? "Concurrent issue " + crypto.randomUUID(),
      description: sample?.description ?? "Concurrent creation test",
    }) },
  ] };
}

// The file is read once in the driver. Workers receive neither the file path
// nor the deployment manifest. Never log a policy body or a role reference.
export function approvedCapacityPolicies(path: string) {
  const stat = statSync(path);
  assert(isAbsolute(path) && stat.isFile() && !(stat.mode & 0o077), "Use a private absolute bundle path");
  const bytes = readFileSync(path);
  const config = JSON.parse(readFileSync(new URL("../deploy/preview-trackers.json", import.meta.url), "utf8"));
  assert(config.version === 1 && createHash("sha256").update(bytes).digest("hex") === config.approvedTransaction,
    "Expected the reviewed simulation policy bundle");
  return parseDecisions(bytes.toString()).map(({ resource, version }) => {
    assert(!version);
    return resource;
  });
}

export function checkCapacityPolicies(rows: readonly Row[], approved: readonly any[]) {
  const remaining = new Map(approved.map(r => [r.resourceType + "/" + r.id, r]));
  const targets = [...remaining.keys()].map(key => ({ reference: key + "/_history/1" }));
  let participants: number | undefined;
  for (const { key, scope, body } of rows) {
    const { meta, ...r } = JSON.parse(body);
    assert(scope === "authority" && key === r.resourceType + "/" + r.id &&
      meta?.versionId === "1" && typeof meta.lastUpdated === "string" &&
      same(meta, { versionId: "1", lastUpdated: meta.lastUpdated }), "Changed simulation metadata");
    if (r.resourceType === "Provenance") {
      assert(participants === undefined && Array.isArray(r.target) && r.target.length >= targets.length);
      participants = r.target.length - targets.length;
      assert(r.target.slice(0, participants).every((t: any) =>
        typeof t.reference === "string" && /^Practitioner\/[A-Za-z0-9.-]+\/_history\/[1-9]\d*$/.test(t.reference)
        && same(t, {reference: t.reference})) &&
        same(r.target.slice(participants), targets) && typeof r.recorded === "string" &&
        same(r, { resourceType: "Provenance", id: r.id, recorded: r.recorded, target: r.target,
          activity: { text: "Simulation participants and tracker permissions" },
          agent: [{ who: { reference: "Practitioner/u-you" } }] }), "Unexpected simulation setup evidence");
    } else {
      assert(same(remaining.get(key), r) && remaining.delete(key), "Unrecognized simulation policy or appointment");
    }
  }
  assert(!remaining.size && participants !== undefined, "Missing reviewed simulation records");
  return { policiesAndAppointments: approved.length, participants };
}
