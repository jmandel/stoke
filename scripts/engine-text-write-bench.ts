// Run via scripts/engine-check.sh --text-writes. Compare two fresh databases
// in one disposable server. Keep all other projections, grants and outbox work.
import { resolve } from "node:path";
import { EXT } from "../src/model";
import { SQL } from "bun";
import assert from "node:assert/strict";
import { initialize, seed } from "../src/engine/store";
import { transaction } from "../src/engine/commit";

const headers = process.argv.includes("--page-headers");
const links = process.argv.includes("--links");
const edges = process.argv.includes("--edges");
const taskText = process.argv.includes("--task-text");
const orders = process.argv.includes("--task-orders");
const tasks = orders || taskText;
const shortTasks = process.argv.includes("--short-tasks");
assert(!shortTasks || tasks, "Use --short-tasks with --task-orders or --task-text");
// Supply the previous checkout to compare two versions of the text projection.
const tags = process.argv.includes("--tags");
const pageRefs = process.argv.includes("--page-refs");
const compareSchema = tags || pageRefs;
assert([links,edges,headers,orders,tags,taskText,pageRefs].filter(Boolean).length <= 1);
const url = new URL(process.env.ENGINE_TEST_DB!);
assert(url.hostname === "127.0.0.1" && url.pathname === "/postgres");
const previous = compareSchema
  ? (await import(resolve(process.argv[process.argv.indexOf(tags ? "--tags" : "--page-refs") + 1], "src/engine/store.ts"))).initialize
  : initialize;
const admin = new SQL(url.href);
const dbs: SQL[] = [];
try {
  for (const name of ["baseline", "projected"]) {
    const dsn = new URL(url);
    dsn.pathname = "/timing_" + name + "_" + crypto.randomUUID().replaceAll("-", "");
    await admin.unsafe("create database " + dsn.pathname.slice(1));
    const db = new SQL(dsn.href, {max:1});
    dbs.push(db);
    await (name === "baseline" ? previous : initialize)(db);
    if (name === "projected" && (tasks || edges || links)) {
      const file = links ? "communication-links" : taskText ? "task-text" : orders ? "task-orders" : "reference-edge";
      const migration = await Bun.file(import.meta.dir + "/../src/engine/search/" + file + ".sql").text();
      await db.begin(async tx => { await tx.unsafe(migration).simple(); });
    }
    if (compareSchema) await seed(db, [{scope:"public",resource:{resourceType:"Group",id:"team",type:"person",actual:true}}]);
    if (tasks) {
      await seed(db, [{scope:"public",resource:{resourceType:"Basic",id:"board",code:{text:"Tracker"}}}]);
    } else if (edges || links || compareSchema) {
      await seed(db, [
        { scope: "public", resource: {resourceType:"Task", id:"target", status:"requested", intent:"order"} },
        { scope: "public", resource: {resourceType:"Practitioner", id:"author"} },
      ]);
    } else if (!dbs[1] && headers) {
      await db`drop trigger composition_header_change on revision`;
      await db`drop table public.composition_header`;
    } else if (!dbs[1]) {
      await db`drop trigger text_listing_change on index_head`;
      await db`drop function public.text_hits(text,text,boolean,text)`;
      await db`drop function if exists public.text_hits(text,text,boolean,text,text[])`;
      await db`drop function if exists public.text_hits(text,text,boolean,text,text[],text[])`;
      await db`drop function if exists public.text_hits(text,text,boolean,text,text[],text[],date[])`;
      await db`drop table public.text_listing`;
    }
  }
  for (const kind of tasks ? ["Task"] : ["Communication","Composition"]) {
    if ((edges || links) && kind !== "Communication") continue;
    if ((headers || pageRefs) && kind !== "Composition") continue;
    const times: number[][] = [[], []];
    // Only one transaction at a time in the disposable cluster. The LSN
    // includes any concurrent background maintenance. Sample outside latency.
    const wal = [0, 0];
    const start = Date.UTC(2026, 0, 1);
    for (let i = 0; i < 220; i++) {
      const id = "entry-" + (i % 110);
      const date = new Date(start + 60000 * i).toISOString();
      const body = Array.from({length:kind === "Communication" ? 4 : 90}, (_,j) =>
        "Review " + i + " item " + j + " and record changes to the proposed specification.").join(" ");
      const resource = tasks
        ? {resourceType:kind,id,intent:"order",status:i>=110 && i%3===0?"completed":"requested",
            priority:i>=110?"urgent":"routine",authoredOn:date,restriction:{period:{end:date}},
            extension:[{url:EXT.issueTracker,valueReference:{reference:"Basic/board"}}],
            ...(shortTasks ? {description:body.slice(0,115),identifier:[{value:"FHIR-"+(10000+i%110)}]} : {description:body})}
        : kind === "Communication"
        ? {resourceType:kind,id,status:"completed",sent:date,payload:[{contentString:body}]}
        : {resourceType:kind,id,status:"final",title:"Meeting "+i,date,type:{coding:[{code:"wiki-page"}]},
            author:[{display:"Chair"}],text:{status:"generated",div:'<div xmlns="http://www.w3.org/1999/xhtml">'+body+'</div>'}};
      if (taskText) Object.assign(resource, {
        lastModified: date,
        text: {status:"generated", div:'<div xmlns="http://www.w3.org/1999/xhtml">' + (shortTasks ? body.slice(0,115) : body) + '</div>'},
      });
      if (edges || links || (tags && kind === "Communication")) Object.assign(resource, {
        sender: { reference: "Practitioner/author" }, partOf: [{ reference: "Task/target" }],
      });
      if (pageRefs) Object.assign(resource, {author:[{reference:"Practitioner/author"}]});
      if (compareSchema && kind === "Composition") Object.assign(resource, {subject:{reference:"Group/team"}});
      if (headers) Object.assign(resource, {
        section: [{title:"Minutes", text:{status:"generated",div:'<div xmlns="http://www.w3.org/1999/xhtml">'+body.repeat(3)+'</div>'}}],
      });
      for (const n of i%2 ? [0,1] : [1,0]) {
        const before = (tasks || links || compareSchema) && i >= 20
          ? (await dbs[n]`select pg_current_wal_insert_lsn()::text as lsn`)[0].lsn : undefined;
        const at = performance.now();
        await transaction(dbs[n], {scope:"public",actor:"fixture"}, {
          resourceType:"Bundle",type:"transaction",entry:[{request:{method:"PUT",url:kind+"/"+id},resource}],
        });
        if (i>=20) times[n].push(performance.now() - at);
        if (before) wal[n] += Number((await dbs[n]`select
          pg_wal_lsn_diff(pg_current_wal_insert_lsn(),${before}::pg_lsn)::text as bytes`)[0].bytes);
      }
    }
    const [check] = orders
      ? await dbs[1]`select count(*)::int as n from task_listing where version=2 and tracker='Basic/board'`
      : await dbs[1]`select count(*)::int as n from text_listing where key like ${kind+"/%"}`;
    assert.equal(check.n, 110);
    if (edges) {
      const [count] = await dbs[1]`select count(*)::int as n from reference_edge`;
      assert.equal(count.n, 220);
    }
    if (links) {
      const [count] = await dbs[1]`select count(*)::int as n from communication_link
        where parent='Task/target' and sender_tag='sender=Practitioner/author'`;
      assert.equal(count.n, 110);
    }
    if (headers) {
      const [heads] = await dbs[1]`select count(*)::int as n from composition_header
        where version=2 and narrative is not null and not (body::jsonb ? 'section')`;
      assert.equal(heads.n, 110);
    }
    console.log(JSON.stringify({kind, shortTasks:tasks ? shortTasks : undefined, projection:links?"communication-links":pageRefs?"page-refs":taskText?"task-text":tags?"text-tags":orders?"task-orders":edges?"edges":headers?"page-headers":"text", samples:times[0].length, measurements:times.map((ms,n)=>{
      ms.sort((a,b)=>a-b);
      return {walBytes:(compareSchema||tasks||links)?wal[n]:undefined, p50:ms[99], p95:ms[189], sum:ms.reduce((x,y)=>x+y,0)};
    })}));
  }
  if (pageRefs) {
    await dbs[0].begin(async tx => {
      for (const file of ["composition-terms", "upgrade-composition-list"]) {
        const sql = await Bun.file(import.meta.dir + "/../src/engine/search/" + file + ".sql").text();
        await tx.unsafe(sql).simple();
      }
    });
    type PageRow = {version:number; subject_ref:string; author_refs:string[]};
    const rows = async (db: SQL) => Array.from(await db<PageRow[]>`
      select key,version,scope,title,stamp::text,subject_ref,author_refs from composition_listing order by key`);
    const projection = await rows(dbs[1]);
    assert.equal(projection.length, 110);
    for (const row of projection) {
      assert.equal(row.version, 2);
      assert.equal(row.subject_ref, "subject=Group/team");
      assert.deepEqual(row.author_refs, ["author=Practitioner/author"]);
    }
    assert.deepEqual(await rows(dbs[0]), projection);
  }
  if (tags) {
    // Upgrade a populated, pre-tag database and compare its backfill to
    // rows maintained by the current triggers throughout the replay.
    await dbs[0].begin(async tx => {
      for (const file of ["upgrade-text-list", "text-terms", "text-list", "text-hits"]) {
        const sql = await Bun.file(import.meta.dir + "/../src/engine/search/" + file + ".sql").text();
        await tx.unsafe(sql).simple();
      }
    });
    const rows = async (db: SQL) => Array.from(await db`
      select key,ordinal,scope,code,stamp::text,words::text,tags from text_listing order by key,ordinal`);
    assert.deepEqual(await rows(dbs[0]), await rows(dbs[1]));
  }
} finally {
  for (const db of dbs) await db.close();
  await admin.close();
}
