import { requireGeneration } from "../generations";
import { SQL } from "bun";
import { test, describe, expect, afterEach, beforeEach } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { extract } from "./index";
import { initialize, seed } from "../store";
import { append, commitDecision } from "../commit";
import { decisionFixtures } from "../decisions";
import { pageComposition, markdownToSections } from "../../wiki/model";
import { archivedAs } from "../../wiki/archive";
import { chunk, seedId } from "../../analytics/archive";
import { revisionList, revisionView } from "../../analytics/revisions";
import { counter, countsView } from "../../analytics/counts";
import { history, auditView } from "../../analytics/history";
import { projector } from "../../analytics/project";
import { views } from "../../analytics/catalog";
import { EXT } from "../../model";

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
  const doc = chunk(
    [task, privateTask].flatMap((r) =>
      [...history(r, Date.parse("2028-01-01T00:00:00Z"))]
        .filter((e) => e.meta.tag[1].code === "synthetic")
        .map((e) => JSON.stringify(e))
    )
  );
  const manifest = {
    resourceType: "List",
    id: seedId,
    status: "current",
    mode: "snapshot",
    entry: [{ item: { reference: "DocumentReference/" + doc.id } }],
  };
  await seed(
    db,
    [
      pub,
      archived,
      tagged,
      deleted,
      doc,
      manifest,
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
    for (const entry of [...catalog.views, ...catalog.reports]) {
      expect(Bun.file(join(scratch, generation, entry.name + ".parquet")).size).toBe(entry.bytes);
    }
  }, 30000);
  test("project mixed scopes and earlier page versions from one public snapshot", async () => {
    await corpus(db);
    const rows: Record<string, any[]> = {};
    const projects = [...views, revisionView, countsView, auditView].map((v) => {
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
    expect(rows.activity.length).toBeGreaterThan(0);
    expect(rows.activity.every((x) => x.target === "Task/feedback")).toBe(true);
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
  test("refuse an incomplete public activity set", async () => {
    const doc = chunk([]);
    await seed(db, [
      { scope: "admin", resource: doc },
      {
        scope: "public",
        resource: {
          resourceType: "List",
          id: seedId,
          status: "current",
          mode: "snapshot",
          entry: [{ item: { reference: "DocumentReference/" + doc.id } }],
        },
      },
    ]);
    await expect(
      extract(
        db,
        () => {},
        () => {}
      )
    ).rejects.toThrow("Incomplete public activity");
  });
});
