// bash scripts/engine-check.sh --focus scripts/community-intake-pg.test.ts
// Also set STOKE_INTAKE_PG_REPORT and STOKE_INTAKE_PG_SHA256 for a sealed
// private report from community-intake.ts. Only run on disposable PG16.
// Test-only workflow transactions. No report is treated as production authorization.
import type { SQL } from "bun";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { records } from "./community-resources";
import { intakeReceipts, intakeTransactions } from "../src/port/communityTransactions";
import { intakePlanner, reserveIssueNumbers } from "../src/port/communityIntake";
import { inventory, prepareUnits } from "../src/port/communityOrganizations";
import { sourceKey } from "../src/port/reconciliation";
import { jiraAccountSystem } from "../src/port/jiraAccounts";
import { IMPORTER, JIRA } from "../src/workflow/replay";
import { jiraTemplates } from "../src/workflow/jira-projects";
import {
  basicToTracker,
  trackerToBasic,
  fieldSetToBasic,
  workflowToBasic,
  SYS_ISSUE_KEY,
  SYS_SOURCE,
  taskToIssue,
} from "../src/model";
import { transaction } from "../src/engine/commit";
import { verifyIndex } from "../src/engine/archive";
import { withRuntimeRoles } from "../src/engine/roles/fixture";
import { Engine, seed } from "../src/engine/store";
import { checkCommunityIssue } from "../src/engine/validation/community";

const base = "http://localhost/fhir";
const reader = { actor: "anonymous", epoch: "public", scopes: ["public"] };
const ref = (r: any) => r.resourceType + "/" + r.id;
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
type Proposal = {
  subject: string;
  resources: any[];
  before?: { key: string; scope: string; version: number; sha256: string };
};
const versionOf = (row: Proposal, key: string) => row.before && row.subject === key ? "2" : "1";
const writer = { actor: "Practitioner/" + IMPORTER.id, scope: "public", base };
function bundle(row: Proposal) {
  return intakeTransactions([row])[0].bundle;
}
function submit(db: SQL, row: Proposal, key = row.subject) {
  return transaction(db, { ...writer, key }, bundle(row));
}

// Disposable, fenced fixture only. If-None-Match checks the current head.
// Before first import look across all versions for old IDs and issue aliases.
// This is deliberately separate from receipt replay on the populated fixture.
async function priorUse(db: SQL, rows: Proposal[]) {
  const keys = rows.flatMap((row) => row.resources.map(ref));
  const ids = rows.flatMap((row) =>
    row.resources[0].identifier.filter((id: any) => [SYS_ISSUE_KEY, SYS_SOURCE].includes(id.system))
  );
  const [result] = await db`select
    exists(select from revision where key in ${db(keys)}) as prior,
    exists(select from revision v
      cross join lateral jsonb_array_elements(v.body::jsonb->'identifier') stored
      join jsonb_to_recordset(${JSON.stringify(ids)}::text::jsonb) wanted(system text,value text)
      on stored->>'system'=wanted.system and stored->>'value'=wanted.value
      where v.key like 'Task/%') as alias`;
  return { ...result };
}

function synthetic(): Proposal {
  const source = inventory([], [{ key: "PC", name: "Patient Care" }]);
  const { issue } = prepareUnits(source, {
    version: source.version,
    reviewer: "fixture",
    reason: "isolated PG16",
    units: [
      {
        id: "pc",
        home: "PC",
        name: "Patient Care",
        kind: "workgroup",
        routes: [{ tracker: "FHIR", code: "pc" }],
      },
    ],
  });
  const key = "FHIR-1234",
    created = "2026-01-01T10:00:00.000Z",
    updated = "2026-01-02T10:00:00.000Z";
  const reporter = { username: "author", name: "Test Author" },
    author = { name: reporter.username, displayName: reporter.name, key: "account" };
  const doc = {
    key,
    project: "FHIR",
    url: JIRA + "/browse/" + key,
    status: "Submitted",
    priority: "Medium",
    summary: "Check the definition",
    description: "Clarify this term",
    issue_type: "Change Request",
    created_at: created,
    updated_at: updated,
    reporter,
    work_group: ["pc"],
    comments: [{ author: reporter, created_at: updated, body: "Comment" }],
  };
  const raw = {
    key,
    id: "87",
    fields: {
      project: { key: doc.project },
      summary: doc.summary,
      description: doc.description,
      issuetype: { name: doc.issue_type },
      status: { name: doc.status },
      created,
      updated,
      reporter: author,
      comment: { startAt: 0, total: 1, comments: [{ id: "93", author, created: updated, body: "Comment" }] },
    },
    changelog: { startAt: 0, total: 0, histories: [] },
  };
  const plan = intakePlanner(
    [
      {
        key: sourceKey(jiraAccountSystem, "account"),
        names: [reporter.name],
        handles: [reporter.username],
        target: "author",
        targetName: reporter.name,
      },
    ],
    [IMPORTER, { id: "author", name: reporter.name }],
    "2026-02-01T00:00:00.000Z"
  );
  const row = plan(issue(doc, raw.id), { doc, raw });
  if ("hold" in row) throw Error("Fixture unexpectedly held: " + row.hold);
  return row;
}

// External actor and unit stubs are inert. The packet's historical evidence
// belongs to the offline review. The transaction must supply all children.
async function dependencies(db: SQL, rows: Proposal[], originals?: any[], trackers = new Map<string, any>()) {
  const needed = new Set<string>(),
    forms = new Set<string>();
  function visit(value: any) {
    if (!value || typeof value !== "object") return;
    if (typeof value.reference === "string") needed.add(value.reference.replace(/\/_history\/1$/, ""));
    for (const part of Object.values(value)) visit(part);
  }
  const external: any[] = [];
  for (const row of rows) {
    const keys = new Set(row.resources.map(ref));
    expect(keys.size).toBe(row.resources.length);
    const [task, ...rest] = row.resources;
    expect(task.resourceType === "Task" && ref(task) === row.subject).toBe(true);
    checkCommunityIssue(task);
    for (const r of rest) {
      if (r.resourceType === "QuestionnaireResponse") {
        expect(r.subject.reference === row.subject).toBe(true);
        forms.add(r.questionnaire);
      } else if (r.resourceType === "Communication") {
        expect(r.partOf.length === 1 && r.partOf[0].reference === row.subject).toBe(true);
      } else {
        expect(
          r.resourceType === "Provenance" &&
            r.target.length > 0 &&
            r.target.every(
              (t: any) => keys.has(t.reference.split("/_history/")[0]) &&
                t.reference.endsWith("/_history/" + versionOf(row, t.reference.split("/_history/")[0]))
            )
        ).toBe(true);
      }
    }
    visit(row.resources);
  }
  for (const template of originals ?? jiraTemplates.FHIR.forms)
    if (forms.delete(template.url + "|" + template.version)) external.push(template);
  expect(forms.size).toBe(0);
  for (const key of needed) {
    const [resourceType, id] = key.split("/");
    if (resourceType === "Practitioner" || resourceType === "Organization")
      external.push({ resourceType, id, active: false });
    if (/^Basic\/tracker-(fhir|cda|up)$/.test(key)) {
      const { workflow, fieldSet } = jiraTemplates[id.slice(8).toUpperCase()];
      for (const resource of [workflowToBasic(workflow), fieldSetToBasic(fieldSet)])
        if (!external.some(e => ref(e) === ref(resource))) external.push(resource);
      external.push(
        trackers.get(key) ?? trackerToBasic({
          id,
          key: id.slice(8).toUpperCase(),
          name: "Tracker",
          counter: 0,
          workflow: workflow.id,
          fieldSet: fieldSet.id,
        })
      );
    }
  }
  await seed(
    db,
    external.map((resource) => ({ scope: "public", resource }))
  );
  return external.length;
}

type Reservation = NonNullable<ReturnType<typeof reserveIssueNumbers>>;

async function rehearse(rows: Proposal[], held: string[] = [], forms?: any[], reservations: Reservation[] = []) {
  expect(rows.length).toBeGreaterThan(0);
  const all = rows.flatMap((r) => r.resources);
  expect(new Set(all.map(ref)).size).toBe(all.length);
  await withRuntimeRoles(async (owner, read, workflow) => {
    const originalsByTracker = new Map<string, any>();
    const originals = new Map<string, any>();
    const pending = new Map(rows.filter(r => r.before).map(r => [r.subject, r.before!]));
    if (pending.size || reservations.length) {
      const file = process.env.STOKE_INTAKE_PG_HEADS;
      if (!file || !isAbsolute(file)) throw Error("Expected original private heads for update rehearsal");
      for (const row of records(file)) {
        const plan = reservations.find(r => r.key === row.key);
        if (plan) {
          const previous = JSON.parse(row.body), project = basicToTracker(previous).key;
          expect(row.version).toBe(1);
          expect(same(reserveIssueNumbers(row, project, plan.highest), plan)).toBe(true);
          originalsByTracker.set(row.key, previous);
        }
        const before = pending.get(row.key);
        if (!before) continue;
        expect(before.key === row.key && before.sha256 === digest(row.body) && before.scope === row.scope &&
          row.scope === "public" && before.version === row.version && row.version === 1).toBe(true);
        originals.set(row.key, JSON.parse(row.body));
      }
      expect(originals.size).toBe(pending.size);
    }
    expect(originalsByTracker.size).toBe(reservations.length);
    const known = await dependencies(owner, rows, forms, originalsByTracker);
    const api = new Engine(read, base);
    async function get(path: string, status = 200) {
      const response = await api.handle(new Request(base + "/" + path), reader);
      expect(response.status).toBe(status);
      return response.json();
    }
    async function search(path: string, expected: any[]) {
      const bundle = await get(path + "&_count=100&_total=accurate");
      const keys = (bundle.entry ?? []).map((e: any) => ref(e.resource));
      expect(bundle.total).toBe(expected.length);
      expect(same(keys.sort(), expected.map(ref).sort())).toBe(true);
    }
    async function counts(writes: number, receipts: number, updates = 0) {
      const [r] = await owner`select (select count(*)::int from resource) heads,
        (select count(*)::int from revision) versions,(select count(*)::int from outbox) events,
        (select count(*)::int from receipt) receipts`;
      expect({ ...r }).toEqual({ heads: known + originals.size + writes - updates, versions: known + originals.size + writes + reservations.length,
        events: writes + reservations.length, receipts: receipts + reservations.length });
    }
    expect(await priorUse(owner, rows)).toEqual({ prior: false, alias: false });
    await seed(owner, [...originals.values()].map(resource => ({ resource, scope: "public" })));
    for (const reservation of reservations) {
      const { key, resource, version, highest } = reservation;
      const previous = originalsByTracker.get(key);
      expect(same(await get(key), previous)).toBe(true);
      const bundle = { resourceType: "Bundle", type: "transaction", entry: [
        { request: { method: "PUT", url: key, ifMatch: 'W/"' + version + '"' }, resource }
      ] };
      const context = { ...writer, key: "reserve-" + key };
      // Runtime filing can advance exactly one number. A bulk reservation
      // belongs to offline migration. Exercise the denial before migration.
      if (highest > reservation.previous + 1) {
        await expect(transaction(workflow, context, bundle)).rejects.toMatchObject({ errno: "42501" });
        expect(same(await get(key), previous)).toBe(true);
      }
      const first = await transaction(owner, context, bundle);
      expect(same(first, await transaction(owner, context, bundle))).toBe(true);
      await expect(transaction(owner, writer, bundle)).rejects.toMatchObject({ status: 412 });
      const counter = basicToTracker(await get(key));
      expect(counter.counter).toBe(highest);
      expect(same(await get(key + "/_history/1"), previous)).toBe(true);
      for (const subject of [...held, ...rows.map(r => r.subject)]) {
        if (subject.startsWith("Task/jira-" + counter.key.toLowerCase() + "-"))
          expect(Number(subject.split("-").at(-1))).toBeLessThanOrEqual(counter.counter);
      }
    }
    const first = rows[0];
    expect(first.before).toBeUndefined();
    const broken = structuredClone(first);
    broken.resources.find((r) => r.resourceType === "Provenance").target[0].reference =
      "Task/absent/_history/1";
    await expect(submit(workflow, broken)).rejects.toMatchObject({ status: 422 });
    await counts(0, 0);
    const [created, retry] = await Promise.all([submit(workflow, first), submit(workflow, first)]);
    expect(same(created, retry)).toBe(true);
    const changed = structuredClone(first);
    changed.resources[0].description = "Different request";
    await expect(submit(workflow, changed)).rejects.toMatchObject({ status: 409 });
    await expect(submit(workflow, first, "different-key")).rejects.toMatchObject({ status: 412 });
    await counts(first.resources.length, 1);

    let pinnedSources = 0;
    const units = new Map<string, any[]>(),
      trackers = new Map<string, any[]>();
    const batches = intakeTransactions(rows);
    for (const { rows: group, bundle } of batches) {
      // Each stale side must fail without advancing its peer or inserting
      // either set of dependent records. Then retry the whole transaction.
      for (const row of group) if (row.before) {
        const stale = structuredClone(bundle);
        const entry = stale.entry.find(e => e.request.url === row.subject)!;
        if (!("ifMatch" in entry.request)) throw Error("Expected guarded Task update");
        entry.request.ifMatch = 'W/"3"';
        await expect(transaction(workflow, { ...writer, key: "stale-" + row.subject }, stale))
          .rejects.toMatchObject({ status: 412 });
        for (const peer of group) {
          if (peer.before) expect(same(await get(peer.subject), originals.get(peer.subject))).toBe(true);
          await get(ref(peer.resources[1]), 404);
        }
      }
      const context = { ...writer, key: group.map(r => r.subject).join("+") };
      const result = group[0] === first ? created : await transaction(workflow, context, bundle);
      expect(result.entry.length).toBe(bundle.entry.length);
      expect(
        result.entry.every((e: any, i: number) => "ifMatch" in bundle.entry[i].request
          ? e.response.status === "200 OK" && e.response.etag === 'W/"2"'
          : e.response.status === "201 Created" && e.response.etag === 'W/"1"')
      ).toBe(true);
      expect(same(await transaction(workflow, context, bundle), result)).toBe(true);
    }
    for (const row of rows) {
      const task = row.resources[0],
        issue = taskToIssue(task);
      const placement = checkCommunityIssue(task);
      const unit = placement.responsibleUnit ?? "";
      units.set(unit, [...(units.get(unit) ?? []), task]);
      trackers.set(placement.tracker, [...(trackers.get(placement.tracker) ?? []), task]);
      for (const expected of row.resources) {
        const key = ref(expected),
          { meta, ...actual } = await get(key);
        const version = versionOf(row, key);
        expect(meta.versionId).toBe(version);
        if (version === "2") expect(same(await get(key + "/_history/1"), originals.get(key))).toBe(true);
        // Native transaction resolution also pins source form references
        // on Provenance to the version created by this same transaction.
        const stored = structuredClone(expected);
        if (stored.resourceType === "Provenance")
          for (const entity of stored.entity ?? []) {
            const source = entity.what.reference;
            if (/^QuestionnaireResponse\/[a-zA-Z0-9.-]+$/.test(source)) {
              expect(row.resources.some((r) => ref(r) === source)).toBe(true);
              expect(stored.target.some((t: any) => t.reference === source + "/_history/1")).toBe(true);
              entity.what.reference = source + "/_history/1";
              pinnedSources++;
            }
          }
        expect(same(actual, stored)).toBe(true);
        expect(same(await get(key + "/_history/" + version), { meta, ...actual })).toBe(true);
      }
      const ofType = (name: string) => row.resources.filter((r) => r.resourceType === name);
      await search("Task?identifier=" + encodeURIComponent(SYS_ISSUE_KEY + "|" + issue.key), [task]);
      await search("QuestionnaireResponse?subject=" + row.subject, ofType("QuestionnaireResponse"));
      await search("Communication?part-of=" + row.subject, ofType("Communication"));
      const proofs = ofType("Provenance");
      for (const resource of row.resources.filter((r) => r.resourceType !== "Provenance")) {
        const version = ref(resource) + "/_history/" + versionOf(row, ref(resource));
        const expected = proofs.filter((p) => p.target.some((t: any) => t.reference === version));
        expect(expected.length).toBeGreaterThan(0);
        await search("Provenance?target=" + version, expected);
      }
    }
    for (const [unit, tasks] of units)
      await search(unit ? "Task?responsible-unit=" + unit : "Task?responsible-unit:missing=true", tasks);
    for (const [tracker, tasks] of trackers) await search("Task?tracker=" + tracker, tasks);
    for (const key of held) await get(key, 404);
    await counts(all.length, batches.length, originals.size);
    const index = await verifyIndex(owner);
    expect(index.heads).toBe(known + all.length);
    console.log(
      JSON.stringify({
        subjects: rows.length,
        transactions: batches.length,
        held: held.length,
        updates: originals.size,
        reservations: reservations.length,
        unassigned: units.get("")?.length ?? 0,
        written: all.length,
        dependencies: known,
        terms: index.terms,
        pinnedSources,
      })
    );
  }, 4);
}

const pg = test.skipIf(!process.env.ENGINE_TEST_DB);
pg(
  "offline intake writes the entire issue once and indexes exact dependent versions",
  async () => {
    await rehearse([synthetic()]);
  },
  20000
);

pg(
  "a held child ID remains reserved after deletion and must block the whole import",
  async () => {
    await withRuntimeRoles(async (owner, read, workflow) => {
      const row = synthetic();
      await dependencies(owner, [row]);
      const child = row.resources.find((r) => r.resourceType === "QuestionnaireResponse");
      await seed(owner, [
        {
          scope: "public",
          resource: { resourceType: child.resourceType, id: child.id, status: "completed" },
        },
      ]);
      await expect(submit(workflow, row)).rejects.toMatchObject({ status: 412 });
      expect(
        (await new Engine(read, base).handle(new Request(base + "/" + row.subject), reader)).status
      ).toBe(404);
      await transaction(owner, writer, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ request: { method: "DELETE", url: ref(child) } }],
      });
      expect(await priorUse(owner, [row])).toEqual({ prior: true, alias: false });
      const [{ n }] = await owner`select count(*)::int n from receipt`;
      expect(n).toBe(0);
    });
  },
  20000
);

pg(
  "the logical issue key can already belong to a differently named resource",
  async () => {
    await withRuntimeRoles(async (owner, _read, workflow) => {
      const row = synthetic();
      await dependencies(owner, [row]);
      const alias = {
        ...row.resources[0],
        id: "alternate",
        identifier: row.resources[0].identifier.filter((id: any) => id.system === SYS_ISSUE_KEY),
      };
      await seed(owner, [{ scope: "public", resource: alias }]);
      expect(await priorUse(owner, [row])).toEqual({ prior: false, alias: true });
      // A generic transaction does not enforce tracker key uniqueness. Run
      // validation only to demonstrate why the separate destination check matters.
      const preview = await transaction(workflow, { ...writer, preview: true }, bundle(row));
      expect(preview.resourceType).toBe("OperationOutcome");
      expect(await priorUse(owner, [row])).toEqual({ prior: false, alias: true });
    });
  },
  20000
);

const path = process.env.STOKE_INTAKE_PG_REPORT,
  pin = process.env.STOKE_INTAKE_PG_SHA256;
if (path || pin)
  pg(
    "sealed private intake packet through native PG16 transactions and reader",
    async () => {
      if (!path || !pin || !isAbsolute(path))
        throw Error("Provide an absolute sealed packet path and SHA-256");
      const file = realpathSync(path),
        stat = statSync(file);
      if (
        !stat.isFile() ||
        stat.mode & 0o077 ||
        stat.uid !== process.getuid?.() ||
        file.startsWith(realpathSync(import.meta.dir + "/..") + sep)
      )
        throw Error("Expected a private packet outside the checkout");
      const bytes = await Bun.file(file).bytes();
      expect(digest(Buffer.from(bytes)) === pin).toBe(true);
      const report = JSON.parse(new TextDecoder().decode(bytes));
      const rows = report.results.filter((r: any) => r.resources),
        holds = report.results.filter((r: any) => r.hold);
      expect(rows.length + holds.length).toBe(report.totals.outside);
      expect(rows.length).toBe(report.totals.proposed);
      const updates = (report.replacements ?? []).filter((r: Proposal) => r.resources);
      expect(updates.length).toBe(report.totals.replacements ?? 0);
      const proposals = [...rows, ...updates];
      // Older packets predate linked updates and used a transaction per row.
      const receipts = intakeReceipts(proposals);
      if (report.transactions !== undefined || report.totals.transactions !== undefined) {
        expect(same(receipts, report.transactions)).toBe(true);
        expect(receipts.length).toBe(report.totals.transactions);
      } else expect(receipts.length).toBe(proposals.length);
      await rehearse(
        proposals,
        holds.map((r: any) => r.subject),
        report.questionnaires,
        report.reservations
      );
    },
    120000
  );
