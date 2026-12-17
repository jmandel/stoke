import { requireGeneration } from "../generations";
import { SQL } from "bun";
import { test, describe, expect, afterEach, beforeEach } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { extract } from "./index";
import { initialize, seed } from "../store";
import { append } from "../commit";
import { commitDecision } from "../decisions/submit";
import { decisionFixtures } from "../decisions";
import { pageComposition, markdownToSections } from "../../wiki/model";
import { archivedAs } from "../../wiki/archive";
import { revisionList, revisionView } from "../../analytics/revisions";
import { counter, countsView } from "../../analytics/counts";
import { projector } from "../../analytics/project";
import { views } from "../../analytics/catalog";
import { COMMUNITY, EXT, SYS_ISSUE_KEY } from "../../model";
import { baseSQL } from "../../analytics/workgroupSql";
import { chartExamples } from "../../analytics/presets";

const url = process.env.ENGINE_TEST_DB;
async function fresh() {
  const name = "analytics_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  try {
    await admin.unsafe("create database " + name);
  } finally {
    await admin.close();
  }
  const target = new URL(url!);
  target.pathname = "/" + name;
  const db = new SQL(target.href);
  await initialize(db);
  return { db, dsn: target.href };
}
const date = "2023-02-03T09:10:11.000Z";
const page = (id: string, title: string) =>
  pageComposition({ id, space: "community", author: "drew", date, title, sections: markdownToSections("Agenda") });
const secret = { security: [{ code: "R" }] };
async function corpus(db: SQL) {
  const f = await decisionFixtures();
  await seed(
    db,
    f.seed.map((resource) => ({ resource, scope: "public" }))
  );
  await commitDecision(db, "public", f.submissions.change);
  const task = f.seed.find((r) => r.resourceType === "Task");
  const privateTask = { ...task, id: "private-task", description: "private data" };
  const pub = page("cf-1", "Minutes");
  const restricted = page("cf-2", "private data");
  const archived = page("cf-3", "archived data");
  const tagged = page("cf-4", "tagged data");
  const deleted = page("cf-5", "deleted data");
  const count = counter(async (resource) => {
    await seed(db, [{ scope: "public", resource }]);
  });
  count.record("Composition/cf-1");
  count.record("Composition/cf-2");
  await count.flush();
  await seed(
    db,
    [
      pub,
      archived,
      tagged,
      deleted,
      revisionList(1, [
        [1, 1, "snapshot", date],
        [2, 1, "snapshot", date],
      ]),
      {
        resourceType: "Communication",
        id: "private-comment",
        status: "completed",
        partOf: [{ reference: "Task/private-task" }],
      },
      { ...task, id: "hidden-by-security", meta: secret },
    ].map((resource) => ({ scope: "public", resource }))
  );
  await seed(
    db,
    [restricted, privateTask].map((resource) => ({ scope: "admin", resource }))
  );
  async function change(resource: any, version: number) {
    await db.begin(async (tx) => {
      await tx`update resource set current_version=${version} where key=${"Composition/" + resource.id}`;
      await requireGeneration(tx, true);
      await append(tx, resource, version);
    });
  }
  await change({ ...pub, meta: secret }, 2);
  await change({ ...pub, status: "preliminary" }, 3);
  await change(
    {
      ...pub,
      title: "Published minutes",
      extension: [
        {
          url: EXT.link,
          extension: [
            { url: "type", valueCode: "mentions" },
            { url: "target", valueReference: { reference: "Task/private-task" } },
          ],
        },
        {
          url: EXT.link,
          extension: [
            { url: "type", valueCode: "mentions" },
            { url: "target", valueReference: { reference: "Composition/cf-1/_history/2" } },
          ],
        },
      ],
    },
    4
  );
  await change({ ...restricted, title: "Another private title" }, 2);
  await change(archivedAs(archived, archived.id), 2);
  await change({ ...tagged, meta: secret }, 2);
  await db.begin(async (tx) => {
    await tx`update resource set current_version=2,deleted=true where key='Composition/cf-5'`;
    await tx`insert into revision(key,version) values ('Composition/cf-5',2)`;
    await tx`delete from term where key='Composition/cf-5'`;
  });
}
describe.skipIf(!url)("Native SQL on FHIR input", () => {
  let db: SQL, scratch: string, dsn: string;
  beforeEach(async () => {
    const base = join(homedir(), "hobby/.agent-scratch/engine");
    await mkdir(base, { recursive: true });
    scratch = await mkdtemp(join(base, "analytics-"));
    ({ db, dsn } = await fresh());
  });
  afterEach(async () => {
    await db?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });
  test.skipIf(!Bun.which("duckdb"))("build the complete catalog through the native CLI", async () => {
    await corpus(db);
    const result = Bun.spawnSync([process.execPath, "scripts/analytics.ts", "--engine"], {
      env: { ...process.env, STOKE_ENGINE_DSN: dsn, STOKE_ANALYTICS_DIR: scratch, ANALYTICS_DB_CONTAINER: "invalid!" },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const generation = await Bun.file(join(scratch, "current")).text();
    const catalog = await Bun.file(join(scratch, generation, "catalog.json")).json();
    const rows = Object.fromEntries(catalog.views.map((v: any) => [v.name, v.rows]));
    expect(rows.issues).toBe(1);
    expect(rows.transitions).toBe(1);
    expect(rows.pages).toBe(1);
    expect(rows.activity).toBeUndefined();
    const activity = await Bun.file(join(scratch, generation, "activity.json")).json();
    expect(activity.resourceType).toBe("Library");
    const history = await Bun.file(join(scratch, generation, "activity_history.json")).json();
    expect(history.relatedArtifact.map((a: any) => a.label).sort()).toEqual(["activity", "view_counts"]);
    const checks = Bun.spawnSync(["duckdb", "-no-init", "-json", "-c", `
      SELECT (SELECT sum(views)::BIGINT FROM 'readership.parquet') AS opens,
        sum(views)::BIGINT AS history_opens,
        count(*) FILTER (WHERE target='Composition/cf-1' AND event_kind='page_publish') AS publications,
        count(*) FILTER (WHERE target NOT IN ('Task/feedback','Composition/cf-1')) AS hidden,
        count(*) FILTER (WHERE views=0 AND evidence IS NULL) AS unsupported
      FROM 'activity_history.parquet'`], { cwd: join(scratch, generation) });
    expect(checks.exitCode, checks.stderr.toString()).toBe(0);
    expect(JSON.parse(checks.stdout.toString())).toEqual([
      { opens: 1, history_opens: 1, publications: 1, hidden: 0, unsupported: 0 },
    ]);
    for (const entry of [...catalog.views, ...catalog.reports]) {
      expect(Bun.file(join(scratch, generation, entry.name + ".parquet")).size).toBe(entry.bytes);
    }
  }, 30000);
  test.skipIf(!Bun.which("duckdb"))("Preview analytics validates coverage and public Community responsibility independently of legacy space routing", async () => {
    await corpus(db);
    const unit = (id: string) => ({
      resourceType: "Organization", id, active: true, name: id,
      type: [{ coding: [{ system: COMMUNITY.unitKind, code: "committee" }] }],
    });
    const template = (await decisionFixtures()).seed.find(r => r.resourceType === "Task");
    const issue = (n: number, destination?: string) => ({
      ...template, id: "new-" + n, identifier: [{system: SYS_ISSUE_KEY, value: "FHIR-" + (20 + n)}],
      extension: [
        { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } },
        ...(destination ? [{ url: COMMUNITY.responsibleUnit, valueReference: { reference: destination } }] : []),
      ],
    });
    await seed(db, [
      { scope: "admin", resource: unit("private") },
      ...[unit("committee"), { ...unit("tagged"), meta: secret }, { resourceType: "Organization", id: "external", name: "Other" },
        ...Array.from({length: 10}, (_, n) => issue(n, "Organization/committee")),
        issue(10), issue(11, "Organization/private"), issue(12, "Organization/tagged"), issue(13, "Organization/external"),
      ].map(resource => ({ scope: "public", resource })),
    ]);
    const coverage = join(scratch, "coverage.json");
    const output = join(scratch, "release");
    await Bun.write(coverage, JSON.stringify({
      ok: true, expected: 14, matched: 14,
      byTracker: [
        { tracker: "CDA", ok: true, expected: 0, matched: 0, legacyExtras: 0 },
        { tracker: "FHIR", ok: true, expected: 14, matched: 14, legacyExtras: 1 },
      ],
    }));
    const release = () => Bun.spawnSync(["bash", "scripts/engine-preview-analytics.sh", coverage, output], {
      env: { ...process.env, STOKE_ENGINE_DSN: dsn, ANALYTICS_DB_CONTAINER: "invalid!" },
    });
    const result = release();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!)).toEqual([{ tracker: "FHIR", issues: 15 }]);
    // Reusing the same directory must never replace a generated snapshot.
    expect(release().exitCode).not.toBe(0);
    const cwd = join(output, await Bun.file(join(output, "current")).text());
    const run = (sql: string) => {
      const query = Bun.spawnSync(["duckdb", "-no-init", "-batch", "-bail", "-readonly", "-json", "tables.db", "-c", sql], { cwd });
      expect(query.exitCode, query.stderr.toString()).toBe(0);
      return JSON.parse(query.stdout.toString());
    };
    expect(run("SELECT id, title FROM pages")).toEqual([{ id: "cf-1", title: "Published minutes" }]);
    expect(run("SELECT * FROM units")).toEqual([{id:"committee", title:"committee", kind:"committee"}]);
    expect(run("SELECT DISTINCT responsible_unit FROM issues WHERE responsible_unit IS NOT NULL"))
      .toEqual([{ responsible_unit: "Organization/committee" }]);
    expect(run("SELECT workgroup, sum(issues)::int AS n FROM workload GROUP BY workgroup ORDER BY workgroup"))
      .toEqual([{workgroup:"FHIR Infrastructure",n:1},{workgroup:"Unassigned",n:4},{workgroup:"committee",n:10}]);
    expect(run("SELECT wg,count(*) AS n FROM ("+baseSQL()+") GROUP BY wg ORDER BY wg"))
      .toEqual([{wg:"FHIR Infrastructure",n:1},{wg:"No work group",n:4},{wg:"committee",n:10}]);
    expect(run("SELECT count(*) AS n FROM ("+baseSQL(false)+") WHERE wg='FHIR Infrastructure'")).toEqual([{n:1}]);
    for (const chart of chartExamples("2026-12-01T00:00:00Z").filter(c => c.inputs.includes("units"))) {
      const rows = run(chart.sql);
      expect(rows.some((r: any) => (r.wg ?? r.team) === "committee")).toBeTrue();
    }
  }, 30000);
  test("project mixed scopes and earlier page versions from one public snapshot", async () => {
    await corpus(db);
    const rows: Record<string, any[]> = {};
    const projects = [...views, revisionView, countsView].map((v) => {
      rows[v.name] = [];
      const project = projector(v);
      return (r: any, past: boolean) => {
        if (v.resource === r.resourceType && (!past || v.history)) project(r, (row) => rows[v.name].push(row));
      };
    });
    let snapshot = "",
      inserted = false;
    await extract(
      db,
      (s) => {
        snapshot = s;
      },
      async (r, past) => {
        if (!inserted) {
          inserted = true;
          await seed(db, [{ scope: "public", resource: page("late", "Late arrival") }]);
        }
        for (const run of projects) run(r, past);
      }
    );
    expect(Date.parse(snapshot)).toBeGreaterThan(0);
    expect(rows.issues.map((x) => x.id)).toEqual(["feedback"]);
    expect(rows.transitions.map((x) => x.issue)).toEqual(["Task/feedback"]);
    expect(rows.pages.map((x) => x.title)).toEqual(["Published minutes"]);
    expect(rows.page_versions.map((x) => x.version_id)).toEqual(["4", "1"]);
    expect(rows.source_revisions.map((x) => x.target)).toEqual(["Composition/cf-1"]);
    expect(rows.view_counts.map((x) => x.target)).toEqual(["Composition/cf-1"]);
    expect(rows.comments).toEqual([]);
    expect(rows.page_links).toEqual([]);
    expect(JSON.stringify(rows)).not.toContain("private-task");
  });
  test.skipIf(!Bun.which("duckdb"))("query actual projected columns from Parquet", async () => {
    await corpus(db);
    const names = ["issues", "transitions", "pages", "page_versions", "view_counts"];
    const selected = [...views, countsView].filter((v) => names.includes(v.name));
    const rows: Record<string, string[]> = {};
    const projects = selected.map((v) => {
      rows[v.name] = [];
      const render = projector(v);
      return (r: any, past: boolean) => {
        if (r.resourceType === v.resource && (!past || v.history))
          render(r, (row) => rows[v.name].push(JSON.stringify(row)));
      };
    });
    await extract(
      db,
      () => {},
      (r, past) => {
        for (const run of projects) run(r, past);
      }
    );
    const commands = [];
    for (const view of selected) {
      const file = view.name + ".ndjson";
      await Bun.write(join(scratch, file), rows[view.name].join("\n") + "\n");
      const cols = Object.keys({ ...view.columns, ...view.child })
        .map((c) => "'" + c + "':'VARCHAR'")
        .join(",");
      commands.push(
        "COPY (SELECT * FROM read_ndjson('" +
          file +
          "',columns={" +
          cols +
          "})) TO '" +
          view.name +
          ".parquet' (FORMAT PARQUET, COMPRESSION ZSTD)"
      );
    }
    commands.push(`select
      (select count(*) from 'issues.parquet') as issues,
      (select count(*) from 'issues.parquet' i join 'transitions.parquet' t on t.issue='Task/'||i.id) as decisions,
      (select count(*) from 'pages.parquet' p join 'page_versions.parquet' v on p.id=v.page_id) as revisions,
      (select sum(views::integer)::integer from 'view_counts.parquet') as opens`);
    const result = Bun.spawnSync(
      ["duckdb", "-no-init", "-batch", "-bail", "-json", ":memory:", "-c", commands.join(";")],
      { cwd: scratch }
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual([{ issues: 1, decisions: 1, revisions: 2, opens: 1 }]);
  });
  test("legacy simulation manifests stay inert even when the document is missing", async () => {
    await seed(db, [{
      scope: "public",
      resource: {
        resourceType: "List",
        id: "stoke-activity-seed-v1",
        status: "current",
        mode: "snapshot",
        entry: [{ item: { reference: "DocumentReference/retired" } }],
      },
    }]);
    const seen: string[] = [];
    await extract(db, () => {}, (r) => { seen.push(r.resourceType); });
    expect(seen).toEqual([]);
  });
});
