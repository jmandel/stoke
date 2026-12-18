import { EXT } from "../../model";
import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { plan } from "../query";
import { type Access, Engine, initialize, scopedRead, seed } from "../store";
import { transaction } from "../commit";
import { verifyIndex } from "../archive";
import {
  installGenerations,
  rebuildGeneration,
  rollbackGeneration,
  pruneGenerations,
  requireGeneration,
  discardBuild,
} from "./index";

const url = process.env.ENGINE_TEST_DB;
const actor = { actor: "test", epoch: "1", scopes: ["public"] };
const writer = { actor: "test", scope: "public" };
const person = (id: string, family = id) => ({ resourceType: "Practitioner", id, name: [{ family }] });
const put = (id: string, family: string) => ({
  request: { url: "Practitioner/" + id, method: "PUT" },
  resource: person(id, family),
});
const bundle = (...entry: any[]) => ({ resourceType: "Bundle", type: "transaction", entry });

describe.skipIf(!url)("Extraction generation lifecycle", () => {
  let db: SQL, engine: Engine;
  async function state() {
    return (await db`select * from index_state`)[0];
  }
  async function fresh() {
    const name = "generations_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(url!);
    try {
      await admin.unsafe("create database " + name);
    } finally {
      await admin.close();
    }
    const target = new URL(url!);
    target.pathname = "/" + name;
    return new SQL(target.href);
  }
  beforeEach(async () => {
    db = await fresh();
    await initialize(db);
    engine = new Engine(db, "http://localhost/fhir");
    await seed(
      db,
      ["b", "c", "d"].map((id) => ({ scope: id === "d" ? "admin" : "public", resource: person(id) }))
    );
  });
  afterEach(async () => {
    await db.close();
  });

  test("communication links preserve authorized child correlation, pinned targets and parent multiplicity", async () => {
    const comment = (id: string, parents: string[], sender?: string, text?: string) => ({
      resourceType: "Communication",
      id,
      status: "completed",
      partOf: parents.map(target => ({ reference: "Task/" + target })),
      ...(sender && { sender: { reference: "Practitioner/" + sender } }),
      ...(text && { payload: [{ contentString: text }] }),
    });
    await seed(db, [
      ...["x", "y", "z", "secret"].map(id => ({
        scope: id === "secret" ? "admin" : "public",
        resource: { resourceType: "Task", id, status: "requested", intent: "order" },
      })),
      { scope: "public", resource: comment("first", ["x/_history/1", "x", "y", "secret"], "b/_history/1") },
      { scope: "public", resource: comment("second", ["x"], "c", "quorum") },
      { scope: "public", resource: comment("third", ["z"], undefined, "quorum") },
      { scope: "admin", resource: comment("hidden", ["y"], "b", "quorum") },
      { scope: "authority", resource: comment("policy", ["z"], "b", "quorum") },
    ]);
    const sql = await Bun.file(import.meta.dir + "/../search/communication-links.sql").text();
    await db.begin(async tx => { await tx.unsafe(sql).simple(); });
    const edge = "_has:Communication:part-of";
    const sender = edge + ":sender";
    const independent = { [sender]: "Practitioner/b", [edge + ":_content"]: "quorum" };
    const correlated = { _filter: edge + "[sender re Practitioner/b and _content match quorum]" };
    const both = { ...actor, scopes: ["public", "admin"] };
    const queries = [
      independent, correlated,
      { [sender]: "Practitioner/b" },
      { [sender]: "Practitioner/b/_history/1" },
      { [sender]: "Practitioner/b,Practitioner/c" },
      { [sender + ":Practitioner"]: "b" },
      { [sender + ":not"]: "Practitioner/b" },
      { [sender + ":missing"]: "true" },
      { [sender + ":Practitioner.family"]: "b" },
      { [edge + ":_content"]: "quorum" },
      { _filter: edge + "[sender re Practitioner/b or sender re Practitioner/c]" },
      { _filter: edge + "[sender re Practitioner/b or _content match quorum]" },
      { _filter: edge + "[sender re Practitioner/b and status eq completed]" },
    ];
    for (const grant of [actor, both, { ...both, only: ["Communication/hidden"] }, { ...both, only: ["Task/secret"] }]) {
      await scopedRead(db, grant, async (tx, _grant, _stamp, _version, indexes) => {
        expect(indexes.communicationLinks).toBe(true);
        for (const params of queries) {
          const run = async (communicationLinks: boolean) => {
            const search = new URLSearchParams({ ...params, _sort: "-modified,_id", _count: "50", _maxresults: "50", _total: "accurate" });
            const q = plan("Task", search, undefined, true, { ...indexes, communicationLinks });
            expect(q.sql.includes("communication_link")).toBe(communicationLinks);
            const rows = await tx.unsafe<{key: string; version: number; total: number}[]>(q.sql, q.values);
            return rows.map(row => [row.key, row.version, row.total]);
          };
          expect(await run(true)).toEqual(await run(false));
        }
      });
    }
    const ids = async (grant: Access, params: Record<string,string>) =>
      (await engine.search(grant, "Task?" + new URLSearchParams({ ...params, _sort: "_id" }))).entry.map(e => e.resource.id);
    expect(await ids(actor, independent)).toEqual(["x"]);
    expect(await ids(actor, correlated)).toEqual([]);
    expect(await ids(both, correlated)).toEqual(["y"]);
    expect(await ids(actor, { [sender]: "Practitioner/b" })).toEqual(["x", "y"]);
    expect(await ids(both, { [sender + ":missing"]: "true" })).toEqual(["z"]);
    // Cross the candidate edge budget. A broad word visits children,
    // a rare one visits parents. Both paths must respect the same grants.
    await seed(db, Array.from({ length: 1035 }, (_, i) => ({
      scope: "public", resource: comment("many-" + i, [i < 1025 ? "y" : "z"], "c", "discussion"),
    })));
    for (const [text, expected] of [["discussion", ["y"]], ["quorum", ["x"]], ["absent", []]] as const) {
      expect(await ids(actor, { ...independent, [edge + ":_content"]: text })).toEqual([...expected]);
    }
    expect(await ids(both, independent)).toEqual(["x", "y"]);
    expect(await ids(actor, correlated)).toEqual([]);
  });

  test("independent reverse chains can seek both parent spellings under row policies", async () => {
    const base = "http://localhost/fhir";
    const link = (id: string, reference: string, sender: string, text: string, scope = "public") => ({
      scope, resource: {
        resourceType: "Communication", id, status: "completed",
        partOf: [{ reference }], sender: { reference: "Practitioner/" + sender },
        payload: [{ contentString: text }],
      },
    });
    await seed(db, [
      ...["a", "b", "c", "d"].map(id => ({
        scope: "public", resource: { resourceType: "Task", id, status: "requested", intent: "order" },
      })),
      ...["a", "b", "c", "d"].map(id => link("seed-" + id, "Task/" + id, "b", "intro")),
      link("local", base + "/Task/a/_history/1", "c", "quorum"),
      link("relative", "Task/b", "c", "quorum"),
      link("external", "http://elsewhere/fhir/Task/c", "c", "quorum"),
      link("hidden", base + "/Task/d", "c", "quorum", "admin"),
      ...Array.from({ length: 1100 }, (_, i) => link("other-" + i, "Task/other-" + i, "c", "intro")),
    ]);
    const install = await Bun.file(import.meta.dir + "/../search/communication-links.sql").text();
    await db.begin(async tx => { await tx.unsafe(install).simple(); });
    await db`analyze communication_link`;
    const search = new URLSearchParams({
      "_has:Communication:part-of:sender": "Practitioner/b",
      "_has:Communication:part-of:_content": "quorum",
      _sort: "_id", _count: "50", _maxresults: "50", _total: "accurate",
    });
    await scopedRead(db, actor, async (tx, _grant, _stamp, _version, indexes) => {
      const q = plan("Task", search, undefined, true, { ...indexes, base });
      const rows = await tx.unsafe<{key: string; total: number}[]>(q.sql, q.values);
      expect(rows.map(r => r.key)).toEqual(["Task/a", "Task/b"]);
      expect(Number(rows[0].total)).toBe(2);
      // Check index eligibility independently of the planner's cost
      // preference on this small fixture. A slot-only lookup still scans
      // every link per parent and must fail this check.
      await tx`set local enable_seqscan=off`;
      const explain = await tx.unsafe<{"QUERY PLAN": string}[]>("explain " + q.sql, q.values);
      expect(explain.some(row => /Index Cond: .*parent =/.test(row["QUERY PLAN"]))).toBe(true);
    });
  });

  test("reference edges follow terms through delegated reads, updates, moves and slot switches", async () => {
    const task = (id: string) => ({ resourceType: "Task", id, status: "requested", intent: "order" });
    const comment = (id: string, sender: string, target: string) => ({
      resourceType: "Communication",
      id,
      status: "completed",
      sender: { reference: "Practitioner/" + sender },
      partOf: [{ reference: "Task/" + target }],
      payload: [{ contentString: "quorum" }],
    });
    await seed(db, [
      { scope: "public", resource: task("x") },
      { scope: "public", resource: task("y") },
      { scope: "public", resource: comment("first", "b", "x/_history/1") },
      { scope: "admin", resource: comment("hidden", "b", "y") },
      { scope: "admin", resource: comment("other", "c", "x") },
      { scope: "authority", resource: comment("policy", "b", "y") },
    ]);
    const both = { ...actor, scopes: ["public", "admin"] };
    const query =
      "Task?" +
      new URLSearchParams({
        _filter: "_has:Communication:part-of[sender re Practitioner/b and _content match quorum]",
        _sort: "_id",
      });
    const matches = async (grant: typeof actor & { only?: string[] }) =>
      (await engine.search(grant, query)).entry.map((e) => e.resource.id);
    expect(await matches(actor)).toEqual(["x"]);
    expect(await matches(both)).toEqual(["x", "y"]);
    const migration = await Bun.file(import.meta.dir + "/../search/reference-edge.sql").text();
    await db.begin(async (tx) => {
      await tx.unsafe(migration).simple();
    });
    expect(await matches(actor)).toEqual(["x"]);
    expect(await matches(both)).toEqual(["x", "y"]);
    const links = await Bun.file(import.meta.dir + "/../search/communication-links.sql").text();
    await db.begin(async tx => { await tx.unsafe(links).simple(); });
    async function parity(expected = 6) {
      const [delta] = await db`select count(*)::int n from (
        (table communication_link except all table communication_link_terms)
        union all (table communication_link_terms except all table communication_link)
      ) d`;
      expect(delta.n).toBe(0);
      const [{ differences }] = await db`with refs as (
        select slot,key,ordinal,scope,code,value,folded_digest from indexed_term where code in ('sender','part-of')
      ), edges as (select slot,key,ordinal,scope,code,value,folded_digest from reference_edge)
      select count(*)::int differences from (
        (table refs except all table edges) union all (table edges except all table refs)
      ) delta`;
      expect(differences).toBe(0);
      const linksVisible = await scopedRead(
        db,
        { ...both, scopes: [...both.scopes, "authority"] },
        async (tx) => tx`select key from communication_link order by key,ordinal`
      );
      expect(linksVisible.length).toBe(expected / 2);
      expect(linksVisible.some((r: { key: string }) => r.key === "Communication/policy")).toBe(false);
      const visible = await scopedRead(
        db,
        { ...both, scopes: [...both.scopes, "authority"] },
        async (tx) => tx`select key from reference_edge order by key,ordinal`
      );
      expect(visible.length).toBe(expected);
      expect(visible.some((r: { key: string }) => r.key === "Communication/policy")).toBe(false);
    }
    await parity();
    expect(await matches(actor)).toEqual(["x"]);
    expect(await matches(both)).toEqual(["x", "y"]);
    expect(await matches({ ...both, only: ["Communication/other"] })).toEqual(["x"]);
    expect(await matches({ ...both, only: ["Communication/hidden"] })).toEqual(["x", "y"]);
    await db.begin(async (tx) => {
      await tx`savepoint undo`;
      await tx`update indexed_term set value='Task/y' where key='Communication/first' and code='part-of'`;
      const [edge] = await tx`select value from reference_edge where key='Communication/first' and code='part-of'`;
      expect(edge.value).toBe("Task/y");
      await tx`rollback to undo`;
    });
    await parity();
    await transaction(
      db,
      writer,
      bundle({
        request: { method: "PUT", url: "Communication/first" },
        resource: comment("first", "c", "x"),
      })
    );
    await parity();
    expect(await matches(actor)).toEqual([]);
    expect(await matches(both)).toEqual(["y"]);
    await db.begin(async (tx) => {
      await tx`set constraints revision_key_scope_fkey,term_key_scope_fkey deferred`;
      await tx`update resource set scope='admin' where key='Communication/first'`;
      await tx`update indexed_term set scope='admin' where key='Communication/first'`;
      await tx`update revision set scope='admin' where key='Communication/first'`;
    });
    await parity();
    await rebuildGeneration(db);
    await parity();
    expect(await matches({ ...both, only: [] })).toEqual([]);
    await rollbackGeneration(db);
    await parity();
    expect(await matches(both)).toEqual(["y"]);
    await transaction(
      db,
      { ...writer, scope: "admin" },
      bundle({ request: { method: "DELETE", url: "Communication/hidden" } })
    );
    expect(await matches(both)).toEqual([]);
    const [count] = await db`select count(*)::int n from reference_edge e join index_state i on e.slot=i.active
      where e.key='Communication/hidden'`;
    expect(count.n).toBe(0);
    await parity(4);
    await pruneGenerations(db);
    await parity(4);
  });

  test("deferred listings use the final terms in each generation and stay inside the transaction", async () => {
    const initial = await state();
    await db.begin(async tx => {
      await requireGeneration(tx, true);
      // Force multiple batches from one statement. Existing Practitioner
      // heads must never enter the Task projection.
      await tx`insert into resource(key,kind,scope,current_version)
        select 'Task/b-'||i, 'Task', case when i%2=0 then 'public' else 'admin' end, 1
        from generate_series(1,2050) i`;
      await tx`insert into revision(key,version,scope,body)
        select key,1,scope,'{}' from resource where kind='Task'`;
      await tx`insert into term(key,scope,ordinal,code,value)
        select key,scope,0,'status','requested' from resource where kind='Task'`;
      // A second slot shares keys with the first but has different terms.
      const [{slot}] = await tx`insert into index_build(definition) values ('staged') returning slot`;
      await tx`insert into index_head(slot,key,version)
        select ${slot},key,1 from resource where kind='Task'`;
      await tx`insert into indexed_term(slot,key,scope,ordinal,code,value)
        select ${slot},key,scope,0,'status','draft' from resource where kind='Task'`;
      await tx`savepoint edits`;
      await tx`update resource set current_version=2 where key='Task/b-1'`;
      await tx`rollback to edits`;
      await tx`update resource set current_version=2 where key='Task/b-2'`;
      await tx`insert into revision(key,version,scope,body) values ('Task/b-2',2,'public','{}')`;
      await tx`update term set value='completed' where key='Task/b-2'`;
      expect((await tx`select count(*)::int n from task_listing`)[0].n).toBe(0);
      await tx`set constraints all immediate`;
      expect((await tx`select count(*)::int n from task_listing_batch`)[0].n).toBe(0);
      const [counts] = await tx`select count(*)::int n,
        count(*) filter(where slot=${slot} and statuses='{draft}' and version=1)::int staged,
        count(*) filter(where slot=${initial.active} and statuses='{requested}' and version=1)::int original,
        count(*) filter(where slot=${initial.active} and key='Task/b-2' and
          statuses='{completed}' and version=2)::int edited from task_listing`;
      expect(counts).toEqual({n:4100,staged:2050,original:2049,edited:1});
    });
    const page = await engine.search(actor, "Task?status=requested&_summary=count");
    expect(page.total).toBe(1024);
    expect((await db`select has_table_privilege('engine_reader','task_listing_batch','SELECT') as allowed`)[0].allowed).toBe(false);
  }, 15000);

  test("identifier chains respect visibility and versioned references", async () => {
    const task = (id:string) => ({resourceType:"Task", id, intent:"order", status:"requested"});
    await seed(db, ["public","ops"].map(scope=>({scope,resource:{
      ...task(scope), identifier:[{system:"urn:keys",value:"target"},{system:"urn:else",value:"other"}]
    }})));
    await seed(db, ["public","public/_history/1","ops","ops/_history/1"].map((id,i)=>({
      scope:"public",resource:{...task("child"+i),partOf:[{reference:"Task/"+id}]}
    })));
    const visible = ["child0","child1"];
    const cases: [string,string[]][] = [
      ["part-of:Task.identifier=target",visible],
      ["part-of.identifier=urn:keys|target",visible],
      ["part-of.identifier=urn:else|target",[]],
      ["part-of.identifier=TARGET",[]],
      ["part-of:Task._id=public,ops",visible],
      ["_filter=part-of.identifier eq TARGET",visible],
      ["_filter=part-of.identifier exact TARGET",[]],
      ["_filter=part-of.identifier exact urn:keys|target",visible],
      ["_filter=part-of._id eq ops",[]],
    ];
    for (const [predicate, expected] of cases) {
      for (const total of ["none","accurate"]) {
        const result = await engine.search(actor,"Task?"+predicate+"&_sort=-modified,_id&_count=6&_maxresults=6&_total="+total);
        expect(result.entry.map((e:any)=>e.resource.id)).toEqual(expected);
        if (total === "accurate") expect(result.total).toBe(expected.length);
      }
    }
    const both = { ...actor, scopes:["public","ops"] };
    const result = await engine.search(both,"Task?_filter=part-of.identifier eq TARGET&_sort=_id");
    expect(result.entry.map((e:any)=>e.resource.id)).toEqual([...visible,"child2","child3"]);
  });

  test("workbench orders match term sorts across directions, updates and repeated codings", async () => {
    const task = (id:string, reverse=false) => ({
      resourceType:"Task", id, intent:"order", status:reverse?"completed":"requested",
      priority:reverse?"stat":"urgent", description:reverse?"Alpha":"beta",
      authoredOn: reverse?"2025-03":"2025",
      restriction:{period:{end:reverse?"2026-04-02":"2026-04-01"}},
      identifier:(reverse?["B","C"]:["A","Z"]).map(value=>({value})),
      code:{coding:(reverse?["B","D"]:["A","X"]).map(code=>({code}))},
    });
    await seed(db, [task("first"),task("second",true),{resourceType:"Task",id:"missing",intent:"order",status:"draft"}]
      .map(resource=>({scope:"public",resource})));
    async function compare() {
      for (const field of ["priority-order","status-order","authored-on","due","summary","identifier","code","priority-order,summary"])
        for (const dir of ["","-"]) {
          const path = "Task?_sort="+dir+field+",_id&_count=3&_total=accurate&_maxresults=3";
          const full = await engine.search(actor,path+"&_summary=false");
          const compact = await engine.search(actor,path);
          expect(compact.total).toBe(3);
          expect(compact.entry).toEqual(full.entry);
        }
    }
    await compare();
    await transaction(db,writer,bundle({request:{url:"Task/first",method:"PUT"},resource:task("first",true)}));
    await compare();
  });

  test("indexed tracker orders count disjoint arms, respect grants and keep exact deep pages", async () => {
    const ddl = await Bun.file(import.meta.dir + "/../search/task-orders.sql").text();
    const path = "Task?tracker=Basic/board&status:not=completed,cancelled&_total=accurate&_maxresults=5&_count=5&_sort=";
    async function checkPlan(installed: boolean) {
      await scopedRead(db, actor, async (_tx, _grant, _stamp, _snapshot, indexes) => {
        expect(indexes.taskOrders).toBe(installed);
        expect(indexes.taskTextOrders).toBe(installed);
        for (const sort of ["priority-order", "status-order,_id", "-authored-on", "due", "summary", "identifier,_id", "-identifier", "-summary", "-due", "due,summary"]) {
          const params = new URL(path + sort, "http://test/").searchParams;
          const q = plan("Task", params, undefined, true, indexes);
          expect(!!q.groupedTotal).toBe(installed && !["-summary", "-identifier", "-due", "due,summary"].includes(sort));
          expect(plan("Task", params, undefined, false, indexes).groupedTotal).toBeUndefined();
        }
      });
    }
    await checkPlan(false);
    await db.begin(async tx => { await tx.unsafe(ddl).simple(); });
    await db`update index_state set stamp=gen_random_uuid()`;
    await checkPlan(true);
    await seed(db, ["board","other"].map(id => ({scope:"public",resource:{resourceType:"Basic",id,code:{text:"tracker"}}})));
    // Two uncompressible strings share a long prefix. The suffix must
    // decide the order. Also cover exactly 512 bytes, repeats and nulls.
    const prefix = "a" + Array.from({ length: 100 }, () => crypto.randomUUID()).join("");
    const labels = [prefix + "Z", prefix + "A", "a", "é".repeat(256), "é".repeat(257)];
    const task = (i: number, status = "requested") => ({
      resourceType:"Task", id:"x"+i, intent:"order", status,
      priority:i%3 ? "urgent" : "routine", authoredOn:i%4 ? "2025" : "2024",
      ...(i % 17 ? {
        description: labels[i % labels.length],
        identifier: [{value:"zz"}, {value:labels[i % labels.length]}],
      } : {}),
      ...(i%5 ? {restriction:{period:{end:"2026-05-01"}}} : {}),
      extension:(i%79 ? ["board"] : ["board/_history/1","other"]).map(id =>
        ({url: EXT.issueTracker, valueReference: {reference:"Basic/"+id}})),
    });
    await seed(db, Array.from({length:530}, (_, i) => ({scope:i<512 ? "public":"ops",resource:task(i)})));
    const all = {...actor, scopes:["public","ops"]};
    // 512 public matches fit the probe. The complete grant exceeds
    // it even in the singleton arm. The delegated reader needs key RLS.
    const cases: [Access, number][] = [[actor,512],[all,530],[{...all,only:["Task/x529"]},513]];
    for (const [reader,total] of cases) {
      for (const sort of ["priority-order", "status-order,_id", "-authored-on", "due,_id", "summary,_id", "identifier,_id"]) {
        for (const offset of [0,100,508,520,600]) {
          const query = path + sort + "&_offset=" + offset;
          const full = await engine.search(reader,query+"&_summary=false");
          const page = await engine.search(reader,query);
          expect(page.total).toBe(total);
          expect(page.entry).toEqual(full.entry);
        }
      }
    }
    await transaction(db,writer,bundle({request:{url:"Task/x0",method:"PUT"},resource:task(0,"completed")}));
    expect((await engine.search(actor,path+"due")).total).toBe(511);
    expect((await engine.search(all,path+"due")).total).toBe(529);
  }, 30000);

  test("tracker lists respect permissions, current status, rebuild, rollback and deletion", async () => {
    const task = (id: string, status = "requested") => ({
      resourceType: "Task", id, intent: "order", status,
      extension: (id === "a1" ? ["Basic/one"] : ["Basic/one/_history/1","Basic/two"]).map(reference =>
        ({url: EXT.issueTracker, valueReference: {reference}})),
    });
    await seed(db, ["one","two"].map(id => ({scope:"public",resource:{resourceType:"Basic",id,code:{text:"tracker"}}})));
    await seed(db, ["public","ops","ops"].map((scope,i)=>({scope,resource:task("a"+i)})));
    const grant = {...actor, scopes:["public","ops"], only:["Task/a1"]};
    const list = async () => {
      const base = "Task?tracker=Basic/one&status:not=completed,cancelled&_sort=-modified,_id";
      const result = await engine.search(grant,base);
      for (const reader of [actor,grant,{...grant,only:[]},{...actor,scopes:["public","ops"]}]) {
        const facets = base + "&_facet=status,business-status";
        const direct = await engine.search(reader, facets + "&_summary=false");
        const count = await engine.search(reader, facets + "&_summary=count");
        expect(count.total).toEqual(direct.total);
        expect(count.meta).toEqual(direct.meta);
      }
      // Even when another reader has just fetched the same query, public
      // windows must follow commits, tombstones and generation switches.
      const publicWindow = await engine.search(actor,base+"&_count=1&_maxresults=1&_total=accurate");
      expect(publicWindow.entry).toEqual((await engine.search(actor,base+"&_summary=false")).entry);
      expect(publicWindow.total).toBe(publicWindow.entry.length);
      // _summary=false intentionally takes the general search path.
      expect(result.entry).toEqual((await engine.search(grant,base+"&_summary=false")).entry);
      const window = await engine.search(grant, base + "&_count=1&_maxresults=1&_total=accurate&_offset=1");
      expect(window.total).toEqual(result.total);
      expect(window.entry).toEqual(result.entry.slice(1,2));
      return result.entry.map((e:any)=>e.resource.id);
    };
    expect(await list()).toEqual(["a0","a1"]);
    await rebuildGeneration(db);
    expect(await list()).toEqual(["a0","a1"]);
    const request = {url:"Task/a0",method:"PUT"};
    await transaction(db,writer,bundle({request,resource:task("a0","completed")}));
    expect(await list()).toEqual(["a1"]);
    await rollbackGeneration(db);
    expect(await list()).toEqual(["a1"]);
    await transaction(db,writer,bundle({request,resource:task("a0")}));
    expect(await list()).toEqual(["a0","a1"]);
    await transaction(db,writer,bundle({request:{url:"Task/a0",method:"DELETE"}}));
    expect(await list()).toEqual(["a1"]);
  });

  test("count compaction retains concurrent changes and isolates private scopes and raw deltas", async () => {
    const task = (id: string, status="requested") => ({resourceType:"Task", id, intent:"order", status});
    const count = async (status: string) =>
      (await engine.search(actor, "Task?_summary=count&status=" + status)).total;
    const write = (id: string, status="requested") =>
      transaction(db,writer,bundle({request:{url:"Task/"+id,method:"PUT"},resource:task(id,status)}));
    await seed(db,[{scope:"public",resource:task("one")},{scope:"ops",resource:task("two")}]);
    await db.begin(async tx => {
      await tx`select fold_task_counts()`;
      // This commit uses another connection before the fold becomes visible.
      await write("one","completed");
      expect(await count("requested")).toBe(0);
      expect(await count("completed")).toBe(1);
    });
    expect(await count("requested")).toBe(0);
    expect(await count("completed")).toBe(1);
    await write("three","completed");
    expect(await count("completed")).toBe(2);
    await db`select fold_task_counts()`;
    await db`select fold_task_counts()`;
    expect(await count("completed")).toBe(2);
    const allowed = await db`select has_table_privilege('engine_reader','task_count_delta','SELECT') as raw,
      has_function_privilege('engine_reader','fold_task_counts()','EXECUTE') as fold`;
    expect(allowed[0]).toEqual({raw:false, fold:false});
    const visible = (who: typeof actor & {only?:string[]}) =>
      scopedRead(db,who,async tx=>Array.from(await tx`select scope,weight::int from task_counts`));
    expect(await visible(actor)).toEqual([{scope:"public", weight:2}]);
    expect(await visible({...actor,scopes:["public","ops"],only:["Task/two"]})).toEqual([]);
  });

  test("Task space comparisons preserve repeated, versioned and restricted targets across generation switches", async () => {
    const task = (id: string, ...refs: string[]) => ({
      resourceType: "Task", id, status: "requested", intent: "order", description: "Test - scope",
      ...(refs.length ? { extension: refs.map(reference => ({ url: EXT.issueSpace, valueReference: { reference } })) } : {}),
    });
    await seed(db, [
      { scope: "public", resource: { resourceType: "Group", id: "three", type: "person", actual: true } },
      { scope: "public", resource: task("moving", "Group/one/_history/7", "Group/two", "Group/one") },
      { scope: "public", resource: task("empty") },
      { scope: "admin", resource: task("restricted", "Group/one") },
      { scope: "admin", resource: task("other", "Group/one") },
    ]);
    const delegated = { ...actor, scopes: ["public","admin"], only: ["Task/restricted"] };
    const read = async (filter: string, grant = actor) => {
      const base = "Task?" + filter + "&_sort=-modified,_id";
      const list = await engine.search(grant, base + "&_maxresults=10&_count=10&_total=accurate");
      const terms = await engine.search(grant, base + "&_summary=false");
      expect(list.entry).toEqual(terms.entry);
      expect(list.total).toBe(terms.total);
      expect((await engine.search(grant, base + "&_summary=count")).total).toBe(terms.total);
      return list.entry.map(e => e.resource.id).sort();
    };
    for (const filter of ["space=Group/one", "_filter=space re Group/one", "space=Group/one,Group/two",
      "space=Group/one&summary:contains=-&summary:contains=test"]) {
      expect(await read(filter)).toEqual(["moving"]);
      expect(await read(filter, delegated)).toEqual(["moving","restricted"]);
    }
    expect(await read("space=Group/one/_history/7")).toEqual(["moving"]);
    expect(await read("space=Group/one/_history/8")).toEqual([]);
    expect(await read("space:not=Group/one,Group/two")).toEqual(["empty"]);
    await rebuildGeneration(db);
    const request = { url: "Task/moving", method: "PUT" };
    await transaction(db, writer, bundle({ request, resource: task("moving", "Group/three/_history/1") }));
    expect(await read("space=Group/three")).toEqual(["moving"]);
    await rollbackGeneration(db);
    expect(await read("space=Group/one,Group/two")).toEqual([]);
    expect(await read("space=Group/three")).toEqual(["moving"]);
    await transaction(db, writer, bundle({ request: { ...request, method: "DELETE" } }));
    expect(await read("space=Group/three")).toEqual([]);
  });

  test("a field change is visible in both index generations and disappears on delete", async () => {
    const system = "https://stoke.exe.xyz/fhir/field/workgroup";
    const request = { url: "Task/moving", method: "PUT" };
    const write = (...codes: string[]) => transaction(db, writer, bundle({
      request, resource: {
        resourceType: "Task", id: "moving", status: "requested", intent: "order",
        extension: codes.map(code => ({
          url: EXT.issueField, extension: [{ url: "index", valueCoding: { system, code } }],
        })),
      },
    }));
    const check = async (expected: string[]) => {
      for (const code of ["one", "two"]) {
        const base = "Task?field=" + encodeURIComponent(system + "|" + code) + "&_sort=-modified,_id";
        const page = await engine.search(actor, base + "&_count=1&_maxresults=1&_total=accurate");
        expect(page.total).toBe(expected.includes(code) ? 1 : 0);
        expect((await engine.search(actor, base + "&_summary=count")).total).toBe(page.total);
        expect(page.entry).toEqual((await engine.search(actor, base + "&_summary=false")).entry);
      }
    };
    await write("one");
    await check(["one"]);
    await rebuildGeneration(db);
    await write("one", "two");
    await check(["one","two"]);
    await rollbackGeneration(db);
    await check(["one","two"]);
    await write("two");
    await check(["two"]);
    await transaction(db, writer, bundle({ request: { ...request, method: "DELETE" } }));
    await check([]);
  });

  test("summary scans agree with indexed lookups across edits and generation switches", async () => {
    const task = (id:string,description?:string) => ({
      resourceType:"Task", id, intent:"order",status:"requested",description
    });
    await seed(db, ["public","ops","ops","public"].map((scope,i) => ({
      scope,resource:task("s"+i,i===3?undefined:"Mixed !%_a, example")
    })));
    const grant = {...actor, scopes:["public","ops"],only:["Task/s1"]};
    const check = async (expected:string[]) => {
      for (const needle of ["!%_", "MiXeD", "a\\, ex", "%_a", "example"]) {
        const base = "Task?summary:contains="+encodeURIComponent(needle)+"&_sort=-modified,_id";
        const page = await engine.search(grant,base+"&_count=10&_total=accurate&_maxresults=10");
        expect(page.entry.map(e=>e.resource.id)).toEqual(expected);
        expect(page.entry).toEqual((await engine.search(grant,base+"&_count=10&_total=none&_maxresults=10")).entry);
        expect(page.entry).toEqual((await engine.search(grant,base+"&_summary=false")).entry);
        expect((await engine.search(grant,base+"&_summary=count")).total).toBe(expected.length);
      }
    };
    await check(["s0","s1"]);
    await rebuildGeneration(db);
    await check(["s0","s1"]);
    await transaction(db,writer,bundle({request:{url:"Task/s0",method:"PUT"},resource:task("s0","Changed")}));
    await check(["s1"]);
    await rollbackGeneration(db);
    await check(["s1"]);
    await transaction(db,writer,bundle({request:{url:"Task/s0",method:"DELETE"}}));
    await check(["s1"]);
  });

  test("substring intersection binds literals and checks every term beyond the probe budget", async () => {
    const title = "alpha beta gamma delta epsilon zeta theta O'Brien!100%_x";
    await seed(db, [title, title.replace("theta", "xxx"), title.replace("%_", "XX"), title]
      .map((description, i) => ({
        scope: i === 3 ? "ops" : "public",
        resource: { resourceType: "Task", id: "words" + i, intent: "order", status: "requested", description },
      })));
    const words = title.split(" ");
    for (const tokens of [words, words.slice().reverse()]) {
      const matches = await db.begin(async tx => {
        await tx`set local role engine_reader`;
        await tx`select set_config('engine.access',${JSON.stringify({...actor, scopes:["public"]})},true)`;
        return tx`select hit_key from title_hits('summary',${tokens[0]},0,
          array(select jsonb_array_elements_text(${JSON.stringify(tokens.slice(1))}::text::jsonb)),'Task')`;
      });
      expect(matches.map((r: {hit_key:string}) => r.hit_key)).toEqual(["Task/words0"]);
    }
  });

  test("ordered summary candidates enforce grants before sorting and paging", async () => {
    await seed(db, ["public","ops","ops","authority","public","public"].map((scope,i) => ({
      scope, resource: {
        resourceType:"Task", id:"hit"+i, intent:"order", status:i===4?"completed":"requested",
        description:"Reference 99%_x",
        lastModified:i===0 ? undefined : "2026-05-02T00:00:00Z",
      },
    })));
    const reader = {...actor, scopes:["public","ops","authority"], only:["Task/hit2","Task/hit3"]};
    const matches = await db.begin(async tx => {
      await tx`set local role engine_reader`;
      await tx`select set_config('engine.access',${JSON.stringify(reader)},true)`;
      return tx`select hit_key from title_hits('summary','REFERENCE',0,array['%_x'],'Task') order by hit_key`;
    });
    expect(matches.map((r:{hit_key:string})=>r.hit_key)).toEqual(["Task/hit0","Task/hit2","Task/hit4","Task/hit5"]);
    const path = "Task?summary:contains=reference&summary:contains=%25_x&status=requested&_sort=-modified,_id";
    for (const offset of [0,1,2,3]) {
      const page = await engine.search(reader,path+"&_count=8&_offset="+offset+"&_maxresults=8&_total=none");
      expect(page.entry.map(e=>e.resource.id)).toEqual(["hit2","hit5","hit0"].slice(offset));
    }
  });

  test("a broad summary probe never truncates a page or crosses its grant", async () => {
    await seed(db,Array.from({length:4100},(_,i)=>({
      scope:i<4098?"public":"ops",
      resource:{resourceType:"Task",id:"b"+i,intent:"order",status:"requested",
        description:i<4096?"example match":"example extra"}
    })));
    const base = "Task?summary:contains=example&_sort=-modified,_id";
    for(const grant of [actor,{...actor,scopes:["public","ops"],only:["Task/b4098"]}]) {
      const reference = await engine.search(grant,base+"&_summary=false&_count=10&_offset=4094");
      const page = await engine.search(grant,base+"&_count=10&_offset=4094&_total=accurate&_maxresults=10");
      expect(page.total).toBe(grant===actor?4098:4099);
      expect(page.total).toBe(reference.total);
      expect(page.entry).toEqual(reference.entry);
      // The first arm fills the sample exactly. A second arm overflows
      // either through new hits or duplicates, even under a partial grant.
      for (const expression of [
        "summary:contains=match,extra",
        "_filter=summary co match or summary co extra",
        "_filter=summary co match or summary co example",
        "_filter=(summary co match or summary co extra) and status eq requested",
      ]) {
        const alternative = await engine.search(grant, "Task?" + expression +
          "&_sort=-modified,_id&_count=10&_offset=4094&_total=accurate&_maxresults=10");
        expect(alternative.total, expression).toBe(reference.total);
        expect(alternative.entry, expression).toEqual(reference.entry);
      }
      const overlap = "Task?_filter=(summary co match or summary co atch) and summary co example";
      expect((await engine.search(grant, overlap + "&_summary=count")).total).toBe(4096);
      expect((await engine.search(grant,base+"&_summary=count&summary:contains=match")).total).toBe(4096);
      const reversed = "Task?summary:contains=match&summary:contains=example&_summary=count";
      expect((await engine.search(grant,reversed)).total).toBe(4096);
    }
  }, 30000);

  test("type restrictions apply before the title candidate limit", async () => {
    await seed(db, [
      {scope:"public",resource:{resourceType:"Questionnaire",id:"form-title",status:"active",title:"Approval minutes"}},
      {scope:"ops",resource:{resourceType:"Questionnaire",id:"private-title",status:"active",title:"Approval minutes"}},
      {scope:"public",resource:{resourceType:"Composition",id:"wiki-title",title:"Approval minutes",
        status:"final",date:"2026-10-28T00:00:00Z",type:{text:"minutes"},author:[{display:"Clerk"}]}},
    ]);
    const reader={...actor, scopes:["public"]};
    for (const [kind,id] of [["Questionnaire","form-title"],["Composition","wiki-title"]]) {
      const matches=await db.begin(async tx=>{
        await tx`set local role engine_reader`;
        await tx`select set_config('engine.access',${JSON.stringify(reader)},true)`;
        return tx`select k from title_keys('title','minutes',1,array['approval'],${kind}) as hits(k)`;
      });
      expect(matches.map((r:{k:string})=>r.k)).toEqual([kind+"/"+id]);
      for(const q of ["title:contains=minutes&title:contains=approval", '_filter=title co "Approval minutes"']){
        const hit=await engine.search(reader,kind+"?"+q);
        expect(hit.entry.map(e=>e.resource.id)).toEqual([id]);
      }
    }
  });

  test("substring candidates respect scope, delegation, literal punctuation and generations", async () => {
    await seed(db, ["public", "ops", "ops", "authority"].map((scope,i) => ({
      scope, resource: { resourceType:"Composition", id:"doc"+i, title:i === 1 ? "abc" : "A!%_b",
        type:{text:"minutes"}, author:[{display:"Clerk"}], status:"final",date:"2026-10-28T00:00:00Z" },
    })));
    async function check() {
      const reader = {...actor, scopes:["public","ops"], only:["Composition/doc1","Composition/doc2"]};
      const ids = async (needle:string) => (await engine.search(reader,
        "Composition?title:contains="+encodeURIComponent(needle)+"&_sort=_id")).entry.map(e=>e.resource.id);
      expect(await ids("!%_B")).toEqual(["doc0","doc2"]);
      expect(await ids("a")).toEqual(["doc0","doc1","doc2"]);
      for (const pair of ["a&title:contains=!%25_", "!%25_&title:contains=a"]) {
        const base = "Composition?title:contains="+pair+"&_sort=-date,_id";
        const full = await engine.search(reader,base);
        expect(full.entry.map(e=>e.resource.id)).toEqual(["doc0","doc2"]);
        for (const n of [1,3]) {
          const preview = await engine.search(reader,base+`&_total=none&_maxresults=${n}&_count=${n}`);
          expect(preview.entry).toEqual(full.entry.slice(0,n));
        }
      }
      const keys = await db.begin(async tx => {
        await tx`set local role engine_reader`;
        await tx`select set_config('engine.access',${JSON.stringify({...reader, scopes:[...reader.scopes,"authority"], only:["Composition/doc3"]})},true)`;
        return tx`select k from title_keys('title','A') as hits(k)`;
      });
      expect(keys.map((row:any)=>row.k)).toEqual(["Composition/doc0"]);
    }
    await check();
    await rebuildGeneration(db);
    await check();
  });

  test("page title fallback keeps active versions, exact substrings, tie order and delegated access", async () => {
    const page = (id:string, title = "Review A!%_B") => ({
      resourceType:"Composition", id, title, type:{text:"minutes"}, author:[{display:"Clerk"}],
      status:"final", date:"2026-10-28T00:00:00Z",
    });
    await seed(db, ["public","ops","ops","authority","public"].map((scope,i) => ({
      scope, resource:page("doc"+i, i === 4 ? "Review AXB" : undefined),
    })));
    const reader = {...actor, scopes:["public","ops","authority"], only:["Composition/doc2","Composition/doc3"]};
    const check = async (expected:string[], indexed = true) => {
      await scopedRead(db, reader, async (tx, _g, _s, _v, indexes) => {
        expect(indexes.indexedPageTitles).toBe(indexed);
        if (!indexed) return;
        const rows = await tx`select hit_key from public.title_hits('page','review',0,array['!%_b'],'Composition')
          order by hit_key`;
        expect(rows.map((r:any)=>r.hit_key)).toEqual(expected.map(id=>"Composition/"+id));
      });
      for (const offset of [0,1]) {
        const path = "Composition?title:contains=review&title:contains=!%25_b&_sort=-date,_id&_count=10&_offset="+offset;
        const result = await new Engine(db,"http://localhost/fhir").search(reader,path+"&_total=none&_maxresults=10");
        expect(result.entry.map(e=>e.resource.id)).toEqual(expected.slice(offset));
        expect(result.entry).toEqual((await engine.search(reader,path)).entry);
      }
    };
    await check(["doc0","doc2"]);
    await rebuildGeneration(db);
    await transaction(db, writer, bundle({
      request:{method:"PUT",url:"Composition/doc0"}, resource:page("doc0","Renamed"),
    }));
    await check(["doc2"]);
    await rollbackGeneration(db);
    await check(["doc2"]);
    await db`drop index composition_title_trgm`;
    await db`update index_state set stamp=gen_random_uuid()`;
    await check(["doc2"],false);
  });

  test("word lookup itself sees only active, authorized keys after a rebuild and edit", async () => {
    const note = (id: string, body: string) => ({
      ...person(id),
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">' + body + "</div>" },
    });
    await seed(db, ["public", "ops", "ops", "authority"].map((scope, i) => ({
      scope, resource: note("n" + i, "review"),
    })));
    await seed(db, [{scope:"public", resource:{ resourceType:"Organization", id:"other", text:note("other","review").text }}]);
    const keys = (only?:string[]) => db.begin(async tx => {
      await tx`set local role engine_reader`;
      const grant = { ...actor, scopes: ["public", "ops", "authority"], only };
      await tx`select set_config('engine.access',${JSON.stringify(grant)},true)`;
      const rows = await tx`select k from narrative_keys('_text','review',false,'Practitioner') as hits(k) order by k`;
      return rows.map((r:any) => r.k);
    });
    expect(await keys([])).toEqual(["Practitioner/n0"]);
    expect(await keys(["Practitioner/n2"])).toEqual(["Practitioner/n0","Practitioner/n2"]);
    expect(await keys()).toEqual(["Practitioner/n0","Practitioner/n1","Practitioner/n2"]);
    await rebuildGeneration(db);
    expect(await keys([])).toEqual(["Practitioner/n0"]);
    await transaction(db, writer, bundle({ ...put("n0","n0"),resource:note("n0","edited") }));
    expect(await keys([])).toEqual([]);
    expect((await engine.search(actor, "Practitioner?_text=edited")).total).toBe(1);
    await rollbackGeneration(db);
    expect(await keys([])).toEqual([]);
    expect((await engine.search(actor, "Practitioner?_text=edited")).total).toBe(1);
  });

  test("Task text can finish a partial page across a tied date boundary or fall back after a sparse prefix", async () => {
    const id = (i:number) => "recent-" + String(i).padStart(3,"0");
    await seed(db, Array.from({length: 145}, (_, i) => ({
      scope: i === 129 ? "private" : "public",
      resource: {
        resourceType:"Task", id:id(i), status:i === 132 ? "completed" : "requested", intent:"order",
        lastModified:"2030-12-10T00:00:00Z",
        text:{status:"generated", div:'<div xmlns="http://www.w3.org/1999/xhtml">' +
          (i < 2 || i >= 128 ? "denseterm " : "") + (i === 1 || i >= 128 ? "sparseterm " : "") + "note</div>"},
      },
    })));
    const grant = {actor:"viewer", epoch:"1", scopes:["public"]};
    const args = new URLSearchParams({_sort:"-modified,_id", _count:"3", _offset:"3", status:"requested",
      _total:"none", _maxresults:"3"});
    for (const [word, expected, complete] of [
      ["denseterm", [130,131,133], true],
      ["sparseterm", [131,133,134], false],
    ] as const) {
      args.set("_text", word);
      await scopedRead(db,grant,async (tx,_a,_s,_v,indexes) => {
        const q = plan("Task",args,undefined,true,indexes);
        const first = await tx.unsafe(q.leading!,q.values);
        expect(first.map((row: {key:string}) => row.key)).toEqual(complete ? expected.map(i => "Task/" + id(i)) : []);
      });
      const page = await engine.search(grant, "Task?" + args);
      expect(page.entry.map(e => e.resource.id)).toEqual(expected.map(id));
    }
  });

  test("Task narrative windows keep exact phrase, date and access semantics with either date source", async () => {
    const make = (id: string, lastModified?: string, body = "public comment") => ({
      resourceType: "Task", id, intent: "order", status: "requested", lastModified,
      text: {status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">' + body + '</div>'},
    });
    const day = "2026-08-10T12:00:00Z";
    // Newer all-word matches fill the candidate prefix but fail the phrase.
    await seed(db, [
      ...Array.from({length: 140}, (_, i) => ({
        scope:"public", resource:make("decoy-" + i, "2026-10-01T00:00:00Z", "comment public"),
      })),
      {scope:"public",resource:make("a", day)},
      {scope:"public",resource:make("b")},
      {scope:"ops",resource:make("c", day)},
      {scope:"ops",resource:make("d", day)},
      {scope:"authority",resource:make("e", day)},
    ]);
    const full = {...actor, scopes:["public","ops","authority"]};
    const limited = {...full, only:["Task/d"]};
    const check = async (grant: Access, expected: string[], projected: boolean) => {
      const args = new URLSearchParams({_sort:"-modified,_id", _text:'"public comment"', _count:"2",
        _total:"none", _maxresults:"2"});
      await scopedRead(db, grant, async (tx,_a,_s,_v,indexes) => {
        expect(indexes.taskText).toBe(projected);
        const q = plan("Task", args, undefined, true, indexes);
        expect(q.sql).toContain(projected ? "text_hits" : "task_listing");
        if (projected) {
          const direct = await tx`select hit_key from text_hits('_text','public comment',true,'Task')
            order by stamp desc nulls last, hit_key collate "C"`;
          expect(direct.map((r: {hit_key: string}) => r.hit_key)).toEqual(expected.map(id => "Task/" + id));
        }
      });
      for (const offset of [0,1,2,4]) {
        args.set("_offset", String(offset));
        const rows = await engine.search(grant, "Task?" + args);
        expect(rows.entry.map(r => r.resource.id)).toEqual(expected.slice(offset, offset + 2));
      }
      const count = await engine.search(grant, 'Task?_summary=count&_filter=' +
        encodeURIComponent('_text phrase "public comment"'));
      expect(count.total).toBe(expected.length);
    };
    await check(actor, ["a","b"], false);
    await check(limited, ["a","d","b"], false);
    await rebuildGeneration(db);
    const install = await Bun.file(import.meta.dir + "/../search/task-text.sql").text();
    await db.begin(async tx => { await tx.unsafe(install).simple(); });
    expect((await db`select has_table_privilege('engine_reader','task_text_terms','select') as readable`)[0].readable).toBe(false);
    await check(full, ["a","c","d","b"], true);
    await check(limited, ["a","d","b"], true);
    const update = (resource: any) => ({request:{method:"PUT",url:"Task/"+resource.id},resource});
    await transaction(db, writer, bundle(
      update(make("a", day, "unrelated")), update(make("b","2026-11-01T00:00:00Z"))
    ));
    await check(limited, ["b","d"], true);
    await rollbackGeneration(db);
    await check(limited, ["b","d"], true);
    await transaction(db, writer, bundle({request:{method:"DELETE",url:"Task/b"}}));
    await check(limited, ["d"], true);
    await check(actor, [], true);
  });

  test("ordered narrative months follow the visible UTC calendar across grants, ties, gaps and edits", async () => {
    const page = (id: string, date: string, body = "review minutes") => ({
      resourceType: "Composition", id, title: id, type: {text: "minutes"},
      author: [{display: "Clerk"}], status: "final", date,
      text: {status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">' + body + '</div>'},
    });
    const tie = "2032-01-01T00:00:00Z";
    await seed(db, [
      {scope: "public", resource: page("a", tie)},
      {scope: "public", resource: page("b", "2031-12-31T18:00:00-06:00")},
      {scope: "ops", resource: page("c", "2032-01-01T00:30:00+01:00")},
      {scope: "ops", resource: page("d", "2032-01-05T12:00:00Z")},
      {scope: "ops", resource: page("future", "2070-08-11T12:00:00Z")},
      {scope: "authority", resource: page("auth", tie)},
      {scope: "public", resource: page("older", "2024-11-05T15:00:00Z")},
    ]);
    const limited = {...actor, scopes: ["public","ops","authority"], only: ["Composition/c","Composition/auth"]};
    // Standalone installations must reject authority at both boundaries.
    // Check the raw policy separately from the normalized application grant.
    await scopedRead(db, limited, async (tx, grant) => {
      expect(grant.scopes).toEqual(["public","ops"]);
      expect(limited.scopes).toContain("authority");
      await tx`select set_config('engine.access',${JSON.stringify(limited)},true)`;
      for (const table of ["resource", "revision", "term"])
        expect(await tx.unsafe("select key from " + table + " where key='Composition/auth'")).toHaveLength(0);
    });
    const path = "_sort=-date,_id&_text=review%20minutes&_count=2&_maxresults=2&_total=none";
    const check = async (expected: string[], recent: string[], installed = true) => {
      await scopedRead(db, limited, async (tx, _g, _s, _v, indexes) => {
        await tx`set local time zone 'America/Los_Angeles'`;
        expect(indexes.textMonths).toBe(installed);
        const keys = (rows: any[]) => rows.map(r => r.key.slice("Composition/".length));
        for (let offset = 0; offset <= expected.length; offset++) {
          const q = plan("Composition", new URLSearchParams(path + "&_offset=" + offset), undefined, false, indexes);
          expect(q.leading?.includes("composition_listing")).toBe(installed);
          if (installed)
            expect(keys(await tx.unsafe(q.leading!, q.values))).toEqual(recent.slice(offset,offset+2));
          expect(keys(await tx.unsafe(q.sql, q.values))).toEqual(expected.slice(offset,offset+2));
        }
      });
      for (let offset = 0; offset <= expected.length; offset++) {
        const result = await engine.search(limited, "Composition?" + path + "&_offset=" + offset);
        expect(result.entry.map(e => e.resource.id)).toEqual(expected.slice(offset,offset+2));
      }
    };
    await check(["a","b","c","older"], ["a","b","c"]);
    await rebuildGeneration(db);
    await transaction(db, writer, bundle({
      request: {method: "PUT", url: "Composition/a"}, resource: page("a", tie, "renamed"),
    }));
    await check(["b","c","older"], ["b","c"]);
    await rollbackGeneration(db);
    await check(["b","c","older"], ["b","c"]);
    await db`drop index text_listing_months`;
    await db`update index_state set stamp=gen_random_uuid()`;
    await check(["b","c","older"], [], false);
    await db`create index text_listing_words on text_listing using gin(words,tags)`;
    await db.begin(async tx => {
      await tx.unsafe(await Bun.file(import.meta.dir + "/../search/text-months.sql").text()).simple();
    });
    await db`update index_state set stamp=gen_random_uuid()`;
    await check(["b","c","older"], ["b","c"]);
  });

  test("dated text preserves grants, payload boundaries, missing dates and final versions across rebuilds", async () => {
    const make = (id: string, sent?: string, parts = ["review minutes"]) => ({
      resourceType: "Communication", id, status: "completed", sent,
      sender: {reference: "Practitioner/" + (sent ? "current" : "unknown")},
      payload: parts.map(contentString => ({contentString})),
    });
    const day = "2026-09-01T04:00:00Z";
    const full = {...actor, scopes:["public","ops"]};
    const limited = {...full, only:["Communication/c"]};
    await seed(db, [
      {scope:"public", resource:person("current")},
      {scope:"public", resource:person("unknown")},
      {scope:"public", resource:make("a", day, ["review minutes", "review minutes"])},
      {scope:"public", resource:make("b")},
      {scope:"ops", resource:make("c", "2026-09-01T00:00:00-04:00")},
      {scope:"ops", resource:make("d", day)},
      {scope:"public", resource:make("e", day, ["review", "minutes"])},
    ]);
    const phrase = encodeURIComponent('"review minutes"');
    const path = "Communication?_sort=-sent,_id&payload-text=" + phrase;
    const search = async (grant: typeof actor, offset = 0) => {
      const page = await engine.search(grant, path + "&_count=12&_total=none&_maxresults=12&_offset=" + offset);
      const all = await engine.search(grant, path + "&_count=12&_offset=" + offset);
      expect(page.entry).toEqual(all.entry);
      return page.entry.map((e:any) => e.resource.id);
    };
    const direct = (grant: typeof actor) => scopedRead(db, grant, async (tx, _g, _s, _v, indexes) => {
      expect(indexes.datedText).toBe(true);
      const rows = await tx`select hit_key from public.text_hits('_content','review minutes',true,'Communication')
                             order by stamp desc nulls last,hit_key`;
      return rows.map((r:any) => r.hit_key);
    });
    expect((await db`select has_table_privilege('engine_reader','text_listing','select')
      or has_table_privilege('engine_reader','text_terms','select') as readable`)[0].readable).toBe(false);
    expect(await direct(limited)).toEqual(["Communication/a","Communication/a","Communication/c","Communication/b"]);
    expect(await search(full)).toEqual(["a","c","d","b"]);
    expect(await search(limited, 1)).toEqual(["c","b"]);
    expect(await search(actor)).toEqual(["a","b"]);
    // Duplicate payloads on a must occupy one position even when the
    // speculative phrase scan fills a page and skips the fallback.
    for (const text of [phrase, "review%20minutes"]) {
      const url = "Communication?_sort=-sent,_id&payload-text=" + text + "&_count=1&_total=none&_maxresults=1";
      const ids = [];
      for (let offset = 0; offset <= 3; offset++) {
        const page = await engine.search(limited, url + "&_offset=" + offset);
        ids.push(page.entry.map((e: any) => e.resource.id));
      }
      expect(ids).toEqual([["a"], ["c"], ["b"], []]);
    }
    const whole = await engine.search(limited, path.replace("payload-text=", "_content=").replace(phrase, "review%20minutes"));
    expect(whole.entry.map((e: any) => e.resource.id)).toEqual(["a", "c", "e", "b"]);
    await rebuildGeneration(db);
    const update = (resource: any) => ({request:{method:"PUT",url:"Communication/"+resource.id},resource});
    await transaction(db, writer, bundle(
      update(make("a", day, ["changed"])), update(make("b", "2026-10-01T00:00:00Z"))
    ));
    // The retained generation still has two payloads for a, and no date for b.
    // Compare an unrestricted backfill to both independently refreshed slots.
    const compareSlots = async () => {
      const [check] = await db`select count(distinct slot)::int as slots,
        count(*) filter(where expected.key is null or stored.key is null or
          (expected.scope,expected.code,expected.stamp,expected.words,expected.tags) is distinct from
          (stored.scope,stored.code,stored.stamp,stored.words,stored.tags))::int as mismatches
        from text_terms expected full join text_listing stored using(slot,key,ordinal)`;
      expect(check).toEqual({slots:2, mismatches:0});
    };
    await compareSlots();
    expect(await direct(limited)).toEqual(["Communication/b","Communication/c"]);
    expect(await search(limited)).toEqual(["b","c"]);
    await rollbackGeneration(db);
    expect(await direct(limited)).toEqual(["Communication/b","Communication/c"]);
    await transaction(db, writer, bundle({request:{method:"DELETE",url:"Communication/b"}}));
    expect(await direct(limited)).toEqual(["Communication/c"]);
    expect(await search(limited)).toEqual(["c"]);
    await db.unsafe(await Bun.file(import.meta.dir + "/../search/scan.sql").text()).simple();
    await db`update index_state set stamp=gen_random_uuid()`;
    await scopedRead(db, limited, async (_tx,_g,_s,_v,indexes) => expect(indexes.datedText).toBe(false));
    expect(await search(full)).toEqual(["c","d"]);
    await transaction(db, writer, bundle(update(make("a", day))));
    await db.unsafe(await Bun.file(import.meta.dir + "/../search/text-hits.sql").text()).simple();
    await db`update index_state set stamp=gen_random_uuid()`;
    expect(await direct(limited)).toEqual(["Communication/a","Communication/c"]);
  });

  test("a metadata edit retains the indexed body while changed, repeated and removed terms reconcile", async () => {
    const note = (word: string, family: string) => ({
      ...person("long", family),
      identifier: [{ system: "urn:a", value: "a" }, { system: "urn:b", value: "b" }],
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">' + word + " narrative".repeat(800) + "</div>" },
    });
    const save = (resource: any) => transaction(db, writer, bundle({ ...put("long", "New"),resource }));
    const body = async () => (await db`select xmin::text as stamp from indexed_term
      where key='Practitioner/long' and code='_text' and slot=(select active from index_state)`)[0]?.stamp;
    await seed(db,[{scope:"public",resource:note("original","Old")}]);
    const stamp=await body();
    expect(stamp).toBeTruthy();
    await save(note("original","New"));
    expect(await body()).toBe(stamp);
    await verifyIndex(db);
    await rebuildGeneration(db);
    const changed=note("replacement","New");
    changed.identifier.reverse();
    await save(changed);
    await verifyIndex(db);
    await rollbackGeneration(db);
    await verifyIndex(db);
    expect((await engine.search(actor,"Practitioner?_text=original")).total).toBe(0);
    expect((await engine.search(actor,"Practitioner?_text=replacement")).total).toBe(1);
    await save(person("long"));
    expect(await body()).toBeUndefined();
    await verifyIndex(db);
  });

  test("installing over existing terms leaves them untrusted until rebuilt", async () => {
    const legacy = await fresh();
    try {
      await legacy.unsafe(await Bun.file(import.meta.dir + "/../schema.sql").text()).simple();
      const body = JSON.stringify({ ...person("b"), meta: { versionId: "1" } });
      await legacy.begin(async (tx) => {
        await tx`insert into resource(key,kind,scope,current_version) values ('Practitioner/b','Practitioner','public',1)`;
        await tx`insert into revision(key,version,body) values ('Practitioner/b',1,${body})`;
        await tx`insert into term(key,ordinal,code,value) values ('Practitioner/b',0,'family','obsolete')`;
      });
      await installGenerations(legacy);
      await expect(verifyIndex(legacy)).rejects.toThrow("generation mismatch");
      expect(await rebuildGeneration(legacy)).toEqual(await verifyIndex(legacy));
      expect((await legacy`select value from term where code='family'`)[0].value).toBe("b");
    } finally {
      await legacy.close();
    }
  });

  test("a cross-generation rebuild updates the Task view before projecting the new slot", async () => {
    await seed(db, [{ scope: "public", resource: {
      resourceType: "Task", id: "pending", intent: "order", status: "requested",
      businessStatus: { coding: [{ system: "urn:members" }] },
    } }]);
    // Model an older view that does not consume system-only postings. Raw
    // posting verification alone cannot detect stale derived counts.
    const [{ ddl }] = await db`select pg_get_viewdef('public.task_terms'::regclass) as ddl`;
    expect(ddl).toContain("@system");
    await db.unsafe("create or replace view public.task_terms as " +
      ddl.replaceAll("@system", "@ignored")).simple();
    await db`update index_build set definition='obsolete'`;
    await rebuildGeneration(db);
    for (const predicate of ["business-status=urn:members|", '_filter=business-status eq "urn:members|"']) {
      const path = "Task?" + predicate;
      expect((await engine.search(actor, path + "&_summary=count")).total).toBe(1);
      expect((await engine.search(actor, path + "&_sort=_id")).entry.map(e => e.resource.id)).toEqual(["pending"]);
    }
  });

  test("unrecognized metadata refuses searches and writes until rebuilt by the matching runtime", async () => {
    await db`update index_build set definition='obsolete'`;
    await expect(engine.search(actor, "Practitioner")).rejects.toThrow("generation mismatch");
    let called = false;
    await expect(scopedRead(db, async () => { called = true; return actor; }, async () => {})).rejects.toThrow("generation mismatch");
    expect(called).toBe(false);
    await expect(seed(db, [{ scope: "public", resource: person("a") }])).rejects.toThrow(
      "generation mismatch"
    );
    await expect(transaction(db, writer, bundle(put("b", "B")))).rejects.toThrow("generation mismatch");
    await expect(verifyIndex(db)).rejects.toThrow("generation mismatch");
    const result = await rebuildGeneration(db);
    expect(result.heads).toBe(3);
    expect(await verifyIndex(db)).toEqual(result);
    await expect(rollbackGeneration(db)).rejects.toThrow("incompatible");
    expect((await engine.search(actor, "Practitioner")).total).toBe(2);
  });
  test("publication reports exact verified term counts after late writes and rollback", async () => {
    let changed = false;
    const result = await rebuildGeneration(db, {
      batchSize: 1,
      onReconcile: async ({through}) => {
        if (through !== "Practitioner/c" || changed) return;
        changed = true;
        // The edits behind both cursors change the overall term count.
        await transaction(db, writer, bundle(put("a", "Added"), put("aa", "Another"), put("b", "Edited"), {
          request: { url: "Practitioner/c", method: "DELETE" },
        }));
      },
    });
    expect(changed).toBe(true);
    expect(result).toEqual(await verifyIndex(db));
    expect((await engine.search(actor, "Practitioner?family=Added")).total).toBe(1);
    expect((await engine.search(actor, "Practitioner?family=Edited")).total).toBe(1);
    expect((await engine.search(actor, "Practitioner?family=c")).total).toBe(0);
    expect(await rollbackGeneration(db, {batchSize: 1})).toEqual(await verifyIndex(db));
  });

  test("concurrent creates before the scan frontier, edits and tombstones survive publication and rollback", async () => {
    const old = await state();
    const first = await engine.search(actor, "Practitioner?_count=1");
    const next = first.link.find((l) => l.relation === "next")!.url;
    await db.begin(async (tx) => {
      await tx`set transaction isolation level repeatable read read only`;
      expect(await requireGeneration(tx)).toBe(old.stamp);
      await tx`set local role engine_reader`;
      await tx`select set_config('engine.access',${JSON.stringify(actor)},true)`;
      let changed = false;
      const result = await rebuildGeneration(db, {
        batchSize: 1,
        onBatch: async ({ through }) => {
          if (changed || through !== "Practitioner/c") return;
          changed = true;
          expect((await state()).active).toBe(old.active);
          await transaction(
            db,
            writer,
            bundle(put("a", "Added"), put("b", "Edited"), {
              request: { url: "Practitioner/c", method: "DELETE" },
            })
          );
        },
      });
      expect(changed).toBe(true);
      expect(result.heads).toBe(4);
      expect(await verifyIndex(db)).toEqual(result);
      expect((await state()).previous).toBe(old.active);
      expect((await engine.search(actor, "Practitioner?family=Edited")).total).toBe(1);
      await expect(engine.search(actor, next)).rejects.toThrow("expired");
      expect(
        (await tx`select value from term where code='family' order by key`).map((r: any) => r.value)
      ).toEqual(["b", "c"]);
      await transaction(db, writer, bundle(put("b", "After")));
      expect(await rollbackGeneration(db)).toEqual(await verifyIndex(db));
      expect((await state()).active).toBe(old.active);
      await expect(engine.search(actor, next)).rejects.toThrow("expired");
      expect((await engine.search(actor, "Practitioner?family=After")).total).toBe(1);
      await rebuildGeneration(db);
      await rebuildGeneration(db);
      expect(await pruneGenerations(db)).toBe(2);
      expect(
        (await tx`select value from indexed_term where code='family' order by key`).map((r: any) => r.value)
      ).toEqual(["b", "c"]);
    });
    await db.begin(async (tx) => {
      await tx`set local role engine_reader`;
      await tx`select set_config('engine.access',${JSON.stringify(actor)},true)`;
      expect(
        (await tx`select value from indexed_term where code='family' order by key`).map((r: any) => r.value)
      ).toEqual(["Added", "After"]);
    });
  });
  test("failed, conflicting and interrupted builds cannot publish partial terms", async () => {
    const old = await state();
    await expect(
      rebuildGeneration(db, {
        batchSize: 1,
        onBatch: async () => {
          await expect(rebuildGeneration(db)).rejects.toThrow("already running");
          throw Error("Injected failure");
        },
      })
    ).rejects.toThrow("Injected failure");
    expect(await state()).toEqual(old);
    await expect(
      rebuildGeneration(db, { onBatch: async ({ job }) => discardBuild(db, job) })
    ).rejects.toThrow("interrupted");
    expect(await state()).toEqual(old);
    await expect(
      rebuildGeneration(db, {
        onBatch: async ({ slot }) => {
          await db`update indexed_term set value='broken' where slot=${slot} and code='family'`;
        },
      })
    ).rejects.toThrow("differs");
    expect(await state()).toEqual(old);
    await rebuildGeneration(db);
    const current = await state();
    await db`update indexed_term set value='broken' where slot=${old.active} and code='family'`;
    await expect(rollbackGeneration(db)).rejects.toThrow("differs");
    expect(await state()).toEqual(current);
    await verifyIndex(db);
  });
});
