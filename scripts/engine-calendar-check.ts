// Only called by engine-capacity.ts on the disposable public journey clone.
// Write through the native transaction path while both app workers are up.
import assert from "node:assert/strict";
import type { SQL } from "bun";
import { transaction } from "../src/engine/commit";
import { fromAppointment, toAppointment } from "../src/calendar/model";
import { rosterFor, rosterId } from "../src/wiki/membership";
import { scanCurrent } from "../src/engine/current";
import type { Call } from "../src/calendar/types";

// Check the entire imported public schedule against a full-scan oracle.
// Do not persist titles, attendee information or meeting details.
async function compareSchedule(db: SQL, workers: string[], secret: string) {
  const calls: Call[] = [];
  await scanCurrent(db, {actor:"public",epoch:"1",scopes:["public"]}, "Appointment", r => {
    const call = fromAppointment(r,secret);
    if (call?.audience === "public") calls.push(call);
  });
  const parents = new Map(calls.filter(c => c.isTemplate).map(c => [c.id,c]));
  const dates = calls.filter(c => !c.isTemplate).sort((a,b) => Date.parse(a.start)-Date.parse(b.start));
  assert(dates.length > 0 && parents.size > 0);
  let windows = 0;
  const digest = (rows: Call[]) => new Bun.CryptoHasher("sha256").update(JSON.stringify(
    rows.map(({id,version,title,start,minutes,cancelled,series,rule}) =>
      [id,version,title,start,minutes,cancelled,series,rule]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))
  )).digest("hex");
  const span = 28 * 86400000;
  for (let from = Date.parse(dates[0].start); from <= Date.parse(dates[dates.length-1].start); from += span) {
    const to = from + span;
    const expected = dates.filter(c => Date.parse(c.start) < to && Date.parse(c.start) + c.minutes*60000 > from)
      .map(c => {
        const parent = c.series && parents.get(c.series);
        return {...c,rule:parent && parent.rule ? {...parent.rule,anchor:parent.start} : undefined};
      });
    const q = new URLSearchParams({from:new Date(from).toISOString(),to:new Date(to).toISOString()});
    const response = await fetch(workers[windows % workers.length] + "/api/calendar?" + q, {
      headers: {"x-stoke-acting-as":"load-reader-2"}, signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    const actual = (await response.json()).calls;
    assert.equal(actual.length, expected.length, "Calendar count in window " + windows);
    assert.equal(digest(actual),digest(expected),"Calendar details in window " + windows);
    windows++;
  }
  console.log(JSON.stringify({windows,dates:dates.length,templates:parents.size}));
}

export async function calendarCheck(db: SQL, workers: string[], secret: string) {
  assert.deepEqual(workers, ["http://127.0.0.1:18179", "http://127.0.0.1:18180"]);
  await compareSchedule(db, workers, secret);
  const id = "capacity-" + crypto.randomUUID();
  const url = "Appointment/" + id;
  const lookup = await fetch(workers[0] + "/api/calendar?from=2026-10-27&to=2026-10-28");
  assert.equal(lookup.status, 200);
  const active = new Set((await db`select key from resource where key like 'Group/roster-%' and not deleted`).map((r: {key: string}) => r.key));
  const space = (o: any) => "cf-" + o.space.toLowerCase();
  const owner = (await lookup.json()).owners.find((o: any) =>
    o.space && /^\d+$/.test(o.id) && !active.has("Group/" + rosterId(space(o))));
  assert(owner, "Need an imported workgroup host without an existing roster");
  const call = {id, title:"Version one", owner:owner.id, ownerName:"Test", cancelled:false, version:"1",
    minutes:45, start:"2026-10-26T23:45:00Z", audience:"public" as const};
  const write = async (resource?: unknown, target = url) => {
    await transaction(db,{actor:"fixture",scope:"public"},{resourceType:"Bundle",type:"transaction",
      entry:[{request:{url:target,method:resource?"PUT":"DELETE"},resource}]});
  };
  const check = async (title?: string) => {
    await Promise.all([checkViewer(title,{}),checkViewer(title,{"x-stoke-acting-as":"load-reader-2"})]);
  };
  const checkViewer = async (title: string | undefined, headers: Record<string,string>, manager = false) => {
    const states = await Promise.all(workers.map(async worker => {
      const fetchCalls = (query: string) => fetch(worker + "/api/calendar?" + query, {
        headers, signal: AbortSignal.timeout(10000),
      });
      const byDate = await fetchCalls("from=2026-10-27&to=2026-10-28");
      assert.equal(byDate.status, 200);
      const rows = (await byDate.json()).calls.filter((r:any) => r.id === id);
      const direct = await fetchCalls("id=" + id);
      const result = await direct.json();
      return [rows.map((r:any) => r.title),direct.status,result.calls?.[0]?.title,result.calls?.[0]?.canManage];
    }));
    assert.deepEqual(states, workers.map(() => [title ? [title] : [],title ? 200 : 404,title,title ? manager : undefined]));
  };
  await check();
  await write(toAppointment(call,secret));
  try {
    await check(call.title);
    await write(toAppointment({...call,title:"Revised"},secret));
    await check("Revised");
    await write(toAppointment({...call,audience:"chairs"},secret));
    await check();
    // Roster validation requires a deterministic Group ID. Use an empty
    // slot on this isolated clone and leave no active roster behind.
    const as = { "x-stoke-acting-as": "load-reader-3" };
    const assigned = (role: "cochair" | "member") => rosterFor(space(owner), [
      { person: as["x-stoke-acting-as"], role, start: "2000-01-01" },
    ]);
    const roster = "Group/" + rosterId(space(owner));
    await checkViewer(undefined, as);
    await write(assigned("cochair"), roster);
    try {
      await checkViewer(call.title, as, true);
      await check();
      await write(assigned("member"), roster);
      await checkViewer(undefined, as);
      await write(toAppointment({...call,audience:"members"},secret));
      await checkViewer(call.title, as);
      await check();
    } finally {
      await write(undefined, roster);
    }
    await checkViewer(undefined, as);
    for (const worker of workers) {
      const missing = await fetch(worker + "/api/calendar?id=" + id, {
        headers: { "x-stoke-acting-as": "absent-" + id }, signal: AbortSignal.timeout(10000),
      });
      assert.equal(missing.status, 401);
      await missing.body?.cancel();
    }
    await write(toAppointment(call,secret));
    await check(call.title);
  } finally {
    await write();
  }
  await check();
  console.log("Both workers observed appointment edits, co-chair and member access, revocation, account rejection and deletion.");
}
