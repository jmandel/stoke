// Offline diagnostic on a populated, isolated clone. Supply STOKE_COMMUNITY_CLONE
// and the same --intake ... --reconciled ... arguments as the empty rehearsal.
// Exit 2 for blockers, 1 for an incomplete check. No writes or authorization.
// Repeat the checks under a writer fence before any migration. A matching
// snapshot does not prove independent edits to unrelated dependents are safe.
import { SQL, type TransactionSQL } from "bun";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { requireGeneration } from "../src/engine/generations";
import { basicToTracker, SYS_ISSUE_KEY, SYS_SOURCE } from "../src/model";
import { JIRA } from "../src/workflow/replay";
import { reconciledSnapshot } from "./engine-community-snapshot";
import { intakeDependents, touches, type Evidence } from "./community-intake-dependents";
import { digest, records } from "./community-resources";

type Plan = Awaited<ReturnType<typeof reconciledSnapshot>>["plan"];
type Visitor = (row: ReturnType<Plan["rows"]> extends Generator<infer Row> ? Row : never) => void;
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const alias = (system: string, value: string) => system + "|" + value.toUpperCase();

// Consume the verified placement once, before opening the repeatable-read
// transaction. Keep only preconditions, aliases, counters and bounded samples
// of the original heads already retained by the loader.
export async function placementExpectations(plan: Plan, reconstructed: Set<string>, evidence: Evidence, inspect?: string, visit?: Visitor) {
  const { history, updates } = plan;
  assert(history && updates && updates.high.size, "Expected the combined intake plan");
  const vacant = new Set(updates.held.keys());
  const repairs = new Map<string, { original: string; proposed: any }>();
  let sample: { key: string; original: string; proposed: any } | undefined;
  const owners = new Map<string, string>();
  function claim(key: string, system: string, value: string) {
    const token = alias(system, value);
    assert(!owners.has(token) || owners.get(token) === key, "Conflicting issue alias in approved plan");
    owners.set(token, key);
  }
  for (const [key, issue] of updates.held) {
    claim(key, SYS_ISSUE_KEY, issue);
    claim(key, SYS_SOURCE, JIRA + "/browse/" + issue);
  }
  for (const row of plan.rows()) {
    visit?.(row);
    if (inspect === row.key && row.prior)
      sample = { key: row.key, original: row.prior.body, proposed: row.resource };
    if (reconstructed.has(row.key) && row.prior) {
      assert(row.prior.version === 1 && row.prior.scope === "public" && row.version === 2);
      repairs.set(row.key, { original: row.prior.body, proposed: row.resource });
    }
    if (!row.prior && row.unchanged === undefined) vacant.add(row.key);
    if (!row.key.startsWith("Task/") || (!row.prior && !updates.creates.has(row.key))) continue;
    for (const id of row.resource.identifier ?? [])
      if ([SYS_ISSUE_KEY, SYS_SOURCE].includes(id.system) && typeof id.value === "string")
        claim(row.key, id.system, id.value);
  }
  for (const key of reconstructed) assert(plan.revisions.has(key), "Unexpected reconstructed parent");
  const earlier = new Map<string, string>();
  for (const key of plan.revisions.keys())
    for (const source of history.chains.get(key)?.earlier ?? [])
      earlier.set(key + "@" + source.version, hash(source.body));
  assert.equal(earlier.size, history.count);
  const counters = new Map<string, number>();
  for (const original of plan.counters.values()) {
    const { key, counter } = basicToTracker(JSON.parse(original.body));
    counters.set(key, counter);
  }
  const dependencies = await intakeDependents(evidence, new Set([...updates.changes.keys(),
    ...updates.creates.keys(), ...updates.held.keys(), ...updates.dependents.keys()]));
  return { expected: plan.revisions, earlier, reconstructed, repairs, sample, vacant, owners, counters, dependencies,
    held: updates.held, dependents: updates.dependents, reservations: updates.high };
}

// Count each conflict category once per logical resource. Never report a
// key, an actor, a scope string, a raw identifier or a resource body.
type Prepared = Awaited<ReturnType<typeof placementExpectations>>;
export type PlacementRevision = {
  key: string; scope: string; current_version: number; deleted: boolean; version: number; body: string | null;
};
export function placementComparison(plan: Prepared) {
  const { expected, vacant, owners, counters } = plan;
  const recovery = new Set([...plan.reconstructed, ...plan.dependencies.recoveredChildren]);
  const missing = new Set(expected.keys()), prior = new Map(plan.earlier);
  const conflicts = new Map<string, Set<string>>();
  const affected = new Set<string>();
  function block(reason: string, key: string) {
    if (!conflicts.has(reason)) conflicts.set(reason, new Set());
    conflicts.get(reason)!.add(key);
    affected.add(key);
  }
  function category(key: string) {
    if (plan.reconstructed.has(key)) return "reconstructed";
    if (plan.reservations.has(key)) return "intakeTracker";
    if (key.startsWith("Task/")) return expected.get(key)?.changed ? "placement" : "held";
    if (key.startsWith("Group/")) return "group";
    if (key.startsWith("Basic/tracker-")) return "tracker";
    return "support";
  }
  function number(key: string, value: string) {
    const match = /^(FHIR|CDA)-(\d+)$/i.exec(value);
    if (!match) return;
    const counter = counters.get(match[1].toUpperCase());
    if (counter !== undefined && Number(match[2]) > counter) block("numberBeyondSourceCounter", key);
  }
  // The FK from revision to resource preserves a head even for a tombstone.
  // Inspect all historical Task aliases, regardless of the owner's scope.
  // The cursor avoids per-resource round trips and a copy of the workspace.
  let taskVersions = 0;
  const outstanding = new Map(plan.dependencies.revisions);
  function observe(row: PlacementRevision) {
    const key = row.key, source = expected.get(key);
    const isTask = key.startsWith("Task/");
    const dependent = /^(Communication|QuestionnaireResponse|Provenance)\//.test(key);
    // A new link to a reconstructed owner or its proof changes the reach
    // of the proposed repair, even if it came from outside the issue tracker.
    if (recovery.size && !dependent && row.body && touches(JSON.parse(row.body), recovery))
      block("recoveryReference.added", key);
    if (!source && !vacant.has(key) && !isTask && !dependent) return;
    const digest = source && row.body !== null ? hash(row.body) : null;
    if (row.version === row.current_version) {
      if (vacant.has(key)) {
        const kind = plan.held.has(key) ? "heldId" : plan.dependents.has(key) ? "dependentId" : "createId";
        block(kind + (row.deleted ? ".tombstone" : ".occupied"), key);
      }
      if (source) {
        missing.delete(key);
        const kind = category(key);
        if (row.scope !== "public") block(kind + ".scope", key);
        if (row.deleted) block(kind + ".deleted", key);
        if (row.version !== source.version) block(kind + ".version", key);
      }
      if (key.startsWith("Task/jira-")) number(key, key.slice("Task/jira-".length));
    }
    if (source) {
      if (row.version === source.version && digest !== source.hash) block(category(key) + ".body", key);
      if (row.version < source.version) {
        const id = key + "@" + row.version;
        if (prior.get(id) !== digest) block(category(key) + ".history", key);
        prior.delete(id);
      }
    }
    const resource = (isTask || dependent) && row.body !== null ? JSON.parse(row.body) : null;
    if (dependent) {
      const id = key + "@" + row.version;
      const before = outstanding.get(id);
      if (before) {
        outstanding.delete(id);
        if (row.scope !== "public") block("dependent.scope", key);
        if (!row.body || hash(row.body) !== before.digest) block("dependent.body", key);
        if (before.head !== (row.version === row.current_version)) block("dependent.version", key);
        if (before.head && row.deleted) block("dependent.deleted", key);
      } else if (touches(resource, plan.dependencies.watched)) block("dependent.added", key);
      return;
    }
    if (!isTask) return;
    if (!source && touches(resource, plan.dependencies.watched)) block("taskReference.added", key);
    taskVersions++;
    for (const id of resource?.identifier ?? []) {
      if (![SYS_ISSUE_KEY, SYS_SOURCE].includes(id.system) || typeof id.value !== "string") continue;
      const owner = owners.get(alias(id.system, id.value));
      if (owner && owner !== key) block(id.system === SYS_ISSUE_KEY ? "issueAlias" : "sourceAlias", key);
      if (id.system === SYS_ISSUE_KEY) number(key, id.value);
      else if (id.value.toUpperCase().startsWith(JIRA.toUpperCase() + "/BROWSE/"))
        number(key, id.value.slice((JIRA + "/browse/").length));
    }
  }
  function finish() {
    for (const id of outstanding.keys()) block("dependent.missing", id.slice(0, id.indexOf("@")));
    for (const key of missing) block(category(key) + ".missing", key);
    for (const id of prior.keys()) {
      const key = id.slice(0, id.indexOf("@"));
      if (!missing.has(key)) block(category(key) + ".history", key);
    }
    return { sourceHeads: expected.size, predecessors: plan.earlier.size, reservedIds: vacant.size,
      dependentRevisions: plan.dependencies.revisions.size, taskVersions, blockedResources: affected.size,
      blockers: Object.fromEntries([...conflicts].sort(([a], [b]) => a.localeCompare(b)).map(([k,v]) => [k,v.size])) };
  }
  return { observe, finish };
}

export async function preflightPlacement(db: SQL, plan: Prepared) {
  return db.begin("isolation level repeatable read read only", tx => comparePlacement(tx, plan));
}

export async function comparePlacement(tx: TransactionSQL, plan: Prepared) {
  const comparison = placementComparison(plan);
  await tx`set local row_security=off`;
  await requireGeneration(tx);
  const [state] = await tx`select exists(select from resource) as populated from index_state`;
  assert(state?.populated, "Expected a populated native clone");
  await tx`declare placement_heads no scroll cursor for
    select r.key,r.scope,r.current_version,r.deleted,v.version,
      v.body
    from resource r join revision v using(key)
    where ${plan.reconstructed.size > 0} or r.kind in ('Task','Group','Organization','Basic','Practitioner','Questionnaire','Communication','QuestionnaireResponse','Provenance')
      or r.key in ${tx([...plan.vacant])}`;
  for (;;) {
    const rows = await tx`fetch forward 512 from placement_heads`;
    if (!rows.length) break;
    for (const row of rows) comparison.observe(row);
  }
  await tx`close placement_heads`;
  return comparison.finish();
}

export async function preparePlacement(args: string[], inspect?: string, visit?: Visitor) {
  const [mode, identities, policyPin, asOf, reportPin, flag, run, pin, ...extra] = args;
  if (mode !== "--intake" || flag !== "--reconciled" || !pin || extra.length)
    throw Error("Expected --intake IDENTITIES POLICY_SHA AS_OF REPORT_SHA --reconciled RUN MANIFEST_SHA");
  const { plan } = await reconciledSnapshot(run, pin, { identities, policyPin, asOf, reportPin, intake: true });
  const manifest = readFileSync(join(run, "manifest.json"));
  assert.equal(hash(manifest), pin);
  const build = JSON.parse(manifest.toString());
  const recovery = build.recovery;
  const file = join(run, "recovery/heads.ndjson");
  assert.equal(digest(file), recovery.heads);
  const parents = new Set<string>();
  for (const row of records(file)) {
    assert(!parents.has(row.key), "Duplicate recovery owner");
    parents.add(row.key);
  }
  assert.equal(parents.size, recovery.owners ?? 0);
  assert.equal(digest(file), recovery.heads);
  return placementExpectations(plan, parents, {
    directory: join(run, "../../inputs/recovery/bundles"), manifestSHA: recovery.manifest,
    ...(parents.size ? { recovery: { reviewSHA: build.inputs["recovery/review.json"], owners: parents } } : {}),
  }, inspect, visit);
}

if (import.meta.main) {
  process.umask(0o077);
  let stage = "clone configuration";
  try {
    const url = new URL(process.env.STOKE_COMMUNITY_CLONE!);
    assert(["postgres:", "postgresql:"].includes(url.protocol) && url.hostname === "127.0.0.1" &&
      url.pathname.length > 1 && !url.search && !url.hash);
    stage = "approved source replay";
    const prepared = await preparePlacement(process.argv.slice(2));
    stage = "destination comparison";
    const db = new SQL(url.href, { max: 1 });
    try {
      const report = await preflightPlacement(db, prepared);
      console.log(JSON.stringify(report));
      if (report.blockedResources) process.exitCode = 2;
    } finally {
      await db.close();
    }
  } catch {
    console.error("Offline Community preflight failed during " + stage);
    process.exitCode = 1;
  }
}
