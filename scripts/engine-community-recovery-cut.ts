// Offline evidence for a disposable recovery rehearsal. Compare the entire
// workspace before extracting the affected public records. Never use this
// small projection to authorize a write to a different database.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { compareArchive } from "./engine-community-archive-preflight";
import { placementComparison, preparePlacement, type PlacementRevision } from "./engine-community-preflight";

type Prepared = Awaited<ReturnType<typeof preparePlacement>>;
type Report = ReturnType<ReturnType<typeof placementComparison>["finish"]>;

export function requireMissingOwners(report: Report, owners: number) {
  assert(owners > 0 && report.blockedResources === owners &&
    Object.keys(report.blockers).length === 1 && report.blockers["reconstructed.missing"] === owners,
    "Expected only the reviewed missing owners");
}

// Preserve all versions of each direct reference, including the public
// account that created the proof. Do not infer identity from display names.
function references(value: any, keys: Set<string>) {
  if (!value || typeof value !== "object") return;
  if (typeof value.reference === "string" && /^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]+(?:\/_history\/[1-9]\d*)?$/.test(value.reference))
    keys.add(value.reference.split("/_history/")[0]);
  for (const child of Object.values(value)) references(child, keys);
}

export async function recoveryCut(plan: Prepared, root: string, sha: string) {
  const check = placementComparison(plan);
  const children = plan.dependencies.recoveredChildren;
  const parents = plan.reconstructed;
  assert.deepEqual(new Set(plan.repairs.keys()), parents);
  assert(children.size === parents.size * 3 && children.size > 0);
  const source = new Map<string, PlacementRevision[]>();
  const edits: PlacementRevision[] = [];
  const counts = await compareArchive(root, sha, row => {
    check.observe(row);
    if (row.scope !== "public" || row.deleted) return;
    if (row.key === plan.sample?.key) edits.push(row);
    if (!children.has(row.key) && !/^(Practitioner|Group|Basic|Questionnaire|Organization|Device)\//.test(row.key)) return;
    if (!source.has(row.key)) source.set(row.key, []);
    source.get(row.key)!.push(row);
  }, heads => console.error(JSON.stringify({ heads })));
  const report = check.finish();
  console.error(JSON.stringify({ ...counts, ...report }));
  // Keep an independent placement conflict in the report. A projection of
  // the affected records is useful for investigating it even when blocked.
  const inspection = plan.sample && edits.length ? { ...plan.sample, edits } : undefined;
  const keys = new Set(children);
  for (const { original, proposed } of plan.repairs.values()) {
    references(JSON.parse(original), keys);
    references(proposed, keys);
  }
  for (const key of children) references(JSON.parse(source.get(key)![0].body!), keys);
  for (const key of parents) keys.delete(key);
  const existing = [...keys].flatMap(key => {
    const rows = source.get(key);
    assert(rows && rows.length === rows[0].current_version && rows.every(r => r.body),
      "Missing or unavailable direct recovery reference");
    return rows;
  });
  return { cut: sha, counts, report, inspection, existing, children: [...children], repairs: [...plan.repairs] };
}
export type RecoveryCut = Awaited<ReturnType<typeof recoveryCut>>;

if (import.meta.main) {
  process.umask(0o077);
  const [file, root, sha, ...args] = process.argv.slice(2);
  assert(file && root && /^[a-f0-9]{64}$/.test(sha));
  const inspect = args[0] === "--inspect" ? args.splice(0, 2)[1] : undefined;
  if (inspect) assert(/^Task\/[A-Za-z0-9.-]+$/.test(inspect));
  const plan = await preparePlacement(args, inspect);
  const evidence = await recoveryCut(plan, root, sha);
  const bytes = JSON.stringify(evidence);
  writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ sha: createHash("sha256").update(bytes).digest("hex"),
    owners: evidence.repairs.length, dependents: evidence.children.length, existingVersions: evidence.existing.length }));
  if (evidence.report.blockedResources) process.exitCode = 2;
}
