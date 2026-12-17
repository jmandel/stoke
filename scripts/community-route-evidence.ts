// Review support only. The private extractor supplies a pinned, independently
// inspected motion, acceptance and complete transfer cohort. Similar issues
// alone cannot establish authority. No output is an issueRoutes approval.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { reviewHash, type IssueRoute, type Review } from "../src/port/communityOrganizations";

type Pending = Pick<IssueRoute, "key" | "code" | "docSHA256"> & {
  specification: string[]; assignmentEvent?: string;
};
type Topic = { specification: string[]; relatedArtifacts: string[]; current: string[]; key: string };
type Transfer = { id: string; at: string; previous: string | null; next: string | null };
type Evidence = {
  inventorySHA256: string; reviewSHA256: string;
  governance: Record<string, { page: string; hash: string; version: number; witnesses: string[] }>;
  transferRule: {
    former: string; targetCode: string; targetUnit: string; targetUnitSHA256: string; afterDay: string;
    clauses: { label: string; specification: string; artifact?: string }[];
  };
  peers: (Topic & { transfer: Transfer })[];
  cases: (Topic & { lastAssignment: Transfer | null; docSHA256: string; reviewNote?: string })[];
};
const only = (values: string[], value: string) => values.length === 1 && values[0] === value;

export function routeCandidates(pending: Pending[], review: Review, evidence: Evidence) {
  const { transferRule: rule, governance, cases, peers } = evidence;
  assert(rule.former !== "director" && rule.former !== rule.targetCode &&
    /^\d{4}-\d{2}-\d{2}$/.test(rule.afterDay) && rule.clauses.length, "Invalid reviewed scope");
  const destination = review.units.find(u => u.id === rule.targetUnit);
  assert(destination?.home && destination.newHome?.organization !== "restricted" &&
    destination.routes.some(r => r.tracker === "FHIR" && r.code === rule.targetCode) &&
    reviewHash(destination) === rule.targetUnitSHA256, "Changed or ineligible destination");
  for (const name of ["joint", "approval", "continued"]) {
    const row = governance[name];
    assert(row?.page && row.version > 0 && /^[a-f0-9]{64}$/.test(row.hash) && row.witnesses.length,
      "Missing governance evidence");
  }
  const decided = new Set([...(review.issueRoutes ?? []), ...(review.historyOnly?.issues ?? [])].map(i => i.key));
  const byKey = new Map(cases.map(c => [c.key, c]));
  assert(byKey.size === cases.length && cases.length === pending.length &&
    new Set(pending.map(p => p.key)).size === pending.length, "Incomplete or duplicate review");
  const peerKeys = new Set<string>();
  for (const peer of peers) {
    assert(!byKey.has(peer.key) && !peerKeys.has(peer.key) && peer.transfer.previous === rule.former &&
      peer.transfer.id && peer.transfer.at.slice(0, 10) > rule.afterDay, "Invalid comparison cohort");
    peerKeys.add(peer.key);
  }
  return pending.map(pin => {
    const item = byKey.get(pin.key);
    assert(item && !decided.has(pin.key) && item.docSHA256 === pin.docSHA256 && only(item.current, pin.code) &&
      item.lastAssignment?.id === pin.assignmentEvent &&
      reviewHash(item.specification) === reviewHash(pin.specification), "Stale issue evidence");
    const hold = (reason: string) => ({ key: pin.key, hold: reason, note: item.reviewNote });
    if (pin.code !== rule.former) return hold(pin.code === "director" ?
      "Title assignment requires explicit unit designation" : "No applicable documented transfer");
    const clauses = rule.clauses.filter(c => only(item.specification, c.specification) &&
      (c.artifact === undefined || only(item.relatedArtifacts, c.artifact)));
    if (clauses.length !== 1) return hold("Missing or ambiguous structured project scope");
    const last = item.lastAssignment;
    if (last && (last.next !== pin.code || last.at.slice(0, 10) >= rule.afterDay))
      return hold("Ambiguous or later assignment requires review");
    const clause = clauses[0];
    const matches = peers.filter(p => only(p.specification, clause.specification) &&
      (clause.artifact === undefined || only(p.relatedArtifacts, clause.artifact)));
    if (!matches.length || matches.some(p => p.transfer.next !== rule.targetCode || !only(p.current, rule.targetCode)))
      return hold("No consistent independent transfer cohort");
    return { key: pin.key, proposedUnit: destination.id, clause: clause.label,
      peerCount: matches.length, example: { key: matches[0].key, event: matches[0].transfer.id } };
  });
}

if (import.meta.main) {
  const [inventory, review, evidence, pin, output, ...extra] = process.argv.slice(2);
  assert(output && !extra.length, "Expected INVENTORY REVIEW EVIDENCE EVIDENCE_SHA PRIVATE_OUTPUT");
  const parent = realpathSync(dirname(output)), root = realpathSync(join(import.meta.dir, ".."));
  const stat = statSync(parent);
  assert(parent !== root && !parent.startsWith(root + sep) && stat.uid === process.getuid?.() && !(stat.mode & 0o077),
    "Expected private storage outside the repository");
  function checked(path: string, expected: string) {
    const bytes = readFileSync(path);
    assert(createHash("sha256").update(bytes).digest("hex") === expected, "Input digest mismatch");
    return JSON.parse(bytes.toString("utf8"));
  }
  const source: Evidence = checked(evidence, pin);
  const decisions = routeCandidates(checked(inventory, source.inventorySHA256).pending,
    checked(review, source.reviewSHA256), source);
  const proposals = decisions.filter(d => "proposedUnit" in d);
  const abstentions = decisions.filter(d => "hold" in d);
  const report = { purpose: "Private adjudication only. No assignments or changes to status or permissions.",
    evidenceSHA256: pin, proposals, abstentions };
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  console.log({ proposals: proposals.length, abstentions: abstentions.length });
}
