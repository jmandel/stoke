import { test, expect } from "bun:test";
import { fromAppointment, toAppointment } from "./model";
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
  const locked = toAppointment({ ...origin, audience: "chairs" }, "secret");
  expect(locked.requestedPeriod).toBeUndefined();
  expect(fromAppointment(locked, "secret")?.isTemplate).toBe(true);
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
test("restricted envelope exposes no timing or host metadata and binds the payload to the resource ID", () => {
  const locked = toAppointment({ ...call, audience: "chairs" }, "secret");
  for (const key of [
    "start",
    "end",
    "description",
    "identifier",
    "minutesDuration",
    "comment",
  ])
    expect(locked[key]).toBeUndefined();
  expect(JSON.stringify(locked)).not.toContain(call.ownerName);
  expect(fromAppointment(locked, "secret")?.title).toBe(call.title);
  expect(() => fromAppointment({ ...locked, id: "other" }, "secret")).toThrow();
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

test("single-event iCal reads only the named public date, never an entire agenda", async () => {
  const { calendarService } = await import("./service");
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      paths.push(path);
      const id = path.split("/").pop()!;
      return Response.json(toAppointment({
        ...call, id, audience: id === "hidden" ? "members" : "public",
      }, "test"));
    },
  });
  try {
    const service = calendarService({
      upstream: server.url.origin, secret: "test", stable: true, demo: true,
      principal: async () => ({}), base: () => server.url.origin,
      provenance: () => ({}), wrote: () => {},
    });
    const get = (id: string) => service.handle(new Request(server.url.origin +
      "/api/calendar/event/" + id + ".ics"));
    expect(await (await get("call-1")).text()).toContain("BEGIN:VEVENT");
    expect((await get("hidden")).status).toBe(404);
    expect(paths).toEqual(["/Appointment/call-1", "/Appointment/hidden"]);
  } finally { server.stop(true); }
});
