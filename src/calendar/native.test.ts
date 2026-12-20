import { SQL } from "bun";
import { expect, test } from "bun:test";
import { transaction } from "../engine/commit";
import { calendarAccess, scanAgenda, scanAppointments } from "../engine/current";
import { nativeEngine } from "../engine/proxy";
import { initialize, seed } from "../engine/store";
import { rosterFor } from "../wiki/membership";
import { callScope, toAppointment } from "./model";
import { calendarService } from "./service";
import { catalog } from "./store";
import type { Call } from "./types";

const host = { id: "wg", name: "Working Group", space: "WG" };
const actor = { practitioner: "chair" };
const roster = rosterFor(host.id, [{ person: "chair", role: "cochair", start: "2020-01-01" }]);
const call: Call = {
  id: "scheduled", version: "1", owner: host.id, ownerName: host.name, space: host.space,
  title: "Planning", start: "2050-03-01T15:00:00Z", minutes: 60, cancelled: false, audience: "members",
};
const directory = async (path: string) => Response.json(
  path.startsWith("Basic/") ? catalog([host], []) : { resourceType: "Bundle", total: 0, entry: [] }
);
const defaults = {
  upstream: "http://localhost", base: () => "http://localhost", demo: false,
  fhirFetch: directory, principal: async () => actor, provenance: () => ({}), wrote: () => {},
};
function post(service: ReturnType<typeof calendarService>, body: object) {
  return service.handle(new Request("http://localhost/api/calendar/manage", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: "one", preview: false, ...body }),
  }));
}

for (const audience of ["members", "chairs"] as const) {
  test(`manage reads ${audience} calls and overlap warnings with the actor's agenda grant`, async () => {
    let current = { ...call, audience };
    let groups = [roster];
    const service = calendarService({
      ...defaults,
      scanAppointments: async () => { throw Error("public scan"); },
      scanAgenda: async (_, visit) => {
        visit({ ...toAppointment(current), meta: { versionId: current.version } });
        return { actor, groups, preferences: null };
      },
      commitScoped: async rows => {
        expect(rows).toHaveLength(1);
        expect(rows[0].previousScope).toBe(callScope(current));
        return [{ version: String(Number(current.version) + 1), updated: current.start }];
      },
    });
    const preview = await post(service, { action: "create", preview: true, call: { ...call, id: "", version: "" } });
    expect((await preview.json() as any).warnings[0]).toContain("Overlaps another call");
    for (const action of ["edit", "cancel", "restore"]) {
      const result = await post(service, { action, call: { ...current, title: "New title", reason: "Holiday" } });
      expect(result.status).toBe(200);
      current = (await result.json() as any).calls[0];
      expect(current.cancelled).toBe(action === "cancel");
    }
    groups = [];
    expect((await post(service, { action: "cancel", call: current })).status).toBe(403);
  });
}

const url = process.env.ENGINE_TEST_DB;
test.skipIf(!url)("native calendar moves and series writes preserve RLS and roll back the entire batch", async () => {
  const dsn = new URL(url!);
  const name = "calendar_" + crypto.randomUUID().replaceAll("-", "");
  dsn.pathname = "/" + name;
  const admin = new SQL(url!);
  await admin.unsafe("create database " + name);
  const db = new SQL(dsn.href);
  try {
    await initialize(db);
    await seed(db, [
      { resourceType: "Practitioner", id: "chair" }, roster,
      { resourceType: "Group", id: host.id, type: "practitioner", actual: true },
    ].map(resource => ({ resource, scope: "public" })));
    const native = await nativeEngine(dsn.href);
    try {
      const service = calendarService({
        ...defaults, commitScoped: native.commitScoped,
        scanAppointments: (visit, window) => scanAppointments(db, native.sharedReads.access, visit, window),
        scanAgenda: (_, visit, window) => scanAgenda(db, tx => calendarAccess(tx, actor), actor, visit, window),
      });
      async function save(body: object): Promise<Call[]> {
        const response = await post(service, body);
        const result = await response.json() as any;
        expect(result.issue).toBeUndefined();
        return result.calls;
      }
      const scheduled = { ...call, id: "", version: "", audience: "public",
        rule: { frequency: "weekly", until: "2050-03-22" } };
      const create = { action: "create", call: scheduled };
      const heads = () => db`select key, current_version, scope from resource where kind='Appointment' order by key`;
      // Force failure after persistence, when the final occurrence is indexed.
      await db`alter table appointment_listing add constraint fail_last check (stamp < '2050-03-22')`;
      expect((await post(service, create)).ok).toBeFalse();
      expect(await heads()).toHaveLength(0);
      await db`alter table appointment_listing drop constraint fail_last`;
      let dates = await save(create);
      expect(dates).toHaveLength(4);
      expect(await heads()).toHaveLength(5);
      const versions = () => Object.fromEntries(dates.map(c => [c.id, c.version]));
      for (const audience of ["members", "chairs", "public"] as const) {
        dates = await save({ action: "edit", scope: "all", versions: versions(), call: { ...dates[0], audience } });
        const scope = callScope(dates[0]);
        expect(dates[0].audience).toBe(audience);
        expect((await heads()).every((r: { scope: string }) => r.scope === scope)).toBeTrue();
        expect(await db`select key from revision where key like 'Appointment/%' and scope <> ${scope}`).toHaveLength(0);
        expect(await db`select key from indexed_term where key like 'Appointment/%' and scope <> ${scope}`).toHaveLength(0);
        const visible: string[] = [];
        await scanAppointments(db, native.sharedReads.access, r => { visible.push(r.id); return undefined; });
        expect(visible).toHaveLength(audience === "public" ? 5 : 0);
      }
      const before = await heads();
      const rows = dates.map(c => ({ resource: toAppointment({ ...c, audience: "members" }),
        scope: "calendar:members:wg", previousScope: "public", version: c.version }));
      // Untrusted Bundle fields cannot opt ordinary engine writes into a move.
      await expect(transaction(db, { actor: "Practitioner/chair", scope: rows[0].scope }, {
        resourceType: "Bundle", type: "transaction", entry: [{
          resource: rows[0].resource,
          request: { method: "PUT", url: "Appointment/" + dates[0].id,
            ifMatch: `W/"${dates[0].version}"`, previousScope: "public" },
        }],
      })).rejects.toMatchObject({ status: 412 });
      await expect(native.commitScoped(rows, { practitioner: "outsider" }))
        .rejects.toMatchObject({ status: 403 });
      await expect(native.commitScoped(rows, { ...actor, agent: { scope: { kind: "space", id: "other" } } }))
        .rejects.toMatchObject({ status: 403 });
      await expect(native.commitScoped([{ ...rows[0], previousScope: "calendar:chairs:other" }], actor))
        .rejects.toMatchObject({ status: 403 });
      await expect(native.commitScoped([{ ...rows[0], version: "" }], actor))
        .rejects.toMatchObject({ status: 403 });
      for (const patch of [{ version: "1" }, { previousScope: "calendar:chairs:wg" }]) {
        await expect(native.commitScoped([...rows.slice(0, -1), { ...rows.at(-1)!, ...patch }], actor))
          .rejects.toMatchObject({ status: 412 });
        expect(await heads()).toEqual(before);
      }
      await db`alter table appointment_listing add constraint fail_update check (version <= 4 or stamp < '2050-03-22')`;
      for (const action of ["cancel", "edit"]) {
        const result = await post(service, { action, scope: "all", versions: versions(),
          call: { ...dates[0], audience: "chairs", reason: "Holiday" } });
        expect(result.ok).toBeFalse();
        expect(await heads()).toEqual(before);
      }
      await db`alter table appointment_listing drop constraint fail_update`;
      dates = await save({ action: "cancel", scope: "all", versions: versions(), call: { ...dates[0], reason: "Holiday" } });
      expect(dates.every(c => c.cancelled && c.version === "5")).toBeTrue();

      // Change the final two dates only. Restoring the whole series now
      // requires writes in two scopes against one public template.
      const future = dates.slice(2);
      const changed = await save({ action: "edit", scope: "future",
        versions: Object.fromEntries(future.map(c => [c.id, c.version])),
        call: { ...future[0], audience: "chairs" } });
      dates.splice(2, 2, ...changed);
      dates = await save({ action: "restore", scope: "all", versions: versions(), call: dates[0] });
      expect(dates.map(c => c.audience)).toEqual(["public", "public", "chairs", "chairs"]);
      expect(dates.map(c => c.version)).toEqual(["6", "6", "7", "7"]);
      expect(dates.every(c => !c.cancelled)).toBeTrue();

      // The same operation must work when the template itself is restricted.
      dates = await save({ action: "edit", scope: "all", versions: versions(),
        call: { ...dates[0], audience: "members" } });
      const [exception] = await save({ action: "edit", call: { ...dates[0], audience: "public" } });
      expect(exception.audience).toBe("public");
      expect(await native.readScoped("Appointment/" + exception.series, "public")).toBeNull();
      expect(await native.readScoped("Appointment/" + exception.id, "public")).toBeTruthy();
    } finally {
      await native.close();
    }
  } finally {
    await db.close();
    await admin.unsafe("drop database " + name + " with (force)");
    await admin.close();
  }
}, 30000);
