import { describe, expect, test } from "bun:test";
import { classifyTaskEdit } from "./taskDiff";
import { buildTaskPatch, buildUnitPatch, canClearDescription } from "../issueJsonPatch";
import {
  COMMUNITY,
  CS_ISSUE_TYPE,
  CS_LABEL,
  CS_RESOLUTION,
  CS_STATE,
  EXT,
  SYS_ISSUE_KEY,
  fieldExtension,
  taskToIssue,
  type Tracker,
} from "../model";
import { applyPatch } from "../patch";

const tracker: Tracker = {
  id: "tr-fhir",
  key: "FHIR",
  name: "FHIR Specification Feedback",
  counter: 100,
  workflow: "wf-fhir",
  workflowKey: "fhir-feedback",
  workflowName: "FHIR Feedback",
  fieldSet: "fs-fhir",
  fieldSetName: "FHIR Fields",
  states: [
    { code: "submitted", name: "Submitted", category: "new", taskStatus: "requested" },
    { code: "triaged", name: "Triaged", category: "indeterminate", taskStatus: "in-progress" },
    { code: "resolved-no-change", name: "Resolved - No Change", category: "done", taskStatus: "cancelled" },
  ],
  resolutions: [
    { code: "persuasive", name: "Persuasive", taskStatus: "completed" },
    { code: "not-persuasive", name: "Not Persuasive", taskStatus: "cancelled" },
  ],
  types: [
    { code: "change-request", name: "Change Request", pickable: true },
    { code: "technical-correction", name: "Technical Correction", pickable: true },
    { code: "ballot-vote", name: "Ballot Vote", pickable: false },
  ],
  transitions: [
    { code: "triage", name: "Triage", from: ["submitted"], to: "triaged", who: "leads", form: "https://example.org/q/triage" },
  ],
  locked: ["votedate"],
  fields: [
    { key: "specification", name: "Specification", type: "text", multiple: false },
    { key: "votedate", name: "Vote Date", type: "date", multiple: false },
  ],
};

function makeCommunityTask(overrides: Record<string, any> = {}): any {
  return {
    resourceType: "Task",
    id: "t1",
    meta: { versionId: "3", profile: [COMMUNITY.issue] },
    identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-100" }],
    status: "in-progress",
    intent: "order",
    priority: "urgent",
    code: { coding: [{ system: CS_ISSUE_TYPE, code: "change-request", display: "Change Request" }] },
    description: "Original summary",
    businessStatus: { coding: [{ system: CS_STATE, code: "triaged", display: "Triaged" }] },
    authoredOn: "2026-01-01T00:00:00Z",
    requester: { reference: "Practitioner/reporter" },
    note: [{ text: "Original markdown body" }],
    extension: [
      { url: EXT.issueTracker, valueReference: { reference: "Basic/tr-fhir" } },
      { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/hl7-wg-fm" } },
    ],
    ...overrides,
  };
}

describe("classifyTaskEdit & buildTaskPatch unified contract", () => {
  test("classifies detail-only PATCH accurately and preserves unrelated extensions", () => {
    const cur = makeCommunityTask();
    const before = taskToIssue(cur);
    const ops = buildTaskPatch(
      before,
      { ...before, summary: "Updated summary", priority: "asap", labels: ["ballot", "urgent"] },
      tracker,
    );
    const next = applyPatch(cur, { format: "json-patch", ops });
    const plan = classifyTaskEdit(cur, next, tracker);
    expect(plan.isCommunity).toBe(true);
    expect(plan.editedDetails).toBe(true);
    expect(plan.reassignedUnit).toBe(false);
    expect(plan.movedSpace).toBe(false);
    expect(plan.changedFields).toEqual(["summary", "priority", "labels"]);
    expect(taskToIssue(next).placement?.responsibleUnit).toBe("hl7-wg-fm");
  });

  test("classifies responsible-unit PATCH without falsely triggering detail edit", () => {
    const cur = makeCommunityTask();
    const ops = buildUnitPatch(cur, "Organization/hl7-wg-fhir-i");
    expect(ops).toEqual([
      {
        op: "replace",
        path: "/extension/1",
        value: { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/hl7-wg-fhir-i" } },
      },
    ]);
    const next = applyPatch(cur, { format: "json-patch", ops });
    const plan = classifyTaskEdit(cur, next, tracker);
    expect(plan.reassignedUnit).toBe(true);
    expect(plan.editedDetails).toBe(false);
    expect(plan.prevUnit).toBe("Organization/hl7-wg-fm");
    expect(plan.nextUnit).toBe("Organization/hl7-wg-fhir-i");
  });

  test("simultaneous detail edit and unit reassignment requires BOTH flags", () => {
    const cur = makeCommunityTask();
    const ops = [
      { op: "replace" as const, path: "/description", value: "Changed title" },
      ...buildUnitPatch(cur, "Organization/hl7-wg-fhir-i"),
    ];
    const next = applyPatch(cur, { format: "json-patch", ops });
    const plan = classifyTaskEdit(cur, next, tracker);
    expect(plan.reassignedUnit).toBe(true);
    expect(plan.editedDetails).toBe(true);
  });

  test("clearing responsible-unit removes only the responsible-unit extension", () => {
    const cur = makeCommunityTask();
    const ops = buildUnitPatch(cur, undefined);
    const next = applyPatch(cur, { format: "json-patch", ops });
    const plan = classifyTaskEdit(cur, next, tracker);
    expect(plan.reassignedUnit).toBe(true);
    expect(plan.prevUnit).toBe("Organization/hl7-wg-fm");
    expect(plan.nextUnit).toBeUndefined();
    expect(plan.editedDetails).toBe(false);
  });

  test("refuses immutable identity, workflow state, resolution, and locked field mutations", () => {
    const cur = makeCommunityTask();
    expect(() =>
      classifyTaskEdit(cur, { ...cur, identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-999" }] }, tracker),
    ).toThrow(/key never changes/i);
    expect(() =>
      classifyTaskEdit(cur, { ...cur, requester: { reference: "Practitioner/attacker" } }, tracker),
    ).toThrow(/submitter cannot change/i);
    expect(() =>
      classifyTaskEdit(
        cur,
        { ...cur, businessStatus: { coding: [{ system: CS_STATE, code: "resolved-no-change" }] }, status: "cancelled" },
        tracker,
      ),
    ).toThrow(/\$transition/i);
    expect(() =>
      classifyTaskEdit(
        cur,
        { ...cur, statusReason: { coding: [{ system: CS_RESOLUTION, code: "persuasive" }] } },
        tracker,
      ),
    ).toThrow(/resolution changes only through its workflow/i);
    expect(() =>
      classifyTaskEdit(
        cur,
        {
          ...cur,
          extension: [
            ...cur.extension,
            {
              url: EXT.issueField,
              extension: [
                { url: "key", valueCode: "votedate" },
                { url: "value", valueDate: "2026-05-01" },
              ],
            },
          ],
        },
        tracker,
      ),
    ).toThrow(/not edited directly/i);
  });

  test("refuses non-pickable retype, multi-coding retype, duplicate labels, and cross-placement mixing", () => {
    const cur = makeCommunityTask();
    expect(() =>
      classifyTaskEdit(cur, { ...cur, code: { coding: [{ system: CS_ISSUE_TYPE, code: "ballot-vote" }] } }, tracker),
    ).toThrow(/cannot be selected directly/i);
    expect(() =>
      classifyTaskEdit(
        cur,
        {
          ...cur,
          code: {
            coding: [
              { system: CS_ISSUE_TYPE, code: "change-request" },
              { system: CS_ISSUE_TYPE, code: "technical-correction" },
            ],
          },
        },
        tracker,
      ),
    ).toThrow(/at most one issue-type/i);
    expect(() =>
      classifyTaskEdit(
        cur,
        {
          ...cur,
          extension: [
            ...cur.extension,
            { url: EXT.label, valueCoding: { system: CS_LABEL, code: "dup" } },
            { url: EXT.label, valueCoding: { system: CS_LABEL, code: "dup" } },
          ],
        },
        tracker,
      ),
    ).toThrow(/Duplicate label/i);
    expect(() =>
      classifyTaskEdit(
        cur,
        {
          ...cur,
          extension: [...cur.extension, { url: EXT.issueSpace, valueReference: { reference: "Group/sp1" } }],
        },
        tracker,
      ),
    ).toThrow(/issue-space/i);
  });

  test("canClearDescription preserves notes with extra metadata or siblings and buildTaskPatch refuses unsafe clear", () => {
    expect(canClearDescription({ note: [{ text: "plain" }] })).toBe(true);
    expect(canClearDescription({ note: [{ text: "meta", authorString: "Alice" }] })).toBe(false);
    expect(canClearDescription({ note: [{ text: "first" }, { text: "second" }] })).toBe(false);
    const withSibling = makeCommunityTask({ note: [{ text: "first" }, { text: "second" }] });
    const before = taskToIssue(withSibling);
    expect(() => buildTaskPatch(before, { ...before, description: "" }, tracker)).toThrow(/cannot be cleared/i);
  });

  test("preserves lossless FHIR decimal lexemes across scalar/Binary PATCH and keeps unchanged decimals equal in classifyTaskEdit", async () => {
    const { parseJson, parseResource, serializeResource } = await import("../engine/wire/codec");
    const { parsePatch } = await import("../patch");
    const raw = JSON.stringify({
      ...makeCommunityTask(),
      extension: [
        { url: EXT.issueTracker, valueReference: { reference: "Basic/tr-fhir" } },
        { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/hl7-wg-fm" } },
        { url: "https://example.org/ext/precise-a", valueDecimal: 1 },
        { url: "https://example.org/ext/precise-b", valueDecimal: 2 },
      ],
    })
      .replace('"valueDecimal":1', '"valueDecimal":1.2300')
      .replace('"valueDecimal":2', '"valueDecimal":0.1234567890123456789');
    const parsed = parseResource(raw);

    // 1. Unchanged decimal extension must NOT classify as edited (prototype-identical lexemes).
    const noopPatched = applyPatch(parsed, { format: "json-patch", ops: [] });
    const noopPlan = classifyTaskEdit(parsed, noopPatched, tracker);
    expect(noopPlan.editedDetails).toBe(false);

    // 2. Scalar JSON Patch replace preserves trailing zeros (4.5600) AND untouched decimals.
    const scalarOps = parseJson('[{"op":"replace","path":"/extension/2/valueDecimal","value":4.5600}]');
    const scalarPatched = applyPatch(parsed, { format: "json-patch", ops: scalarOps });
    const scalarOut = serializeResource(scalarPatched);
    expect(scalarOut).toContain('"valueDecimal":4.5600');
    expect(scalarOut).toContain('"valueDecimal":0.1234567890123456789');

    // 3. Binary PATCH in transaction Bundle preserves both exact high-precision and trailing-zero decimals.
    const binPatchJson = '[{"op":"replace","path":"/extension/3/valueDecimal","value":0.9876543210987654321},{"op":"replace","path":"/extension/2/valueDecimal","value":7.500}]';
    const binPatch = parsePatch(
      {
        resourceType: "Binary",
        contentType: "application/json-patch+json",
        data: Buffer.from(binPatchJson, "utf8").toString("base64"),
      },
      undefined,
      true,
    );
    const binPatched = applyPatch(parsed, binPatch);
    const binOut = serializeResource(binPatched);
    expect(binOut).toContain('"valueDecimal":0.9876543210987654321');
    expect(binOut).toContain('"valueDecimal":7.500');

    // 4. Pipeline readCache (fresh-read AND primed cache-hit) preserves both decimal forms across unrelated PATCH.
    const { depsOf, readCache } = await import("../readCache");
    const cache = readCache({ maxBytes: 1024 * 1024, warm: false });
    const ref = "Task/t-1";
    const deps = depsOf(ref)!;
    // Fresh-read path: parseJson on body text -> applyPatch -> serializeResource.
    const freshRead = parseJson(raw);
    const afterFreshPatch = applyPatch(freshRead, {
      format: "json-patch",
      ops: [{ op: "replace", path: "/description", value: "Fresh patched" }],
    });
    const freshSerialized = serializeResource(afterFreshPatch);
    expect(freshSerialized).toContain('"valueDecimal":1.2300');
    expect(freshSerialized).toContain('"valueDecimal":0.1234567890123456789');
    // Primed cache-hit path: serializeResource -> cache.put -> cache.get -> parseJson -> applyPatch -> serializeResource.
    cache.put(`internal\n${ref}`, deps, { status: 200, headers: [], body: freshSerialized });
    const cachedHit = parseJson((await cache.get(`internal\n${ref}`, deps, async () => { throw new Error("unexpected miss"); })).value.body!);
    const afterCachedPatch = applyPatch(cachedHit, {
      format: "json-patch",
      ops: [{ op: "replace", path: "/description", value: "Cache-hit patched" }],
    });
    const cachedSerialized = serializeResource(afterCachedPatch);
    expect(cachedSerialized).toContain('"valueDecimal":1.2300');
    expect(cachedSerialized).toContain('"valueDecimal":0.1234567890123456789');
  });

  test("enforces FieldDef value types strictly and projects valueInteger custom fields", () => {
    const trWithTypes: Tracker = {
      ...tracker,
      fields: [
        ...tracker.fields,
        { key: "score", name: "Score", type: "number", multiple: false },
        { key: "targetdate", name: "Target Date", type: "date", multiple: false },
      ],
    };
    const cur = makeCommunityTask();

    // Text field rejects boolean value.
    const badText = structuredClone(cur);
    badText.extension.push({
      url: EXT.issueField,
      extension: [
        { url: "key", valueCode: "specification" },
        { url: "value", valueBoolean: true },
      ],
    });
    expect(() => classifyTaskEdit(cur, badText, trWithTypes)).toThrow(/must be a string/i);

    // Date field rejects arbitrary non-date string.
    const badDate = structuredClone(cur);
    badDate.extension.push({
      url: EXT.issueField,
      extension: [
        { url: "key", valueCode: "targetdate" },
        { url: "value", valueString: "next tuesday" },
      ],
    });
    expect(() => classifyTaskEdit(cur, badDate, trWithTypes)).toThrow(/must be a date/i);

    // Number field accepts valueInteger AND taskToIssue projects it cleanly.
    const intField = structuredClone(cur);
    intField.extension.push({
      url: EXT.issueField,
      extension: [
        { url: "key", valueCode: "score" },
        { url: "value", valueInteger: 7 },
      ],
    });
    const intPlan = classifyTaskEdit(cur, intField, trWithTypes);
    expect(intPlan.editedDetails).toBe(true);
    expect(taskToIssue(intField).fields?.score).toEqual(["7"]);

    // Duplicate value parts inside a single custom-field extension must be rejected (422).
    const dupValue = structuredClone(cur);
    dupValue.extension.push({
      url: EXT.issueField,
      extension: [
        { url: "key", valueCode: "specification" },
        { url: "value", valueString: "FHIR Core" },
        { url: "value", valueBoolean: true },
      ],
    });
    expect(() => classifyTaskEdit(cur, dupValue, trWithTypes)).toThrow(/exactly one value part/i);

    // Date field valueDateTime round-trips cleanly through fieldExtension without degrading to valueString.
    const dtField = structuredClone(cur);
    dtField.extension.push({
      url: EXT.issueField,
      extension: [
        { url: "key", valueCode: "targetdate" },
        { url: "value", valueDateTime: "2026-06-15T12:30:00Z" },
      ],
    });
    expect(classifyTaskEdit(cur, dtField, trWithTypes).editedDetails).toBe(true);
    const reconstructed = fieldExtension({ key: "targetdate", type: "date" }, taskToIssue(dtField).fields!.targetdate[0]);
    expect(reconstructed.extension.find((p: any) => p.url === "value")).toEqual({
      url: "value",
      valueDateTime: "2026-06-15T12:30:00Z",
    });
  });

  test("catches locked-field raw extension tampering, meta.tag piggybacking, and FieldDef cardinality violations", () => {
    const cur = makeCommunityTask({
      extension: [
        { url: EXT.issueTracker, valueReference: { reference: "Basic/tr-fhir" } },
        { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/hl7-wg-fm" } },
        {
          url: EXT.issueField,
          extension: [
            { url: "key", valueCode: "votedate" },
            { url: "value", valueDate: "2026-05-01" },
            { url: "index", valueCoding: { system: "https://stoke.exe.xyz/fhir/field/votedate", code: "2026-05-01" } },
          ],
        },
      ],
    });
    // Tampering with locked field index coding while keeping display value identical must be rejected (403).
    const tamperedLocked = structuredClone(cur);
    tamperedLocked.extension[2].extension[2].valueCoding.code = "tampered";
    expect(() => classifyTaskEdit(cur, tamperedLocked, tracker)).toThrow(/not edited directly/i);

    // Changing meta.tag alongside responsible-unit must set editedDetails = true (cannot piggyback on reassignment-only rights).
    const withTag = structuredClone(cur);
    withTag.meta = { ...withTag.meta, tag: [{ system: "https://example.org", code: "smuggled" }] };
    withTag.extension[1] = { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/hl7-wg-fhir-i" } };
    const plan = classifyTaskEdit(cur, withTag, tracker);
    expect(plan.reassignedUnit).toBe(true);
    expect(plan.editedDetails).toBe(true);

    // Single-valued custom field given 2 extensions must fail (422).
    const multiSingle = structuredClone(cur);
    multiSingle.extension.push(
      { url: EXT.issueField, extension: [{ url: "key", valueCode: "specification" }, { url: "value", valueString: "FHIR Core" }] },
      { url: EXT.issueField, extension: [{ url: "key", valueCode: "specification" }, { url: "value", valueString: "US Core" }] },
    );
    expect(() => classifyTaskEdit(cur, multiSingle, tracker)).toThrow(/single value/i);
  });
});
