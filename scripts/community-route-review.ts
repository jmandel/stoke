// Private, read-only inventory. Never creates a routing decision or imports
// attachment bytes. Rebuild approvals separately against the frozen sources.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { Database } from "bun:sqlite";
import { checkedRevision, type SourceRevision } from "../src/port/communityRefresh";
import { reviewHash, type Review } from "../src/port/communityOrganizations";
import type { Mapping } from "../src/port/communityResources";
import { slug } from "../src/workflow/replay";
import { frozen } from "./community-refresh";
import { digest, records } from "./community-resources";

type Receipt = { key: string; scope: string; version: number; sha256: string };
type AttachmentHold = { subject: string; jiraId: string; source: string; hold: string };

export function routeFacts(row: Mapping, source: SourceRevision, original: Receipt | AttachmentHold) {
  const { doc, raw } = source;
  const { fields, history } = checkedRevision(source, row);
  assert.equal(row.updated, doc.updated_at);
  assert.deepEqual(doc.work_group, row.values);
  assert.deepEqual(fields.customfield_11400, row.values);
  const common = { key: row.key, jiraId: row.jiraId, updated: row.updated };
  if ("hold" in original) {
    assert(original.subject === row.subject && original.jiraId === row.jiraId &&
      original.hold === "attachment-review" && original.source === reviewHash(source), "Changed attachment evidence");
    const files = (fields.attachment ?? []).map(({ id, filename, created, mimeType, size }: any) =>
      ({ id, filename, created, mimeType, size }));
    const events = history.filter(h => h.items.some((i: any) => i.field === "Attachment")).map(h => h.id);
    return { ...common, hold: original.hold, source: original.source, events, files,
      needed: "Verify original bytes, identity and permitted audience before importing the issue." };
  }
  assert(original.key === row.subject && original.scope === "public" && row.values.length === 1 &&
    (row.status === "review" || row.status === "title"), "Unexpected placement evidence");
  assert.equal(doc.status, fields.status.name);
  assert.equal(doc.resolution ?? null, fields.resolution?.name ?? null);
  const last = (field: string) => history.findLast(h => h.items.some((i: any) => i.field?.toLowerCase() === field));
  const status = last("status"), assignment = last("work group");
  return { ...common, code: row.values[0], version: original.version, headSHA256: original.sha256,
    state: slug(doc.status), resolution: doc.resolution == null ? null : slug(doc.resolution),
    rawSHA256: reviewHash(raw), docSHA256: reviewHash(doc), statusEvent: status?.id,
    assignmentEvent: assignment?.id, specification: doc.specification };
}

function read(path: string, sha: string) {
  assert.equal(digest(path), sha, "Changed review input");
  const value = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(digest(path), sha, "Changed review input");
  return value;
}

export function routeReview(run: string, pin: string, intake: string, intakePin: string) {
  const build = read(join(run, "manifest.json"), pin);
  const packet = read(intake, intakePin);
  assert(build.options?.reconcile && packet.pin === pin, "Mismatched intake");
  const inputs = join(run, "../../inputs"), issues = join(run, "issues");
  const summary = read(join(issues, "summary.json"), build.reconciliation.conversionPin);
  const review: Review = read(join(inputs, "units/review.json"), summary.packet["review.json"]);
  const wanted = new Map<string, Receipt | AttachmentHold | undefined>();
  const select = (path: string, sha: string, visit: (r: any) => void) => {
    for (const r of records(path)) visit(r);
    assert.equal(digest(path), sha, "Changed review input");
  };
  select(join(issues, "conflicts.ndjson"), summary.files["conflicts.ndjson"], r => {
    if (["source-title", "source-review"].includes(r.reason)) wanted.set(r.key, undefined);
  });
  for (const held of packet.results) if (held.hold === "attachment-review") {
    assert(!wanted.has(held.subject));
    wanted.set(held.subject, held);
  }
  select(join(issues, "inputs.ndjson"), summary.files["inputs.ndjson"], r => {
    if (wanted.has(r.key)) {
      assert(!wanted.get(r.key), "Missing issue already has an owner or duplicate receipt");
      wanted.set(r.key, r);
    }
  });
  const rows: Mapping[] = [];
  select(join(inputs, "units/issues.ndjson"), summary.packet["issues.ndjson"], r => {
    if (wanted.has(r.subject)) rows.push(r);
  });
  assert(rows.length === wanted.size && new Set(rows.map(r => r.subject)).size === rows.length);
  const path = join(inputs, "community.db");
  const sources = frozen(path, build.inputs["community.db"], rows);
  const db = new Database(path, { readonly: true });
  const facts = [];
  try {
    const statement = db.query<{ data: string }, [string]>("select data from issues where key=?");
    for (const row of rows) {
      const source = sources.get(row.subject), receipt = wanted.get(row.subject);
      assert(source && receipt, "Missing or restricted review evidence");
      // Placement hashes the unmodified flat row, before Scheduling enrichment.
      const doc = "hold" in receipt ? source.doc : JSON.parse(statement.get(row.key)!.data);
      facts.push(routeFacts(row, { doc, raw: source.raw }, receipt));
    }
  } finally {
    db.close();
  }
  assert.equal(digest(path), build.inputs["community.db"]);
  return {
    pin, intakePin, purpose: "Private evidence only. No routes or publication decisions approved.",
    required: "For each approved issueRoutes entry add unit, unitSHA256, reviewer, reason and decisionReference. Retain existing approvals.",
    destinations: review.units.filter(u => u.home && u.newHome?.organization !== "restricted" &&
      u.routes.some(r => r.tracker === "FHIR")).map(u => ({ unit: u.id, name: u.name, unitSHA256: reviewHash(u) })),
    pending: facts.filter(f => !("hold" in f)), attachments: facts.filter(f => "hold" in f),
  };
}

if (import.meta.main) {
  const [run, pin, intake, intakePin, output, ...extra] = process.argv.slice(2);
  assert(output && !extra.length, "Expected RECONCILED RUN_SHA INTAKE INTAKE_SHA PRIVATE_OUTPUT");
  const dir = realpathSync(dirname(output)), repo = realpathSync(join(import.meta.dir, ".."));
  const stat = statSync(dir);
  assert(dir !== repo && !dir.startsWith(repo + sep) && stat.uid === process.getuid?.() && !(stat.mode & 0o077),
    "Expected private output outside the repository");
  const inventory = routeReview(run, pin, intake, intakePin);
  writeFileSync(output, JSON.stringify(inventory, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log({ pending: inventory.pending.length, attachmentHolds: inventory.attachments.length });
}
