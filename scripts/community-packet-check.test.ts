import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { buildReconciliation, replayReconciliation } from "./community-reconcile";
import { placementComparison, placementExpectations, preflightPlacement, preparePlacement } from "./engine-community-preflight";
import { withRuntimeRoles } from "../src/engine/roles/fixture";
import { snapshot, snapshotHistory, reconciledSnapshot, loadSnapshot, verifySnapshotHistory, verifyCorrections, verifyPlacement } from "./engine-community-snapshot";
import { IMPORTER, JIRA } from "../src/workflow/replay";
import { intakePlanner } from "../src/port/communityIntake";
import { jiraTemplates } from "../src/workflow/jira-projects";
import { jiraAccountSystem } from "../src/port/jiraAccounts";
import { sourceKey } from "../src/port/reconciliation";
import { verifyIndex } from "../src/engine/archive";
import { reviewIntake } from "./community-intake";
import { atImport } from "./community-placement";
import { renameSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importSourceExt } from "../src/connectathon/model";
import {
  CS_KIND,
  CS_STATE,
  CS_RESOLUTION,
  EXT,
  SYS_ISSUE_KEY,
  SYS_SOURCE,
  SYS_SPACE_KEY,
  SYS_TRACKER_KEY,
  fieldExtension,
  workflowToBasic,
  basicToTracker,
  fieldSetToBasic,
} from "../src/model";
import { inventory, prepareUnits } from "../src/port/communityOrganizations";
import { stageResources } from "../src/port/communityResources";
import { digest } from "./community-resources";
import { checkPacket } from "./community-packet-check";
import { useContentFixture } from "./fixtures/content";

useContentFixture();

function fixture(root: string, mode: "normal" | "drift" | "refresh" | "history" | "versions" = "normal",
  historical?: (issue: ReturnType<typeof prepareUnits>["issue"]) => any) {
  const refresh = mode === "refresh", drift = refresh || mode === "drift", history = mode === "history" || mode === "versions";
  const packet = join(root, "coverage"),
    reviewDir = join(root, "review"),
    heads = join(root, "heads.ndjson");
  for (const path of [packet, reviewDir]) mkdirSync(path);
  const name = "Patient Care",
    wiki = "https://confluence.hl7.org/display/PC",
    jira = "https://jira.hl7.org";
  const source = inventory([{ path: "/pc", name }], [{ key: "PC", name }]);
  const review = {
    version: source.version,
    reviewer: "Fixture",
    reason: "Offline test",
    sources: [{ space: "PC", page: "1", version: 1, hash: "0".repeat(64), isHome: true }],
    units: [
      {
        id: "unit-pc",
        name,
        kind: "workgroup",
        path: "/pc",
        home: "PC",
        routes: [{ tracker: "FHIR", code: "pc" }],
      },
    ],
  };
  const { issue, ...units } = prepareUnits(source, review);
  const imported = "2026-01-01",
    updated = "2025-01-01T00:00:00.000Z";
  const mappings = [1, 2, 3].map((n) =>
    issue(
      {
        key: "FHIR-" + n,
        project: "FHIR",
        work_group: [history && n === 1 ? "director" : "pc"],
        updated_at: updated,
      },
      String(n)
    )
  );
  if (drift) mappings[0].updated = "2025-02-01T00:00:00.000Z";
  const task = historical?.(issue) ?? {
    resourceType: "Task",
    id: "jira-fhir-1",
    status: "requested",
    intent: "order",
    description: "Original",
    lastModified: updated,
    code: { text: "Issue" },
    priority: "routine",
    businessStatus: { text: "Open" },
    ...(history ? {
      status: "completed",
      owner: { reference: "Practitioner/keeper" },
      businessStatus: { coding: [{ system: CS_STATE, code: "published" }] },
      statusReason: { coding: [{ system: CS_RESOLUTION, code: "persuasive" }] },
      executionPeriod: { end: updated },
    } : {}),
    identifier: [
      { system: SYS_ISSUE_KEY, value: "FHIR-1" },
      { system: SYS_SOURCE, value: jira + "/browse/FHIR-1" },
    ],
    extension: [
      mappings[0].tracker,
      ...(refresh ? [fieldExtension({ key: "grouping", type: "choice" }, "old-group")] : []),
      { url: EXT.issueSpace, valueReference: { reference: history ? "Group/jira-other" : "Group/cf-pc" } },
      importSourceExt({
        url: jira + "/browse/FHIR-1",
        imported,
        lastEdited: updated,
        title: "FHIR-1",
        note: "mirror-jira v4",
      }),
      fieldExtension({ key: "workgroup", type: "choice" }, history ? "HL7 Director" : name),
      { url: EXT.modifiedBy, valueReference: { reference: "Practitioner/keeper" } },
    ],
  };
  const input = [
    {
      resourceType: "Basic",
      id: "tracker-fhir",
      code: { coding: [{ system: CS_KIND, code: "tracker" }] },
      identifier: [{ system: SYS_TRACKER_KEY, value: "FHIR" }],
      extension: [{ url: EXT.trackerSource, valueUrl: jira + "/projects/FHIR" },
        ...(historical ? [
          { url: EXT.trackerCounter, valueInteger: 1 },
          { url: EXT.trackerWorkflow, valueReference: { reference: "Basic/" + jiraTemplates.FHIR.workflow.id } },
          { url: EXT.trackerFieldSet, valueReference: { reference: "Basic/" + jiraTemplates.FHIR.fieldSet.id } },
        ] : [])],
    },
    {
      resourceType: "Group",
      id: "cf-pc",
      type: "practitioner",
      actual: true,
      name,
      identifier: [{ system: SYS_SPACE_KEY, value: "PC" }],
      extension: [
        { url: EXT.projectSource, valueUrl: wiki },
        importSourceExt({ url: wiki, imported, title: name, note: "Confluence space" }),
      ],
    },
    task,
    { ...task, id: "other", identifier: undefined },
  ].map((r) => ({
    key: r.resourceType + "/" + r.id,
    version: 1,
    scope: "public",
    body: JSON.stringify({ ...r, meta: { versionId: "1", lastUpdated: "2025-01-02T00:00:00.000Z" } }),
  }));
  if (mode === "versions") {
    for (const head of input.filter(h => h.key.startsWith("Task/"))) {
      const t = JSON.parse(head.body);
      head.version = t.id === "other" ? 3 : 2;
      t.meta.versionId = String(head.version);
      t.status = "cancelled";
      t.businessStatus.coding[0].code = "duplicate";
      delete t.statusReason;
      head.body = JSON.stringify(t);
    }
  }
  if (history) {
    const headSHA256 = createHash("sha256").update(input.find(h => h.key === mappings[0].subject)!.body).digest("hex");
    Object.assign(review, { historyOnly: {
      reviewer: "Fixture", reason: "Title only",
      issues: [{ key: "FHIR-1", jiraId: "1", updated, code: "director", headSHA256,
        ...(mode === "versions" && { finalStatus: { state: "duplicate", resolution: null, version: 2,
          reviewer: "Fixture", reason: "Final duplicate", rawSHA256: "1".repeat(64), docSHA256: "2".repeat(64) } }) }],
    } });
  }
  if (history || historical) {
    input.push({
      key: "Group/jira-other", version: 1, scope: "public",
      body: JSON.stringify({
        resourceType: "Group", id: "jira-other", type: "practitioner", actual: true,
        meta: { versionId: "1", lastUpdated: updated },
        identifier: [{ system: SYS_SPACE_KEY, value: "JIRA" }],
        extension: [{ url: EXT.projectSource, valueUrl: jira }],
      }),
    });
  }
  // The full export has Tasks before their tracker.
  if (refresh) input.push(input.shift()!);
  const lines = (items: unknown[]) => items.map((item) => JSON.stringify(item) + "\n").join("");
  writeFileSync(heads, lines(input));
  const proposals: any[] = [],
    conflicts: any[] = [],
    outside: any[] = [];
  const receipts = [
    ...stageResources(source, review, () => input, mappings, {
      propose: (r) => proposals.push(r),
      hold: (r) => conflicts.push(r),
      outsideSnapshot: (subject) => outside.push({ subject }),
    }),
  ];
  const write = (dir: string, files: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(files).map(([name, data]) => {
        const path = join(dir, name);
        writeFileSync(path, Array.isArray(data) ? lines(data) : JSON.stringify(data) + "\n");
        return [name, digest(path)];
      })
    );
  const reviewed = write(reviewDir, {
    "review.json": review,
    "inventory.json": source,
    "issues.ndjson": mappings,
    "units.json": units,
    "summary.json": {
      reviewedOrganizations: 1,
      reviewedHomes: 1,
      pendingPaths: 0,
      directoryUnits: 1,
      spaces: 1,
      codes: source.codes.length,
      issues: 3,
      statuses: history ? { assigned: 2, title: 1 } : { assigned: 3 },
      perProject: { FHIR: 3 },
    },
  });
  const summary = {
    heads: input.length,
    proposed: { Organization: 1, Group: 1, ...(drift ? {} : { Task: 1 }) } as Record<string, number>,
    outsideSnapshot: 2,
    conflicts: { "unmapped-without-jira-identifier": 1, ...(drift ? { "issue-drift": 1 } : {}) },
    packet: reviewed,
  };
  const repack = () => {
    const files = write(packet, {
      "inputs.ndjson": receipts,
      "proposals.ndjson": proposals,
      "conflicts.ndjson": conflicts,
      "outside-snapshot.ndjson": outside,
    });
    return write(packet, { "summary.json": { ...summary, files } })["summary.json"];
  };
  const pin = repack();
  const check = (expected = pin) => checkPacket(heads, packet, reviewDir, expected);
  return { packet, pin, check, repack, proposals, conflicts, outside, receipts, summary, reviewDir, heads };
}

const mutations: [string, (f: ReturnType<typeof fixture>) => void][] = [
  [
    "inactive Organization",
    (f) => (f.proposals[0].body = f.proposals[0].body.replace('"active":true', '"active":false')),
  ],
  ["unrelated Task edit", (f) => (f.proposals[2].body = f.proposals[2].body.replace("Original", "Changed"))],
  ["omitted removal", (f) => f.proposals[2].removed.pop()],
  ["changed source ID", (f) => (f.proposals[2].jiraId = "9")],
  ["changed before receipt", (f) => (f.proposals[2].before = { ...f.proposals[2].before, version: 2 })],
  ["reordered proposals", (f) => f.proposals.reverse()],
  ["missing receipt", (f) => f.receipts.pop()],
  ["substituted hold", (f) => (f.conflicts[0].key = "Task/other2")],
  ["reordered omissions", (f) => f.outside.reverse()],
  ["wrong omission count", (f) => f.summary.outsideSnapshot++],
  ["wrong hold counts", (f) => f.summary.conflicts["unmapped-without-jira-identifier"]++],
  ["wrong proposal counts", (f) => f.summary.proposed.Task++],
  ["supplemental scenario", (f) => Object.assign(f.summary, { supplementalHomes: { count: 1 } })],
];

function withFixture(run: (f: ReturnType<typeof fixture>) => void) {
  const root = mkdtempSync(join(tmpdir(), "community-packet-"));
  try {
    run(fixture(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("replays a complete original packet with a hold and two absent source issues", () =>
  withFixture((f) => {
    const actual = f.check();
    expect(actual.heads).toBe(f.summary.heads);
    expect(actual.proposed).toEqual(f.summary.proposed);
    expect(actual.files["proposals.ndjson"]).toBe(digest(join(f.packet, "proposals.ndjson")));
    expect(() => f.check(digest(join(f.reviewDir, "summary.json")))).toThrow("summary digest");
    const issues = join(f.reviewDir, "issues.ndjson");
    writeFileSync(issues, readFileSync(issues, "utf8").replace('"jiraId":"1"', '"jiraId":"4"'));
    expect(() => f.check()).toThrow("Changed review");
  }));
test("even an unrelated edit to a held head invalidates the source preconditions", () =>
  withFixture((f) => {
    const rows = readFileSync(f.heads, "utf8").trimEnd().split("\n");
    const last = rows.length - 1;
    rows[last] = rows[last].replace("Original", "Different");
    writeFileSync(f.heads, rows.join("\n") + "\n");
    expect(() => f.check()).toThrow("records differ");
  }));
for (const [label, change] of mutations)
  test("replay rejects " + label + " even with recomputed hashes", () =>
    withFixture((f) => {
      change(f);
      const replacement = f.repack();
      expect(() => f.check()).toThrow("summary digest");
      expect(() => f.check(replacement)).toThrow();
    })
  );

test("earlier Jira evidence resolves placement at import without releasing a stale current Task", () => {
  const root = mkdtempSync(join(tmpdir(), "community-history-"));
  try {
    const { heads, packet, pin, reviewDir, check } = fixture(root, "drift");
    const source = join(root, "earlier.db");
    const updated = "2025-01-01T00:00:00.000Z";
    const key = "FHIR-1";
    const issue = { key, id: "1", fields: { updated } };
    let count = 0;
    function run(options: { raw?: any[]; work_group?: string[]; restricted?: boolean; pin?: string } = {}) {
      const db = new Database(source);
      db.exec(`drop table if exists issues; drop table if exists restricted; drop table if exists raw;
        create table issues(key text, data text);
        create table restricted(key text);
        create table raw(id integer, kind text, key text, body blob);`);
      if (options.restricted) db.run("insert into restricted values (?)", [key]);
      db.run("insert into issues values (?, ?)", [key, JSON.stringify({
        key, project: "FHIR", updated_at: updated, work_group: options.work_group ?? ["pc"],
      })]);
      db.run("insert into raw values (1,'search','FHIR:0',?)", [
        gzipSync(JSON.stringify({ issues: options.raw ?? [issue] })),
      ]);
      db.close();
      const result = join(root, "earlier-" + ++count + ".json");
      const totals = atImport(heads, packet, reviewDir, pin, source, options.pin ?? digest(source), result);
      return { totals, ...JSON.parse(readFileSync(result, "utf8")) };
    }
    const before = check();
    const result = run();
    expect(result.totals).toEqual({ needsRefresh: 1, held: 0, assigned: 1, unassigned: 0 });
    const { prior, current, historical } = result.candidates[0];
    expect(prior.updated).toBe(updated);
    expect(current.updated).toBe("2025-02-01T00:00:00.000Z");
    expect(historical.body).toContain(updated);
    expect(historical.body).not.toContain(current.updated);
    expect(historical.body).toContain("Organization/unit-pc");
    expect(historical.body).not.toContain("issue-space");
    expect(historical.before.version).toBe(1);
    expect(run().candidates).toEqual(result.candidates);
    for (const change of [
      { work_group: [] }, { work_group: ["fmg"] }, { restricted: true }, { raw: [] },
      { raw: [{ ...issue, id: "100" }] }, { raw: [issue, { ...issue, id: "100" }] },
      { raw: [{ ...issue, fields: { updated: "2024-12-01T00:00:00.000Z" } }] },
      { raw: [issue, { ...issue, fields: { security: { id: "hidden" } } }] },
    ]) {
      const rejected = run(change);
      expect(rejected.candidates).toEqual([]);
      expect(rejected.held).toEqual(["Task/jira-fhir-1"]);
    }
    expect(() => run({ pin: "bad" })).toThrow("frozen Jira");
    expect(check()).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reconciled snapshot replays both sources, retains old versions and refuses changed evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "reconcile-"));
  try {
    const { heads, packet, reviewDir } = fixture(root, "refresh");
    const run = join(root, "runs/current"), inputs = join(root, "inputs");
    mkdirSync(join(run, "recovery"), { recursive: true });
    mkdirSync(join(inputs, "recovery"), { recursive: true });
    renameSync(reviewDir, join(inputs, "units"));
    renameSync(packet, join(run, "issues"));
    renameSync(heads, join(run, "recovery/issue-heads.ndjson"));
    writeFileSync(join(inputs, "people.json"), JSON.stringify([IMPORTER]));
    for (const current of [false, true]) {
      const db = new Database(join(inputs, current ? "community.db" : "recovery/earlier.db"));
      const key = "FHIR-1", updated = current ? "2025-02-01T00:00:00.000Z" : "2025-01-01T00:00:00.000Z";
      const grouping = current ? ["new-group"] : ["old-group"];
      const item = { field: "Grouping", from: null, to: null, fromString: "old-group", toString: "new-group" };
      const change = { id: "123", created: updated };
      const raw = {
        key, id: "1", fields: { project: { key: "FHIR" }, updated, customfield_11402: grouping,
          comment: { startAt: 0, total: 0, comments: [] } },
        changelog: { startAt: 0, total: Number(current), histories: current ? [{ ...change,
          author: { key: "private", name: "a", displayName: "A" }, items: [{ ...item, fieldtype: "custom" }] }] : [] },
      };
      const doc = { key, project: "FHIR", work_group: ["pc"], updated_at: updated, grouping,
        changelog: { histories: current ? [{ ...change, author: { username: "a", name: "A" }, items: [item] }] : [] } };
      db.exec("create table issues(key text,data text); create table restricted(key text); create table raw(id integer,kind text,key text,body blob)");
      db.run("insert into issues values (?,?)", [key, JSON.stringify(doc)]);
      db.run("insert into raw values (1,'search','FHIR:0',?)", [gzipSync(JSON.stringify({ issues: [raw] }))]);
      db.close();
    }
    const files = ["people.json", "recovery/earlier.db", "community.db", "units/issues.ndjson"];
    const directory = join(inputs, "recovery/bundles");
    mkdirSync(directory);
    const historyFile = join(directory, "bundles.sha256");
    const historyPin = packHistory(directory, [], []);
    const build = {
      inputs: Object.fromEntries(files.map(file => [file, digest(join(inputs, file))])),
      recovery: { manifest: historyPin, combined: digest(join(run, "recovery/issue-heads.ndjson")),
        inputs: { source: digest(join(inputs, "community.db")) } },
      options: { recover: true, refresh: false, reconcile: true },
    };
    const reconciliation = buildReconciliation(run, build);
    expect(reconciliation).toMatchObject({ reviewed: 1, proposed: 1, tasks: 1, held: 1 });
    const manifest = join(run, "manifest.json");
    writeFileSync(manifest, JSON.stringify({ ...build, reconciliation }));
    const pin = digest(manifest);
    const { replay, plan } = await reconciledSnapshot(run, pin);
    expect(plan.history?.count).toBe(0);
    writeFileSync(historyFile, "changed");
    await expect(reconciledSnapshot(run, pin)).rejects.toThrow();
    const rows = [...plan.rows()];
    const issue = rows.find(r => r.key === "Task/jira-fhir-1")!;
    expect(issue.version).toBe(2);
    expect(issue.prior?.body).toContain("old-group");
    expect(JSON.stringify(issue.resource)).not.toContain("old-group");
    expect(JSON.stringify(issue.resource)).toContain("new-group");
    expect(JSON.stringify(issue.resource)).not.toContain("private");
    expect(rows.find(r => r.key === "Task/other")!.version).toBe(1);
    expect(plan.totals.heldTasks).toBe(1);
    if (process.env.ENGINE_TEST_DB) await withRuntimeRoles(async (db, reader) => {
      const fresh = snapshot(replay.heads, replay.issues, replay.packet, replay);
      await loadSnapshot(db, fresh);
      expect(fresh.corrections.size).toBe(1);
      await verifyCorrections(reader, fresh);
    });
    expect(() => replayReconciliation(run, "wrong")).toThrow("manifest digest");
    writeFileSync(join(run, "recovery/reconciliation.json"), "{}");
    expect(() => replayReconciliation(run, pin)).toThrow("Changed private");
    writeFileSync(join(inputs, "recovery/earlier.db-wal"), "unsealed");
    expect(() => replayReconciliation(run, pin)).toThrow("pinned frozen");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a new logical id cannot reuse another Task's key or source URL", () =>
  withFixture(f => {
    const read = (name: string) => JSON.parse(readFileSync(join(f.reviewDir, name), "utf8"));
    const heads = readFileSync(f.heads, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const other = heads.find(h => h.key === "Task/other");
    for (const identifier of [
      { system: SYS_ISSUE_KEY, value: "fhir-2" },
      { system: SYS_SOURCE, value: "https://jira.hl7.org/browse/FHIR-2" },
    ]) {
      other.body = JSON.stringify({ ...JSON.parse(other.body), identifier: [identifier] });
      const absent = new Map<string, string | undefined>();
      const rows = readFileSync(join(f.reviewDir, "issues.ndjson"), "utf8").trim()
        .split("\n").map(line => JSON.parse(line));
      stageResources(read("inventory.json"), read("review.json"), () => heads, rows, {
        hold() {}, propose() {},
        outsideSnapshot(subject, mapping, reason) {
          expect(mapping.subject).toBe(subject);
          absent.set(subject, reason);
        },
      });
      expect([...absent]).toEqual([["Task/jira-fhir-2", "existing-identifier"], ["Task/jira-fhir-3", undefined]]);
    }
  }));

test("a historical title remains readable on the original version only", async () => {
  const root = mkdtempSync(join(tmpdir(), "community-history-"));
  try {
    const f = fixture(root, "history");
    const checked = f.check();
    const plan = snapshot(f.heads, f.packet, checked);
    const task = [...plan.rows()].find(r => r.key === "Task/jira-fhir-1")!;
    expect(plan.corrections.get(task.key)?.historyOnly).toBe(true);
    expect(task.prior?.body).toContain("HL7 Director");
    expect(JSON.stringify(task.resource)).not.toContain("HL7 Director");
    if (process.env.ENGINE_TEST_DB) await withRuntimeRoles(async (db, reader) => {
      const fresh = snapshot(f.heads, f.packet, checked);
      await loadSnapshot(db, fresh);
      await verifyCorrections(reader, fresh);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function packHistory(root: string, current: any[], rows: any[], fixes: any[] = []) {
  const sums = Object.entries({ "core.public": current, "versions.public": rows, "credential-fixes": fixes })
    .map(([name, values]) => {
      const bytes = values.map(r => [r.key, r.version, JSON.parse(r.body).meta.lastUpdated, r.body, ""].join("\x1f") + "\n").join("");
      const path = join(root, name + ".zst");
      const result = Bun.spawnSync(["zstd", "-q", "-c"], { stdin: Buffer.from(bytes), stdout: "pipe" });
      expect(result.exitCode).toBe(0);
      writeFileSync(path, result.stdout);
      return digest(path) + "  " + name + ".zst\n";
    });
  const file = join(root, "bundles.sha256");
  writeFileSync(file, sums.join(""));
  return digest(file);
}

test("authenticated public history retains exact v1 and v2 before placement v3, including held predecessors", async () => {
  const root = mkdtempSync(join(tmpdir(), "community-chain-"));
  try {
    const f = fixture(root, "versions"), checked = f.check();
    const next = (history?: Awaited<ReturnType<typeof snapshotHistory>>) =>
      snapshot(f.heads, f.packet, checked, undefined, history);
    expect(() => [...next().rows()]).toThrow("authenticated predecessor");
    const tasks = readFileSync(f.heads, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(r => r.key.startsWith("Task/"));
    const [source, held] = tasks;
    const prior = (head: any, version = 1) => {
      const body = JSON.parse(head.body);
      body.meta = { versionId: String(version), lastUpdated: "2025-01-01T00:00:00.000Z" };
      body.description = "Pending " + version;
      body.extension.push({ url: "urn:exact", valueDecimal: 42 });
      return { ...head, version, body: JSON.stringify(body).replace('"valueDecimal":42', '"valueDecimal":42.00000000000000001') };
    };
    const original = prior(source);
    const pack = (rows: any[], current = tasks, fixes: any[] = []) =>
      snapshotHistory(f.heads, root, packHistory(root, current, rows, fixes));
    const others = [prior(held, 2), prior(held)];
    await expect(pack(others)).rejects.toThrow("Incomplete");
    await expect(pack([...others, original, original])).rejects.toThrow("duplicate");
    await expect(pack([...others, original], [original, held])).rejects.toThrow("different head");
    const protectedBody = JSON.parse(original.body);
    protectedBody.meta.security = [{ code: "restricted" }];
    await expect(pack([...others, { ...original, body: JSON.stringify(protectedBody) }])).rejects.toThrow();
    await expect(snapshotHistory(f.heads, root, "0".repeat(64))).rejects.toThrow();
    const obsolete = { ...original, body: original.body.replace("Pending", "Obsolete") };
    const history = await pack([...others, obsolete], tasks, [original]);
    expect(history.count).toBe(3);
    const changed = [...next(history).rows()].find(r => r.key === source.key)!;
    expect(changed.version).toBe(3);
    expect(changed.prior?.body).toBe(source.body);
    if (process.env.ENGINE_TEST_DB) await withRuntimeRoles(async (db, reader) => {
      const plan = next(history);
      await loadSnapshot(db, plan);
      await verifySnapshotHistory(db, plan);
      await verifyCorrections(reader, plan);
      const chain = await db`select version,body from revision where key=${source.key} order by version`;
      expect(chain.map((r: {version: number}) => r.version)).toEqual([1, 2, 3]);
      expect(chain[0].body).toBe(original.body);
      expect(chain[1].body).toBe(source.body);
      expect(chain[2].body).not.toContain("HL7 Director");
      expect(JSON.parse(chain[2].body).description).toEqual("Original");
      await db`update revision set body=${obsolete.body} where key=${source.key} and version=1`;
      await expect(verifySnapshotHistory(db, plan)).rejects.toThrow("Predecessor revision drift");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const intake of [false, true]) test(intake
  ? "one placement transaction creates the new Task and reserves through a higher held issue"
  : "reviewed reassignment and comment share the placement fence, retaining exact Task and Practitioner history", async () => {
  const root = mkdtempSync(join(tmpdir(), "community-updates-"));
  try {
    const asOf = "2026-01-01T00:00:00.000Z", created = "2025-01-01T00:00:00.000Z";
    const author = { key: "actor", name: "account", displayName: "Test Author" };
    const user = { username: author.name, name: author.displayName };
    const people = [{ id: "known", name: user.name }, IMPORTER];
    const bindings = [{ key: sourceKey(jiraAccountSystem, author.key), names: [user.name],
      handles: [user.username], target: "known", targetName: user.name }];
    function revision(update: boolean, id = "1") {
      const key = "FHIR-" + id, updated = update ? "2025-02-01T00:00:00.000Z" : created;
      const work_group = update || id !== "1" ? ["pc"] : [];
      const status = update ? "Triaged" : "Submitted";
      const histories = update ? [{ id: "600", created: updated, author, items: [
        { field: "status", from: "1", to: "2", fromString: "Submitted", toString: "Triaged" },
        { field: "Work Group", from: null, to: "pc", fromString: null, toString: "Patient Care" },
      ] }] : [];
      const comments = update ? [{ id: "63", author, body: "New", created: updated }] : [];
      const raw = { key, id, changelog: { startAt: 0, total: histories.length, histories },
        fields: { project: { key: "FHIR" }, status: { name: status }, summary: "Title", description: "Original",
          created, updated, reporter: author, customfield_11400: work_group,
          ...(id === "3" && { attachment: [{ id: "123" }] }),
          issuetype: { name: "Change Request" }, comment: { startAt: 0, total: comments.length, comments } } };
      const doc = { key, project: "FHIR", url: JIRA + "/browse/" + key, reporter: user, status,
        priority: "Medium", summary: "Title", description: "Original", created_at: created, updated_at: updated,
        work_group, issue_type: "Change Request", comments: comments.map(c => ({ author: user, created_at: c.created, body: c.body })),
        changelog: { histories: histories.map(h => ({ ...h, author: user })) } };
      return { doc, raw };
    }
    const before = revision(false);
    const { heads, packet, reviewDir } = fixture(root, "drift", issue => {
      const prior = intakePlanner(bindings, people, asOf)(issue(before.doc, "1"), before);
      if (!("resources" in prior)) throw Error(prior.hold);
      const task = prior.resources[0];
      task.extension.splice(1, 0, { url: EXT.issueSpace, valueReference: { reference: "Group/jira-other" } });
      return task;
    });
    const run = join(root, "runs/current"), inputs = join(root, "inputs");
    const directory = join(inputs, "recovery/bundles");
    for (const target of [join(run, "recovery"), join(run, "review"), directory])
      mkdirSync(target, { recursive: true });
    const source = readFileSync(heads, "utf8").trim().split("\n").map(line => JSON.parse(line));
    renameSync(reviewDir, join(inputs, "units"));
    renameSync(packet, join(run, "issues"));
    renameSync(heads, join(run, "recovery/issue-heads.ndjson"));
    writeFileSync(join(inputs, "people.json"), JSON.stringify(people));
    writeFileSync(join(run, "review/bindings.json"), JSON.stringify(bindings));
    for (const current of [false, true]) {
      const db = new Database(join(inputs, current ? "community.db" : "recovery/earlier.db"));
      db.exec("create table issues(key text,data text); create table restricted(key text); create table raw(id integer,kind text,key text,body blob)");
      const cut = current ? [revision(true), revision(false, "2"), revision(false, "3")] : [before];
      for (const { doc } of cut) db.run("insert into issues values (?,?)", [doc.key, JSON.stringify(doc)]);
      db.run("insert into raw values (1,'search','FHIR:0',?)", [gzipSync(JSON.stringify({ issues: cut.map(c => c.raw) }))]);
      db.close();
    }
    function head(resource: any, version = 1) {
      return { key: resource.resourceType + "/" + resource.id, version,
        body: JSON.stringify({ ...resource, meta: { versionId: String(version), lastUpdated: created } }) };
    }
    const person = { resourceType: "Practitioner", id: "known", name: [{ text: user.name }] };
    const parent = { reference: "Task/jira-fhir-1/_history/1" };
    const oldComment = { resourceType: "Communication", id: "prior-comment", status: "completed", partOf: [parent] };
    const oldProof = head({ resourceType: "Provenance", id: "original-proof",
      target: [{ reference: "Communication/prior-comment/_history/1" }], recorded: created });
    const oldResponse = head({ resourceType: "QuestionnaireResponse", id: "prior-form",
      status: "completed", subject: parent });
    // A proof can precede its targets, even across partitions in an export.
    const current = [...source, oldProof, head(oldComment, 2), oldResponse,
      head(person, 2), head({ resourceType: "Practitioner", id: IMPORTER.id }),
      head(workflowToBasic(jiraTemplates.FHIR.workflow)), head(fieldSetToBasic(jiraTemplates.FHIR.fieldSet)),
      ...jiraTemplates.FHIR.forms.map(q => head(q))];
    const earlierPerson = head({ ...person, name: [{ text: "Earlier" }] });
    const earlier = [earlierPerson, head(oldComment)];
    const manifest = packHistory(directory, current, earlier);
    const parents = join(run, "recovery/heads.ndjson");
    writeFileSync(parents, "");
    const files = ["people.json", "recovery/earlier.db", "community.db", "units/issues.ndjson", "units/inventory.json", "units/review.json"];
    const build = {
      bindings: digest(join(run, "review/bindings.json")),
      inputs: Object.fromEntries(files.map(file => [file, digest(join(inputs, file))])),
      recovery: { manifest, heads: digest(parents), combined: digest(join(run, "recovery/issue-heads.ndjson")),
        inputs: { source: digest(join(inputs, "community.db")) } },
      options: { recover: true, refresh: false, reconcile: true },
    };
    const reconciliation = buildReconciliation(run, build);
    expect(reconciliation).toMatchObject({ reviewed: 1, proposed: 0, held: 2 });
    writeFileSync(join(run, "manifest.json"), JSON.stringify({ ...build, reconciliation }));
    const pin = digest(join(run, "manifest.json"));
    const report = await reviewIntake(run, pin, run, pin, asOf, true);
    expect(report.totals).toMatchObject({ pending: 1, replacements: 1, proposed: 1, holds: { "attachment-review": 1 } });
    const reportPin = createHash("sha256").update(JSON.stringify(report) + "\n").digest("hex");
    const options = { identities: run, policyPin: pin, asOf, reportPin, intake };
    await expect(reconciledSnapshot(run, pin, { ...options, reportPin: "0".repeat(64) })).rejects.toThrow("approved report");
    const { replay, plan } = await reconciledSnapshot(run, pin, options);
    const again = () => snapshot(replay.heads, replay.issues, replay.packet, replay, plan.history, plan.updates);
    const rows = [...plan.rows()];
    expect(plan.totals).toMatchObject({ assigned: intake ? 2 : 1, heldTasks: 1 });
    expect(plan.history?.count).toBe(1);
    expect(plan.updates?.transactions).toBe(intake ? 2 : 1);
    expect(rows.find(r => r.key === "Task/jira-fhir-1")?.version).toBe(2);
    expect(rows.find(r => r.key === "Task/jira-fhir-2")?.version).toBe(intake ? 1 : undefined);
    expect(rows.some(r => r.key === "Task/jira-fhir-3")).toBe(false);
    const tracker = rows.find(r => r.key === "Basic/tracker-fhir")!;
    expect(tracker.version).toBe(intake ? 2 : 1);
    expect(basicToTracker(tracker.resource).counter).toBe(intake ? 3 : 1);
    if (intake) {
      expect(plan.updates!.held.get("Task/jira-fhir-3")).toBe("FHIR-3");
      expect(rows.some(r => r.key === "Basic/" + jiraTemplates.FHIR.fieldSet.id)).toBe(true);
      const stale = snapshot(replay.heads, replay.issues, replay.packet, replay, plan.history,
        { ...plan.updates!, reservations: new Map() });
      expect(() => [...stale.rows()]).toThrow("Changed tracker reservation");
    }
    expect(rows.filter(r => r.resource.resourceType === "Communication")).toHaveLength(1);
    expect(rows.filter(r => r.resource.resourceType === "Practitioner")).toHaveLength(2);
    const responses = rows.filter(r => r.resource.resourceType === "QuestionnaireResponse");
    expect(responses).toHaveLength(intake ? 2 : 1);
    expect(rows.filter(r => r.resource.resourceType === "Questionnaire")).toHaveLength(intake ? 2 : 1);
    for (const response of responses) expect(rows.some(r => r.resource.entity?.some((e: any) =>
      e.what.reference === response.key + "/_history/1"))).toBe(true);
    if (process.env.ENGINE_TEST_DB) await withRuntimeRoles(async (db, reader, writer) => {
      await writer.begin(async tx => {
        await tx`lock table write_gate in row exclusive mode`;
        await expect(loadSnapshot(db, again())).rejects.toMatchObject({ errno: "55P03" });
      });
      const bad = new Map(plan.updates!.dependents);
      const note = rows.find(r => r.resource.resourceType === "Communication")!;
      bad.set(note.key, JSON.stringify({ ...note.resource, sender: { reference: "Practitioner/missing" } }));
      const invalid = snapshot(replay.heads, replay.issues, replay.packet, replay, plan.history,
        { ...plan.updates!, dependents: bad });
      await expect(loadSnapshot(db, invalid)).rejects.toThrow("Missing or unavailable reference");
      const [empty] = await db`select (select count(*)::int from resource) heads,
        (select count(*)::int from revision) versions, (select count(*)::int from term) terms`;
      expect({ ...empty }).toEqual({ heads: 0, versions: 0, terms: 0 });
      const fresh = again();
      await loadSnapshot(db, fresh);
      await verifyPlacement(db, fresh, reader);
      await expect(loadSnapshot(db, again())).rejects.toThrow("fresh empty");
      const [state] = await db`select count(distinct written_by)::int writes,
        (select count(*)::int from outbox) events from revision`;
      expect({ ...state }).toEqual({ writes: 1, events: 0 });
      expect((await verifyIndex(db)).heads).toBe(rows.length);
    });
    // Scope of this preflight: incoming relative references, with or without
    // a version, on Tasks, comments, form responses and proofs. Include
    // references to known source comments and responses plus planned children.
    // Absolute URLs need installation evidence. Identifier-only links, other
    // resource kinds and deeper reverse chains require a separate audit.
    const added = [
      head({ ...oldComment, id: "late-comment", partOf: [{ reference: "Task/other" }, parent] }),
      head({ resourceType: "QuestionnaireResponse", id: "late-response", status: "completed", subject: parent }),
      head({ resourceType: "Provenance", id: "late-proof", recorded: created, target: [{ reference: "Task/other" }],
        entity: [{ role: "source", what: { reference: oldResponse.key + "/_history/1" } }] }),
      head({ resourceType: "Provenance", id: "future-proof", recorded: created,
        target: [{ reference: "Task/jira-fhir-2/_history/1" }] }),
      head({ resourceType: "Communication", id: "held-comment", status: "completed",
        partOf: [{ reference: "Task/jira-fhir-3" }] }),
      head({ resourceType: "Task", id: "incoming-link", status: "requested", intent: "order",
        extension: [{ url: EXT.link, extension: [{ url: "target", valueReference: parent }] }] }),
      head({ resourceType: "Task", id: "subtask", status: "requested", intent: "order", partOf: [parent] }),
    ];
    const outside = head({ ...oldComment, id: "unrelated", partOf: [{ reference: "Task/jira-fhir-10" }],
      payload: [{ contentString: "See Task/jira-fhir-1" }] });
    if (intake) {
      const prepared = await preparePlacement(["--intake", run, pin, asOf, reportPin, "--reconciled", run, pin]);
      const baseline = [...current, outside, ...earlier];
      function compare(rows: typeof baseline) {
        const comparison = placementComparison(prepared);
        for (const row of rows) comparison.observe({
          ...row, current_version: current.find(r => r.key === row.key)?.version ?? row.version,
          scope: "public", deleted: false,
        });
        return comparison.finish();
      }
      expect(compare(baseline)).toMatchObject({ dependentRevisions: 4, blockedResources: 0 });
      const changed = compare([...baseline, ...added]);
      expect(changed.blockers).toEqual({ "dependent.added": 5, "taskReference.added": 2 });
      expect(compare([...added, ...baseline].reverse())).toEqual(changed);
      expect(JSON.stringify(changed)).not.toContain("late-comment");
      const lost = baseline.filter(r => r.key !== oldProof.key).map(r => r.key === oldResponse.key
        ? { ...r, body: r.body.replace(parent.reference, "Task/other") } : r);
      expect(compare(lost).blockers).toEqual({ "dependent.missing": 1, "dependent.body": 1 });
    }
    for (const drift of intake && process.env.ENGINE_TEST_DB ? [true, false] : []) await withRuntimeRoles(async (db, reader) => {
      const evidence = { directory, manifestSHA: manifest };
      const prepared = await placementExpectations(again(), new Set(), evidence);
      const preflight = () => preflightPlacement(db, prepared);
      await expect(preflight()).rejects.toThrow("populated");
      const unrelated = head({ resourceType: "Practitioner", id: "unrelated" });
      const all = [...current, unrelated, outside].filter(r => !drift || r.key !== "Task/other");
      await db.begin(async tx => {
        await tx`insert into resource ${tx(all.map(r => ({
          key: r.key, kind: r.key.split("/")[0], current_version: r.version,
          scope: r === unrelated || (drift && r.key === "Practitioner/" + IMPORTER.id) ? "private" : "public",
        })))}`;
        await tx`insert into revision ${tx([...all, ...earlier].map(({ key, version, body }) =>
          ({ key, version, body })))}`;
      });
      if (drift) {
        // Recovery-produced parents require their own create review when absent.
        const missing = await placementExpectations(again(), new Set(["Task/other"]), evidence);
        expect(await preflightPlacement(db, missing)).toMatchObject({ blockedResources: 2,
          blockers: { "reconstructed.missing": 1, "support.scope": 1 } });
        return;
      }
      const initial = await preflight();
      expect(initial).toMatchObject({ sourceHeads: plan.revisions.size, predecessors: 1, blockedResources: 0, blockers: {} });
      await expect(preflightPlacement(reader, prepared)).rejects.toThrow();
      await db.begin(async tx => {
        await tx`insert into resource ${tx(added.map(r => ({
          key: r.key, kind: r.key.split("/")[0], scope: "private", current_version: 1,
        })))}`;
        await tx`insert into revision ${tx(added)}`;
        await tx`insert into revision(key,version,body) values (${oldProof.key},2,null)`;
        await tx`update resource set current_version=2, deleted=true where key=${oldProof.key}`;
      });
      expect(await preflight()).toMatchObject({ blockedResources: 8, blockers: {
        "dependent.added": 5, "taskReference.added": 2, "dependent.deleted": 1, "dependent.version": 1,
      } });
      const dependent = [...plan.updates!.dependents.keys()][0];
      // An unrelated private tombstone may own both keys on an old version.
      const past = head({ resourceType: "Task", id: "different-id", identifier: [
        { system: SYS_ISSUE_KEY, value: "fhir-2" }, { system: SYS_SOURCE, value: JIRA + "/browse/fhir-3" },
      ] });
      await db.begin(async tx => {
        await tx`insert into resource(key,kind,scope,current_version,deleted) values
          (${past.key},'Task','private',2,true),(${dependent},${dependent.split("/")[0]},'public',1,true)`;
        await tx`insert into revision(key,version,body) values
          (${past.key},1,${past.body}),(${past.key},2,null),(${dependent},1,null)`;
        await tx`insert into revision(key,version,body) select key,2,
          jsonb_set(body::jsonb,'{meta,versionId}','"2"')::text from revision where key='Task/jira-fhir-1'`;
        await tx`update resource set current_version=2 where key='Task/jira-fhir-1'`;
        await tx`update revision set body=replace(body,'valueInteger":1','valueInteger":2')
          where key='Basic/tracker-fhir'`;
        await tx`update revision set body=replace(body,'Earlier','Changed') where key=${earlierPerson.key} and version=1`;
      });
      const blocked = await preflight();
      expect(blocked).toMatchObject({ blockedResources: 13, blockers: {
        "placement.version": 1, "intakeTracker.body": 1, "support.history": 1,
        "dependentId.tombstone": 1, issueAlias: 1, sourceAlias: 1, numberBeyondSourceCounter: 1,
      } });
      expect(JSON.stringify(blocked)).not.toContain("different-id");
      expect(await preflight()).toEqual(blocked);
    });
    if (intake) {
      // An earlier or deleted owner is invisible to a current-head check.
      for (const past of [
        { id: "jira-fhir-3" },
        { id: "prior", identifier: [{ system: SYS_ISSUE_KEY, value: "fhir-3" }] },
        { id: "prior", identifier: [{ system: SYS_SOURCE, value: JIRA + "/browse/fhir-2" }] },
      ]) {
        const history = packHistory(directory, current, [head({ resourceType: "Task", ...past })]);
        writeFileSync(join(run, "manifest.json"), JSON.stringify({
          ...build, recovery: { ...build.recovery, manifest: history }, reconciliation,
        }));
        const nextPin = digest(join(run, "manifest.json"));
        await expect(reviewIntake(run, nextPin, run, nextPin, asOf, true, true))
          .rejects.toThrow(past.identifier ? "another historical Task" : "Held issue ID");
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
