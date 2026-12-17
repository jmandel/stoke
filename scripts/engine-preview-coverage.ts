// Offline acceptance check. Recompute membership directly from the frozen
// Jira export, independently of the intake choices and placement mapping.
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { archiveLines } from "../src/engine/archive/lines";
import { queueFormat, records, type Manifest } from "../src/engine/archive/streams";
import { EXT, SYS_ISSUE_KEY, SYS_SOURCE } from "../src/model";
import { projects } from "../src/port/communityOrganizations";
import { jiraSelection } from "../src/port/jiraExport";
import { JIRA } from "../src/workflow/replay";
import { digest, records as historicalRows } from "./community-resources";

function pinned(file: string, pin: string) {
  const bytes = readFileSync(file);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), pin);
  return JSON.parse(bytes.toString());
}

function sourceKeys(path: string, pin: string) {
  const file = realpathSync(path);
  function sealed() {
    assert(!["-wal", "-shm", "-journal"].some(s => existsSync(file + s)));
    assert.equal(digest(file), pin);
  }
  sealed();
  const db = new Database(file, { readonly: true });
  const source = jiraSelection(undefined, "placement");
  try {
    db.transaction(() => {
      db.query("select key from restricted limit 1").get();
      assert(db.query("select 1 from raw where kind='search' limit 1").get());
      assert(!db.query("select key from issues group by key having count(*)>1 limit 1").get());
      source.include(db);
    })();
  } finally {
    db.close();
  }
  sealed();
  const expected = new Set<string>();
  for (const [key, issue] of source.byKey) {
    assert(/^[A-Z][A-Z0-9_]*-\d+$/.test(key) && key.split("-")[0] === issue.project);
    expected.add(key);
  }
  assert(expected.size);
  return { expected, excluded: source.excluded };
}

// Validate both stream digests. Decode only the nested bodies of current
// Tasks. Full resource validation belongs to the archive restore pass.
async function* publicTasks(dir: string, manifest: Manifest) {
  const current = new Map<string, number>();
  for await (const batch of records(dir, "resource", manifest.files.resource))
    for (const row of batch) if (row.kind === "Task" && !row.deleted && row.scope === "public") {
      assert(!current.has(row.key));
      current.set(row.key, row.current_version);
    }
  const hash = createHash("sha256");
  let rows = 0, bytes = 0;
  for await (const batch of archiveLines(join(dir, "revision.ndjson"), chunk => {
    hash.update(chunk);
    bytes += chunk.length;
  })) for (const line of batch) {
    rows++;
    const { key, version, body } = JSON.parse(line);
    const head = current.get(key);
    if (head === undefined) continue;
    // Stage revisions are in ascending version order. A repeated or later
    // revision after the declared head would make the evidence ambiguous.
    assert(head > 0 && Number.isSafeInteger(version) && version > 0 && version <= head);
    if (version !== head) continue;
    current.set(key, 0);
    const task = JSON.parse(body);
    assert(task.resourceType === "Task" && key === "Task/" + task.id &&
      task.meta?.versionId === String(version) && !task.meta.security?.length);
    yield task;
  }
  assert.deepEqual({ rows, bytes, sha256: hash.digest("hex") }, manifest.files.revision);
  assert([...current.values()].every(v => v === 0));
}

const values = (task: any, system: string): string[] =>
  (task.identifier ?? []).filter((i: any) => i.system === system).map((i: any) => i.value);
const browse = JIRA + "/browse/";

export async function previewCoverage(stage: string, stagePin: string, run: string) {
  const receipt = pinned(join(stage, "preview.json"), stagePin);
  const build = pinned(join(run, "manifest.json"), receipt.pin);
  const dir = join(stage, "database");
  const manifest: Manifest = pinned(join(dir, "manifest.json"), receipt.database);
  assert(manifest.format === queueFormat && manifest.generation === receipt.generation &&
    manifest.files.resource.rows === receipt.heads && manifest.files.revision.rows === receipt.versions);
  const source = build.inputs["community.db"];
  const { expected, excluded } = sourceKeys(join(run, "../../inputs/community.db"), source);
  const seen = new Map<string, number>();
  const urls = new Map<string, number>();
  const correct = new Set<string>();
  const extras = new Map<string, string>();
  let restricted = 0;
  const affected = new Set<string>();
  for await (const task of publicTasks(dir, manifest)) {
    const keys = values(task, SYS_ISSUE_KEY);
    const aliases = values(task, SYS_SOURCE).filter(url => url.startsWith(browse)).map(url => url.slice(browse.length));
    const blocked = [...keys, ...aliases].filter(k => excluded.has(k.toUpperCase()));
    if (blocked.length) {
      for (const key of blocked) affected.add(key.toUpperCase().split("-")[0]);
      restricted++;
      continue;
    }
    for (const key of keys) seen.set(key.toUpperCase(), (seen.get(key.toUpperCase()) ?? 0) + 1);
    for (const key of aliases) urls.set(key.toUpperCase(), (urls.get(key.toUpperCase()) ?? 0) + 1);
    if (!keys.length && !aliases.length) continue;
    const key = keys[0];
    assert(keys.length === 1 && /^[A-Z][A-Z0-9_]*-\d+$/.test(key));
    if (!expected.has(key)) {
      extras.set("Task/" + task.id, key);
      continue;
    }
    const trackers = task.extension?.filter((e: any) => e.url === EXT.issueTracker);
    if (task.id === "jira-" + key.toLowerCase() && aliases.length === 1 && aliases[0] === key &&
      trackers?.length === 1 && trackers[0].valueReference?.reference === "Basic/tracker-" + key.split("-")[0].toLowerCase())
      correct.add(key);
  }

  // A prior public head is evidence that an extra predates this import.
  // Never accept a new extra on the strength of a Jira-looking key alone.
  const legacy = new Set<string>();
  if (extras.size) {
    const file = join(run, "recovery/issue-heads.ndjson");
    assert.equal(digest(file), build.recovery.combined);
    for (const row of historicalRows(file)) {
      const key = extras.get(row.key);
      if (key && row.scope === "public" && values(JSON.parse(row.body), SYS_ISSUE_KEY).includes(key))
        legacy.add(key);
    }
    assert.equal(digest(file), build.recovery.combined);
  }
  const trackers = [...new Set([...projects, ...[...expected, ...extras.values()].map(k => k.split("-")[0])])].sort();
  const byTracker = trackers.map(tracker => {
    const belongs = (key: string) => key.startsWith(tracker + "-");
    const wanted = [...expected].filter(belongs).sort();
    const additional = [...extras.values()].filter(belongs);
    const missing = wanted.filter(k => !seen.has(k));
    const duplicates = wanted.filter(k => (seen.get(k) ?? 0) > 1 || (urls.get(k) ?? 0) > 1);
    const mismatched = wanted.filter(k => seen.get(k) === 1 && (urls.get(k) ?? 0) < 2 && !correct.has(k));
    const matched = wanted.filter(k => seen.get(k) === 1 && urls.get(k) === 1 && correct.has(k)).length;
    const legacyExtras = additional.filter(k => legacy.has(k) && seen.get(k) === 1).length;
    const unexpected = additional.length - legacyExtras;
    return { tracker, ok: matched === wanted.length && !unexpected && !affected.has(tracker), expected: wanted.length, matched,
      missing, duplicates, mismatched, legacyExtras, unexpected };
  });
  return { ok: restricted === 0 && byTracker.every(t => t.ok), stagePin, source, restricted,
    expected: expected.size, matched: byTracker.reduce((n, row) => n + row.matched, 0), byTracker };
}

if (import.meta.main) {
  try {
    const [stage, pin, run, identity, ...extra] = process.argv.slice(2);
    assert(identity && !extra.length, "Expected STAGE STAGE_SHA RUN IDENTITY_RUN");
    const { evidence, commentCoveragePasses } = await import("./preview-source-evidence");
    const report = await previewCoverage(stage, pin, run);
    const comments = await evidence(stage, pin, run, identity);
    report.ok = report.ok && commentCoveragePasses(comments);
    console.log(JSON.stringify({ ...report, comments }, null, 2));
    if (!report.ok) process.exitCode = 2;
  } catch {
    console.error("Unable to verify the sealed Jira source or staged preview archive.");
    process.exitCode = 1;
  }
}
