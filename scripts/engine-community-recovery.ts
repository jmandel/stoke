// Run only on a fresh test database. A checked archive provides the small
// populated slice, including original forms and proofs and their direct refs.
// No production connection or apply mode.
import { rebasePlacement } from "./community-placement-rebase";
import type { SQL, TransactionSQL } from "bun";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { append, checkStoredReferences, insertTerms, projectRevision } from "../src/engine/commit";
import { verifyIndex } from "../src/engine/archive";
import { requireGeneration } from "../src/engine/generations";
import { withRuntimeRoles } from "../src/engine/roles/fixture";
import { Engine } from "../src/engine/store";
import { checkCommunityIssue } from "../src/engine/validation/community";
import { parseResource } from "../src/engine/wire";
import { SYS_ISSUE_KEY, SYS_SOURCE } from "../src/model";
import { requireMissingOwners, type RecoveryCut } from "./engine-community-recovery-cut";

const base = "http://localhost/fhir";
const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const ownerKey = (r: any) => r.resourceType + "/" + r.id;
type Inspection = NonNullable<RecoveryCut["inspection"]>;

// Prove that an unrelated writer's work survives an extension-only migration.
// Restrict this experiment to description edits. Do not silently rebase any
// policy, assignment, tracker, identifier or workflow change, even transiently.
export function replayDescription(inspection: Inspection) {
  return rebasePlacement(inspection).resource;
}

export function checkRecoveryCut(cut: RecoveryCut) {
  const { repairs, report, inspection } = cut;
  const parents = new Set(repairs.map(([key]) => key));
  assert(parents.size === repairs.length && new Set(cut.children).size === 3 * parents.size &&
    cut.children.length === 3 * parents.size);
  for (const [key, { original, proposed }] of repairs) {
    const previous = parseResource(original);
    assert(/^Task\/jira-baldef-\d+$/.test(key) && ownerKey(previous) === key &&
      previous.status === "draft" && previous.meta.versionId === "1" &&
      isDeepStrictEqual(proposed, { ...previous, extension: proposed.extension }), "Unexpected recovered definition");
    checkCommunityIssue(proposed);
  }
  if (!inspection) {
    requireMissingOwners(report, parents.size);
    return;
  }
  // A separate, explicitly inspected version conflict remains a blocker for
  // the full migration. Only allow this exact case in the disposable test.
  assert(!parents.has(inspection.key) && report.blockedResources === parents.size + 1);
  assert.deepEqual(report.blockers, { "reconstructed.missing": parents.size, "placement.version": 1 });
  return replayDescription(inspection);
}

export async function insertSource(tx: TransactionSQL, rows: RecoveryCut["existing"]) {
  for (const { key, version, current_version, deleted, scope, body } of rows) {
    assert(scope === "public" && !deleted && body);
    const resource = parseResource(body);
    assert.equal(ownerKey(resource), key);
    assert.equal(resource.meta.versionId, String(version));
    if (version === 1)
      await tx`insert into resource(key,kind,scope,current_version)
        values (${key},${resource.resourceType},${scope},${current_version})`;
    await tx`insert into revision(key,scope,version,body,recorded)
      values (${key},${scope},${version},${body},${resource.meta.lastUpdated})`;
    if (version === current_version)
      await insertTerms(tx, projectRevision(resource, version, scope).rows);
  }
}

async function verifySource(tx: TransactionSQL, rows: RecoveryCut["existing"]) {
  const current = await tx`select r.key, r.current_version, r.deleted, r.scope, v.version, v.body
    from resource r join revision v using(key) order by r.key, v.version`;
  assert.equal(current.length, rows.length, "New or missing revisions in the test copy");
  const expected = new Map(rows.map(r => [r.key + "@" + r.version, r]));
  for (const row of current)
    assert(isDeepStrictEqual({ ...row }, expected.get(row.key + "@" + row.version)), "Changed recovery input");
}

// The entire subset is checked under the same lock as the writes. References
// pinned to v1 must resolve both before and after placement creates v2.
async function repair(db: SQL, cut: RecoveryCut) {
  const updated = checkRecoveryCut(cut);
  const rows = [...cut.existing, ...(cut.inspection?.edits ?? [])];
  const owners = cut.repairs.map(([key]) => key);
  const references = [...owners, ...cut.children];
  await db.begin(async tx => {
    await tx`lock table write_gate, resource, revision in access exclusive mode nowait`;
    await requireGeneration(tx, true);
    await verifySource(tx, rows);
    await insertSource(tx, cut.repairs.map(([key, item]) => ({
      key, version: 1, current_version: 1, scope: "public", deleted: false, body: item.original,
    })));
    await checkStoredReferences(tx, references, "public", base);
    const stamp = new Date().toISOString();
    async function place(key: string, resource: any, previous: number) {
      const applied = await tx`update resource set current_version=${previous + 1} where key=${key}
        and current_version=${previous} and scope='public' and not deleted returning key`;
      assert.equal(applied.length, 1);
      await append(tx, { ...resource, meta: { ...resource.meta, lastUpdated: stamp } }, previous + 1, "public");
    }
    for (const [key, { proposed }] of cut.repairs) await place(key, proposed, 1);
    if (cut.inspection) await place(cut.inspection.key, updated, cut.inspection.edits.length);
    await checkStoredReferences(tx, references, "public", base);
  });
}

export async function rehearseRecovery(cut: RecoveryCut) {
  const updated = checkRecoveryCut(cut);
  const rows = [...cut.existing, ...(cut.inspection?.edits ?? [])];
  const count = new Set(rows.map(row => row.key)).size;
  const result = { restored: cut.repairs.length, retained: cut.children.length,
    interveningVersions: cut.inspection ? cut.inspection.edits.length - Number(parseResource(cut.inspection.original).meta.versionId) : 0,
    existing: count, heads: count + cut.repairs.length, versions: rows.length + 2 * cut.repairs.length + Number(!!updated) };
  await withRuntimeRoles(async (db, reader, writer) => {
    await db.begin(async tx => {
      await requireGeneration(tx, true);
      await insertSource(tx, rows);
    });
    const before = () => db`select key, version, body, scope, written_by::text as xid, recorded::text as stamp
      from revision order by key, version`;
    const baseline = await before();
    await writer.begin(async tx => {
      await tx`lock table write_gate in row exclusive mode`;
      await assert.rejects(repair(db, cut), { errno: "55P03" });
    });
    assert.deepEqual(await before(), baseline);
    await repair(db, cut);
    const applied = await before();
    assert.equal(applied.length, result.versions);
    const prior = new Set(baseline.map((r: {key: string; version: number}) => r.key + "@" + r.version));
    assert(isDeepStrictEqual(applied.filter((r: {key: string; version: number}) => prior.has(r.key + "@" + r.version)), [...baseline]),
      "Source history changed");
    await assert.rejects(repair(db, cut), /New or missing revisions/);
    assert(isDeepStrictEqual(await before(), applied));
    assert.equal((await verifyIndex(db)).heads, result.heads);
    const engine = new Engine(reader, base);
    async function read(path: string, visible = true) {
      const response = await engine.handle(new Request(base + "/" + path),
        { actor: "anonymous", epoch: "public", scopes: visible ? ["public"] : [] });
      assert.equal(response.status, visible ? 200 : 404);
      if (visible) return parseResource(await response.text());
    }
    for (const r of rows.filter(r => cut.children.includes(r.key) || r.key === cut.inspection?.key)) {
      const path = r.key + "/_history/" + r.version;
      assert(isDeepStrictEqual(await read(path), parseResource(r.body!)));
      await read(path, false);
    }
    async function verifyCurrent(key: string, proposed: any, version: number) {
      const current = await read(key);
      await read(key, false);
      const meta = { ...proposed.meta, lastUpdated: current.meta.lastUpdated, versionId: String(version) };
      assert(isDeepStrictEqual(current, { ...proposed, meta }), "Unexpected placement fields");
      checkCommunityIssue(current);
    }
    for (const [key, { original, proposed }] of cut.repairs) {
      assert(isDeepStrictEqual(await read(key + "/_history/1"), parseResource(original)));
      await read(key + "/_history/1", false);
      await verifyCurrent(key, proposed, 2);
      for (const system of [SYS_ISSUE_KEY, SYS_SOURCE]) {
        const id = proposed.identifier.find((id: any) => id.system === system);
        const query = "Task?identifier=" + encodeURIComponent(system + "|" + id.value);
        const matches = await read(query);
        assert.equal(matches.total, 1);
        assert.equal(ownerKey(matches.entry[0].resource), key);
      }
    }
    if (cut.inspection) await verifyCurrent(cut.inspection.key, updated, cut.inspection.edits.length + 1);
  });
  return result;
}

if (import.meta.main) {
  process.umask(0o077);
  const [file, pin] = process.argv.slice(2);
  const url = new URL(process.env.ENGINE_TEST_DB!);
  assert(url.hostname === "127.0.0.1" && url.pathname === "/postgres" && !url.search && !url.hash);
  const bytes = readFileSync(file);
  assert.equal(digest(bytes), pin, "Different recovery evidence");
  console.log(JSON.stringify(await rehearseRecovery(JSON.parse(bytes.toString()))));
}
