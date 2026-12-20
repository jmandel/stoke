import { SQL } from "bun";
import { expect, test } from "bun:test";
import { callScope, toAppointment } from "../../calendar/model";
import type { Call } from "../../calendar/types";
import { rosterFor } from "../../wiki/membership";
import { nativeEngine } from "../proxy";
import { Engine, initialize, seed, type Access } from "../store";

const url = process.env.ENGINE_TEST_DB;
const base = "http://localhost/fhir";
const grant = (actor: string, ...scopes: string[]): Access => ({ actor, epoch: "1", scopes: ["public", ...scopes] });
const anonymous = grant("anonymous");

async function scenario(check: (tools: {
  reader: Engine;
  move: (call: Call, title: string, audience: Call["audience"]) => Promise<Call>;
}) => Promise<void>) {
  const dsn = new URL(url!);
  dsn.pathname = "/calls_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  await admin.unsafe("create database " + dsn.pathname.slice(1));
  const db = new SQL(dsn.href, { max: 4 });
  try {
    await initialize(db);
    await seed(db, ([
      { resourceType: "Practitioner", id: "chair" },
      rosterFor("wg", [{ person: "chair", role: "cochair", start: "2020-01-01" }]),
      rosterFor("cf-wg", [{ person: "chair", role: "cochair", start: "2020-01-01" }]),
      { resourceType: "Group", id: "wg", type: "practitioner", actual: true },
      { resourceType: "Group", id: "cf-wg", type: "practitioner", actual: true },
    ] as any[]).map(resource => ({ resource, scope: "public" })));
    const native = await nativeEngine(dsn.href);
    try {
      await check({
        reader: new Engine(db, base),
        // As the calendar service commits it.
        move: async (call, title, audience) => {
          const next = { ...call, title, audience };
          const [saved] = await native.commitScoped([{
            resource: toAppointment(next), scope: callScope(next), version: call.version || undefined,
            ...(call.version ? { previousScope: callScope(call) } : {}),
          }], { practitioner: "chair" }) as any[];
          return { ...next, version: saved.version };
        },
      });
    } finally {
      await native.close();
    }
  } finally {
    await db.close();
    await admin.unsafe(`drop database ${dsn.pathname.slice(1)} with (force)`).catch(() => {});
    await admin.close();
  }
}
const draft = (id: string, owner = "wg"): Call => ({
  id, version: "", owner, ownerName: "Working Group", space: "WG", title: "", start: "2050-03-01T15:00:00Z",
  minutes: 60, cancelled: false, audience: "members",
});
async function titles(reader: Engine, access: Access, path: string) {
  const found: string[] = [];
  let total = 0;
  for (let next: string | undefined = path; next; ) {
    const page: any = await reader.history(access, next);
    total = page.total;
    for (const e of page.entry) if (e.resource?.resourceType === "Appointment") found.push(e.resource.description);
    next = page.link.find((l: any) => l.relation === "next")?.url;
  }
  return { found, total };
}

// A numeric owner is an HL7 group, whose scope comes from the space key.
for (const [owner, group] of [["wg", "wg"], ["42", "cf-wg"]]) {
  test.skipIf(!url)(`making a private call public does not publish its private revisions (owner ${owner})`, () =>
    scenario(async ({ reader, move }) => {
      let call = draft("call", owner);
      call = await move(call, "Secret one", "members");
      call = await move(call, "Secret two", "members");
      call = await move(call, "Open", "public");
      call = await move(call, "Open again", "public");
      const member = grant("Practitioner/member", "calendar:members:" + group);
      const all = ["Open again", "Open", "Secret two", "Secret one"];
      for (const path of ["Appointment/call/_history", "Appointment/_history", "Appointment/call/_history?_count=1", "Appointment/_history?_count=1"]) {
        expect(await titles(reader, anonymous, path)).toEqual({ found: ["Open again", "Open"], total: 2 });
        expect(await titles(reader, member, path)).toEqual({ found: all, total: 4 });
        expect((await titles(reader, grant("Practitioner/other", "calendar:members:other"), path)).total).toBe(2);
      }
      expect((await titles(reader, anonymous, "_history?_count=2")).found).toEqual(["Open again", "Open"]);
      for (const [version, title] of [[1, "Secret one"], [2, "Secret two"]]) {
        for (const suffix of ["", "?_elements=description", "?_summary=true"]) {
          const path = `Appointment/call/_history/${version}${suffix}`;
          const request = () => new Request(base + "/" + path);
          const refused = await reader.handle(request(), anonymous);
          expect([path, refused.status]).toEqual([path, 404]);
          expect(await refused.text()).not.toContain("Secret");
          const allowed = await reader.handle(request(), member);
          expect(allowed.status).toBe(200);
          if (suffix !== "?_summary=true") expect(await allowed.text()).toContain(title as string);
        }
      }
      for (const path of ["Appointment/call", "Appointment/call/_history/3", "Appointment/call/_history/4"])
        expect((await reader.handle(new Request(base + "/" + path), anonymous)).status).toBe(200);
      const batch = await reader.handle(new Request(base, {
        method: "POST", headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({ resourceType: "Bundle", type: "batch", entry: [
          { request: { method: "GET", url: "Appointment/call/_history/1" } },
          { request: { method: "GET", url: "Appointment/call" } },
        ] }),
      }), anonymous);
      const body = await batch.text();
      expect(body).toContain("Open again");
      expect(body).not.toContain("Secret");
    }), 30_000);
}

test.skipIf(!url)("opening a chairs' call to members keeps its earlier revisions for chairs", () =>
  scenario(async ({ reader, move }) => {
    let call: Call = { ...draft("chairs"), audience: "chairs" };
    call = await move(call, "Chairs only", "chairs");
    call = await move(call, "For members", "members");
    const path = "Appointment/chairs/_history";
    const member = grant("Practitioner/member", "calendar:members:wg");
    const chair = grant("Practitioner/chair", "calendar:members:wg", "calendar:chairs:wg");
    expect((await titles(reader, member, path)).found).toEqual(["For members"]);
    expect((await titles(reader, chair, path)).found).toEqual(["For members", "Chairs only"]);
    await expect(reader.history(anonymous, path)).rejects.toMatchObject({ status: 404 });
    await expect(reader.read(member, "Appointment/chairs/_history/1")).rejects.toMatchObject({ status: 404 });
  }), 30_000);
