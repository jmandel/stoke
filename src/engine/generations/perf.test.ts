import { SQL } from "bun";
import { afterEach, describe, expect, test } from "bun:test";
import { directoryScope } from "../../community/account";
import { SYS_SPACE_KEY } from "../../model";
import { CS_WIKI } from "../../wiki/model";
import { tree } from "../../wiki/engineTree";
import { calendarAccess, scanAgenda } from "../current";
import { transaction } from "../commit";
import { plan } from "../query";
import { communityReader } from "../service/directory";
import { Engine, initialize, invalidateCapabilityCache, scopedRead, seed } from "../store";
import { foldAndAnalyze, upgradePerf } from "./perf";

const url = process.env.ENGINE_TEST_DB;
const active: SQL[] = [];

async function fresh() {
  const name = "perf_opt_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  try {
    await admin.unsafe("create database " + name);
  } finally {
    await admin.close();
  }
  const dsn = new URL(url!);
  dsn.pathname = "/" + name;
  const db = new SQL(dsn.href);
  active.push(db);
  await initialize(db);
  return db;
}

afterEach(async () => {
  await Promise.all(active.splice(0).map((db) => db.close()));
});

describe("SQL & Schema Performance Optimizations (Packs #1 & #2)", () => {
  test.skipIf(!url)("upgradePerf is idempotent, migrates pre-perf Gen-20 DBs, drops dead indexes, folds counts, and analyzes", async () => {
    const db = await fresh();
    const writer = { actor: "tester", scope: "public" };
    await seed(db, [
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t1",
          status: "requested",
          intent: "order",
          description: "Alpha patient issue",
          lastModified: "2025-01-01T00:00:00Z",
          meta: { lastUpdated: "2026-03-01T12:00:00Z" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t2",
          status: "completed",
          intent: "order",
          description: "Beta patient issue",
          lastModified: "2025-06-01T00:00:00Z",
          meta: { lastUpdated: "2026-01-01T12:00:00Z" },
        },
      },
    ]);

    // Simulate a pre-perf Gen-20 database state.
    await db.begin(async (tx) => {
      await tx`set local row_security=off`;
      await tx`drop index if exists public.outline_by_space`;
      await tx`create index outline_by_space on public.indexed_term(slot,system) where code='@outline'`;
      await tx`drop index if exists public.structured_pages_term`;
      await tx`drop index if exists public.collection_response_term`;
      await tx`drop index if exists public.resource_scope_nonpublic`;
      await tx`drop index if exists public.task_all_modified`;
      await tx`drop index if exists public.task_all_updated`;
      await tx`alter table public.task_listing drop column if exists updated_at`;
      await tx`create index if not exists resource_owner_task_owner on public.resource_owner_task (scope, owner_task, key) where owner_task is not null and live`;
      await tx`create index if not exists task_facet_values on public.indexed_term(slot,code,key) include(scope,system,value) where key >= 'Task/' and key < 'Task0' and code not in ('_text','_content','summary')`;
      // Add net-zero uncompacted delta rows (+1 and -1 for the same group).
      await tx`with sample as (select * from public.task_count_delta limit 1)
        insert into public.task_count_delta
        select slot,scope,trackers,statuses,business_status,workgroups,specifications,weight from sample
        union all
        select slot,scope,trackers,statuses,business_status,workgroups,specifications,-weight from sample`;
    });

    const dry = await db.begin("isolation level repeatable read read only", (tx) => upgradePerf(tx, false));
    expect(dry.changed).toBe(false);
    expect(dry.needsOutlineCovering).toBe(true);
    expect(dry.needsStructuredPagesTerm).toBe(true);
    expect(dry.needsCollectionResponseTerm).toBe(true);
    expect(dry.needsResourceScopeNonpublic).toBe(true);
    expect(dry.needsTaskAllModified).toBe(true);
    expect(dry.needsTaskUpdatedColumn).toBe(true);
    expect(dry.needsTaskAllUpdated).toBe(true);
    expect(dry.deadIndexesPresent).toEqual(["resource_owner_task_owner", "task_facet_values"]);

    const installed = await db.begin((tx) => upgradePerf(tx, true));
    expect(installed.changed).toBe(true);
    expect(installed.backfilledUpdatedAt).toBe(2);

    // Second check & install must be clean no-ops.
    const afterCheck = await db.begin("isolation level repeatable read read only", (tx) => upgradePerf(tx, false));
    expect(afterCheck.needsOutlineCovering).toBe(false);
    expect(afterCheck.needsStructuredPagesTerm).toBe(false);
    expect(afterCheck.needsCollectionResponseTerm).toBe(false);
    expect(afterCheck.needsResourceScopeNonpublic).toBe(false);
    expect(afterCheck.needsTaskAllModified).toBe(false);
    expect(afterCheck.needsTaskUpdatedColumn).toBe(false);
    expect(afterCheck.needsTaskAllUpdated).toBe(false);
    expect(afterCheck.deadIndexesPresent).toEqual([]);

    const secondInstall = await db.begin((tx) => upgradePerf(tx, true));
    expect(secondInstall.changed).toBe(false);

    // Verify exact _lastUpdated ordering (t1 updated 2026-03 > t2 updated 2026-01)
    // vs exact modified ordering (t2 modified 2025-06 > t1 modified 2025-01).
    invalidateCapabilityCache(db);
    const engine = new Engine(db, "http://localhost/fhir");
    const grant = { actor: "public", epoch: "1", scopes: ["public"] };
    const byUpdated = await engine.search(grant, "Task?_sort=-_lastUpdated&_count=10&_maxresults=10&_total=accurate");
    expect(byUpdated.entry.map((e: any) => e.resource.id)).toEqual(["t1", "t2"]);
    expect(byUpdated.total).toBe(2);

    const byModified = await engine.search(grant, "Task?_sort=-modified&_count=10&_maxresults=10&_total=accurate");
    expect(byModified.entry.map((e: any) => e.resource.id)).toEqual(["t2", "t1"]);
    expect(byModified.total).toBe(2);

    // Live write must populate updated_at through refresh_task_listing() trigger.
    await transaction(db, writer, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "PUT", url: "Task/t3" },
          resource: {
            resourceType: "Task",
            id: "t3",
            status: "requested",
            intent: "order",
            description: "Gamma patient issue",
            lastModified: "2024-01-01T00:00:00Z",
            meta: { lastUpdated: "2026-05-01T00:00:00Z" },
          },
        },
      ],
    });
    const byUpdatedAfter = await engine.search(grant, "Task?_sort=-_lastUpdated&_count=10");
    expect(byUpdatedAfter.entry.map((e: any) => e.resource.id)).toEqual(["t3", "t1", "t2"]);
  }, 30_000);

  test.skipIf(!url)("EXPLAIN plans hit covering/partial indexes across $profile, $outline, $community, Task sorts, summary:contains, and calendarAccess deduplication", async () => {
    const db = await fresh();
    const items: { scope: string; resource: any }[] = [];
    items.push(
      { scope: "public", resource: { resourceType: "Practitioner", id: "viewer", active: true, name: [{ text: "Viewer" }] } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "target", active: true, name: [{ text: "Target" }] } },
      { scope: "public", resource: { resourceType: "Group", id: "cf-oo", type: "person", actual: true, name: "OO", identifier: [{ system: SYS_SPACE_KEY, value: "OO" }], member: [{ entity: { reference: "Practitioner/viewer" } }] } },
    );
    // Enough rows across tables so PostgreSQL planner uses indexes rather than tiny-table seq scans.
    for (let i = 0; i < 600; i++) {
      const id = String(i).padStart(4, "0");
      items.push({
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-" + id,
          status: i % 2 === 0 ? "completed" : "requested",
          intent: "order",
          description: i % 15 === 0 ? `Patient workflow issue ${id}` : `Unrelated technical ticket ${id}`,
          lastModified: new Date(Date.UTC(2025, 0, 1) + i * 3600_000).toISOString(),
          meta: { lastUpdated: new Date(Date.UTC(2026, 0, 1) + (600 - i) * 3600_000).toISOString() },
        },
      });
    }
    for (let i = 0; i < 200; i++) {
      const id = String(i).padStart(4, "0");
      items.push({
        scope: "public",
        resource: {
          resourceType: "Composition",
          id: "pg-" + id,
          type: { coding: [{ system: CS_WIKI, code: "wiki-page" }] },
          subject: { reference: "Group/cf-oo" },
          title: `Page ${id}`,
          status: "final",
          date: "2026-02-01",
          author: [{ reference: "Practitioner/viewer" }],
        },
      });
    }
    for (let i = 0; i < 40; i++) {
      const id = String(i).padStart(3, "0");
      items.push({
        scope: directoryScope,
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-" + id,
          practitioner: { reference: i === 0 ? "Practitioner/target" : "Practitioner/viewer" },
          code: [{ text: "Co-Chair" }],
        },
      });
    }
    items.push({
      scope: directoryScope,
      resource: {
        resourceType: "List",
        id: "dir-target",
        status: "current",
        mode: "working",
        entry: [{ item: { reference: "Practitioner/target" } }],
      },
    });
    await seed(db, items, 256);
    await db`vacuum analyze resource, revision, indexed_term, task_listing, task_count_delta`;

    const explain = async (sql: string, values: any[] = [], asReader = true) => {
      const run = async (tx: any) => {
        const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, values);
        return rows.map((r: any) => r["QUERY PLAN"]).join("\n");
      };
      if (asReader) {
        return scopedRead(db, { actor: "public", epoch: "1", scopes: ["public"] }, (tx) => run(tx));
      }
      return db.begin("isolation level repeatable read read only", run);
    };

    // 1. $profile UNION hits exact_term (no BitmapOr on indexed_term_pkey)
    const profilePlan = await explain(
      `with matched as (
        select $1::text collate "C" as key
        union
        select t.key from term t
        where t.scope=$2 and t.code='practitioner'
          and t.folded_digest=md5(lower($1))::uuid and t.value=$1
          and t.key>='PractitionerRole/' and t.key<'PractitionerRole0'
        union
        select t.key from term t
        where t.scope=$2 and t.code='item'
          and t.folded_digest=md5(lower($1))::uuid and t.value=$1
          and t.key>='List/' and t.key<'List0'
      )
      select v.body from matched m
      join resource r on r.key=m.key
      join revision v on v.key=r.key and v.version=r.current_version
      where r.scope=$2 and not r.deleted
      order by r.key`,
      ["Practitioner/target", directoryScope],
      false,
    );
    expect(profilePlan).toContain("exact_term");
    expect(profilePlan).not.toContain("indexed_term_pkey");

    // 2. Group/:id/$outline hits outline_by_space Index Only Scan
    const outlinePlan = await explain(
      `select (
        select coalesce(string_agg(value, ',' order by key), '')
        from term where code='@outline' and system=$1
      ) as entries from resource where key=$2 and not deleted`,
      ["cf-oo", "Group/cf-oo"],
      true,
    );
    expect(outlinePlan).toContain("Index Only Scan using outline_by_space");
    const outlineJson = JSON.parse(await tree(db, "cf-oo"));
    expect(outlineJson).toHaveLength(200);

    // 3. $community hits resource_scope_nonpublic
    const communityPlan = await explain(
      `select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
       where r.scope=$1 and not r.deleted order by r.key`,
      [directoryScope],
      false,
    );
    expect(communityPlan).toContain("resource_scope_nonpublic");

    // 4. Task?_sort=-modified (all statuses) hits task_all_modified Index Only Scan
    const modQuery = plan(
      "Task",
      new URLSearchParams({ _sort: "-modified", _count: "20", _maxresults: "20", _total: "none" }),
      undefined,
      true,
      { foldedStrings: true, taskSpaces: true, taskUpdated: true },
    );
    const modPlan = await explain(modQuery.sql, modQuery.values, true);
    expect(modPlan).toContain("Index Only Scan using task_all_modified");

    // 5. Task?_sort=-_lastUpdated hits task_all_updated Index Only Scan (no owner_terms SubPlan!)
    const updQuery = plan(
      "Task",
      new URLSearchParams({ _sort: "-_lastUpdated", _count: "20", _maxresults: "20", _total: "none" }),
      undefined,
      true,
      { foldedStrings: true, taskSpaces: true, taskUpdated: true },
    );
    const updPlan = await explain(updQuery.sql, updQuery.values, true);
    expect(updPlan).toContain("Index Only Scan using task_all_updated");
    expect(updPlan).not.toContain("owner_terms");

    // 6. Task?summary:contains=patient&_sort=-modified reuses title_hits directly (no task_listing_pkey loop)
    const sumQuery = plan(
      "Task",
      new URLSearchParams({ "summary:contains": "patient", _sort: "-modified", _count: "20" }),
      undefined,
      true,
      { foldedStrings: true, taskSpaces: true, taskUpdated: true },
    );
    expect(sumQuery.sql).toContain("public.title_hits('summary'");
    expect(sumQuery.sql).not.toContain("public.title_keys(");
    const engine = new Engine(db, "http://localhost/fhir");
    const sumRes = await engine.search(
      { actor: "public", epoch: "1", scopes: ["public"] },
      "Task?summary:contains=patient&_sort=-modified&_count=20",
    );
    expect(sumRes.total).toBe(40);
    expect(sumRes.entry[0].resource.description).toContain("Patient workflow issue 0585");

    // 7. $community in-process cache + invalidation + active viewer check
    const origin = "https://stoke.example";
    const req = (path: string) =>
      new Request(origin + path, {
        headers: { host: "stoke.example", "sec-fetch-site": "same-origin" },
      });
    const serve = communityReader(db, async () => ({ practitioner: "viewer", method: "picked" }), origin, false);
    const firstComm = await serve(req("/fhir/Practitioner/$community"));
    expect(firstComm.status).toBe(200);
    const firstBody = await firstComm.text();

    // Mutate identity-directory directly without invalidating: warm cache serves cached JSON.
    await db`update revision set body=replace(body,'Co-Chair','Lead') where key='PractitionerRole/pr-000'`;
    const cachedComm = await serve(req("/fhir/Practitioner/$community"));
    expect(cachedComm.status).toBe(200);
    expect(await cachedComm.text()).toBe(firstBody);

    // After invalidate(), fresh payload reflects the update.
    serve.invalidate();
    const freshComm = await serve(req("/fhir/Practitioner/$community"));
    expect(freshComm.status).toBe(200);
    expect(await freshComm.text()).toContain("Lead");

    // Deactivating the viewer immediately returns 403 even with a warm $community cache!
    await db`update revision set body=replace(body,'"active":true','"active":false') where key='Practitioner/viewer'`;
    expect((await serve(req("/fhir/Practitioner/$community"))).status).toBe(403);
    await db`update revision set body=replace(body,'"active":false','"active":true') where key='Practitioner/viewer'`;

    // 8. calendarAccess + scanAgenda deduplicates Group?member= while returning exact groups
    const actor = { practitioner: "viewer", method: "picked" as const };
    const agenda = await scanAgenda(
      db,
      (tx) => calendarAccess(tx, actor, false),
      actor,
      () => undefined,
      { earliest: Date.UTC(2026, 0, 1), until: Date.UTC(2026, 2, 1) },
    );
    expect(agenda.groups.map((g: any) => g.id)).toEqual(["cf-oo"]);

    // Verify foldAndAnalyze compacts cleanly and leaves task_count_delta small.
    await foldAndAnalyze(db);
    const [deltaCount] = await db`select count(*)::int as n from public.task_count_delta`;
    expect(deltaCount.n).toBe(2);
  }, 30_000);
});
