import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { projectRevision } from "../src/engine/commit";
import { parseResource, serializeResource } from "../src/engine/wire";
import { taskNarrative } from "../src/narrative";
import { COMMUNITY, EXT, SYS_ISSUE_KEY, fieldExtension } from "../src/model";
import { checkRebaseFence, rebasePlacement } from "./community-placement-rebase";
import type { PlacementRevision } from "./engine-community-preflight";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const tracker = { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } };
const space = { url: EXT.issueSpace, valueReference: { reference: "Group/legacy" } };
const unit = { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/pc" } };
const workgroup = fieldExtension({ key: "workgroup", type: "choice" }, "Patient Care");
const extra = { url: "urn:test", valueDecimal: 2 };
const key = "Task/jira-fhir-1";

function fixture(route: "assigned" | "unassigned" | "historical" = "assigned", start = 1) {
  const extension = [tracker, space, ...(route === "unassigned" ? [] : [workgroup]), extra];
  const edits: PlacementRevision[] = ["Initial", "Interim", "Final"].map((description, i) => {
    const version = i + start;
    const task = {
      resourceType: "Task", id: "jira-fhir-1", status: "requested", intent: "order", priority: "routine",
      extension, businessStatus: { text: "Open" }, code: { text: "Issue" }, description,
      requester: { reference: "Practitioner/reporter" }, owner: { reference: "Practitioner/author" },
      identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-1" }],
      meta: { versionId: String(version), lastUpdated: "2026-01-01T00:00:0" + i + ".000Z" },
    };
    const body = JSON.stringify(task).replace('"valueDecimal":2', '"valueDecimal":2.000');
    return { key, version, current_version: start + 2, deleted: false, scope: "public", body };
  });
  const original = edits[0].body!;
  const proposed = parseResource(original);
  proposed.extension = [proposed.extension[0], proposed.extension.at(-1), ...(route === "assigned" ? [unit] : [])];
  return { key, original, proposed, edits };
}

function change(row: PlacementRevision, mutate: (r: any) => void) {
  const task = parseResource(row.body!);
  mutate(task);
  row.body = serializeResource(task);
}

test("preserve the latest description, exact decimal and source history with a native next version", () => {
  for (const route of ["assigned", "historical", "unassigned"] as const) {
    const input = fixture(route);
    const proposal = rebasePlacement(input);
    const latest = input.edits.at(-1)!;
    checkRebaseFence(latest, proposal);
    expect(proposal).toMatchObject({ key, scope: "public", originalVersion: 1, originalSHA256: sha(input.original),
      version: 3, sha256: sha(latest.body!) });
    expect(proposal.candidateSHA256).toBe(sha(serializeResource(proposal.resource)));
    expect(rebasePlacement(input)).toEqual(proposal);
    expect(proposal.resource.description).toBe("Final");
    expect(proposal.resource.extension).toEqual(input.proposed.extension);
    const projected = projectRevision(proposal.resource, proposal.version + 1, proposal.scope);
    expect(projected.revision.body).toContain('"valueDecimal":2.000');
    expect(parseResource(projected.revision.body).meta.versionId).toBe("4");
    expect(parseResource(input.original).description).toBe("Initial");
    input.proposed.extension[0].valueReference.reference = "Basic/changed";
    checkRebaseFence(latest, proposal);
  }
});

test("accept a later original revision and bind every intervening byte without accepting gaps", () => {
  const input = fixture("historical", 2);
  const a = rebasePlacement(input);
  const older = fixture().edits[0];
  older.current_version = 4;
  input.edits.unshift(older);
  expect(rebasePlacement(input)).toEqual(a);
  input.edits[2].body += " ";
  const b = rebasePlacement(input);
  expect(a.historySHA256).not.toBe(b.historySHA256);
  expect(a.candidateSHA256).toBe(b.candidateSHA256);
  expect(a.sha256).toBe(b.sha256);
  input.edits.splice(2, 1);
  expect(() => rebasePlacement(input)).toThrow("interval");
});

test("a reverted change to workflow, authority, identity or non-description fields still blocks", () => {
  for (const mutate of [
    (r: any) => r.owner.reference = "Practitioner/different",
    (r: any) => r.requester.reference = "Practitioner/different",
    (r: any) => r.identifier[0].value = "FHIR-2",
    (r: any) => r.status = "cancelled",
    (r: any) => r.extension[0].valueReference.reference = "Basic/tracker-up",
    (r: any) => r.extension[1].valueReference.reference = "Group/other",
    (r: any) => r.extension.push(unit),
    (r: any) => r.extension.push({ url: "urn:reference", valueReference: { reference: "Task/other" } }),
    (r: any) => r.meta.security = [{ code: "private" }],
    (r: any) => r.meta.tag = [{ code: "SUBSETTED" }],
    (r: any) => r.note = [{ text: "Changed" }],
    (r: any) => r._description = { extension: [{ url: "urn:edit", valueString: "new" }] },
    (r: any) => r.meta.versionId = "3",
    (r: any) => delete r.meta.lastUpdated,
    (r: any) => r.description = "   ",
  ]) {
    const input = fixture();
    change(input.edits[1], mutate);
    expect(() => rebasePlacement(input)).toThrow();
  }
  const input = fixture();
  input.edits[1].body = input.edits[1].body!.replace("2.000", "2.00");
  expect(() => rebasePlacement(input)).toThrow("independent review");
});

test("no broad extension replacement, hidden reference or missing original is accepted", () => {
  for (const mutate of [
    (r: any) => r.extension[0].valueReference.reference = "Basic/tracker-up",
    (r: any) => r.extension[2] = { ...unit, valueReference: { ...unit.valueReference, display: "Injected" } },
    (r: any) => r.extension.push({ url: "urn:additional", valueReference: { reference: "Task/other" } }),
    (r: any) => r.extension.splice(1, 1),
    (r: any) => r.owner.reference = "Practitioner/changed",
    (r: any) => r.description = "Replacement",
  ]) {
    const input = fixture();
    mutate(input.proposed);
    expect(() => rebasePlacement(input)).toThrow();
  }
  const changed = fixture();
  changed.edits[0].body += " ";
  expect(() => rebasePlacement(changed)).toThrow("bytes changed");
  const unassigned = fixture("unassigned");
  unassigned.proposed.extension.push(unit);
  expect(() => rebasePlacement(unassigned)).toThrow("placement source");
});

test("every version must be present, public and current, and the commit fence rejects stale or tampered candidates", () => {
  for (const patch of [
    { key: "Task/elsewhere" }, { deleted: true }, { scope: "other" }, { current_version: 4 },
    { version: 1 }, { body: null },
  ]) {
    const input = fixture();
    Object.assign(input.edits[1], patch);
    expect(() => rebasePlacement(input)).toThrow();
  }
  const input = fixture();
  const proposal = rebasePlacement(input);
  const current = input.edits.at(-1)!;
  for (const patch of [
    { key: "Task/elsewhere" }, { deleted: true }, { scope: "other" }, { current_version: 4 },
    { version: 2 }, { body: null }, { body: current.body + " " },
  ]) expect(() => checkRebaseFence({ ...current, ...patch }, proposal)).toThrow("Stale");
  proposal.resource.description = "Post-review edit";
  expect(() => checkRebaseFence(current, proposal)).toThrow("candidate changed");
  const repinned = { ...proposal, candidateSHA256: sha(serializeResource(proposal.resource)) };
  expect(() => checkRebaseFence(current, repinned)).toThrow("placement-only");
});

test("metadata alone is not a description conflict and removed fields cannot hide references", () => {
  const metadata = fixture();
  for (const row of metadata.edits.slice(1)) change(row, task => task.description = "Initial");
  expect(() => rebasePlacement(metadata)).toThrow("No intervening description");
  for (const index of [1, 2]) {
    const input = fixture();
    for (const row of input.edits) change(row, task => {
      const field = task.extension[index];
      if (index === 1) field.valueReference.display = "Other data";
      else field.extension.push({ url: "authority", valueReference: { reference: "Practitioner/other" } });
    });
    input.original = input.edits[0].body!;
    expect(() => rebasePlacement(input)).toThrow("Unexpected legacy");
  }
});

function editorFixture() {
  const input = fixture();
  const actor = { reference: "Practitioner/writer" };
  for (const row of input.edits.slice(1)) change(row, task => {
    task.text = taskNarrative(task);
    task.lastModified = task.meta.lastUpdated;
    const offset = row.version === 2 ? task.extension.length : 2;
    task.extension.splice(offset, 0, { url: EXT.involved, valueReference: actor });
    task.extension.push({ url: EXT.modifiedBy, valueReference: actor });
  });
  return input;
}

test("preserve both editor saves when the second reorders the involvement stamp", () => {
  const input = editorFixture();
  const result = rebasePlacement(input);
  const head = input.edits.at(-1)!;
  const task = parseResource(head.body!);
  expect(result.resource).toEqual({ ...task, extension: [
    ...task.extension.filter((e: any) => ![space.url, workgroup.url].includes(e.url)), unit,
  ] });
  expect(result.resource.text).toEqual(taskNarrative(task));
  checkRebaseFence(head, result);
});

test("editor stamps cannot hide a transient change outside the description", () => {
  for (const mutate of [
    (r: any) => r.extension.at(-1).valueReference.reference = "Practitioner/other",
    (r: any) => r.extension.splice(-2, 1),
    (r: any) => r.extension.splice(-2, 0, { url: EXT.involved, valueReference: { reference: "Practitioner/other" } }),
    (r: any) => r.extension[1].valueReference.reference = "Group/other",
    (r: any) => r.extension.push(unit),
    (r: any) => r.owner.reference = "Practitioner/other",
    (r: any) => r.status = "cancelled",
    (r: any) => r.lastModified = "invalid",
    (r: any) => r.text.div = "<div>different</div>",
    (r: any) => r.meta.security = [{ code: "other" }],
  ]) {
    const input = editorFixture();
    change(input.edits[1], mutate);
    expect(() => rebasePlacement(input)).toThrow();
  }
});
