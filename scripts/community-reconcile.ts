// Join the two Jira cuts to a replay of the original placement packet.
// Only a computed, receipt-bound change may replace an issue-drift hold.
// Never load serialized candidates as instructions or into a site export.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replayPlacement } from "./community-placement";
import { reviewRefresh, type FrozenBuild } from "./community-refresh";
import { digest, records } from "./community-resources";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const previous = "recovery/earlier.db";
const evidence = "recovery/reconciliation.json";

function reconcile(run: string, build: FrozenBuild) {
  assert(build.options.recover && !build.options.refresh && build.inputs[previous],
    "Expected two frozen exports and a restored build");
  const inputs = join(run, "../../inputs");
  const heads = join(run, "recovery/issue-heads.ndjson");
  const issues = join(run, "issues");
  const earlier = join(inputs, previous);
  const conversionPin = digest(join(issues, "summary.json"));
  const { packet, placement } = replayPlacement(
    heads, issues, join(inputs, "units"), conversionPin, earlier, build.inputs[previous]
  );
  const { totals, results } = reviewRefresh(run, build, earlier, placement);
  const changes = new Map<string, NonNullable<typeof results[number]["candidate"]>>();
  for (const { key, candidate } of results) {
    if (!candidate) continue;
    assert(candidate.before?.key === key && !changes.has(key), "Missing or duplicate Task precondition");
    changes.set(key, candidate);
  }
  let held = 0;
  for (const c of records(join(issues, "conflicts.ndjson"))) {
    if (changes.has(c.key)) assert.equal(c.reason, "issue-drift");
    else if (c.key.startsWith("Task/")) held++;
  }
  const report = JSON.stringify({
    purpose: "Private offline rehearsal only. Original heads and assignment decisions remain unchanged.",
    conversionPin, earlier: placement.sourcePin, current: build.inputs["community.db"],
    combined: build.recovery.combined, placement: placement.totals, totals, results,
  }) + "\n";
  const receipt = {
    conversionPin, evidence: hash(report), placement: placement.totals, ...totals,
    tasks: (packet.proposed.Task ?? 0) + changes.size, held,
  };
  return { heads, issues, packet, changes, report, receipt };
}

export function buildReconciliation(run: string, build: FrozenBuild) {
  const { report, receipt } = reconcile(run, build);
  writeFileSync(join(run, evidence), report, { flag: "wx", mode: 0o600 });
  return receipt;
}

// Bind the approval to exact evidence. Reproduce every correction from
// frozen inputs before opening a database. Ignore untrusted serialized bodies.
export function replayReconciliation(run: string, pin: string) {
  const text = readFileSync(join(run, "manifest.json"), "utf8");
  assert.equal(hash(text), pin, "Unexpected Community manifest digest");
  const build = JSON.parse(text);
  assert(build.options?.reconcile && build.reconciliation, "Expected a reconciled Community build");
  const { heads, issues, packet, changes, receipt } = reconcile(run, build);
  assert.deepEqual(receipt, build.reconciliation, "Reconciliation differs from the pinned build");
  assert.equal(digest(join(run, evidence)), receipt.evidence, "Changed private reconciliation evidence");
  return { heads, issues, packet, changes, receipt, historyManifest: build.recovery.manifest as string | undefined };
}
