import { test, expect } from "bun:test";
import { callScope, fromAppointment, toAppointment } from "./model";
import { directory, catalog, createStore } from "./store";
import { SYS_SPACE_KEY } from "../model";
import { instant, boundaries, prepare } from "../../scripts/import-calls";
import type { Call } from "./types";
const call: Call = {
  id: "call-1",
  owner: "147",
  space: "FHIRI",
  ownerName: "Group One",
  title: "Call one",
  list: "List A",
  notes: "Read the agenda",
  start: "2026-10-27T19:00:00.000Z",
  minutes: 45,
  version: "3",
  cancelled: false,
  audience: "public",
};
test("appointment round trips with typed host and R5 in R4 recurrence", () => {
  const origin = {
    ...call,
    rule: { frequency: "fortnightly" as const, until: "2027-01-18" },
    isTemplate: true,
  };
  const r = toAppointment(origin, "");
  expect(r.status).toBe("proposed");
  expect(r.start).toBeUndefined();
  expect(r.end).toBeUndefined();
  expect(r.requestedPeriod).toEqual([
    { start: call.start, end: "2026-10-27T19:45:00.000Z" },
  ]);
  expect(() => toAppointment({ ...origin, cancelled: true }, "")).toThrow(
    "template"
  );
  expect(() => toAppointment({ ...origin, series: call.id }, "")).toThrow(
    "template"
  );
  expect(() => toAppointment({ ...call, series: "template" }, "")).toThrow(
    "positive"
  );
  const restricted = toAppointment({ ...origin, audience: "chairs" });
  expect(restricted.requestedPeriod).toEqual([
    { start: call.start, end: "2026-10-27T19:45:00.000Z" },
  ]);
  expect(fromAppointment(restricted)?.isTemplate).toBe(true);
  expect(fromAppointment(restricted)?.audience).toBe("chairs");
  expect(r.extension[0].valueReference.reference).toBe("Group/cf-fhiri");
  const weekly = r.extension
    .find((e: any) => e.url.endsWith("recurrenceTemplate"))
    .extension.find((e: any) => e.url === "weeklyTemplate");
  expect(weekly.extension).toEqual([
    { url: "tuesday", valueBoolean: true },
    { url: "weekInterval", valuePositiveInt: 2 },
  ]);
  expect(fromAppointment({ ...r, meta: { versionId: "3" } }, "")).toMatchObject(
    origin
  );
  const next = {
    ...call,
    id: "call-2",
    series: call.id,
    recurrenceId: 2,
    cancelled: true,
    reason: "Holiday",
    changed: true,
  };
  const child = toAppointment(next, "");
  expect(child.status).toBe("cancelled");
  expect(
    fromAppointment({ ...child, meta: { versionId: "3" } }, "")
  ).toMatchObject(next);
  const monthly = toAppointment(
    { ...origin, rule: { frequency: "monthly", until: "2027-01-01" } },
    ""
  );
  expect(fromAppointment(monthly, "")?.rule?.frequency).toBe("monthly");
});
test("restricted calls serialize as plain FHIR Appointments scoped to space/chair RLS without encryption", () => {
  const chairs = toAppointment({ ...call, audience: "chairs" });
  expect(chairs.start).toBe(call.start);
  expect(chairs.description).toBe(call.title);
  expect(fromAppointment(chairs)).toMatchObject({ id: call.id, title: call.title, audience: "chairs" });
  expect(callScope(call)).toBe("public");
  expect(callScope({ ...call, audience: "members" })).toBe("calendar:members:cf-fhiri");
  expect(callScope({ ...call, audience: "chairs" })).toBe("calendar:chairs:cf-fhiri");
  expect(callScope({ owner: "local-wg", audience: "chairs" })).toBe("calendar:chairs:local-wg");
});
test("import uses Eastern time across changes, preserves unusual source durations, and omits unapproved rows and credentials", () => {
  expect(instant("2026-03-06T10:00")).toBe("2026-03-06T15:00:00.000Z");
  expect(instant("2026-03-09T10:00")).toBe("2026-03-09T14:00:00.000Z");
  expect(() => instant("2026-03-08T02:30")).toThrow();
  const a = {
    id: 42,
    group_id: 147,
    group_name: "Group One",
    listserv: "Project",
    title: "pin: 12345678",
    start_et: "2026-05-01T09:00",
    minutes: -180,
    status: "CANCEL",
  };
  const b = {
    ...a,
    id: 43,
    title: "Private",
    group_id: 19,
    listserv: "Canary",
  };
  const out = prepare(
    [a, b],
    new Set([42]),
    new Map([[147, { space: "FHIRI" }]]),
    new Map(),
    {}
  );
  expect(out.stats).toMatchObject({
    invalidDuration: 1,
    appointments: 1,
    omitted: 1,
    owners: 1,
    spaceHosts: 0,
  });
  expect(JSON.stringify(out)).not.toMatch(
    /12345678|Private|Canary|Group\/cf-fhiri/
  );
  expect(fromAppointment(out.resources[0], "")).toMatchObject({
    minutes: 0,
    cancelled: true,
    source: 42,
  });
});
test("catalog captures consecutive WGM dates and augments missing hosts with local space identifiers", () => {
  const dates = boundaries({
    WGM1STARTDATE: "2027/01/25",
    WGM1ENDDATE: "2027/01/27",
  });
  expect(dates).toEqual(["2027-01-25", "2027-01-26", "2027-01-27"]);
  const resource = catalog(
    [
      {
        id: "147",
        space: "FHIRI",
        name: "FHIR Infrastructure",
        lists: ["Calls"],
      },
    ],
    dates
  );
  const group = (key: string) => ({
    id: "cf-" + key.toLowerCase(),
    name: key,
    identifier: [{ system: SYS_SPACE_KEY, value: key }],
  });
  const result = directory(resource, [group("FHIRI"), group("AP")]);
  expect(result.owners).toEqual([
    { id: "cf-ap", name: "AP", space: "AP" },
    {
      id: "147",
      space: "FHIRI",
      name: "FHIR Infrastructure",
      lists: ["Calls"],
    },
  ]);
  expect(result.wgm).toEqual(dates);
});
test("read store exhausts overlapping search clients once, then replaces committed versions in memory", async () => {
  let reads = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      reads++;
      const q = new URL(req.url).searchParams;
      if (q.has("_summary"))
        return Response.json({ resourceType: "Bundle", total: 751 });
      const offset = Number(q.get("_offset"));
      const entry = Array.from(
        { length: Math.min(500, 751 - offset) },
        (_, i) => ({
          resource: toAppointment(
            {
              ...call,
              id: "c" + (offset + i),
              ...(offset + i === 0
                ? {
                    isTemplate: true,
                    rule: { frequency: "weekly" as const, until: "2027-04-30" },
                  }
                : {}),
            },
            ""
          ),
        })
      );
      return Response.json({ resourceType: "Bundle", entry });
    },
  });
  try {
    const store = createStore(server.url.href, "test");
    const [a, b] = await Promise.all([store.list(), store.list()]);
    expect(a).toHaveLength(751);
    expect(a[0].isTemplate).toBe(true);
    expect(a).toBe(b);
    expect(reads).toBe(4);
    store.replace([{ ...call, id: "c1", title: "new" }]);
    const changed = await store.list();
    expect(changed).toHaveLength(751);
    expect(changed.find((c) => c.id === "c1")?.title).toBe("new");
    expect(reads).toBe(4);
  } finally {
    server.stop(true);
  }
});

test("warm agenda keeps overnight dates and related templates through replacements", async () => {
  const date = {...call, series:"weekly", recurrenceId:1, start:"2026-10-26T23:30:00Z", cancelled:true};
  const template = {...call, id:"weekly", isTemplate:true, rule:{frequency:"weekly" as const, until:"2027-04-30"}};
  const rows = [template,date,{...call,id:"later",start:"2026-10-28T00:00:00Z"}];
  const server = Bun.serve({
    hostname:"127.0.0.1", port:0,
    fetch() {
      return Response.json({resourceType:"Bundle",total:rows.length,
        entry:rows.map(c=>({resource:toAppointment(c,"secret")}))});
    },
  });
  try {
    const store = createStore(server.url.href,"secret");
    await store.list();
    const ids = async () => (await store.agenda(Date.parse("2026-10-27"), Date.parse("2026-10-28"),null)).map(c=>c.id);
    expect(await ids()).toEqual([date.id,"weekly"]);
    store.replace([{...date,start:"2026-11-01T00:00:00Z"}]);
    expect(await ids()).toEqual([]);
    expect((await store.agenda(NaN,NaN,date.id)).map(c=>c.id)).toEqual([date.id,"weekly"]);
    store.invalidate();
    await store.list();
    expect(await ids()).toEqual([date.id,"weekly"]);
  } finally {
    server.stop(true);
  }
});

test("native reads select the window, id or full list anew after a concurrent edit", async () => {
  const windows: unknown[] = [];
  let current = call;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const store = createStore("http://127.0.0.1:1", "secret", async (visit, window) => {
    windows.push(window);
    const row = current;
    if (windows.length === 1) await gate;
    visit(toAppointment(row, "secret"));
  });
  const from = Date.parse("2026-10-27"), to = Date.parse("2026-10-28");
  const old = store.agenda(from, to, null);
  current = {...call, title:"Revised"};
  expect((await store.agenda(from,to,null))[0].title).toBe("Revised");
  release();
  expect((await old)[0].title).toBe(call.title);
  expect((await store.agenda(NaN,NaN,call.id))[0].title).toBe("Revised");
  expect((await store.list())[0].title).toBe("Revised");
  current = call;
  expect((await store.list())[0].title).toBe(call.title);
  const window = { earliest: from - 86400000, until: to };
  expect(windows).toEqual([window,window,{id: call.id},undefined,undefined]);
});

test("an unavailable native snapshot fails closed and the next read retries", async () => {
  let attempts = 0;
  const store = createStore("http://127.0.0.1:1", "secret", async visit => {
    if (!attempts++) throw Error("snapshot unavailable");
    visit(toAppointment(call, "secret"));
  });
  const read = () => store.agenda(NaN, NaN, call.id);
  await expect(read()).rejects.toThrow("snapshot unavailable");
  expect((await read()).map(c => c.id)).toEqual([call.id]);
});

test("cold agenda coalesces reads and includes overnight, cancelled and sealed calls plus series templates", async () => {
  const night = { ...call, start: "2026-10-26T23:30:00Z", cancelled: true };
  const hidden = { ...call, id: "private", audience: "chairs" as const };
  const template = {
    ...call, id: "weekly", isTemplate: true,
    rule: { frequency: "weekly" as const, until: "2027-04-30" },
  };
  const paths: URLSearchParams[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const q = new URL(req.url).searchParams;
      paths.push(q);
      const rows = q.get("status") === "proposed" ? [hidden, template] : [night];
      return Response.json({ resourceType: "Bundle", total: rows.length,
        entry: rows.map(c => ({ resource: toAppointment(c, "secret") })) });
    },
  });
  try {
    const store = createStore(server.url.href, "secret");
    const read = () => store.agenda(Date.parse("2026-10-27"), Date.parse("2026-10-28"), null);
    const [a,b] = await Promise.all([read(),read()]);
    expect(a).toEqual(b);
    expect(a.map(c => c.id)).toEqual(["call-1", "private", "weekly"]);
    expect(a[1].audience).toBe("chairs");
    expect(a[2].isTemplate).toBe(true);
    const requests = paths.filter(q => !q.has("_summary"));
    expect(requests).toHaveLength(2);
    expect(requests.find(q => q.get("status") === "booked,cancelled")?.getAll("date"))
      .toEqual(["ge2026-10-26T00:00:00.000Z", "lt2026-10-28T00:00:00.000Z"]);
    expect(requests.find(q => q.get("status") === "proposed")?.has("date")).toBe(false);
    expect(await store.agenda(NaN,NaN,"id&foo")).toEqual([]);
  } finally { server.stop(true); }
});

test("single-event iCal reads only the named public date and skips principal() lookup", async () => {
  const { calendarService } = await import("./service");
  const paths: string[] = [];
  let principalCalls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      paths.push(path);
      const id = path.split("/").pop()!;
      return Response.json(toAppointment({
        ...call, id, audience: id === "hidden" ? "members" : "public",
      }));
    },
  });
  try {
    const service = calendarService({
      upstream: server.url.origin, demo: true,
      principal: async () => { principalCalls++; return {}; }, base: () => server.url.origin,
      provenance: () => ({}), wrote: () => {},
    });
    const get = (id: string) => service.handle(new Request(server.url.origin +
      "/api/calendar/event/" + id + ".ics"));
    expect(await (await get("call-1")).text()).toContain("BEGIN:VEVENT");
    expect((await get("hidden")).status).toBe(404);
    expect(principalCalls).toBe(0);
    expect(paths).toEqual(["/Appointment/call-1", "/Appointment/hidden"]);
  } finally { server.stop(true); }
});

test("personal .ics feed uses date-windowed scanAppointments instead of full-DB scan", async () => {
  const { calendarService } = await import("./service");
  const { decodePreferences, encodePreferences, preferenceId, updatePreferences } = await import("./preferences");
  const state = decodePreferences("me", null);
  const token = updatePreferences("me", state, { version: "", action: "save", issue: true, name: "Public", filter: {} }, [], [])!;
  const prefResource = { ...encodePreferences("me", state), meta: { versionId: "1" } };
  const windows: unknown[] = [];
  const upcoming = { ...call, start: new Date(Date.now() + 86400000).toISOString() };
  const service = calendarService({
    upstream: "http://127.0.0.1:1",
    demo: false,
    principal: async () => { throw Error("should not authenticate feed"); },
    base: () => "https://stoke.example",
    provenance: () => ({}),
    wrote: () => {},
    readScoped: async (path) => (path === "Basic/" + preferenceId("me") ? prefResource : null),
    scanAppointments: async (visit, window) => {
      windows.push(window);
      visit(toAppointment(upcoming));
    },
  });
  const res = await service.handle(new Request(`https://stoke.example/calendar/feed/${preferenceId("me")}.${token}.ics`));
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("BEGIN:VEVENT");
  expect(windows).toHaveLength(1);
  expect(windows[0]).toMatchObject({ publicOnly: true });
  expect(typeof (windows[0] as any).earliest).toBe("number");
});

test("WG calendar store excludes Whova meeting-session Appointments while keeping WG calls", async () => {
  const { CS_APPOINTMENT_TYPE, MEETING_APPOINTMENT_CODE, meetingId, sessionId, toSessionAppointment } =
    await import("../meetings/model");
  const wgCall = toAppointment(call, "secret");
  const meetingSession = toSessionAppointment({
    id: sessionId("septw_202509", "5001"),
    eventId: "septw_202509",
    sessionId: "5001",
    meetingId: meetingId("septw_202509"),
    title: "FHIR Infrastructure Q1",
    status: "booked",
    kind: "wgm",
    start: call.start,
    end: "2026-10-27T17:00:00Z",
    minutesDuration: 60,
    tracks: [{ id: "101", name: "FHIR-I" }],
    speakers: [{ name: "Josh Mandel", practitionerId: "p-josh" }],
  });

  // 1. Direct parser rejects meeting-session Appointments
  expect(fromAppointment(meetingSession, "secret")).toBeNull();
  expect(fromAppointment(wgCall, "secret")?.id).toBe(call.id);

  // 2. Native scanAppointments path excludes meeting-session Appointments
  const nativeStore = createStore("http://127.0.0.1:1", "secret", async (visit) => {
    visit(wgCall);
    visit(meetingSession);
  });
  expect((await nativeStore.list()).map((c) => c.id)).toEqual([call.id]);
  expect(
    (await nativeStore.agenda(Date.parse("2026-10-27"), Date.parse("2026-10-28"), null)).map((c) => c.id),
  ).toEqual([call.id]);

  // 3. HTTP search path sends appointment-type:not=...|meeting-session and also filters defensively
  const seenParams: URLSearchParams[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const q = new URL(req.url).searchParams;
      seenParams.push(q);
      return Response.json({
        resourceType: "Bundle",
        total: 2,
        entry: [{ resource: wgCall }, { resource: meetingSession }],
      });
    },
  });
  try {
    const httpStore = createStore(server.url.href, "secret");
    const calls = await httpStore.list();
    expect(calls.map((c) => c.id)).toEqual([call.id]);
    expect(seenParams.every((q) => q.get("appointment-type:not") === `${CS_APPOINTMENT_TYPE}|${MEETING_APPOINTMENT_CODE}`)).toBe(true);
  } finally {
    server.stop(true);
  }
});
