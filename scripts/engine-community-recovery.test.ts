import { expect, test } from "bun:test";
import { EXT, SYS_ISSUE_KEY, SYS_SOURCE } from "../src/model";
import type { RecoveryCut } from "./engine-community-recovery-cut";
import { checkRecoveryCut, rehearseRecovery, replayDescription } from "./engine-community-recovery";

const meta = { versionId: "1", lastUpdated: "2026-01-01T00:00:00Z" };
const tracker = { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-baldef" } };
const oldScope = { url: EXT.issueSpace, valueReference: { reference: "Group/legacy" } };
const task = (i: number) => ({
  resourceType: "Task", id: "jira-baldef-" + i, status: "draft", intent: "order",
  priority: "routine", description: "Original", businessStatus: { text: "Draft" }, code: { text: "Ballot" },
  identifier: [{ system: SYS_ISSUE_KEY, value: "BALDEF-" + i },
    { system: SYS_SOURCE, value: "https://jira.hl7.org/browse/BALDEF-" + i }],
  extension: [tracker, oldScope], meta,
});
function row(resource: any, current_version = 1) {
  return { key: resource.resourceType + "/" + resource.id, version: Number(resource.meta.versionId),
    current_version, scope: "public", deleted: false, body: JSON.stringify(resource) };
}
function fixture(): RecoveryCut {
  const original = task(1);
  const edits = ["Original", "Interim", "Edited"].map((description, index) =>
    row({ ...original, description, meta: { ...meta, versionId: String(index + 1) } }, 3));
  const inspection = { key: edits[0].key, original: edits[0].body, proposed: { ...original, extension: [tracker] }, edits };
  const parent = task(2);
  const target = { reference: "Task/" + parent.id };
  const children = [
    row({ resourceType: "QuestionnaireResponse", id: "form", status: "completed", subject: target, meta }),
    ...[1, 2].map(i => row({ resourceType: "Provenance", id: "proof-" + i, recorded: meta.lastUpdated,
      target: [{ reference: target.reference + "/_history/1" },
        ...(i === 2 ? [{ reference: "QuestionnaireResponse/form/_history/1" }] : [])],
      agent: [{ who: { display: "Source" } }], meta })),
  ];
  return { cut: "a".repeat(64), counts: { heads: 6, revisions: 8 }, report: {
    sourceHeads: 2, predecessors: 0, reservedIds: 0, dependentRevisions: 3, taskVersions: 3,
    blockedResources: 2, blockers: { "reconstructed.missing": 1, "placement.version": 1 },
  }, inspection, children: children.map(r => r.key),
    existing: [...children, row({ resourceType: "Group", id: "legacy", type: "practitioner", actual: true, meta }),
      row({ resourceType: "Basic", id: "tracker-baldef", code: { text: "Tracker" }, meta })],
    repairs: [[target.reference, { original: JSON.stringify(parent), proposed: { ...parent, extension: [tracker] } }]] };
}

test("only an extension-only placement on an unchanged route can replay a description edit", () => {
  expect(checkRecoveryCut(fixture()).description).toBe("Edited");
  for (const change of [{ owner: { reference: "Practitioner/someone" } }, { status: "cancelled" }, { extension: [tracker] },
    { meta: { ...meta, versionId: "2", security: [{ code: "R" }] } }]) {
    const sample = fixture().inspection!;
    const edited = sample.edits[1];
    edited.body = JSON.stringify({ ...JSON.parse(edited.body!), ...change });
    expect(() => replayDescription(sample)).toThrow("independent review");
  }
  const sample = fixture().inspection!;
  sample.proposed.description = "New";
  expect(() => replayDescription(sample)).toThrow("placement-only");
  const cut = fixture();
  cut.report.blockers["dependent.added"] = 1;
  expect(() => checkRecoveryCut(cut)).toThrow();
});

test.skipIf(!process.env.ENGINE_TEST_DB)("fenced owner reconstruction keeps existing v1 proofs and intervening descriptions", async () => {
  const cut = fixture();
  expect(await rehearseRecovery(cut)).toMatchObject({ heads: 7, versions: 11, retained: 3, interveningVersions: 2 });
  cut.existing[1].body = cut.existing[1].body!.replace("/_history/1", "/_history/2");
  await expect(rehearseRecovery(cut)).rejects.toThrow("Missing or unavailable reference");
}, 30000);

test.skipIf(!process.env.ENGINE_TEST_DB)("an unedited cut requires all and only the missing owners", async () => {
  const cut = fixture();
  delete cut.inspection;
  expect(() => checkRecoveryCut(cut)).toThrow("only the reviewed missing owners");
  delete cut.report.blockers["placement.version"];
  cut.report.blockedResources--;
  expect(await rehearseRecovery(cut)).toMatchObject({ heads: 6, versions: 7, restored: 1, retained: 3 });
  cut.report.blockers["reconstructed.missing"] = 0;
  expect(() => checkRecoveryCut(cut)).toThrow("only the reviewed missing owners");
}, 30000);

import { createHash } from "node:crypto";
import { verifyIndex } from "../src/engine/archive";
import { withRuntimeRoles } from "../src/engine/roles/fixture";
import { requireGeneration } from "../src/engine/generations";
import { serializeResource } from "../src/engine/wire";
import { rebasePlacement } from "./community-placement-rebase";
import { insertSource } from "./engine-community-recovery";
import { pack, unpack } from "./engine-community-delta";
import { placeInClone } from "./engine-community-trial";

test.skipIf(!process.env.ENGINE_TEST_DB)("populated placement preserves intervening edits, public proofs, scopes and outbox", async () => {
  const cut = fixture(), inspection = cut.inspection!;
  const rebase = rebasePlacement(inspection);
  const [[parent, repair]] = cut.repairs;
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const unit = { resourceType: "Organization", id: "new-unit", active: true, name: "New unit" };
  const id = "Organization/" + unit.id;
  const packed = pack({
    expected: new Map([
      [parent, { changed: true, version: 1, hash: hash(repair.original) }],
      [inspection.key, { changed: true, version: 3, hash: rebase.sha256 }],
    ]),
    earlier: new Map(inspection.edits.slice(0, 2).map(r => [r.key + "@" + r.version, hash(r.body!)])),
    repairs: new Map(cut.repairs), reconstructed: new Set([parent]), vacant: new Set([id]), owners: new Map(),
    counters: new Map(), reservations: new Map(), held: new Map(), dependents: new Map(), sample: undefined,
    dependencies: { watched: new Set([parent]), recoveredChildren: new Set(cut.children),
      revisions: new Map(cut.existing.slice(0,3).map(r => [r.key + "@1", { digest: hash(r.body!), head: true }])) },
  });
  const rows = [
    { key: parent, version: 2, scope: "public", body: serializeResource(repair.proposed) },
    { key: inspection.key, version: 4, scope: "public", body: serializeResource(rebase.resource) },
    { key: id, version: 1, scope: "restricted", body: JSON.stringify(unit) },
  ];
  const trial = { plan: unpack(JSON.parse(JSON.stringify(packed))), inspection, rows, creates: 1, updates: 2, verify() {} };
  const base = "http://localhost/fhir";
  await withRuntimeRoles(async db => {
    await db.begin(async tx => {
      await requireGeneration(tx, true);
      await insertSource(tx, [...cut.existing, ...inspection.edits]);
    });
    const read = () => db`select key,version,scope,body from revision order by key,version`;
    const initial = await read();
    const changed = unpack(packed);
    changed.earlier.set(inspection.key + "@2", "0".repeat(64));
    await expect(db.begin(tx => placeInClone(tx, { ...trial, plan: changed }, base))).rejects.toThrow("missing owners");
    await expect(db.begin(tx => placeInClone(tx, { ...trial, verify() { throw Error("packet changed"); } }, base)))
      .rejects.toThrow("packet changed");
    const missing = { ...unit, partOf: { reference: "Organization/not-here" } };
    await expect(db.begin(tx => placeInClone(tx, { ...trial,
      rows: [...rows.slice(0,2), { ...rows[2], body: JSON.stringify(missing) }] }, base)))
      .rejects.toThrow("Missing or unavailable reference");
    expect(await read()).toEqual(initial);
    expect(await db.begin(tx => placeInClone(tx, trial, base))).toEqual({
      written: 3, restored: 1, retained: 3, scopes: 2, rebased: true,
    });
    const after = await read();
    expect(after.length).toBe(initial.length + 4);
    for (const row of initial) expect(after).toContainEqual(row);
    expect(after.find((r:any) => r.key === id).scope).toBe("restricted");
    expect(after.find((r:any) => r.key === parent && r.version === 1).body).toBe(repair.original);
    const placed = JSON.parse(after.find((r:any) => r.version === 4).body);
    expect(placed.description).toBe("Edited");
    expect(placed.extension).toEqual([tracker]);
    expect(await db`select key from outbox`).toHaveLength(0);
    await verifyIndex(db);
    await expect(db.begin(tx => placeInClone(tx, trial, base))).rejects.toThrow();
    expect(await read()).toEqual(after);
  });
}, 30000);
