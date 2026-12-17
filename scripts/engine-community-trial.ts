// Run only in an isolated PostgreSQL rehearsal. The CLI always rolls back.
// The caller supplies the independently checked later archive and packet pins.
import { SQL, type TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkStoredReferences, persistProjections, projectRevision } from "../src/engine/commit";
import { requireGeneration } from "../src/engine/generations";
import { generation } from "../src/engine/metadata";
import { parseResource } from "../src/engine/wire";
import { digest, records } from "./community-resources";
import { checkRebaseFence, rebasePlacement } from "./community-placement-rebase";
import { unpack, type Conditions } from "./engine-community-delta";
import { comparePlacement } from "./engine-community-preflight";
import { insertSource } from "./engine-community-recovery";
import type { RecoveryCut } from "./engine-community-recovery-cut";
import { requireMissingOwners } from "./engine-community-recovery-cut";

type Delta = { key: string; version: number; scope: string; body: string };
type Trial = {
  plan: Conditions; inspection?: RecoveryCut["inspection"]; rows: Iterable<Delta>;
  creates: number; updates: number; verify: () => void;
};
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

export function openTrial(dir: string, pin: string, cut: string): Trial {
  const bytes = readFileSync(join(dir, "manifest.json"));
  assert.equal(sha(bytes), pin, "Changed placement manifest");
  const m = JSON.parse(bytes.toString());
  assert(m.generation === generation && m.cut === cut && /^[a-f0-9]{64}$/.test(cut), "Unmatched release");
  const path = join(dir, "delta.ndjson");
  const verify = () => assert.equal(digest(path), m.delta, "Changed placement revisions");
  verify();
  const plan = unpack(m.conditions);
  assert(m.repairs === plan.repairs.size && m.rebased === Number(!!m.inspection));
  return { plan, inspection: m.inspection, rows: records(path), creates: m.creates, updates: m.updates, verify };
}

export async function placeInClone(tx: TransactionSQL, trial: Trial, base: string,
  progress: (stage: string, count: number) => void = () => {}) {
  const { plan, inspection } = trial;
  await tx`lock table write_gate, resource, revision in access exclusive mode nowait`;
  await requireGeneration(tx, true);
  const report = await comparePlacement(tx, plan);
  if (plan.repairs.size) requireMissingOwners(report, plan.repairs.size);
  else assert.equal(report.blockedResources, 0, "Changed destination");
  assert.deepEqual(plan.reconstructed, new Set(plan.repairs.keys()));
  const rebase = inspection && rebasePlacement(inspection);
  if (rebase) {
    const [row] = await tx`select r.key,r.scope,r.current_version,r.deleted,v.version,v.body
      from resource r join revision v on r.key=v.key and r.current_version=v.version where r.key=${rebase.key}`;
    checkRebaseFence(row, rebase);
  }
  progress("compared", report.sourceHeads);
  const owners = [...plan.repairs].map(([key, { original }]) => {
    const source = plan.expected.get(key);
    assert(source?.changed && source.version === 1 && source.hash === sha(original));
    return { key, version: 1, current_version: 1, deleted: false, scope: "public", body: original };
  });
  await insertSource(tx, owners);
  const repaired = [...plan.reconstructed, ...plan.dependencies.recoveredChildren];
  if (repaired.length) await checkStoredReferences(tx, repaired, "public", base);
  const stamp = new Date().toISOString();
  const remaining = new Set([...plan.expected].filter(([,source]) => source.changed).map(([key]) => key));
  const fresh = new Set([...plan.vacant].filter(key => !plan.held.has(key)));
  assert.equal(remaining.size, trial.updates);
  assert.equal(fresh.size, trial.creates);
  const byScope = new Map<string,string[]>();
  const batch: (ReturnType<typeof projectRevision> & { kind: string })[] = [];
  let written = 0, bytes = 0;
  async function flush() {
    if (!batch.length) return;
    await persistProjections(tx, batch, { compareTerms: true });
    const current = await tx`select r.key,r.scope,r.current_version,v.body
      from resource r join revision v on v.key=r.key and v.version=r.current_version
      where r.key in ${tx(batch.map(b => b.revision.key))} and not r.deleted`;
    const heads = new Map(current.map((h: any) => [h.key, h]));
    for (const { revision: r } of batch) {
      const head: any = heads.get(r.key);
      assert(head && head.scope === r.scope && head.current_version === r.version && head.body === r.body,
        "Placement readback mismatch");
    }
    written += batch.length;
    if (written % 8192 < batch.length) progress("applied", written);
    batch.length = bytes = 0;
  }
  for (const { key, scope, version, body } of trial.rows) {
    if (version === 1) assert(fresh.delete(key), "Unexpected create");
    else {
      const prior = plan.expected.get(key);
      assert(scope === "public" && remaining.delete(key) && prior && prior.version + 1 === version,
        "Unexpected placement predecessor");
    }
    if (rebase?.key === key) assert(sha(body) === rebase.candidateSHA256 && version === rebase.version + 1);
    const resource = parseResource(body);
    if (version > 1) resource.meta = { ...resource.meta, lastUpdated: stamp };
    const projected = projectRevision(resource, version, scope);
    assert.equal(projected.revision.key, key);
    batch.push({ ...projected, kind: resource.resourceType });
    if (!byScope.has(scope)) byScope.set(scope, []);
    byScope.get(scope)!.push(key);
    bytes += Buffer.byteLength(body);
    if (batch.length >= 128 || bytes >= 2 * 1024 * 1024) await flush();
  }
  await flush();
  assert(!remaining.size && !fresh.size, "Incomplete placement delta");
  trial.verify();
  for (const [scope, keys] of byScope) await checkStoredReferences(tx, keys, scope, base);
  if (repaired.length) await checkStoredReferences(tx, repaired, "public", base);
  return { written, restored: owners.length, retained: plan.dependencies.recoveredChildren.size,
    scopes: byScope.size, rebased: !!rebase };
}

if (import.meta.main) {
  const [dbName, dir, pin, cut, base] = process.argv.slice(2);
  assert(/^stoke_rehearsal[0-9]+$/.test(dbName) && /^https?:\/\//.test(base));
  const db = new SQL("postgres://postgres@127.0.0.1:5432/" + dbName, { max: 1 });
  const rollback = new Error("End of trial");
  const log = (stage: string, progress: unknown) => console.log(JSON.stringify({ at: new Date(), stage, progress }));
  try {
    const trial = openTrial(dir, pin, cut);
    let result;
    await db.begin(async tx => {
      result = await placeInClone(tx, trial, base, log);
      throw rollback;
    }).catch(e => { if (e !== rollback) throw e; });
    assert(result);
    log("rolled-back", result);
  } finally { await db.close(); }
}
