// Only the private import side knows the raw source key. The server receives
// a reviewed mapping and the public FHIR evidence for one author credit.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export type SourceRepair = {
  pin: string; stamp: string; from: string; to: string; fromPin: string; toPin: string; evidence: string;
};
export type SourceRepairs = ReadonlyMap<string, SourceRepair>;
export type SourceDecision = SourceRepair & {
  decision: "apply" | "reverse"; version: number; reviewer: string; approvalCase: string;
};
const invalid = () => Error("Review the private source attribution packet");
const hash = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const person = (s: string) => typeof s === "string" && /^[A-Za-z0-9.-]{1,64}$/.test(s) &&
  !/^(?:u-|sim-|jira-unknown$|\.{1,2}$)/.test(s);
const citation = /^(Task|Provenance)\/[A-Za-z0-9.-]{1,64}\/_history\/[1-9]\d{0,8}$/;

export function sourcePin(key: string) {
  let parts;
  try { parts = JSON.parse(key); } catch { throw invalid(); }
  if (!Array.isArray(parts) || parts.length !== 2 || !["jira.hl7.org/account", "confluence.hl7.org"].includes(parts[0]) ||
      typeof parts[1] !== "string" || !parts[1].trim() || JSON.stringify(parts) !== key) throw invalid();
  return createHash("sha256").update(JSON.stringify(["stoke-source-v1", key])).digest("hex");
}

export function sourceRepairs(rows: readonly SourceRepair[]): SourceRepairs {
  if (!Array.isArray(rows)) throw invalid();
  const candidates = new Map<string, SourceRepair>(), proposals = new Set<string>();
  for (const row of rows) {
    if (!row || Object.keys(row).length !== 7) throw invalid();
    const { pin, stamp, from, to, fromPin, toPin, evidence } = row;
    const match = JSON.stringify([from, to, evidence]);
    if (![pin, stamp, fromPin, toPin].every(hash) || !person(from) || !person(to) || from === to ||
        typeof evidence !== "string" || !citation.test(evidence) || candidates.has(pin) || proposals.has(match))
      throw invalid();
    proposals.add(match);
    candidates.set(pin, { pin, stamp, from, to, fromPin, toPin, evidence });
  }
  return candidates;
}

// Validate the private artifact before joining it to a freshly resolved
// import. The importer must independently check the source and target pins.
export function sourceDecisionRows(data: unknown): SourceDecision[] {
  if (!Array.isArray(data)) throw invalid();
  const cases = new Set<string>();
  const rows = data.map(row => {
    if (!row || typeof row !== "object") throw invalid();
    const { decision, version, reviewer, approvalCase, ...candidate } = row;
    if (!Number.isSafeInteger(version) || version < 1 || decision !== (version % 2 ? "apply" : "reverse") ||
        typeof reviewer !== "string" || !/^Practitioner\/[A-Za-z0-9.-]{1,64}$/.test(reviewer) ||
        [candidate.from,candidate.to].includes(reviewer.slice(13)) ||
        typeof approvalCase !== "string" || !citation.test(approvalCase) || !approvalCase.startsWith("Task/") ||
        cases.has(approvalCase)) throw invalid();
    cases.add(approvalCase);
    return candidate;
  });
  sourceRepairs(rows);
  return data;
}

export function installedSourceRepairs() {
  const path = process.env.STOKE_SOURCE_REPAIRS;
  if (!path) return;
  try {
    const rows = sourceRepairs(JSON.parse(readFileSync(path, "utf8")));
    return rows.size ? rows : undefined;
  } catch { throw invalid(); }
}
