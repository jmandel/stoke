// Compile a fresh preview from the reviewed public export. There is no
// connection to a serving system and no input for a previous preview.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { queueFormat, queueTables, tables, type Manifest } from "../src/engine/archive/streams";
import { generation } from "../src/engine/metadata";
import { parseResource, serializeResource } from "../src/engine/wire";
import { SYS_ISSUE_KEY } from "../src/model";
import { communityFieldSet } from "../src/port/communityResources";
import { digest, records, sink } from "./community-resources";
import { placementComparison, preparePlacement } from "./engine-community-preflight";
import { requireMissingOwners } from "./engine-community-recovery-cut";

type Conditions = Awaited<ReturnType<typeof preparePlacement>>;
const progress = (stage: string, count?: number) => {
  if (import.meta.main) console.error(JSON.stringify({ at: new Date(), stage, count }));
};
type Origin = "head" | "history" | "placement";
type Entry = { key: string; version: number; body: string; recorded: string; scope: string; origin: Origin };
const heads = ["core.public", "fix", "actions", "hfix", "revisions.public", "analytics", "provenance", "provenance-extra"];
const history = "versions.public", fixes = "credential-fixes";
export const bundles = [fixes, ...heads, history];

export function privateParent(path: string) {
  const parent = realpathSync(dirname(path));
  const repo = realpathSync(join(import.meta.dir, ".."));
  const stat = statSync(parent);
  assert(!parent.startsWith(repo + sep) && parent !== repo &&
    stat.uid === process.getuid?.() && !(stat.mode & 0o077), "Use a private directory outside the checkout");
}

// U+2028 and U+2029 can occur in page bodies. Split only on LF.
async function* lines(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder("utf8", { fatal: true });
  let rest = "";
  for await (const bytes of stream) {
    const batch = (rest + decoder.decode(bytes, { stream: true })).split("\n");
    rest = batch.pop()!;
    yield* batch;
  }
  assert(!rest && !decoder.decode(), "Incomplete stream");
}

function recorded(at: string) {
  const match = /T\d\d:\d\d:\d\d(?:\.(\d{1,6}))?(?:Z|[+-]\d\d:\d\d)$/.exec(at);
  assert(match, "Invalid or over-precise source timestamp");
  return new Date(at).toISOString().slice(0, 19) + "." + (match[1] ?? "").padEnd(6, "0") + "Z";
}

function publicEntry(key: string, v: string, at: string, body: string, origin: Origin): Entry {
  const r = JSON.parse(body);
  const issue = r.resourceType === "Task" && r.identifier?.some((id: any) => id.system === SYS_ISSUE_KEY && id.value);
  assert(/^[A-Z][A-Za-z0-9]+\/[A-Za-z0-9.-]{1,64}$/.test(key) && key === r.resourceType + "/" + r.id &&
    /^[1-9]\d*$/.test(v) && r.meta.versionId === v && r.meta.lastUpdated === at &&
    !r.meta.security?.length && !r.securityLabel?.length && r.resourceType !== "Binary" &&
    (r.resourceType !== "PractitionerRole" || r.id.startsWith("sim-ballot-")) &&
    !["preliminary", "entered-in-error"].includes(r.status) && (r.status !== "draft" || issue),
    "Ineligible public revision");
  return { key, version: Number(v), scope: "public", recorded: recorded(at), body, origin };
}

// These are the authenticated streams from audit-public-history.py. Only
// consume the exact JSON body column. Legacy search terms never enter Stoke.
async function* source(dir: string, pin: string, plan: Conditions) {
  const file = join(dir, "bundles.sha256");
  const manifest = readFileSync(file);
  assert.equal(createHash("sha256").update(manifest).digest("hex"), pin);
  const sums = manifest.toString("utf8").trimEnd().split("\n");
  assert.equal(sums.length, bundles.length);
  const corrections = new Map<string, string>();
  const multi = new Map<string, number>();
  const comparison = placementComparison(plan);
  for (const name of bundles) {
    progress(name);
    const path = join(dir, name + ".zst");
    const verify = () => assert(sums.includes(digest(path) + "  " + name + ".zst"), "Changed public bundle");
    verify();
    const proc = Bun.spawn(["zstd", "-dc", "--", path], { stdout: "pipe", stderr: "ignore" });
    try {
      for await (const line of lines(proc.stdout)) {
        const fields = line.split("\x1f");
        assert.equal(fields.length, 5);
        const [key, v, at, raw] = fields, id = key + "@" + v;
        if (name === fixes) {
          assert(!corrections.has(id), "Duplicate correction");
          corrections.set(id, raw);
          continue;
        }
        const row = publicEntry(key, v, at, corrections.get(id) ?? raw, name === history ? "history" : "head");
        corrections.delete(id);
        if (row.origin === "head" && row.version > 1) multi.set(key, row.version);
        const current = multi.get(key) ?? 1;
        if (row.origin === "history") assert(current > row.version, "Missing or conflicting history owner");
        comparison.observe({ ...row, current_version: current, deleted: false });
        yield row;
      }
      assert.equal(await proc.exited, 0, "Incomplete public bundle");
    } finally {
      if (proc.exitCode === null) proc.kill();
    }
    verify();
  }
  assert.equal(corrections.size, 0, "Unmatched correction");
  const report = comparison.finish();
  if (import.meta.main) console.error(JSON.stringify(report));
  assert.deepEqual(plan.reconstructed, new Set(plan.repairs.keys()));
  if (plan.repairs.size) requireMissingOwners(report, plan.repairs.size);
  else assert.equal(report.blockedResources, 0, "Public preflight failed");
  for (const [key, { original }] of plan.repairs) {
    const expected = plan.expected.get(key);
    assert(expected?.changed && expected.version === 1 &&
      expected.hash === createHash("sha256").update(original).digest("hex"), "Unapproved recovery");
    yield publicEntry(key, "1", JSON.parse(original).meta.lastUpdated, original, "head");
  }
}

// External sorting keeps all full bodies off the JS heap except for the
// current batches. Read the output only after EOF on the unsorted input.
async function* sorted(dir: string, entries: AsyncIterable<Entry>) {
  const sort = Bun.spawn(["sort", "--parallel=1", "-S", "64M", "-T", dir, "-t", "\t", "-k1,1", "-k2,2n"],
    { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, LC_ALL: "C" } });
  let batch = "", sent = 0, received = 0;
  try {
    for await (const row of entries) {
      batch += row.key + "\t" + row.version + "\t" + JSON.stringify(row) + "\n";
      sent++;
      if (batch.length >= 512 * 1024) {
        sort.stdin.write(batch);
        await sort.stdin.flush();
        batch = "";
      }
    }
    if (batch) sort.stdin.write(batch);
    await sort.stdin.end();
    progress("archive", sent);
    for await (const line of lines(sort.stdout)) {
      const [key, v, json] = line.split("\t");
      const row: Entry = JSON.parse(json);
      assert(row.key === key && String(row.version) === v);
      received++;
      yield row;
    }
    assert((await sort.exited) === 0 && sent > 0 && received === sent, "Incomplete external sort");
  } finally {
    if (sort.exitCode === null) sort.kill();
  }
}

async function assemble(dir: string, sourceDir: string, sourcePin: string, stamp: string, plan: Conditions,
  changes: Iterable<Entry>) {
  const db = join(dir, "database");
  mkdirSync(db, { mode: 0o700 });
  const remaining = new Set([...plan.expected].filter(([, p]) => p.changed).map(([key]) => key));
  const fresh = new Set([...plan.vacant].filter(key => !plan.held.has(key)));
  const creates = fresh.size;
  let updates = remaining.size;
  const check = sink(join(dir, "references.ndjson"));
  for (const key of plan.dependencies.recoveredChildren) check.add({ key, scope: "public" });
  async function* entries() {
    for await (const row of source(sourceDir, sourcePin, plan)) {
      yield row;
      if (row.origin !== "head" || !row.key.startsWith("Basic/")) continue;
      const next = communityFieldSet(parseResource(row.body));
      if (!next) continue;
      const version = row.version + 1;
      const body = serializeResource({ ...next, meta: { ...next.meta, lastUpdated: stamp, versionId: String(version) } });
      check.add({ key: row.key, scope: row.scope });
      updates++;
      yield { ...row, version, body, recorded: recorded(stamp), origin: "placement" as const };
    }
    for (const row of changes) {
      const { key, version, scope } = row;
      assert(row.origin === "placement" && !key.startsWith("Binary/"));
      if (version === 1) assert(fresh.delete(key), "Unexpected create");
      else assert(scope === "public" && remaining.delete(key) && plan.expected.get(key)?.version === version - 1,
        "Unexpected predecessor");
      check.add({ key, scope });
      yield row;
    }
    assert(!remaining.size && !fresh.size, "Incomplete placement");
  }
  const resources = sink(join(db, "resource.ndjson")), revisions = sink(join(db, "revision.ndjson"));
  let prior: Entry | undefined, count = 0, versions = 0;
  function closeHead() {
    if (!prior) return;
    const { key, version, scope, origin } = prior;
    assert(origin !== "history", "History without a head");
    resources.add({ key, kind: key.split("/")[0], scope, current_version: version, deleted: false });
    count++;
  }
  for await (const row of sorted(dir, entries())) {
    const { key, version, body, recorded, origin } = row;
    if (key !== prior?.key) {
      assert(!prior || prior.key < key);
      closeHead();
      assert(origin !== "placement" || version === 1, "Unowned placement");
    } else {
      assert(prior.version < version && prior.scope === row.scope &&
        (origin === "placement" ? prior.origin === "head" && prior.version + 1 === version : prior.origin === "history"),
        "Duplicate or conflicting revision");
    }
    revisions.add({ key, version, body, recorded });
    versions++;
    if (!(versions % 250000)) progress("archived", versions);
    prior = row;
  }
  closeHead();
  const files = {} as Manifest["files"];
  for (const table of [...tables, ...queueTables]) {
    const path = join(db, table + ".ndjson");
    const [rows, writer] = table === "resource" ? [count, resources] as const :
      table === "revision" ? [versions, revisions] as const : [0, sink(path)] as const;
    const sha256 = writer.finish();
    files[table] = { rows, bytes: statSync(path).size, sha256 };
  }
  const manifest = join(db, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ format: queueFormat, generation, files }, null, 2) + "\n", { flag: "wx" });
  return { database: digest(manifest), references: check.finish(), heads: count, versions, creates, updates,
    restored: plan.repairs.size, held: plan.held.size };
}

export async function stagePreview(dir: string, stamp: string, args: string[], replay = preparePlacement) {
  privateParent(dir);
  assert(new Date(stamp).toISOString() === stamp, "Expected UTC build time");
  mkdirSync(dir, { mode: 0o700 });
  const delta = join(dir, "changes.ndjson"), changes = sink(delta);
  progress("replaying placement");
  const plan = await replay(args, undefined, row => {
    if (row.unchanged !== undefined) return;
    const { key, version, resource } = row;
    const lastUpdated = row.prior ? stamp : resource.meta?.lastUpdated ?? stamp;
    const body = serializeResource({ ...resource, meta: { ...resource.meta, lastUpdated, versionId: String(version) } });
    changes.add({ key, version, scope: row.scope ?? "public", body, recorded: recorded(lastUpdated), origin: "placement" });
  });
  const changePin = changes.finish();
  const [, , policy, asOf, report, , run, pin] = args;
  const bytes = readFileSync(join(run, "manifest.json"));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), pin);
  const { manifest: source, audit } = JSON.parse(bytes.toString()).recovery;
  assert.equal(digest(join(import.meta.dir, "engine-public-load.sql")), audit.loader, "Changed public audit");
  progress("placement", plan.expected.size);
  const result = await assemble(dir, join(run, "../../inputs/recovery/bundles"), source, stamp, plan, records(delta));
  assert.equal(result.heads, audit.heads + result.creates, "Unexpected number of heads");
  assert.equal(result.versions, audit.revisions + result.updates + result.creates, "Unexpected revision count");
  assert.equal(digest(delta), changePin);
  unlinkSync(delta);
  const receipt = join(dir, "preview.json");
  writeFileSync(receipt, JSON.stringify({ generation, stamp, asOf, policy, report, pin, source, loader: audit.loader, ...result }) + "\n", { flag: "wx" });
  return { ...result, digest: digest(receipt) };
}

if (import.meta.main) {
  process.umask(0o077);
  const [dir, stamp, ...args] = process.argv.slice(2);
  try {
    console.log(JSON.stringify(await stagePreview(dir, stamp, args)));
  } catch {
    console.error("Fresh preview staging failed. Discard incomplete output.");
    process.exitCode = 1;
  }
}
