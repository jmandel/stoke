import { rebuildGeneration, rollbackGeneration } from "./generations";
import { SQL } from "bun";
import { test, expect } from "bun:test";
import { Engine, initialize, scopedRead, seed, type Access } from "./store";
import { transaction } from "./commit";
import { scanAppointments, scanCurrent } from "./current";
import { toAppointment } from "../calendar/model";
import { createStore } from "../calendar/store";

const url = process.env.ENGINE_TEST_DB;
const run = test.skipIf(!url);
const access = { actor: "reader", scopes: ["public"], epoch: "1" };
async function scenario(check: (db: SQL, reader: Engine) => Promise<void>) {
  const dsn = new URL(url!);
  dsn.pathname = "/history_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  await admin.unsafe("create database " + dsn.pathname.slice(1));
  await admin.close();
  const db = new SQL(dsn.href);
  try {
    await initialize(db);
    await check(db, new Engine(db, "http://localhost/fhir"));
  } finally {
    await db.close();
  }
}
const person = (id: string) => ({ resourceType: "Practitioner", id });
run("type ranges, instance history and current scans keep scope and timestamp boundaries", () =>
  scenario(async (db, reader) => {
    await seed(db, [
      { scope: "public", resource: person("visible") },
      { scope: "private", resource: person("private") },
      { scope: "public", resource: { resourceType: "PractitionerRole", id: "visible" } },
    ]);
    const rows: string[] = [];
    await scanCurrent(db, access, "Practitioner", r => rows.push(r.id));
    expect(rows).toEqual(["visible"]);
    const all = await reader.history(access, "_history");
    expect(all.total).toBe(2);
    const type = await reader.history(access, "Practitioner/_history");
    expect(type.total).toBe(1);
    expect(type.entry[0].resource.id).toBe("visible");
    const cutoff = encodeURIComponent(type.entry[0].response.lastModified);
    for (const path of ["Practitioner/_history", "Practitioner/visible/_history"]) {
      expect((await reader.history(access, path + "?_since=" + cutoff)).total).toBe(1);
      expect((await reader.history(access, path + "?_since=9999-01-01T00:00:00Z")).total).toBe(0);
    }
  })
);
run(
  "an in-flight insert with an older timestamp cannot enter a history continuation",
  () =>
    scenario(async (db, reader) => {
      await seed(
        db,
        ["a", "c"].map((id) => ({ scope: "public", resource: person(id) }))
      );
      const first = await db.begin(async (tx) => {
        await tx`insert into resource(key,kind,scope,current_version) values ('Practitioner/b','Practitioner','public',1)`;
        await tx`insert into revision(key,version,body,recorded)
      select 'Practitioner/b',1,'{"resourceType":"Practitioner","id":"b","meta":{"versionId":"1"}}',recorded
      from revision where key='Practitioner/a'`;
        return reader.history(access, "_history?_count=1");
      });
      expect(first.total).toBe(2);
      const next = first.link.find((l) => l.relation === "next")!.url;
      const second = await reader.history(access, next);
      expect(second.total).toBe(2);
      expect(second.entry[0].resource.id).toBe("a");
      expect(second.link).toHaveLength(1);
      expect((await reader.history(access, "_history")).total).toBe(3);
      const update = await transaction(
        db,
        { actor: "writer", scope: "public" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: {
                method: "PUT",
                url: "Practitioner/c",
                ifMatch: 'W/"1"',
              },
              resource: person("c"),
            },
          ],
        }
      );
      const stamp = update.entry[0].resource.meta.lastUpdated;
      const changed = await reader.history(
        access,
        "_history?_since=" + encodeURIComponent(stamp)
      );
      expect(
        changed.entry.find(
          (e: any) => e.response.location === "Practitioner/c/_history/2"
        )?.response.lastModified
      ).toBe(stamp);
    })
);
run(
  "ownership is enforced even when loading revisions and terms directly",
  () =>
    scenario(async (db) => {
      await seed(db, [{ scope: "restricted", resource: person("closed") }]);
      await expect(
        db`insert into revision(key,version,scope) values ('Practitioner/closed',2,'public')`
      ).rejects.toThrow();
      await expect(db`insert into indexed_term(key,slot,ordinal,code,value,scope)
    select 'Practitioner/closed',active,101,'name','public','public' from index_state`).rejects.toThrow();
    })
);
const versions = process.env.ENGINE_HISTORY_SCALE === "1" ? 100003 : 2003;
run(
  `history traverses ${versions} versions without a retained match array`,
  () =>
    scenario(async (db, reader) => {
      await db.begin(async (tx) => {
        await tx`insert into resource(key,kind,scope,current_version) values ('Practitioner/edits','Practitioner','public',${versions})`;
        await tx`insert into revision(key,version,scope,body)
      select 'Practitioner/edits',n,'public','{"resourceType":"Practitioner","id":"edits","meta":{"versionId":"'||n||'"}}'
      from generate_series(1,${versions}::int) n`;
      });
      let path: string | undefined = "Practitioner/edits/_history?_count=1000";
      let expected = versions;
      while (path) {
        const page = await reader.history(access, path);
        expect(page.total).toBe(versions);
        for (const entry of page.entry)
          if (entry.resource.meta.versionId !== String(expected--))
            throw Error("History gap");
        path = page.link.find((l) => l.relation === "next")?.url;
      }
      expect(expected).toBe(0);
    }),
  30000
);

run("agenda reads restrict dates and template edges to current visible heads and keep private dates sealed", () =>
  scenario(async db => {
    const secret = crypto.randomUUID();
    const base = {
      id:"night", owner:"147", ownerName:"Group", title:"Meeting", version:"1", minutes:45,
      cancelled:true, audience:"public" as const, start:"2026-10-26T23:45:00Z",
    };
    const occurrence = {...base, series:"template", recurrenceId:1};
    const template = {...base, id:"template", cancelled:false, isTemplate:true,
      rule:{frequency:"weekly" as const,until:"2027-03-01"}};
    const chairsCall = {...base, id:"chairs-only", cancelled:false, audience:"chairs" as const};
    const chairsScope = "calendar:chairs:147";
    const chairAccess = { ...access, scopes: ["public", chairsScope] };
    await seed(db, [template, occurrence, chairsCall, {...template,id:"unused"},
      {...base,id:"tomorrow",start:"2026-10-28T00:00:00Z"},
      {...template,id:"limited"}, {...occurrence,id:"no-parent",series:"limited"},
      {...chairsCall,id:"hidden"},
    ].map(call => ({
      resource:toAppointment(call),
      scope:call.id === "chairs-only" ? chairsScope : ["limited","hidden"].includes(call.id) ? "private" : "public",
    })));
    const from = Date.parse("2026-10-27"), to = Date.parse("2026-10-28");
    const visited: string[] = [];
    const store = createStore("http://127.0.0.1:1", undefined, (visit, window) =>
      scanAppointments(db,chairAccess,r => { visited.push(r.id); return visit(r); },window));
    const ids = async (id: string | null) => (await store.agenda(from,to,id)).map(r=>r.id).sort();
    expect(await ids(null)).toEqual(["chairs-only","night","no-parent","template"]);
    expect(visited.sort()).toEqual(["chairs-only","night","no-parent","template"]);
    expect(await ids("night")).toEqual(["night","template"]);
    visited.length = 0;
    const publicRows = await store.agenda(from,to,null,{publicOnly:true});
    expect(publicRows.map(r=>r.id).sort()).toEqual(["night","no-parent","template"]);
    expect(visited).not.toContain("chairs-only");
    expect(await store.agenda(NaN,NaN,"chairs-only",{publicOnly:true})).toEqual([]);
    expect(await ids("hidden")).toEqual([]);
    expect(await ids("no-parent")).toEqual(["no-parent"]);
    expect(await ids("chairs-only")).toEqual(["chairs-only"]);
    // Plain FHIR Appointment in native RLS scope has its date indexed in term
    expect(await db`select key from term where key='Appointment/chairs-only' and code='date'`).toHaveLength(1);
    const moved = {...chairsCall, start:"2026-12-01T12:00:00.000Z"};
    await transaction(db, {actor:"fixture",scope:chairsScope}, {
      resourceType:"Bundle",type:"transaction",
      entry:[{resource:toAppointment(moved),request:{method:"PUT",url:"Appointment/chairs-only"}}],
    });
    visited.length = 0;
    expect(await ids(null)).toEqual(["night","no-parent","template"]);
    expect(visited).not.toContain("chairs-only");
    expect((await store.agenda(NaN,NaN,moved.id))[0].start).toBe(moved.start);
  }));

run("calendar upgrades, live writes, slot changes and tombstones preserve visible appointment versions", () =>
  scenario(async db => {
    // Start with an existing calendar without appointment_listing.
    await db.unsafe(`
      drop trigger appointment_listing_change on index_head;
      drop function refresh_appointment_listing();
      drop view appointment_rows;
      drop table appointment_listing;
    `).simple();
    const call = {
      id:"morning", owner:"147", ownerName:"Group", title:"Open", version:"1",
      minutes:45, cancelled:false, audience:"public" as const, start:"2026-10-26T09:00:00-05:00",
    };
    const appointment = toAppointment(call);
    const key = "Appointment/morning";
    const chairsScope = "calendar:chairs:147";
    await seed(db, [
      { scope:"public", resource:appointment },
      { scope:chairsScope, resource:toAppointment({...call,id:"chairs",title:"Secret",audience:"chairs"}) },
      { scope:"staff", resource:toAppointment({...call,id:"staff"}) },
    ]);
    const window = { earliest:Date.parse("2026-10-26T14:00Z"), until:Date.parse("2026-10-27") };
    const read = async (grant: Access = access) => {
      const seen: string[] = [];
      await scanAppointments(db,grant,r => { seen.push(r.id + "/" + r.meta.versionId); return undefined; },window);
      return seen.sort();
    };
    const staff = {...access, scopes:["staff"], only:["Appointment/staff"]};
    const chairGrant = {...access, scopes:["public", chairsScope]};
    const before = await read();
    expect(before).toEqual(["morning/1"]);
    expect(await read(chairGrant)).toEqual(["chairs/1","morning/1"]);
    const install = await Bun.file(import.meta.dir + "/search/appointment-list.sql").text();
    await db.begin(async tx => { await tx.unsafe(install).simple(); });
    expect(await read()).toEqual(before);
    expect(await read(chairGrant)).toEqual(["chairs/1","morning/1"]);
    expect(await read(staff)).toEqual(["staff/1"]);
    expect(await read({...staff,only:[]})).toEqual([]);
    const write = (resource?: any) => transaction(db,{actor:"fixture",scope:"public"}, {
      resourceType:"Bundle",type:"transaction",
      entry:[{request:{method:resource ? "PUT" : "DELETE",url:key},resource}],
    });
    await rebuildGeneration(db);
    expect(await read()).toEqual(before);
    // Reader sees one slot, including when the other slot still holds
    // the earlier version and the source has just changed.
    await scopedRead(db,access,async tx => {
      const visible = () => tx`select version from appointment_listing where key=${key}`;
      expect(await visible()).toEqual([{version:1}]);
      await write(toAppointment({...call,start:"2026-10-27T00:00:00Z"}));
      expect(await visible()).toEqual([{version:1}]);
    });
    expect(await read()).toEqual([]);
    await rollbackGeneration(db);
    expect(await read()).toEqual([]);
    await write(appointment);
    expect(await read()).toEqual(["morning/3"]);
    await write();
    expect(await read()).toEqual([]);
    await rebuildGeneration(db);
    expect(await read()).toEqual([]);
  }), 15000);

run("agenda reads use one snapshot for picked accounts, memberships, user-scoped preferences and RLS calls", () =>
  scenario(async db => {
    const { scanAgenda } = await import("./current");
    const { readAgenda } = await import("../calendar/store");
    const { encodePreferences, decodePreferences } = await import("../calendar/preferences");
    const actor = { practitioner: "visitor", method: "picked" };
    const group = (id: string) => ({
      resourceType: "Group", id, type: "person", actual: true,
      member: [{ entity: { reference: "Practitioner/visitor" } }],
    });
    const call = {
      id: "team", owner: "147", ownerName: "Team", title: "Member call", version: "1", minutes: 45,
      cancelled: false, audience: "members" as const, start: "2026-10-26T23:45:00Z",
    };
    const memberScope = "calendar:members:147";
    const visitorScope = "user:visitor";
    const visitorAccess: Access = { ...access, scopes: ["public", visitorScope, memberScope] };
    const prefs = encodePreferences("visitor", {
      ...decodePreferences("visitor", null), dates: ["team"],
    });
    const member = person("visitor");
    await seed(db, [
      ...[member, ...Array.from({length: 501}, (_, i) => group("member-" + i))]
        .map(resource => ({ scope: "public", resource })),
      { scope: visitorScope, resource: prefs },
      { scope: memberScope, resource: toAppointment(call) },
      ...[person("restricted"), group("hidden")].map(resource => ({ scope: "private", resource })),
    ]);
    const request = new Request("http://localhost/api/calendar?id=team");
    const read = (as: import("../calendar/types").Actor, grant: Parameters<typeof scanAgenda>[1] = visitorAccess) =>
      readAgenda((_, visit, window) => scanAgenda(db, grant, as, visit, window), request, NaN, NaN, "team");
    const anonymous = await read({});
    expect(anonymous.calls).toHaveLength(0);
    expect(anonymous.groups).toHaveLength(0);
    expect(anonymous.preferences).toBeNull();
    await expect(read({ practitioner: "restricted" })).rejects.toMatchObject({ status: 401 });
    await expect(read({ practitioner: "absent" })).rejects.toMatchObject({ status: 401 });
    expect((await read({...actor, agent:{scope:{kind:"space", id:"147"}}})).preferences).toBeNull();
    // Commit between the start of the repeatable read and the account
    // check. No mixture of the new and old authorizations may be returned.
    const before = await read(actor, async () => {
      await transaction(db, {actor:"fixture",scope:"public"}, {
        resourceType:"Bundle", type:"transaction", entry:[
          { request:{ method:"PUT", url:"Practitioner/visitor" }, resource:{ ...member, active:false } },
          { request:{ method:"DELETE", url:"Group/member-500" } },
        ],
      });
      await transaction(db, {actor:"fixture",scope:visitorScope}, {
        resourceType:"Bundle", type:"transaction", entry:[
          { request:{ method:"DELETE", url:"Basic/" + prefs.id } },
        ],
      });
      await transaction(db, {actor:"fixture",scope:memberScope}, {
        resourceType:"Bundle", type:"transaction", entry:[
          { request:{ method:"DELETE", url:"Appointment/team" } },
        ],
      });
      return visitorAccess;
    });
    expect(before.groups).toHaveLength(501);
    expect(before.groups.some(g => g.id === "hidden")).toBe(false);
    expect(before.calls.map(c => c.id)).toEqual(["team"]);
    expect(decodePreferences("visitor", before.preferences).dates).toEqual(["team"]);
    await expect(read(actor)).rejects.toMatchObject({ status: 401 });
    const after = await read({...actor, method:"import"});
    expect(after.groups).toHaveLength(500);
    expect(after.preferences).toBeNull();
    expect(after.calls).toHaveLength(0);
  }));
