// Compile the authenticated public placement once. This private intermediate
// file also contains later edits from the isolated upgrade rehearsal.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generation } from "../src/engine/metadata";
import { serializeResource } from "../src/engine/wire";
import { sink, digest } from "./community-resources";
import { rebasePlacement } from "./community-placement-rebase";
import { preparePlacement } from "./engine-community-preflight";
import { checkRecoveryCut } from "./engine-community-recovery";
import type { RecoveryCut } from "./engine-community-recovery-cut";

const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
export type Conditions = Awaited<ReturnType<typeof preparePlacement>>;

export function pack(plan: Conditions) {
  const { expected, earlier, repairs, reconstructed, vacant, owners, counters, dependencies,
    held, dependents, reservations } = plan;
  return {
    expected: [...expected], earlier: [...earlier], repairs: [...repairs], reconstructed: [...reconstructed],
    vacant: [...vacant], owners: [...owners], counters: [...counters], held: [...held],
    dependents: [...dependents.keys()], reservations: [...reservations],
    watched: [...dependencies.watched], revisions: [...dependencies.revisions],
    recoveredChildren: [...dependencies.recoveredChildren],
  };
}
export function unpack(p: ReturnType<typeof pack>): Conditions {
  return {
    expected: new Map(p.expected), earlier: new Map(p.earlier), repairs: new Map(p.repairs),
    reconstructed: new Set(p.reconstructed), vacant: new Set(p.vacant), owners: new Map(p.owners),
    counters: new Map(p.counters), held: new Map(p.held), reservations: new Map(p.reservations),
    dependents: new Map(p.dependents.map(key => [key, ""])), sample: undefined,
    dependencies: { watched: new Set(p.watched), revisions: new Map(p.revisions),
      recoveredChildren: new Set(p.recoveredChildren) },
  };
}

export async function compileDelta(dir: string, fixture: string, approval: string, args: string[]) {
  const bytes = readFileSync(fixture);
  assert.equal(sha(bytes), approval);
  const cut: RecoveryCut = JSON.parse(bytes.toString());
  checkRecoveryCut(cut);
  const inspection = cut.inspection;
  const rebase = inspection && rebasePlacement(inspection);
  mkdirSync(dir, { mode: 0o700 });
  const out = sink(join(dir, "delta.ndjson"));
  let creates = 0, updates = 0, rebased = 0;
  const plan = await preparePlacement(args, undefined, row => {
    if (row.unchanged !== undefined) return;
    let { key, version, resource } = row;
    if (inspection && rebase && key === rebase.key) {
      assert.equal(row.prior?.body, inspection.original);
      assert.deepEqual(resource, inspection.proposed);
      version = rebase.version + 1;
      resource = rebase.resource;
      rebased++;
    }
    if (row.prior) updates++;
    else creates++;
    out.add({ key, version, scope: row.scope ?? "public", body: serializeResource(resource) });
  });
  assert.equal(rebased, rebase ? 1 : 0);
  assert.deepEqual(plan.repairs, new Map(cut.repairs));
  assert.deepEqual(plan.dependencies.recoveredChildren, new Set(cut.children));
  if (inspection && rebase) {
    for (const row of inspection.edits)
      if (row.version >= rebase.originalVersion && row.version < rebase.version)
        plan.earlier.set(row.key + "@" + row.version, sha(row.body!));
    plan.expected.set(rebase.key, { changed: true, version: rebase.version, hash: rebase.sha256 });
  }
  const delta = out.finish();
  const manifest = join(dir, "manifest.json");
  const info = { generation, cut: cut.cut, approval, delta, creates, updates, rebased,
    repairs: plan.repairs.size, sources: args.filter(v => /^[a-f0-9]{64}$/.test(v)) };
  writeFileSync(manifest, JSON.stringify({ ...info, conditions: pack(plan), inspection }), { flag: "wx", mode: 0o600 });
  return { ...info, sha: digest(manifest) };
}

if (import.meta.main) {
  process.umask(0o077);
  const [dir, fixture, pin, ...args] = process.argv.slice(2);
  console.log(JSON.stringify(await compileDelta(dir, fixture, pin, args)));
}
