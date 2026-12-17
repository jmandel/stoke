import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { continuity } from "../src/port/communityContinuity";
import type { Review } from "../src/port/reconciliation";

function privateDirectory(path: string) {
  const root = realpathSync(path);
  const repo = realpathSync(join(import.meta.dir, ".."));
  const stat = statSync(root);
  if (
    root === repo ||
    root.startsWith(repo + sep) ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw Error("Expected a private directory outside the repository");
  return root;
}
export function propose(root: string, people: string, packet: string, stem: string) {
  const out = privateDirectory(root),
    input = privateDirectory(packet);
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(stem)) throw Error("Expected fresh report stem");
  const read = (name: string) => {
    const path = join(input, name + ".json");
    if (realpathSync(path) !== path) throw Error("Unexpected packet file path");
    return JSON.parse(readFileSync(path, "utf8"));
  };
  const rows: Review[] = [...read("pending"), ...read("held"), ...read("resolved")];
  const statuses = new Map<string, number>();
  for (const r of rows) statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
  const counts = read("counts");
  if (
    !rows.length ||
    Object.keys(counts).length !== statuses.size ||
    [...statuses].some(([k, v]) => counts[k] !== v)
  )
    throw Error("Incomplete packet");
  const targets = JSON.parse(readFileSync(people, "utf8"));
  const report = continuity(targets, rows, read("bindings"), read("reserved"));
  writeFileSync(join(out, stem + ".json"), JSON.stringify(report, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  const exclusions: Record<string, number> = {};
  for (const row of report.held)
    for (const reason of row.reasons) exclusions[reason] = (exclusions[reason] ?? 0) + 1;
  return {
    proposals: report.highConfidence.length,
    jira: report.highConfidence.filter((r) => r.target.startsWith("jira-")).length,
    confluence: report.highConfidence.filter((r) => r.target.startsWith("cf-")).length,
    corroborated: report.highConfidence.filter((r) => r.corroborated).length,
    held: report.held.length,
    linked: report.linked,
    exclusions,
  };
}
if (import.meta.main) {
  process.umask(0o077);
  const [root, people, packet, stem, ...rest] = process.argv.slice(2);
  if (!root || !people || !packet || !stem || rest.length)
    throw Error("Expected private output root, targets, review packet and fresh report name");
  try {
    console.log(JSON.stringify(propose(root, people, packet, stem)));
  } catch {
    console.error("Continuity proposal failed. Check input versions, private paths and fresh output name.");
    process.exitCode = 1;
  }
}
