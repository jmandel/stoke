// Private, offline only. Consume the pinned outputs of a restored Community
// build and historical placement review. No writes to either input.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { reviewRevision, type PriorPlacement, type SourceRevision } from "../src/port/communityRefresh";
import type { Mapping } from "../src/port/communityResources";
import { jiraSelection } from "../src/port/jiraExport";
import { IMPORTER } from "../src/workflow/replay";
import { IssueIds } from "./community-organizations";
import type { replayPlacement } from "./community-placement";
import { digest, records } from "./community-resources";

// Observe only same-revision raw rows selected by the common restriction
// filter. Conflicting event histories cannot be resolved by input order.
export function readRevisions(db: Database, wanted: Mapping[]) {
  const keys = new Set(wanted.map(m => m.key));
  const ids = new IssueIds(keys);
  const source = jiraSelection(ids);
  db.transaction(() => {
    db.query("select key from restricted limit 1").get();
    source.include(db, new Set([...keys].map(k => k.split("-")[0])), keys);
  })();
  const result = new Map<string, SourceRevision>();
  for (const m of wanted) {
    const raw = ids.witness(m.key), doc = source.byKey.get(m.key);
    if (doc && raw && m.jiraId && ids.get(m.key) === m.jiraId)
      result.set(m.subject, { doc, raw });
  }
  return result;
}

function pinned(path: string, pin: string) {
  if (digest(path) !== pin) throw Error("Changed input");
}
function read(path: string, pin: string) {
  pinned(path, pin);
  const data = JSON.parse(readFileSync(path, "utf8"));
  pinned(path, pin);
  return data;
}
export function frozen(path: string, pin: string, wanted: Mapping[]) {
  const file = realpathSync(path);
  function verify() {
    if (["-wal", "-shm", "-journal"].some(s => existsSync(file + s))) throw Error("Unsealed input");
    pinned(file, pin);
  }
  verify();
  const db = new Database(file, { readonly: true });
  try {
    const result = readRevisions(db, wanted);
    verify();
    return result;
  } finally {
    db.close();
  }
}

export function runRefresh(
  run: string, buildPin: string, earlier: string, report: string, placementPin: string, output: string
) {
  const parent = realpathSync(dirname(output));
  const repo = realpathSync(join(import.meta.dir, ".."));
  const stat = statSync(parent);
  if (parent === repo || parent.startsWith(repo + sep) || stat.mode & 0o077 ||
      stat.uid !== process.getuid?.() || existsSync(output))
    throw Error("Expected a fresh result in private storage outside the repository");
  const manifest = read(join(run, "manifest.json"), buildPin);
  const placement = read(report, placementPin);
  const { totals, results } = reviewRefresh(run, manifest, earlier, placement);
  writeFileSync(output, JSON.stringify({
    purpose: "Private refresh review only. Original version and content digest remain mandatory preconditions.",
    buildPin, placementPin, totals, results,
  }) + "\n", { mode: 0o600, flag: "wx" });
  return totals;
}

export type FrozenBuild = {
  options: { recover: boolean; refresh: boolean };
  inputs: Record<string, string>;
  recovery: { combined: string; inputs: { source: string } };
};

export function reviewRefresh(
  run: string, manifest: FrozenBuild, earlier: string,
  placement: ReturnType<typeof replayPlacement>["placement"]
) {
  const inputs = join(run, "../../inputs");
  const summary = read(join(run, "issues/summary.json"), placement.conversionPin);
  const conflicts = join(run, "issues/conflicts.ndjson");
  const units = join(inputs, "units/issues.ndjson");
  const heads = join(run, "recovery/issue-heads.ndjson");
  const verify = () => {
    pinned(heads, manifest.recovery.combined);
    pinned(conflicts, summary.files["conflicts.ndjson"]);
    pinned(units, summary.packet["issues.ndjson"]);
  };
  verify();
  if (!manifest.options.recover || manifest.options.refresh ||
      summary.packet["issues.ndjson"] !== manifest.inputs["units/issues.ndjson"] ||
      manifest.recovery.inputs.source !== manifest.inputs["community.db"])
    throw Error("Expected a restored build with frozen sources");
  const people = read(join(inputs, "people.json"), manifest.inputs["people.json"]);
  if (!same(people.filter((p: any) => p.id === IMPORTER.id), [IMPORTER]))
    throw Error("Missing or ambiguous importer");
  const drift = new Set<string>();
  for (const c of records(conflicts)) if (c.reason === "issue-drift") drift.add(c.key);
  const mappings = new Map<string, Mapping>();
  for (const m of records(units)) if (drift.has(m.subject)) mappings.set(m.subject, m);
  const candidates = new Map<string, PriorPlacement>();
  for (const p of placement.candidates) candidates.set(p.current.subject, p);
  const covered = [...candidates.keys(), ...placement.held];
  if (drift.size !== (summary.conflicts["issue-drift"] ?? 0) ||
      placement.candidates.length !== candidates.size || covered.length !== drift.size ||
      !same(new Set(covered), drift) || mappings.size !== drift.size)
    throw Error("Incomplete source coverage");
  const wanted = [...mappings.values()];
  const old = frozen(earlier, placement.sourcePin, wanted);
  const current = frozen(join(inputs, "community.db"), manifest.inputs["community.db"], wanted);
  const results = [];
  const holds: Record<string, number> = {};
  let events = 0, comments = 0, proposed = 0;
  for (const h of records(heads)) {
    if (!drift.delete(h.key)) continue;
    const row = reviewRevision(h, mappings.get(h.key)!, old.get(h.key), current.get(h.key), candidates.get(h.key));
    if (row.hold) holds[row.hold] = (holds[row.hold] ?? 0) + 1;
    if (row.candidate) proposed++;
    events += row.evidence?.events.length ?? 0;
    comments += row.evidence?.comments.length ?? 0;
    results.push(row);
  }
  if (drift.size) throw Error("Missing Task");
  verify();
  const totals = { reviewed: results.length, proposed, holds, events, comments };
  return { totals, results };
}

if (import.meta.main) {
  process.umask(0o077);
  const [, , run, pin, earlier, report, placementPin, output, ...extra] = process.argv;
  if (!output || extra.length)
    throw Error("Expected restored build directory, manifest digest, earlier Jira DB, historical result, result digest and private output");
  try {
    console.log(JSON.stringify(runRefresh(run, pin, earlier, report, placementPin, output)));
  } catch {
    console.error("Refresh review failed. Check private sources, pinned files, history and result path.");
    process.exitCode = 1;
  }
}
