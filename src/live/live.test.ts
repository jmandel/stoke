// Live events: the bus (numbering, replay, gap), topic matching, the SSE stream (handshake,
// Last-Event-ID resume, gap) and rest-hook delivery against a local receiver. The FHIR server is a
// small in-memory stand-in, so these run without HAPI.
import { afterAll, describe, expect, test } from "bun:test";
import { Bus, type ChangeEvent } from "./server/bus";
import { MAX_ANON, MAX_PER_OWNER, TAB_RECONNECT_MS, subscriptions } from "./server/subscriptions";
import { MAX_QUEUED, streams } from "./server/stream";
import { factsBuilder } from "./server/facts";
import { BP, CS_CHANNEL_TYPE, filtersAccept, parseFilters, topicUrl, triggers, type Facts } from "./topics";
import { readNotification } from "./notification";
import { liveEvents } from "./server";
import { BROWSER_TAB_TAG, EXT_SUB } from "./topics";

const facts = (x: Partial<Facts>): Facts => ({ type: "Task", id: "t1", version: "2", action: "update", kind: "issue", about: [], ...x });
const change = (x: Partial<Facts>) => ({ kind: "change" as const, facts: facts(x), actor: { method: "picked" as const, practitioner: "u-you" }, source: "proxy" as const });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe("bus", () => {
  test("numbers only go up, and are the same across listeners", async () => {
    const bus = new Bus();
    const seen: number[] = [];
    bus.listen((e) => seen.push(e.seq));
    const a = bus.publish<ChangeEvent>(change({}));
    const b = bus.publish<ChangeEvent>(change({}));
    await tick();
    expect(b.seq).toBeGreaterThan(a.seq);
    expect(seen).toEqual([a.seq, b.seq]);
    expect(a.seq).toBeGreaterThan(bus.bootSeq);
  });
  test("since(n) replays what came after n; older than the buffer or before boot is a gap", async () => {
    const bus = new Bus();
    const a = bus.publish<ChangeEvent>(change({ id: "a" }));
    const b = bus.publish<ChangeEvent>(change({ id: "b" }));
    const c = bus.publish<ChangeEvent>(change({ id: "c" }));
    await tick();
    const r = bus.since(a.seq);
    expect(r === "gap" ? r : r.map((e) => e.seq)).toEqual([b.seq, c.seq]);
    expect(bus.since(c.seq)).toEqual([]);
    expect(bus.since(bus.bootSeq - 1)).toBe("gap"); // from a previous server process
    expect(bus.since(bus.bootSeq)).not.toBe("gap");
  });
  test("the buffer is bounded; a resume older than it gets a gap", async () => {
    const bus = new Bus();
    const first = bus.publish<ChangeEvent>(change({}));
    for (let i = 0; i < 5010; i++) bus.publish<ChangeEvent>(change({ id: `x${i}` }));
    await tick(20);
    expect(bus.since(first.seq)).toBe("gap");
    const r = bus.since(bus.latest - 10);
    expect(r === "gap" ? r : r.length).toBe(10);
  });
});

describe("topics", () => {
  test("filters parse in the backport forms", () => {
    expect(parseFilters(["Task?space=SIA,PCT", "status=done"])).toEqual({ space: ["SIA", "PCT"], status: ["done"] });
    expect(parseFilters(["Task.space=SIA"])).toEqual({ space: ["SIA"] });
    expect(typeof parseFilters(["nonsense"])).toBe("string");
    // Malformed percent escapes are rejected cleanly instead of throwing URIError.
    expect(typeof parseFilters(["space=100%"])).toBe("string");
    expect(typeof parseFilters(["space=%E0%A4%A"])).toBe("string");
    // A name that Object.prototype also has is just a name (not an inherited value).
    expect(parseFilters(["constructor=x", "tostring=y"])).toEqual({ constructor: ["x"], tostring: ["y"] } as any);
  });
  test("page and issue subscribers see an attachment arrive and leave", async () => {
    const facts = factsBuilder(async () => undefined);
    for (const reference of ["Composition/wgm", "Task/fhir"]) {
      const file = { context: { related: [{ reference }] } };
      for (const action of ["create", "delete"] as const) {
        const x = await facts.build("DocumentReference", "doc", "1", action,
          action === "create" ? file : undefined, action === "delete" ? file : undefined);
        expect(x.kind).toBe("attachment");
        expect(filtersAccept({ focus: [reference] }, x)).toBe(true);
        expect(filtersAccept({ focus: ["Composition/elsewhere"] }, x)).toBe(false);
        expect(triggers("comment-posted", x)).toBe(false);
      }
    }
  });
  test("triggers and filters", () => {
    const done = facts({ issueType: "decision", column: "done", prevColumn: "review", space: "SIA" });
    expect(triggers("decision-decided", done)).toBe(true);
    expect(triggers("decision-decided", { ...done, prevColumn: "done" })).toBe(false);
    expect(triggers("issue-changed", done) && filtersAccept({ space: ["SIA"], status: ["done"] }, done)).toBe(true);
    expect(filtersAccept({ space: ["PCT"] }, done)).toBe(false);
    // An issue moved from SIA to PCT: both spaces' boards hear of it.
    const moved = facts({ space: "PCT", prevSpace: "SIA" });
    expect(filtersAccept({ space: ["SIA"] }, moved) && filtersAccept({ space: ["PCT"] }, moved)).toBe(true);
    expect(filtersAccept({ space: ["IPS"] }, moved)).toBe(false);
    const comment = facts({ type: "Communication", kind: "comment", action: "create", about: ["Task/t9"], mentioned: ["u-you"] });
    expect(triggers("comment-posted", comment) && filtersAccept({ focus: ["Task/t9"], mentioned: ["Practitioner/u-you"] }, comment)).toBe(true);
    const qr = facts({ type: "QuestionnaireResponse", kind: "response", action: "update", qrStatus: "completed", prevQrStatus: "in-progress", form: "https://x/Q/a" });
    expect(triggers("form-response-submitted", qr) && filtersAccept({ form: ["https://x/Q/a"] }, qr)).toBe(true);
    expect(triggers("form-response-submitted", { ...qr, prevQrStatus: "completed" })).toBe(false);
    expect(filtersAccept({ nosuch: ["x"] }, qr)).toBe(false);
  });
});

// ---------- a stand-in FHIR server (Subscriptions only) and a rest-hook receiver ----------
const store = new Map<string, any>();
let n = 0;
const fake = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const m = /^\/fhir\/Subscription(?:\/([^/]+))?$/.exec(u.pathname);
    if (!m) return new Response("not found", { status: 404 });
    if (req.method === "POST") { const r = { ...(await req.json()), id: `s${++n}`, meta: { versionId: "1" } }; store.set(r.id, r); return Response.json(r, { status: 201 }); }
    if (req.method === "PUT") { const r = await req.json(); r.meta = { versionId: String(Number(store.get(m[1])?.meta?.versionId ?? 0) + 1) }; store.set(m[1], r); return Response.json(r); }
    if (req.method === "DELETE") { store.delete(m[1]!); return new Response(null, { status: 204 }); }
    if (m[1]) return store.has(m[1]) ? Response.json(store.get(m[1])) : new Response("gone", { status: 404 });
    return Response.json({ resourceType: "Bundle", entry: [...store.values()].map((resource) => ({ resource })) });
  },
});
const received: any[] = [];
let failHook = false;
const hook = Bun.serve({
  port: 0,
  async fetch(req) {
    received.push({ at: Date.now(), headers: Object.fromEntries(req.headers), body: await req.json() });
    return new Response(null, { status: failHook ? 500 : 200 });
  },
});
afterAll(() => { fake.stop(true); hook.stop(true); });

class Denied extends Error { constructor(public status: number, message: string, public code = "forbidden") { super(message); } }
function setup(opts?: { allowLoopback?: boolean; observe?: any; resolveHost?: (h: string) => Promise<{ address: string; family?: number }[]> }) {
  const bus = new Bus();
  const subs = subscriptions({
    upstream: `http://localhost:${fake.port}/fhir`, publicUrl: "https://jf.test", production: false, pepper: "p",
    facts: factsBuilder(async () => undefined), deny: (s, m, c) => new Denied(s, m, c), tokenActive: async () => true, bus, retryMs: [30, 30, 30],
    allowLoopback: opts?.allowLoopback,
    resolveHost: opts?.resolveHost,
  });
  return { bus, subs, sse: streams(bus, subs, "https://jf.test/fhir", undefined, opts?.observe) };
}
const sseSub = (filter: string) => ({
  resourceType: "Subscription", status: "requested", criteria: topicUrl("space-activity"),
  _criteria: { extension: [{ url: BP.filterCriteria, valueString: filter }] },
  channel: { type: "rest-hook", _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] } },
});
const you = { practitioner: "u-you", method: "picked" };

/** Read SSE frames from a Response until `until` says stop (or timeout). */
async function frames(res: Response, until: (fs: { event: string; id?: string; data: any }[]) => boolean, ms = 3000) {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const out: { event: string; id?: string; data: any }[] = [];
  let buf = "";
  const stop = Date.now() + ms;
  while (!until(out) && Date.now() < stop) {
    const r = await Promise.race([reader.read(), tick(stop - Date.now()).then(() => ({ done: true, value: "" }))]) as any;
    if (r.done) break;
    buf += r.value;
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const f = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = /^event: (.*)$/m.exec(f)?.[1];
      if (!ev) continue;
      out.push({ event: ev, id: /^id: (.*)$/m.exec(f)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(f)?.[1] ?? "null") });
    }
  }
  reader.cancel().catch(() => {});
  return out;
}
const refuse = (status: number, code: string, text: string) => Response.json({ code, text }, { status });

describe("SSE stream", () => {
  test("handshake, then a notification Bundle per matching event; others are filtered out", async () => {
    const { bus, subs, sse } = setup();
    const w = await subs.write("POST", undefined, sseSub("space=SIA"), you);
    expect(w.status).toBe(201);
    const res = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${w.body.id}`), you, refuse);
    setTimeout(() => { bus.publish(change({ id: "other", space: "PCT" })); bus.publish(change({ id: "mine", space: "SIA", version: "7" })); }, 50);
    const fs = await frames(res, (f) => f.filter((x) => x.event === "fhir-notification").length >= 2);
    expect(fs[0].event).toBe("fhir-notification");
    expect(readNotification(fs[0].data).type).toBe("handshake");
    const ev = readNotification(fs[1].data);
    expect(ev.type).toBe("event-notification");
    expect(ev.events[0].focus).toBe("Task/mine/_history/7");
    expect(fs[1].data.entry[1].fullUrl).toBe("https://jf.test/fhir/Task/mine");
    expect(fs[1].data.entry[0].resource.meta.profile[0]).toBe(BP.statusProfile);
    expect(Number(fs[1].id)).toBe(ev.events[0].n);
  });

  test("Last-Event-ID resume replays exactly what was missed; an id from before a restart gets gap", async () => {
    const { bus, subs, sse } = setup();
    const w = await subs.write("POST", undefined, sseSub("space=SIA"), you);
    const e1 = bus.publish(change({ id: "e1", space: "SIA" }));
    bus.publish(change({ id: "e2", space: "SIA" }));
    bus.publish(change({ id: "x", space: "PCT" }));
    bus.publish(change({ id: "e3", space: "SIA" }));
    await tick();
    const res = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${w.body.id}`, { headers: { "last-event-id": String(e1.seq) } }), you, refuse);
    const fs = (await frames(res, (f) => f.filter((x) => x.event === "fhir-notification").length >= 3)).filter((x) => x.event === "fhir-notification").slice(1);
    expect(fs.map((f) => readNotification(f.data).events[0].focus)).toEqual(["Task/e2/_history/2", "Task/e3/_history/2"]);

    const old = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${w.body.id}&lastEventId=${bus.bootSeq - 5}`), you, refuse);
    const gf = await frames(old, (f) => f.some((x) => x.event === "gap"));
    const gap = gf.find((x) => x.event === "gap")!;
    expect(gap.data.lastEventId).toBe(String(bus.bootSeq - 5));
    expect(Number(gap.id)).toBe(bus.latest);
  });

  test("only the owner may stream; a binding token works once", async () => {
    const { subs, sse } = setup();
    const w = await subs.write("POST", undefined, sseSub("space=SIA"), you);
    expect(sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${w.body.id}`), { practitioner: "u-other" }, refuse).status).toBe(403);
    const t = subs.bindingToken([w.body.id], you);
    expect(sse.handle(new Request(`https://jf.test/fhir/$stream?binding-token=${t.token}`), {}, refuse).status).toBe(200);
    expect(sse.handle(new Request(`https://jf.test/fhir/$stream?binding-token=${t.token}`), {}, refuse).status).toBe(401);
  });

  test("messages (presence, doc-update) go to streams on that topic whose filters accept them", async () => {
    const { bus, subs, sse } = setup();
    const w = await subs.write("POST", undefined, { ...sseSub("subject=Task/t1"), criteria: topicUrl("presence") }, you);
    expect(w.status).toBe(201);
    const res = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${w.body.id}`), you, refuse);
    setTimeout(() => {
      bus.publish({ kind: "message", topic: "presence", event: "presence", attrs: { subject: "Task/t2" }, data: { no: 1 } });
      bus.publish({ kind: "message", topic: "presence", event: "presence", attrs: { subject: "Task/t1", space: "SIA" }, data: { yes: 1 } });
    }, 50);
    const fs = await frames(res, (f) => f.some((x) => x.event === "presence"));
    const p = fs.filter((x) => x.event === "presence");
    expect(p.length).toBe(1);
    expect(p[0].data.data).toEqual({ yes: 1 });
  });

  test("a client that never reads is dropped once MAX_QUEUED bytes wait for it, not buffered without end", async () => {
    const { bus, subs, sse } = setup();
    const w = await subs.write("POST", undefined, { ...sseSub("subject=Task/t1"), criteria: topicUrl("presence") }, you);
    const res = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${w.body.id}`), you, refuse);
    expect(res.status).toBe(200);
    expect(sse.count()).toBe(1);
    const big = "x".repeat(1_000_000);
    for (let k = 0; k * 1_000_000 <= MAX_QUEUED + 2_000_000 && sse.count(); k++) {
      bus.publish({ kind: "message", topic: "presence", event: "presence", attrs: { subject: "Task/t1" }, data: { big } });
      await tick(0);
    }
    expect(sse.count()).toBe(0);
    // What was queued before the drop is still readable, then the stream ends (the client reconnects).
    const reader = res.body!.getReader();
    let done = false;
    while (!done) done = (await reader.read()).done;
  });
});

describe("rest-hook", () => {
  test("handshake on create, notification on an event, suspended after failing", async () => {
    const { bus, subs } = setup({ allowLoopback: true });
    received.length = 0;
    const body = {
      resourceType: "Subscription", status: "requested", criteria: topicUrl("issue-changed"),
      _criteria: { extension: [{ url: BP.filterCriteria, valueString: "Task?space=SIA" }] },
      channel: { type: "rest-hook", endpoint: `http://127.0.0.1:${hook.port}/hook`, header: ["X-Secret: s3"], _payload: { extension: [{ url: BP.payloadContent, valueCode: "full-resource" }] } },
    };
    const w = await subs.write("POST", undefined, body, you);
    expect(w.status).toBe(201);
    expect(w.body.status).toBe("active");
    // Secret header value is never leaked on the public Subscription resource.
    expect(w.body.channel.header).toEqual(["X-Secret: [stored]"]);
    expect(readNotification(received[0].body).type).toBe("handshake");
    expect(received[0].headers["x-secret"]).toBe("s3");
    bus.publish({ ...change({ id: "t5", space: "SIA", version: "3" }), resource: { resourceType: "Task", id: "t5" } });
    for (let i = 0; i < 50 && received.length < 2; i++) await tick(20);
    const ev = received[1].body;
    expect(readNotification(ev).events[0].focus).toBe("Task/t5/_history/3");
    expect(ev.entry[1].resource).toEqual({ resourceType: "Task", id: "t5" });

    failHook = true;
    bus.publish(change({ id: "t6", space: "SIA" }));
    for (let i = 0; i < 100 && subs.get(w.body.id)?.status !== "error"; i++) await tick(20);
    expect(subs.get(w.body.id)?.status).toBe("error");
    failHook = false;
    // Its owner re-activates it: another handshake, then deliveries again (retaining stored secret header).
    const stored = store.get(w.body.id);
    const before = received.length;
    const back = await subs.write("PUT", w.body.id, { ...stored, status: "requested" }, you);
    expect(back.body.status).toBe("active");
    expect(subs.get(w.body.id)?.failures).toBe(0);
    expect(received[before].headers["x-secret"]).toBe("s3");
    bus.publish(change({ id: "t7", space: "SIA" }));
    for (let i = 0; i < 50 && !received.slice(before).some((r) => readNotification(r.body).type === "event-notification"); i++) await tick(20);
    expect(received.slice(before).map((r) => readNotification(r.body).type)).toEqual(["handshake", "event-notification"]);
    await expect(subs.write("PUT", w.body.id, { ...stored, status: "requested" }, { practitioner: "u-other" })).rejects.toThrow(/owner/);
  });

  test("an endpoint that fails the handshake is refused, and http is only for loopback when explicitly enabled", async () => {
    const { subs } = setup({ allowLoopback: true });
    failHook = true;
    const body = (endpoint: string, header?: string[]) => ({
      resourceType: "Subscription", status: "requested", criteria: topicUrl("issue-changed"),
      channel: { type: "rest-hook", endpoint, ...(header ? { header } : {}) },
    });
    await expect(subs.write("POST", undefined, body(`http://127.0.0.1:${hook.port}/hook`), you)).rejects.toThrow(/handshake/);
    failHook = false;
    await expect(subs.write("POST", undefined, body("http://example.org/hook"), you)).rejects.toThrow(/https/);
    // Sensitive headers are rejected.
    for (const badHeader of ["Host: internal", "Metadata-Flavor: Google", "X-Forwarded-For: 127.0.0.1", "Transfer-Encoding: chunked", "X-Stoke-Acting-As: admin"]) {
      await expect(subs.write("POST", undefined, body(`http://127.0.0.1:${hook.port}/hook`, [badHeader]), you)).rejects.toThrow(/not allowed/);
    }
  });

  test("SSRF: private, loopback and metadata addresses are blocked unconditionally even when production=false", async () => {
    const { subs } = setup(); // production: false, allowLoopback: undefined
    const body = (endpoint: string) => ({ resourceType: "Subscription", status: "requested", criteria: topicUrl("issue-changed"), channel: { type: "rest-hook", endpoint } });
    await expect(subs.write("POST", undefined, body(`http://127.0.0.1:${hook.port}/hook`), you)).rejects.toThrow(/https|public/);
    await expect(subs.write("POST", undefined, body(`https://127.0.0.1:${hook.port}/hook`), you)).rejects.toThrow(/public/);
    await expect(subs.write("POST", undefined, body("https://169.254.169.254/latest/meta-data/"), you)).rejects.toThrow(/public/);
    await expect(subs.write("POST", undefined, body("https://10.0.0.1/hook"), you)).rejects.toThrow(/public/);
    await expect(subs.write("POST", undefined, body("https://[64:ff9b:1::1]/hook"), you)).rejects.toThrow(/public/);
  });

  test("SSE observer subscribes GitHub sessions as well as picked sessions", async () => {
    const observed: string[] = [];
    const { subs, sse } = setup({
      observe: (person: string) => { observed.push(person); return () => {}; },
    });
    const gh = { practitioner: "u-gh", method: "github" };
    const w = await subs.write("POST", undefined, sseSub("space=SIA"), gh);
    const res = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${w.body.id}`), gh, refuse);
    expect(res.status).toBe(200);
    expect(observed).toEqual(["u-gh"]);
    sse.closeAll();
  });
});

describe("computed events", () => {
  test("recomputed after a change that names their key; published only when the value really changes", async () => {
    const { computedEvents } = await import("./server/computed");
    const bus = new Bus();
    let value = 1;
    const out: any[] = [];
    bus.listen((e) => { if (e.kind === "computed") out.push(e); });
    computedEvents(bus).register({
      topic: "test-computed", inputs: (f) => (f.space ? [f.space] : []),
      compute: async (k) => ({ value, attrs: { space: k }, focus: `Group/${k}` }),
      same: (a, b) => a === b, describe: (a, b) => ({ from: a, to: b }),
    }, 10);
    bus.publish(change({ space: "SIA" }));
    await tick(40); // baseline: 1
    bus.publish(change({ space: "SIA" }));
    await tick(40); // still 1: nothing published
    value = 2;
    bus.publish(change({ space: "SIA" }));
    bus.publish(change({ space: "SIA" })); // debounced into one recomputation
    await tick(40);
    expect(out.map((e) => [e.focus, e.data])).toEqual([["Group/SIA", { from: 1, to: 2 }]]);
  });
});

describe("browser-tab Subscriptions are held in memory", () => {
  const mkLive = () => liveEvents({
    upstream: `http://localhost:${fake.port}/fhir`, publicUrl: "https://jf.test", production: false, pepper: "p",
    read: async () => undefined, deny: (s, m, c) => new Denied(s, m, c), tokenActive: async () => true, mayWriteDoc: async () => undefined,
  });
  const route = (live: ReturnType<typeof mkLive>, method: string, path: string, p: any, body?: any) =>
    live.route(new Request(`https://jf.test/fhir/${path}`, { method, body: body ? JSON.stringify(body) : undefined }), path, p, "10.0.0.1");
  const other = { practitioner: "u-other", method: "picked" };

  const tab = () => ({ ...sseSub("space=SIA"), meta: { tag: [BROWSER_TAB_TAG] } });

  test("abrupt disconnects keep the same tab through a reconnect, then release it after the last stream closes", async () => {
    const { subs, sse, bus } = setup();
    const { id } = (await subs.write("POST", undefined, tab(), you)).body;
    const url = `https://jf.test/fhir/$stream?subscription=${id}`;
    // The socket may have gone away while the proxy resolved the account.
    const gone = new AbortController();
    gone.abort();
    sse.handle(new Request(url, { signal: gone.signal }), you, refuse);
    expect(sse.count()).toBe(0);
    expect(subs.get(id)!.streams).toBe(0);
    const a = new AbortController();
    const b = new AbortController();
    sse.handle(new Request(url, { signal: a.signal }), you, refuse);
    sse.handle(new Request(url, { signal: b.signal }), you, refuse);
    await subs.write("PUT", id, { ...tab(), id }, you);
    const current = subs.get(id)!;
    a.abort();
    expect(current.streams).toBe(1);
    expect(current.tabIdleSince).toBeUndefined();
    await subs.sweep();
    expect(subs.get(id)).toBe(current);
    b.abort();
    expect(current.streams).toBe(0);
    expect(current.tabIdleSince).toBeDefined();
    const last = bus.latest;
    const missed = bus.publish(change({ id: "missed", space: "SIA" }));
    await tick();
    current.tabIdleSince = Date.now() - (TAB_RECONNECT_MS - 1000);
    await subs.sweep();
    const resumed = sse.handle(new Request(url, { headers: { "last-event-id": String(last) } }), you, refuse);
    expect(resumed.status).toBe(200);
    expect(current.tabIdleSince).toBeUndefined();
    const replay = await frames(resumed, (f) => f.length >= 2);
    expect(replay[1].id).toBe(String(missed.seq));
    await tick();
    expect(current.tabIdleSince).toBeDefined();
    current.tabIdleSince = Date.now() - TAB_RECONNECT_MS;
    await subs.sweep();
    expect(sse.count()).toBe(0);
    expect(subs.get(id)).toBeUndefined();
    expect(sse.handle(new Request(url), you, refuse).status).toBe(404);
  });

  test("a never-attached tab consumes quota through the grace period but cannot block the next run", async () => {
    const live = mkLive();
    for (let i = 0; i < MAX_PER_OWNER; i++)
      expect((await route(live, "POST", "Subscription", you, tab()))!.status).toBe(201);
    expect((await route(live, "POST", "Subscription", you, tab()))!.status).toBe(429);
    for (const s of live.subs.all()) {
      expect(s.tabIdleSince).toBeDefined();
      s.tabIdleSince = Date.now() - TAB_RECONNECT_MS;
    }
    // Even before the next sweep, quota admission reclaims abandoned tabs.
    expect((await route(live, "POST", "Subscription", you, tab()))!.status).toBe(201);
    expect(live.subs.all()).toHaveLength(1);
  });

  test("only opted-in tabs age out, including anonymous tabs, and issuing a binding token gives time to attach", async () => {
    const { subs, sse } = setup();
    const explicit = (await subs.write("POST", undefined, { ...sseSub("space=SIA"), reason: "Live updates for a browser tab (space)" }, you)).body;
    const agent = (await subs.write("POST", undefined, tab(), { ...you, method: "token", tokenId: "at-1", scope: "account" })).body;
    for (const resource of [explicit, agent]) {
      const response = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${resource.id}`), you, refuse);
      await response.body!.cancel();
      expect(subs.get(resource.id)!.tabIdleSince).toBeUndefined();
    }
    const { id } = (await subs.write("POST", undefined, tab(), {})).body;
    const anon = subs.get(id)!;
    expect(anon.tabIdleSince).toBeDefined();
    anon.tabIdleSince = Date.now() - TAB_RECONNECT_MS;
    subs.bindingToken([id], {});
    await subs.sweep();
    expect(subs.get(id)).toBe(anon);
    anon.tabIdleSince = Date.now() - TAB_RECONNECT_MS;
    await subs.sweep();
    expect(subs.get(id)).toBeUndefined();
    expect(subs.all().map((s) => s.id)).toEqual([explicit.id, agent.id]);
  });

  test("an sse Subscription without a token is never written to HAPI, yet reads, updates and deletes like a stored one", async () => {
    const live = mkLive();
    const before = store.size;
    const w = await route(live, "POST", "Subscription", you, sseSub("space=SIA"));
    expect(w!.status).toBe(201);
    const made = await w!.json();
    expect(store.size).toBe(before);
    expect(live.subs.get(made.id)?.memory).toBe(true);
    expect(made.meta.versionId).toBe("1");
    // SEC-5: Only the owner can read by id or list in search; unauthenticated and other principals are blocked/filtered.
    expect((await route(live, "GET", `Subscription/${made.id}`, {}))!.status).toBe(403);
    expect((await route(live, "GET", `Subscription/${made.id}`, other))!.status).toBe(403);
    const anonListed = await (await route(live, "GET", "Subscription?status=active&_elements=id", {}))!.json();
    expect(anonListed.total).toBe(0);
    expect((await (await route(live, "GET", `Subscription/${made.id}`, you))!.json()).id).toBe(made.id);
    const listed = await (await route(live, "GET", "Subscription?status=active&_elements=id", you))!.json();
    expect(listed.entry.some((e: any) => e.resource.id === made.id)).toBe(true);
    // Update (a new version, still in memory) under the same rules: only the owner.
    const u = await route(live, "PUT", `Subscription/${made.id}`, you, { ...sseSub("space=PCT"), id: made.id });
    expect(u!.status).toBe(200);
    expect((await u!.json()).meta.versionId).toBe("2");
    expect(live.subs.get(made.id)?.filters).toEqual({ space: ["PCT"] });
    expect((await route(live, "PUT", `Subscription/${made.id}`, other, { ...sseSub("space=PCT"), id: made.id }))!.status).toBe(403);
    expect((await route(live, "DELETE", `Subscription/${made.id}`, other))!.status).toBe(403);
    expect((await route(live, "DELETE", `Subscription/${made.id}`, you))!.status).toBe(200);
    expect(live.subs.get(made.id)).toBeUndefined();
    expect((await route(live, "GET", `Subscription/${made.id}`, you))!.status).toBe(404);
    expect(store.size).toBe(before);
  });

  test("anonymous tabs too, with the per-address cap; agent tokens' Subscriptions are stored in HAPI", async () => {
    const live = mkLive();
    const ids: string[] = [];
    let status = 0;
    for (let i = 0; i < MAX_ANON + 3 && status !== 429; i++) {
      const r = await route(live, "POST", "Subscription", {}, sseSub("space=SIA"));
      status = r!.status;
      if (status === 201) ids.push((await r!.json()).id);
    }
    expect(ids.length).toBe(MAX_ANON);
    expect(status).toBe(429);
    expect(ids.every((id) => live.subs.get(id)?.memory && !store.has(id))).toBe(true);
    const tok = { practitioner: "u-you", method: "token", tokenId: "at-1", scope: "account" };
    const t = await route(live, "POST", "Subscription", tok, sseSub("space=SIA"));
    expect(t!.status).toBe(201);
    const tid = (await t!.json()).id;
    expect(store.has(tid)).toBe(true);
    expect(live.subs.get(tid)?.memory).toBeFalsy();
  });

  test("ended ones are swept without HAPI; tab Subscriptions an older version stored are deleted at startup", async () => {
    const live = mkLive();
    const w = await (await route(live, "POST", "Subscription", {}, sseSub("space=SIA")))!.json();
    live.subs.get(w.id)!.end = Date.now() - 1;
    await live.subs.sweep();
    expect(live.subs.get(w.id)).toBeUndefined();
    // A tab Subscription an older version stored (sse, no token): deleted at startup; an agent's stays.
    store.set("old-tab", { ...sseSub("space=SIA"), id: "old-tab", extension: [{ url: EXT_SUB.owner, valueReference: { reference: "Practitioner/u-you" } }] });
    store.set("agent-sse", { ...sseSub("space=SIA"), id: "agent-sse", extension: [{ url: EXT_SUB.owner, valueReference: { reference: "Practitioner/u-you" } }, { url: EXT_SUB.token, valueReference: { reference: "Basic/at-1" } }] });
    const fresh = mkLive();
    await fresh.subs.load();
    expect(store.has("old-tab")).toBe(false);
    expect(fresh.subs.get("old-tab")).toBeUndefined();
    expect(fresh.subs.get("agent-sse")?.memory).toBeFalsy();
  });
});
