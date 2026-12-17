// Reproduce the entire signed-off intake review. The optional create path
// reserves numbers even for held subjects. Never load serialized proposals
// as instructions or silently drop one side of a link.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { SYS_ISSUE_KEY, SYS_SOURCE } from "../src/model";
import { JIRA } from "../src/workflow/replay";
import { intakeReceipts } from "../src/port/communityTransactions";
import { reviewIntake } from "./community-intake";

export type UpdatePins = { identities: string; policyPin: string; asOf: string; reportPin: string; intake?: boolean };
const keyOf = (r: any) => r.resourceType + "/" + r.id;

export async function snapshotUpdates(run: string, pin: string, options: UpdatePins) {
  const { identities, policyPin, asOf, reportPin } = options;
  const report = await reviewIntake(run, pin, identities, policyPin, asOf, true, options.intake);
  assert.equal(createHash("sha256").update(JSON.stringify(report) + "\n").digest("hex"), reportPin,
    "Intake review differs from the approved report");
  const replacements = (report.replacements ?? []).flatMap(r => "resources" in r ? [r] : []);
  assert(replacements.length === report.totals.pending && replacements.length === report.totals.replacements,
    "Unresolved existing issue review");
  const creates = new Map<string, string>();
  const held = new Map<string, string>();
  const high = new Map<string, number>();
  const reservations = new Map((options.intake ? report.reservations : []).map(row => [row.key, row]));
  if (options.intake) {
    assert.equal(reservations.size, report.reservations.length);
    for (const row of report.results) {
      const match = /^Task\/jira-(fhir|cda)-([1-9]\d*)$/.exec(row.subject);
      assert(match, "Unsupported outside issue number");
      const tracker = "Basic/tracker-" + match[1], key = match[1].toUpperCase() + "-" + match[2];
      high.set(tracker, Math.max(high.get(tracker) ?? 0, Number(match[2])));
      if ("resources" in row) {
        const task = row.resources[0];
        for (const [system, value] of [[SYS_ISSUE_KEY, key], [SYS_SOURCE, JIRA + "/browse/" + key]])
          assert.deepEqual(task.identifier.filter((id: any) => id.system === system).map((id: any) => id.value), [value]);
        creates.set(row.subject, JSON.stringify(task));
      } else held.set(row.subject, key);
    }
    assert(creates.size === report.totals.proposed && creates.size + held.size === report.totals.outside);
    for (const key of reservations.keys()) assert(high.has(key), "Unrelated tracker reservation");
  }
  const rows = [...report.results.flatMap(r => options.intake && "resources" in r ? [r] : []), ...replacements];
  assert(rows.length, "No reviewed intake writes");
  const receipts = intakeReceipts(rows);
  const keys = new Set(rows.map(row => row.subject));
  assert.deepEqual(receipts, report.transactions.filter(t => t.subjects.some(key => keys.has(key))),
    "Updates must be independent of new issues");

  const changes = new Map<string, { before: typeof replacements[number]["before"]; body: string }>();
  const dependents = new Map<string, string>();
  const support = new Set<string>();
  function references(value: any) {
    if (!value || typeof value !== "object") return;
    if (typeof value.reference === "string" && /^(Practitioner\/|Basic\/(?:workflow|fields)-)/.test(value.reference))
      support.add(value.reference.replace(/\/_history\/\d+$/, ""));
    for (const child of Object.values(value)) references(child);
  }
  if (options.intake) for (const { resource } of reservations.values()) references(resource);
  for (const row of rows) {
    const { subject, resources } = row;
    const [task, ...children] = resources;
    assert(!task.meta);
    if ("before" in row) {
      const { before } = row;
      assert(before.key === subject && before.scope === "public" && before.version === 1);
      changes.set(subject, { before, body: JSON.stringify(task) });
    } else assert(creates.has(subject));
    references(resources);
    const targets = new Set([subject + "/_history/" + ("before" in row ? 2 : 1)]);
    for (const child of children) {
      assert(!child.meta && !child.securityLabel);
      if (child.resourceType === "Provenance") continue;
      if (child.resourceType === "QuestionnaireResponse") {
        assert.equal(child.subject.reference, subject);
        const form = report.questionnaires.find(q => q.url + "|" + q.version === child.questionnaire);
        assert(form && form.status === "active", "Missing reviewed form");
        support.add(keyOf(form));
      } else {
        assert(child.resourceType === "Communication" && child.partOf?.length === 1 &&
          child.partOf[0].reference === subject, "Unexpected intake dependent");
      }
      targets.add(keyOf(child) + "/_history/1");
    }
    const missing = new Set(targets);
    for (const child of children) {
      if (child.resourceType === "Provenance") {
        for (const { reference } of child.target) {
          assert(targets.has(reference), "Proof outside the reviewed issue revision");
          missing.delete(reference);
        }
        // Native FHIR transaction resolution pins the source form, too.
        for (const { what } of child.entity ?? []) if (what.reference) {
          const ref = what.reference + "/_history/1";
          assert(what.reference.startsWith("QuestionnaireResponse/") &&
            child.target.some((t: any) => t.reference === ref), "Unexpected proof source");
          what.reference = ref;
        }
      }
      dependents.set(keyOf(child), JSON.stringify(child));
    }
    assert(!missing.size, "Missing intake provenance");
  }
  return { changes, creates, held, high, reservations,
    dependents, support, transactions: receipts.length };
}
