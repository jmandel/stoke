// Rehearse placement *at import* for drifted Tasks. The current conversion
// retains every hold. No fresh Jira fields or timestamps go into old Tasks.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { prepareUnits } from "../src/port/communityOrganizations";
import type { EarlierPlacements, Mapping } from "../src/port/communityResources";
import { jiraSelection } from "../src/port/jiraExport";
import { IssueIds } from "./community-organizations";
import { checkPacket } from "./community-packet-check";
import { digest, records } from "./community-resources";

// The earlier export need not contain the directory tables. Apply the
// *same* unit review to both revisions, using the numeric ID from each.
export function priorMappings(
  db: Database, keys: Set<string>, plan: ReturnType<typeof prepareUnits>
) {
  const result = new Map<string, Mapping>();
  if (!keys.size) return result;
  const ids = new IssueIds();
  const jira = jiraSelection(ids);
  db.transaction(() => {
    db.query("select key from restricted limit 1").get();
    jira.include(db, new Set([...keys].map(key => key.split("-")[0])), keys);
  })();
  for (const key of keys) {
    const d = jira.byKey.get(key);
    const id = ids.get(key);
    if (!d || !id) continue;
    const prior = plan.issue(d, id);
    result.set(prior.subject, prior);
  }
  return result;
}

export function atImport(
  heads: string, conversion: string, units: string, conversionPin: string,
  source: string, sourcePin: string, destination: string
) {
  const parent = realpathSync(dirname(destination));
  const repo = realpathSync(join(import.meta.dir, ".."));
  const stat = statSync(parent);
  if (parent === repo || parent.startsWith(repo + sep) ||
      stat.mode & 0o077 || stat.uid !== process.getuid?.() || existsSync(destination))
    throw Error("Expected fresh output in private storage outside the checkout");
  const { placement } = replayPlacement(heads, conversion, units, conversionPin, source, sourcePin);
  writeFileSync(destination, JSON.stringify(placement) + "\n", { mode: 0o600, flag: "wx" });
  return placement.totals;
}

export function replayPlacement(
  heads: string, conversion: string, units: string, conversionPin: string,
  source: string, sourcePin: string
) {
  // Only accept a sealed SQLite file. Its digest does not cover a WAL.
  const path = realpathSync(source);
  function checkSource() {
    if (["-wal", "-shm", "-journal"].some(s => existsSync(path + s)) || digest(path) !== sourcePin)
      throw Error("Expected the pinned frozen Jira export");
  }
  checkSource();
  const summaryPath = join(conversion, "summary.json");
  if (digest(summaryPath) !== conversionPin) throw Error("Unexpected conversion pin");
  const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
  const summary = read(summaryPath);
  const drift = new Set<string>();
  for (const c of records(join(conversion, "conflicts.ndjson")))
    if (c.reason === "issue-drift") drift.add(c.key);
  const selected = new Set<string>();
  for (const row of records(join(units, "issues.ndjson")))
    if (drift.has(row.subject)) selected.add(row.key);
  const plan = prepareUnits(read(join(units, "inventory.json")), read(join(units, "review.json")));
  const db = new Database(path, { readonly: true });
  let rows;
  try {
    rows = priorMappings(db, selected, plan);
  } finally {
    db.close();
  }
  checkSource();
  const candidates: {
    prior: Mapping;
    current: Mapping;
    historical: Parameters<EarlierPlacements["candidate"]>[0];
  }[] = [];
  // Publish nothing, even locally, until the original reviews, every head,
  // receipt, hold, omission and proposal have all replayed byte for byte.
  const packet = checkPacket(heads, conversion, units, conversionPin, {
    rows,
    candidate(historical, prior, current) {
      candidates.push({ prior, current, historical });
    },
  });
  if (drift.size !== (summary.conflicts["issue-drift"] ?? 0) || selected.size !== drift.size)
    throw Error("Incomplete drift coverage");
  const pending = new Set(drift);
  for (const { historical } of candidates)
    if (!pending.delete(historical.key)) throw Error("Unexpected historical candidate");
  const assigned = candidates.filter(c => c.prior.status === "assigned").length;
  const totals = { needsRefresh: drift.size, assigned, unassigned: candidates.length - assigned, held: pending.size };
  const placement = {
    purpose: "Historical placement only. All these Tasks require source refresh before current use.",
    conversionPin, sourcePin, totals, candidates, held: [...pending]
  };
  return { packet, placement };
}

if (import.meta.main) {
  process.umask(0o077);
  const [, , heads, conversion, units, pin, db, sourcePin, output, ...extra] = process.argv;
  if (!output || extra.length)
    throw Error("Expected heads, conversion directory, unit review directory, conversion summary digest, earlier Jira DB, earlier DB digest and private result path");
  try {
    console.log(JSON.stringify(atImport(heads, conversion, units, pin, db, sourcePin, output)));
  } catch {
    console.error("Historical placement replay failed. Check the frozen sources, receipts and private path.");
    process.exitCode = 1;
  }
}
