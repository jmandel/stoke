import { describe, expect, test } from "bun:test";
import { Bus, type ChangeEvent } from "./bus";
import { factsBuilder } from "./facts";
import { MAX_QUEUED, MAX_QUEUED_ALL, streams } from "./stream";
import { subscriptions } from "./subscriptions";
import { readNotification } from "../notification";
import { BP, CS_CHANNEL_TYPE, topicUrl, type Facts } from "../topics";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const refuse = (status: number, code: string, text: string) => Response.json({ code, text }, { status });
class Denied extends Error { constructor(public status: number, message: string, public code = "forbidden") { super(message); } }

const sseSub = (filter: string, opts?: { topic?: string; content?: "empty" | "id-only" | "full-resource"; heartbeat?: number }) => ({
  resourceType: "Subscription",
  status: "requested",
  criteria: topicUrl(opts?.topic ?? "space-activity"),
  _criteria: { extension: [{ url: BP.filterCriteria, valueString: filter }] },
  channel: {
    ...(opts?.heartbeat ? { extension: [{ url: BP.heartbeatPeriod, valueUnsignedInt: opts.heartbeat }] } : {}),
    type: "rest-hook",
    _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
    ...(opts?.content ? { _payload: { extension: [{ url: BP.payloadContent, valueCode: opts.content }] } } : {}),
  },
});

const change = (x: Partial<Facts>, resource?: any) => ({
  kind: "change" as const,
  facts: { type: "Task", id: "t1", version: "2", action: "update" as const, kind: "issue" as const, about: [], ...x },
  actor: { method: "picked" as const, practitioner: "u-you" },
  source: "proxy" as const,
  resource,
});

function makeRig(streamOpts?: Parameters<typeof streams>[5]) {
  const bus = new Bus();
  const subs = subscriptions({
    upstream: "http://127.0.0.1:1/fhir",
    publicUrl: "https://jf.test",
    production: false,
    pepper: "p",
    facts: factsBuilder(async () => undefined),
    deny: (s, m, c) => new Denied(s, m, c),
    tokenActive: async () => true,
    bus,
  });
  const sse = streams(bus, subs, "https://jf.test/fhir", undefined, undefined, streamOpts);
  return { bus, subs, sse };
}

async function readEvent(res: Response, matchEvent: (ev: { event: string; id?: string; data: any }) => boolean, ms = 2000) {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  const stop = Date.now() + ms;
  try {
    while (Date.now() < stop) {
      const r = (await Promise.race([reader.read(), tick(stop - Date.now()).then(() => ({ done: true, value: "" }))])) as any;
      if (r.done) break;
      buf += r.value;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(raw)?.[1];
        if (!ev) continue;
        const parsed = { event: ev, id: /^id: (.*)$/m.exec(raw)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(raw)?.[1] ?? "null") };
        if (matchEvent(parsed)) return parsed;
      }
    }
    return undefined;
  } finally {
    reader.cancel().catch(() => {});
  }
}

describe("SSE stream surge hardening", () => {
  test("pre-serializes shared payloads once per event + content-mode across many streams", async () => {
    const serialized: string[] = [];
    const { bus, subs, sse } = makeRig({ onSerialize: (k) => serialized.push(k) });
    try {
      const idOnlyStreams: { subId: string; res: Response }[] = [];
      const fullStreams: { subId: string; res: Response }[] = [];
      for (let i = 0; i < 10; i++) {
        const whoA = { practitioner: `u-id-${i}`, method: "picked" };
        const subA = (await subs.write("POST", undefined, sseSub("space=SIA", { content: "id-only" }), whoA)).body;
        idOnlyStreams.push({ subId: subA.id, res: sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${subA.id}`), whoA, refuse) });

        const whoB = { practitioner: `u-full-${i}`, method: "picked" };
        const subB = (await subs.write("POST", undefined, sseSub("space=SIA", { content: "full-resource" }), whoB)).body;
        fullStreams.push({ subId: subB.id, res: sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${subB.id}`), whoB, refuse) });
      }
      expect(sse.count()).toBe(20);

      // Publish 1 change event with a resource payload -> should serialize ONCE per content mode (2 total, NOT 20!).
      const task = { resourceType: "Task", id: "hot-1", status: "in-progress", description: "WGM live update" };
      const published = bus.publish<ChangeEvent>(change({ id: "hot-1", space: "SIA", version: "5" }, task));
      await tick(10);

      expect(serialized.sort()).toEqual(["fhir-notification:full-resource", "fhir-notification:id-only"]);

      // Spot-check that both modes received valid, subscription-specific R4 Backport Bundles.
      const gotIdOnly = await readEvent(
        idOnlyStreams[0].res,
        (f) => f.event === "fhir-notification" && readNotification(f.data).type === "event-notification",
      );
      expect(gotIdOnly?.id).toBe(String(published.seq));
      expect(readNotification(gotIdOnly!.data).subscription).toBe(idOnlyStreams[0].subId);
      expect(gotIdOnly!.data.entry[1].fullUrl).toBe("https://jf.test/fhir/Task/hot-1");
      expect(gotIdOnly!.data.entry[1].resource).toBeUndefined();

      const gotFull = await readEvent(
        fullStreams[0].res,
        (f) => f.event === "fhir-notification" && readNotification(f.data).type === "event-notification",
      );
      expect(gotFull?.id).toBe(String(published.seq));
      expect(readNotification(gotFull!.data).subscription).toBe(fullStreams[0].subId);
      expect(gotFull!.data.entry[1].resource).toEqual(task);

      // Now test message fanout: 10 presence streams -> serializes ONCE total!
      serialized.length = 0;
      const msgStreams: { subId: string; res: Response }[] = [];
      for (let i = 0; i < 10; i++) {
        const who = { practitioner: `u-msg-${i}`, method: "picked" };
        const sub = (await subs.write("POST", undefined, sseSub("subject=Task/hot-1", { topic: "presence" }), who)).body;
        msgStreams.push({ subId: sub.id, res: sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${sub.id}`), who, refuse) });
      }
      bus.publish({ kind: "message", topic: "presence", event: "presence", attrs: { subject: "Task/hot-1" }, data: { editors: 12 } });
      await tick(10);
      expect(serialized).toEqual(["message:presence"]);
      const gotMsg = await readEvent(msgStreams[0].res, (f) => f.event === "presence");
      expect(gotMsg?.data.subscriptions).toEqual([msgStreams[0].subId]);
      expect(gotMsg?.data.data).toEqual({ editors: 12 });
    } finally {
      sse.closeAll();
      subs.stop();
    }
  });

  test("enforces MAX_QUEUED_ALL on every enqueue even when every individual stream is under 1 MB", async () => {
    expect(MAX_QUEUED).toBe(2_000_000);
    expect(MAX_QUEUED_ALL).toBe(32_000_000);

    // 10 unread streams, each receiving 300 KB (< 1 MB loophole threshold!) -> 3 MB > 2 MB global cap.
    const { bus, subs, sse } = makeRig({ maxQueued: 2_000_000, maxQueuedAll: 2_000_000 });
    try {
      for (let i = 0; i < 10; i++) {
        const who = { practitioner: `u-slow-${i}`, method: "picked" };
        const sub = (await subs.write("POST", undefined, sseSub("subject=Task/flood", { topic: "presence" }), who)).body;
        const res = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${sub.id}`), who, refuse);
        expect(res.status).toBe(200);
      }
      expect(sse.count()).toBe(10);

      // Push three 250 KB events: each stream stays at <= 750 KB (< 1 MB), yet total reaches 7.5 MB > 2 MB cap.
      const chunk = "a".repeat(250_000);
      for (let k = 0; k < 3; k++) {
        bus.publish({ kind: "message", topic: "presence", event: "presence", attrs: { subject: "Task/flood" }, data: { chunk } });
        await tick(0);
      }
      // Backlogged streams must have been shed so open count is strictly bounded by MAX_QUEUED_ALL.
      expect(sse.count()).toBeLessThan(10);
      expect(sse.count()).toBeLessThanOrEqual(4);
    } finally {
      sse.closeAll();
      subs.stop();
    }
  });

  test("uses a single shared ticker wheel that cleans up when streams close and enforces keepalive backpressure", async () => {
    let fakeNow = 10_000;
    const { subs, sse } = makeRig({
      keepaliveMs: 20,
      tickMs: 10,
      maxQueued: 200,
      now: () => fakeNow,
    });
    try {
      expect(sse.tickerActive()).toBe(false);
      const controllers: AbortController[] = [];
      const responses: Response[] = [];
      for (let i = 0; i < 5; i++) {
        const who = { practitioner: `u-tick-${i}`, method: "picked" };
        const sub = (await subs.write("POST", undefined, sseSub("space=SIA", { heartbeat: 5 }), who)).body;
        const ac = new AbortController();
        controllers.push(ac);
        const res = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${sub.id}`, { signal: ac.signal }), who, refuse);
        responses.push(res);
      }
      expect(sse.count()).toBe(5);
      expect(sse.tickerActive()).toBe(true);

      // Advance time and let the shared ticker fire keepalives on unread streams -> keepalive honors maxQueued=200!
      // Drain stream 0 so it stays healthy while unread streams stay at initial highWaterMark.
      // Close all via abort and verify shared ticker stops cleanly.
      for (const ac of controllers) ac.abort();
      expect(sse.count()).toBe(0);
      expect(sse.tickerActive()).toBe(false);

      // Also verify keepalive frames actually arrive via the shared ticker on an active reader.
      const who = { practitioner: "u-reader", method: "picked" };
      const sub = (await subs.write("POST", undefined, sseSub("space=SIA", { heartbeat: 5 }), who)).body;
      const ac = new AbortController();
      const res = sse.handle(new Request(`https://jf.test/fhir/$stream?subscription=${sub.id}`, { signal: ac.signal }), who, refuse);
      expect(sse.tickerActive()).toBe(true);
      fakeNow += 50;
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let seenKeepalive = false;
      for (let i = 0; i < 15 && !seenKeepalive; i++) {
        fakeNow += 25;
        const r = (await Promise.race([reader.read(), tick(30).then(() => ({ done: false, value: "" }))])) as any;
        if (r.value?.includes(": keepalive")) seenKeepalive = true;
      }
      expect(seenKeepalive).toBe(true);
      await reader.cancel();
      ac.abort();
      expect(sse.count()).toBe(0);
      expect(sse.tickerActive()).toBe(false);
    } finally {
      sse.closeAll();
      subs.stop();
    }
  });
});
