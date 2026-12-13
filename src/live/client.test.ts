import { afterEach, beforeEach, expect, test } from "bun:test";
import { BROWSER_TAB_TAG } from "./topics";

// A separate module instance for the tab so the page lifecycle handlers attach
// to a synthetic EventTarget even if a different suite already loaded client.ts.
const tab = new EventTarget();
const originalWindow = globalThis.window;
Object.assign(globalThis, { window: tab });
const live: typeof import("./client") = await import("./client.ts" + "?test-tab");
if (originalWindow) globalThis.window = originalWindow;
else Reflect.deleteProperty(globalThis, "window");

const originalFetch = globalThis.fetch;
const stops: Array<() => void> = [];
type Call = { method: string; url: string; owner: string | null; keepalive?: boolean; body?: any };
let calls: Call[];
let respond: (call: Call) => Promise<Response>;
const writes = (method: string) => calls.filter(c => c.method === method);
async function until(check: () => boolean) {
  const deadline = Date.now() + 1500;
  while (!check() && Date.now() < deadline) await Bun.sleep(10);
  expect(check()).toBe(true);
}

beforeEach(() => {
  calls = [];
  respond = async c => c.method === "GET" ? new Promise<Response>(() => {}) :
    Response.json({ id: c.body?.id ?? "s" + calls.length });
  globalThis.fetch = (async (url: string, opts: RequestInit) => {
    const call = { url, method: opts.method ?? "GET", owner: new Headers(opts.headers).get("x-stoke-acting-as"),
      keepalive: opts.keepalive, body: opts.body ? JSON.parse(String(opts.body)) : undefined };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  live.setLiveIdentity("alice");
  live.setLiveEnabled(true);
});
afterEach(() => {
  live.setLiveEnabled(false);
  tab.dispatchEvent(new Event("pageshow"));
  for (const stop of stops.splice(0)) stop();
  globalThis.fetch = originalFetch;
});

test("rapid changes while creating a slot update one ID and retain it on transient PUT failure", async () => {
  const pending = Promise.withResolvers<Response>();
  const normal = respond;
  respond = c => c.method === "POST" ? pending.promise :
    c.method === "PUT" ? Promise.resolve(new Response(null, { status: 503 })) : normal(c);
  stops.push(live.watchSpace("A"));
  await until(() => writes("POST").length === 1);
  stops.push(live.watchSpace("B"));
  await Bun.sleep(90);
  pending.resolve(Response.json({ id: "one" }));
  await until(() => writes("PUT").length === 1);
  expect(writes("POST")).toHaveLength(1);
  expect(writes("PUT")[0].url).toBe("/fhir/Subscription/one");
  for (const c of [...writes("POST"), ...writes("PUT")]) expect(c.body.meta.tag).toEqual([BROWSER_TAB_TAG]);
  expect(live.liveDebug().space).toBe("one");
  stops.splice(0).forEach(stop => stop());
  await until(() => writes("DELETE").length === 1);
});

test("late POST after account switch is released by original owner", async () => {
  const pending = Promise.withResolvers<Response>();
  const normal = respond;
  respond = c => c.method === "POST" && c.owner === "alice" ? pending.promise : normal(c);
  stops.push(live.watchSpace("A"));
  await until(() => calls.length === 1);
  live.setLiveIdentity("bob");
  await until(() => !!live.liveDebug().space);
  const bobId = live.liveDebug().space;
  pending.resolve(Response.json({ id: "old" }));
  await until(() => writes("DELETE").length === 1);
  expect(writes("DELETE")[0]).toMatchObject({ url: "/fhir/Subscription/old", owner: "alice", keepalive: true });
  expect(live.liveDebug().space).toBe(bobId);
});

test("pagehide cancels scheduled work and pageshow rebuilds current watches", async () => {
  stops.push(live.watchSpace("A"));
  await until(() => !!live.liveDebug().space);
  stops.push(live.watchDoc("Composition/draft"));
  tab.dispatchEvent(new Event("pagehide"));
  await Bun.sleep(90);
  expect(writes("DELETE")).toHaveLength(1);
  expect(writes("POST")).toHaveLength(1);
  tab.dispatchEvent(new Event("pageshow"));
  await until(() => !!live.liveDebug().doc);
  expect(writes("POST")).toHaveLength(3);
});

test("a stale ID in a multi-slot stream does not orphan the other subscriptions", async () => {
  const normal = respond;
  respond = c => c.method === "GET" ? Promise.resolve(new Response(null, { status: 404 })) : normal(c);
  stops.push(live.watchSpace("A"), live.watchObject("Task/one"));
  await until(() => writes("DELETE").length === 2);
  expect(writes("DELETE").map(c => c.url)).toEqual(["/fhir/Subscription/s1", "/fhir/Subscription/s2"]);
  expect(live.liveStatus()).toBe("polling");
});

test("a closed tab releases late POST responses without opening a stream", async () => {
  const pending = Promise.withResolvers<Response>();
  const normal = respond;
  respond = c => c.method === "POST" ? pending.promise : normal(c);
  stops.push(live.watchSpace("A"));
  await until(() => calls.length === 1);
  tab.dispatchEvent(new Event("pagehide"));
  pending.resolve(Response.json({ id: "late" }));
  await until(() => writes("DELETE").length === 1);
  expect(writes("DELETE")[0]).toMatchObject({ url: "/fhir/Subscription/late", keepalive: true });
  expect(writes("GET")).toHaveLength(0);
  expect(live.liveStatus()).toBe("off");
});

test("throttled tab stays in polling mode, and a hidden tab cancels retry", async () => {
  respond = async () => new Response(null, { status: 429 });
  stops.push(live.watchSpace("A"));
  await until(() => live.liveStatus() === "polling");
  tab.dispatchEvent(new Event("pagehide"));
  await Bun.sleep(1050);
  expect(writes("POST")).toHaveLength(1);
  expect(live.liveStatus()).toBe("off");
});

test("a browser network change resumes the same document subscriptions immediately", async () => {
  stops.push(live.watchDoc("Composition/draft"));
  await until(() => writes("GET").length === 1);
  const id = live.liveDebug().doc;
  tab.dispatchEvent(new Event("offline"));
  expect(live.liveStatus()).toBe("polling");
  tab.dispatchEvent(new Event("online"));
  await until(() => writes("GET").length === 2);
  expect(writes("POST")).toHaveLength(1);
  expect(live.liveDebug().doc).toBe(id);
  expect(writes("GET")[1].url).toBe(writes("GET")[0].url);
});
