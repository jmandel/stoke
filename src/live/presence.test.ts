// Presence: checking and stamping $process-message, the replay buffer (expiry, left, remaining
// ttl, caps), and the stream replaying it to late joiners and to Subscriptions whose filters change.
import { afterAll, describe, expect, test } from "bun:test";
import { Bus } from "./server/bus";
import { factsBuilder } from "./server/facts";
import { presenceService, PresenceError, BURST, MAX_PER_WHO } from "./server/presence";
import { subscriptions } from "./server/subscriptions";
import { streams } from "./server/stream";
import { presenceBundle, readPresence, CS_PRESENCE } from "./presence";
import { BP, CS_CHANNEL_TYPE, topicUrl } from "./topics";
import { EXT, SYS_SPACE_KEY } from "../model";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const DB: Record<string, any> = {
  "Task/t1": { resourceType: "Task", id: "t1", extension: [{ url: EXT.issueSpace, valueReference: { reference: "Group/g-sia" } }] },
  "Task/t2": { resourceType: "Task", id: "t2", extension: [{ url: EXT.issueSpace, valueReference: { reference: "Group/g-pct" } }] },
  "Group/g-sia": { resourceType: "Group", id: "g-sia", identifier: [{ system: SYS_SPACE_KEY, value: "SIA" }] },
  "Group/g-pct": { resourceType: "Group", id: "g-pct", identifier: [{ system: SYS_SPACE_KEY, value: "PCT" }] },
  "Practitioner/u-a": { resourceType: "Practitioner", id: "u-a", name: [{ text: "Ada" }] },
  "Practitioner/u-b": { resourceType: "Practitioner", id: "u-b", name: [{ text: "Bob" }] },
};
const read = async (path: string) => DB[path];

function setup(bus = new Bus()) {
  let t = 1_000_000;
  const sent: any[] = [];
  bus.listen((e) => sent.push(e));
  const p = presenceService({ publish: (m) => bus.publish({ kind: "message", ...m }), facts: factsBuilder(read), now: () => t });
  return { p, bus, sent, advance: (ms: number) => { t += ms; } };
}
const ada = { practitioner: "u-a", method: "picked" };
const msg = (x: Partial<Parameters<typeof presenceBundle>[0]> = {}) => JSON.stringify(presenceBundle({ subject: "Task/t1", session: "sess-aaaa1", state: "viewing", ...x }));
async function status(f: () => Promise<any>) { try { await f(); return 200; } catch (e) { return e instanceof PresenceError ? e.status : -1; } }

describe("$process-message", () => {
  test("stamps who, space and time; a forged who is replaced", async () => {
    const { p, sent } = setup();
    const b = presenceBundle({ subject: "Task/t1", session: "sess-aaaa1", state: "viewing" });
    b.entry[1].resource.parameter.push({ name: "who", valueReference: { reference: "Practitioner/u-b", display: "Bob" } });
    const res = await p.process(JSON.stringify(b), ada);
    expect(res.entry[0].resource.response.code).toBe("ok");
    await tick();
    const out = readPresence(sent[0].data)!;
    expect(out.who).toBe("u-a");
    expect(out.whoName).toBe("Ada");
    expect(out.space).toBe("SIA");
    expect(sent[0].data.entry[0].resource.sender.reference).toBe("Practitioner/u-a");
    expect(sent[0].attrs).toEqual({ subject: "Task/t1", space: "SIA" });
    expect(sent[0].replay).toBe(false);
  });
  test("agents: via the token's Device", async () => {
    const { p, sent } = setup();
    await p.process(msg(), { practitioner: "u-a", method: "token", scope: "issue:t1", tokenId: "tok1", agent: { device: "dev1", label: "Claude" } });
    await tick();
    expect(readPresence(sent[0].data)!.via).toEqual({ device: "dev1", label: "Claude" });
  });
  test("refusals: anonymous, malformed, oversize, unknown subject or parameter, token scope", async () => {
    const { p } = setup();
    expect(await status(() => p.process(msg(), {}))).toBe(401);
    expect(await status(() => p.process("{nope", ada))).toBe(400);
    expect(await status(() => p.process(JSON.stringify({ resourceType: "Bundle", type: "transaction", entry: [] }), ada))).toBe(422);
    expect(await status(() => p.process(msg({ section: "x".repeat(20_000) }), ada))).toBe(413);
    expect(await status(() => p.process(msg({ subject: "Task/nope" }), ada))).toBe(422);
    expect(await status(() => p.process(msg({ subject: "Patient/x" }), ada))).toBe(422);
    expect(await status(() => p.process(msg({ session: "short" }), ada))).toBe(422);
    const extra = presenceBundle({ subject: "Task/t1", session: "sess-aaaa1", state: "viewing" });
    extra.entry[1].resource.parameter.push({ name: "script", valueString: "x" });
    expect(await status(() => p.process(JSON.stringify(extra), ada))).toBe(422);
    const wrongCode = presenceBundle({ subject: "Task/t1", session: "sess-aaaa1", state: "viewing" });
    wrongCode.entry[0].resource.eventCoding = { system: "http://example.org/other", code: "viewing" };
    expect(await status(() => p.process(JSON.stringify(wrongCode), ada))).toBe(422);
    const tok = (scope: string) => ({ practitioner: "u-a", method: "token", scope, tokenId: "t", agent: { device: "d", label: "L" } });
    expect(await status(() => p.process(msg({ subject: "Task/t2" }), tok("issues:t1,t2")))).toBe(200);
    expect(await status(() => p.process(msg({ subject: "Task/t2" }), tok("issues:t1,t3")))).toBe(403);
    expect(await status(() => p.process(msg({ subject: "Task/t2" }), tok("issue:t1")))).toBe(403);
    expect(await status(() => p.process(msg({ subject: "Task/t1" }), tok("issue:t1")))).toBe(200);
    expect(await status(() => p.process(msg({ subject: "Task/t1" }), tok("space:g-sia")))).toBe(200);
    expect(await status(() => p.process(msg({ subject: "Group/g-sia" }), tok("space:g-sia")))).toBe(200);
    expect(await status(() => p.process(msg({ subject: "Task/t2" }), tok("space:g-sia")))).toBe(403);
    expect(await status(() => p.process(msg({ subject: "Task/t2" }), tok("account")))).toBe(200);
  });
  test("rate limit per principal, refilling over time", async () => {
    const { p, advance } = setup();
    for (let i = 0; i < BURST; i++) expect(await status(() => p.process(msg(), ada))).toBe(200);
    expect(await status(() => p.process(msg(), ada))).toBe(429);
    expect(await status(() => p.process(msg(), { practitioner: "u-b", method: "picked" }))).toBe(200);
    advance(5_000);
    expect(await status(() => p.process(msg(), ada))).toBe(200);
  });
});

describe("replay buffer", () => {
  test("latest per (who, session); left removes; entries expire after ttl; replay carries the remaining ttl", async () => {
    const { p, advance } = setup();
    await p.process(msg({ ttl: 60 }), ada);
    await p.process(msg({ ttl: 60, state: "editing", section: "description" }), ada); // same session: replaces
    await p.process(msg({ ttl: 30, session: "sess-bbbb2" }), { practitioner: "u-b", method: "picked" });
    await p.process(msg({ subject: "Task/t2", session: "sess-cccc3" }), ada);
    let r = p.replay({ subject: ["Task/t1"] });
    expect(r.length).toBe(2);
    expect(r.map((x) => readPresence(x.data)!.state).sort()).toEqual(["editing", "viewing"]);
    expect(p.replay({ space: ["SIA"] }).length).toBe(2);
    expect(p.replay({ space: ["PCT"] }).length).toBe(1);
    expect(p.replay({}).length).toBe(3);
    advance(20_000);
    r = p.replay({ subject: ["Task/t1"] });
    expect(r.map((x) => readPresence(x.data)!.ttl).sort((a, b) => a - b)).toEqual([10, 40]);
    advance(11_000); // Bob's 30 s are over
    expect(p.replay({ subject: ["Task/t1"] }).map((x) => readPresence(x.data)!.who)).toEqual(["u-a"]);
    await p.process(msg({ state: "left" }), ada);
    expect(p.replay({ subject: ["Task/t1"] }).length).toBe(0);
    // Someone else's "left" with the same session id does not remove Ada's entry.
    await p.process(msg({ subject: "Task/t2", session: "sess-cccc3", state: "left" }), { practitioner: "u-b", method: "picked" });
    expect(p.replay({ subject: ["Task/t2"] }).length).toBe(1);
    advance(60_000);
    expect(p.size()).toBe(0);
  });
  test("at most MAX_PER_WHO entries per person (the oldest go)", async () => {
    const { p, advance } = setup();
    for (let i = 0; i < MAX_PER_WHO + 5; i++) { advance(2_000); await p.process(msg({ ttl: 300, session: `sess-${String(i).padStart(5, "0")}` }), ada); }
    expect(p.size()).toBe(MAX_PER_WHO);
    expect(p.entries().some((e) => e.session === "sess-00000")).toBe(false);
  });
});

// ---------- the stream replays presence to late joiners ----------
const store = new Map<string, any>();
let n = 0;
const fake = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const m = /^\/fhir\/Subscription(?:\/([^/]+))?$/.exec(u.pathname);
    if (!m) return new Response("not found", { status: 404 });
    if (req.method === "POST") { const r = { ...(await req.json()), id: `p${++n}`, meta: { versionId: "1" } }; store.set(r.id, r); return Response.json(r, { status: 201 }); }
    if (req.method === "PUT") { const r = await req.json(); r.meta = { versionId: String(Number(store.get(m[1])?.meta?.versionId ?? 0) + 1) }; store.set(m[1], r); return Response.json(r); }
    if (m[1]) return store.has(m[1]) ? Response.json(store.get(m[1])) : new Response("gone", { status: 404 });
    return Response.json({ resourceType: "Bundle", entry: [] });
  },
});
afterAll(() => fake.stop(true));
class Denied extends Error { constructor(public status: number, message: string, public code = "forbidden") { super(message); } }
const presenceSub = (filter: string, id?: string) => ({
  resourceType: "Subscription", ...(id ? { id } : {}), status: "requested", criteria: topicUrl("presence"),
  _criteria: { extension: [{ url: BP.filterCriteria, valueString: filter }] },
  channel: { type: "rest-hook", _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] } },
});
async function frames(res: Response, until: (fs: { event: string; id?: string; data: any }[]) => boolean, ms = 3000, onStart?: () => void) {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const out: { event: string; id?: string; data: any }[] = [];
  let buf = "";
  const stop = Date.now() + ms;
  onStart?.();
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

describe("stream replay", () => {
  test("a late joiner gets current presence at once; a filter change replays for the new subject", async () => {
    const bus = new Bus();
    const facts = factsBuilder(read);
    const p = presenceService({ publish: (m) => bus.publish({ kind: "message", ...m }), facts });
    const subs = subscriptions({ upstream: `http://localhost:${fake.port}/fhir`, publicUrl: "https://jf.test", production: false, pepper: "p", facts, deny: (s, m, c) => new Denied(s, m, c), tokenActive: async () => true, bus });
    const sse = streams(bus, subs, "https://jf.test/fhir", (s) => (s.topic === "presence" ? p.replay(s.filters).map((r) => ({ event: "presence", topic: "presence", ...r })) : []));
    await p.process(msg(), ada);
    await p.process(msg({ subject: "Task/t2", session: "sess-bbbb2" }), { practitioner: "u-b", method: "picked" });
    const anon = { ip: "1.2.3.4" };
    const w = await subs.write("POST", undefined, presenceSub("subject=Task/t1"), anon);
    expect(w.status).toBe(201);
    const res = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${w.body.id}`), anon, refuse);
    const fs = await frames(res, (f) => f.filter((x) => x.event === "presence").length >= 2, 3000, () => {
      setTimeout(() => subs.write("PUT", w.body.id, presenceSub("subject=Task/t2", w.body.id), anon), 100);
    });
    const ps = fs.filter((x) => x.event === "presence");
    expect(ps.map((x) => readPresence(x.data.data)!.subject)).toEqual(["Task/t1", "Task/t2"]);
    expect(ps.every((x) => x.id === undefined && x.data.replay === true)).toBe(true);
    expect(ps[0].data.data.entry[0].resource.eventCoding.system).toBe(CS_PRESENCE);
    p.stop();
  });
});
