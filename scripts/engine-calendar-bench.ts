// scripts/engine-check.sh --calendar. Isolated pair of databases on a
// disposable PostgreSQL server. Output timings and counts only.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { initialize, seed } from "../src/engine/store";
import { transaction } from "../src/engine/commit";
import { scanAppointments } from "../src/engine/current";
import { createStore } from "../src/calendar/store";
import { toAppointment } from "../src/calendar/model";

const url = new URL(process.env.ENGINE_TEST_DB!);
assert(url.hostname === "127.0.0.1" && url.pathname === "/postgres");
const admin = new SQL(url.href);
const dbs: SQL[] = [];
const secret = crypto.randomUUID();
const day = 86400000;
const start = Date.UTC(2026,0,1);
function call(i: number, sealed = false) {
  return toAppointment({
    id: (sealed ? "sealed" : "open") + i, title: "Conference " + i,
    owner: "147", ownerName: "Host", minutes: 45, cancelled: false,
    version: "1", start: new Date(start + i * 7200000).toISOString(),
    audience: sealed ? "chairs" : "public",
  }, secret);
}
function report(action: string, times: number[][]) {
  console.log(JSON.stringify({ action, samples: times[0].length, baselineThenProjection:times.map(a => {
    a.sort((x,y) => x-y);
    const pct = (q:number) => Math.round(a[Math.floor(a.length*q)]*100)/100;
    return {p50:pct(.50),p95:pct(.95)};
  }) }));
}
try {
  for (const projected of [false,true]) {
    const name = "agenda_" + crypto.randomUUID().replaceAll("-", "");
    await admin.unsafe("create database " + name);
    const dsn = new URL(url);
    dsn.pathname = "/" + name;
    const db = new SQL(dsn.href,{max:1});
    dbs.push(db);
    await initialize(db);
    if (!projected) await db.unsafe(`
      drop trigger appointment_listing_change on index_head;
      drop function refresh_appointment_listing();
      drop view appointment_rows;
      drop table appointment_listing;
    `).simple();
  }
  const grant = {actor:"anonymous",epoch:"public",scopes:["public"]};
  const stores = dbs.map(db => createStore("http://127.0.0.1:1", secret,
    (visit, window) => scanAppointments(db,grant,visit,window)));
  const writes: number[][] = [[],[]];
  for (let i=0;i<220;i++) {
    const resource = {...call(i%110),description:"Updated " + i};
    for (const n of i%2 ? [1,0] : [0,1]) {
      const at = performance.now();
      await transaction(dbs[n], {scope:"public",actor:"fixture"}, {
        resourceType:"Bundle",type:"transaction",
        entry:[{request:{method:"PUT",url:"Appointment/"+resource.id},resource}],
      });
      if (i>=20) writes[n].push(performance.now()-at);
    }
  }
  report("create and update",writes);
  const [updated] = await dbs[1]`select count(*)::int n from appointment_listing where version=2`;
  assert.equal(updated.n,110);
  const rows = Array.from({length:4200},(_,i) => ({scope:"public", resource:call(i+110)}));
  let prior = 0;
  for (const sealed of [0,100,1000]) {
    const added = sealed ? Array.from({length:sealed-prior},(_,i) =>
      ({scope:"public",resource:call(i+prior,true)})) : rows;
    for (const db of dbs) {
      await seed(db,added);
      await db`analyze`;
    }
    prior = sealed;
    const reads: number[][] = [[],[]];
    const anonymous: number[][] = [[],[]];
    for (let i=0;i<68;i++) {
      const from = start + (i*71 % 340)*day;
      let expected: string[] | undefined;
      for (const n of i%2 ? [0,1] : [1,0]) {
        const at = performance.now();
        const list = await stores[n].agenda(from,from+14*day,null);
        if (i>=8) reads[n].push(performance.now()-at);
        const keys = list.map(c=>[c.id,c.version,c.start,c.title,c.audience].join("/")).sort();
        // The store also loads the previous day for overnight calls.
        // Check exact overlaps as the HTTP service does.
        const visible = list.filter(c => Date.parse(c.start) + c.minutes * 60000 > from);
        const offset = (from-start) / 7200000;
        assert.equal(visible.filter(c=>c.audience==="public").length,168);
        assert.equal(visible.filter(c=>c.audience==="chairs").length,Math.max(0,Math.min(168,sealed-offset)));
        if (expected) assert.deepEqual(keys,expected);
        expected = keys;
        if (sealed === 1000) {
          const began = performance.now();
          const candidates = await stores[n].agenda(from,from+14*day,null,{skipSealed:true});
          if (i>=8) anonymous[n].push(performance.now()-began);
          const ids = (rows: typeof list) => rows.filter(c => c.audience === "public").map(c => c.id).sort();
          assert.deepEqual(ids(candidates),ids(list));
          if (n === 1) assert(candidates.every(c=>c.audience==="public"));
        }
      }
    }
    report("agenda with "+sealed+" sealed",reads);
    if (sealed === 1000) report("anonymous agenda with "+sealed+" sealed",anonymous);
  }
} finally {
  for (const db of dbs) await db.close();
  await admin.close();
}
