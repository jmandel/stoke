// The SSE channel: GET /fhir/$stream?subscription=<id>,<id> (docs/realtime-design.md, "The SSE
// channel"). One connection carries up to MAX_PER_STREAM Subscriptions. Frames are named events:
//
//   event: fhir-notification   data: an R4 backport notification Bundle (handshake on connect,
//                              then event-notification), one frame per Subscription and event
//   event: heartbeat           data: a heartbeat notification Bundle, every heartbeatPeriod
//   event: gap                 data: {"lastEventId": …, "oldest": …}: events after Last-Event-ID
//                              can't be replayed (too old, or from before a restart); refetch
//   event: presence | doc-update       data: whatever `publishMessage` was given,
//                              wrapped as {topic, subscriptions, attrs, actor, data}
//   event: subscription-ended  data: {"subscription": id}: it was deleted or swept
//
// Presence (topic presence): when a stream connects, and when one of its presence Subscriptions
// gets new filters (PUT), the latest unexpired presence message of every matching (who, session)
// is replayed from the presence buffer (src/live/server/presence.ts) as `event: presence` frames
// without an `id:` (they are current state, not part of the numbered history).
//
// `id:` is the bus event number. A reconnect with Last-Event-ID (header, or ?lastEventId= for a
// first EventSource connection) replays the matching events after it from the replay buffer, or
// sends `gap`. Auth: the Authorization / X-Stoke-Acting-As headers (browsers read the stream
// with fetch()), or ?binding-token= from Subscription/$binding-token (single use, 60 s) for
// EventSource. Only a Subscription's owner may stream it.
import type { Bus, BusEvent } from "./bus";
import type { LivePrincipal, Sub, Subscriptions } from "./subscriptions";
import { notificationBundle } from "../notification";
import { topicUrl } from "../topics";
import { notePush } from "../../opsMetrics";

export const MAX_PER_STREAM = 5;
/**
 * Bytes waiting for slow clients: one stream may hold MAX_QUEUED (two of the largest events: a
 * 2 MB resource to each of 5 Subscriptions), all streams together MAX_QUEUED_ALL. Past either, the
 * stream that is behind is closed instead of the server holding its frames.
 */
export const MAX_QUEUED = 24_000_000;
export const MAX_QUEUED_ALL = 200_000_000;
const KEEPALIVE_MS = 15_000;

type Refuse = (status: number, code: string, text: string) => Response;

/** Current-state replay for message topics (presence): what a Subscription should see on attach. */
export type Replay = (s: Sub) => { event: string; topic: string; attrs: any; actor?: any; data: any }[];

export type Observe = (person:string,send:(event:string,data:object)=>void)=>()=>void;
export function streams(bus: Bus, subs: Subscriptions, base: string, replay?: Replay, observe?: Observe) {
  const open = new Set<{ ids: string[]; close: () => void; queued: () => number }>();
  const queuedAll = () => { let n = 0; for (const o of open) n += o.queued(); return n; };

  function handle(req: Request, p: LivePrincipal, refuse: Refuse, onOpen?: () => void): Response {
    const url = new URL(req.url);
    let ids = (url.searchParams.get("subscription") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    let who = p;
    const bt = url.searchParams.get("binding-token");
    if (bt) {
      const b = subs.redeem(bt);
      if (!b) return refuse(401, "login", "The binding token is unknown, used or expired (they last 60 s and work once)");
      who = b.p;
      if (!ids.length) ids = b.subs;
      if (ids.some((id) => !b.subs.includes(id))) return refuse(403, "forbidden", "The binding token does not cover these Subscriptions");
    }
    if (!ids.length) return refuse(400, "required", "Name the Subscriptions to stream: /fhir/$stream?subscription=<id>,<id> (create them with POST /fhir/Subscription, channel sse)");
    if (ids.length > MAX_PER_STREAM) return refuse(400, "too-costly", `At most ${MAX_PER_STREAM} Subscriptions per stream`);
    const mine: Sub[] = [];
    for (const id of ids) {
      const s = subs.get(id);
      if (!s) return refuse(404, "not-found", `Subscription/${id} does not exist (or is not managed by this server)`);
      if (!subs.owns(s, who)) return refuse(403, "forbidden", `Only the owner of Subscription/${id} may stream it`);
    }
    mine.push(...ids.map((id) => subs.get(id)!));
    const lastRaw = req.headers.get("last-event-id") ?? url.searchParams.get("lastEventId");
    const last = lastRaw != null && /^\d+$/.test(lastRaw) ? Number(lastRaw) : undefined;

    const enc = new TextEncoder();
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    const timers: ReturnType<typeof setInterval>[] = [];
    let unlisten = () => {};
    let unclose = () => {};
    let unobserve = () => {};
    let unupdate = () => {};
    const send = (event: string, data: any, id?: number) => {
      if (closed) return;
      notePush(event);
      try { ctl.enqueue(enc.encode(`${id != null ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { close(); }
      // A client that doesn't read would make the server hold every frame: drop it instead. It
      // reconnects with Last-Event-ID and is replayed what it missed (or told of the gap).
      const behind = queued();
      if (behind > MAX_QUEUED || (behind > 1_000_000 && queuedAll() > MAX_QUEUED_ALL)) close();
    };
    const current = () => ids.map((id) => subs.get(id)).filter(Boolean) as Sub[];
    /** Every frame for one event; the last one carries the id, so a resume never skips half of it. */
    const deliver = (e: BusEvent) => {
      const to = current().filter((s) => subs.accepts(s, e) && (s.status === "active" || s.status === "error"));
      if (!to.length) return;
      if (e.kind === "message") { send(e.event, { topic: e.topic, subscriptions: to.map((s) => s.id), attrs: e.attrs, actor: e.actor, data: e.data }, e.seq); return; }
      to.forEach((s, k) => send("fhir-notification", subs.bundleFor(s, [e]), k === to.length - 1 ? e.seq : undefined));
    };
    function close() {
      if (closed) return;
      closed = true;
      req.signal?.removeEventListener("abort", close);
      timers.forEach(clearInterval);
      unlisten();
      unclose();
      unupdate();
      unobserve();
      for (const s of current()) subs.attached(s, false);
      open.delete(handleRef);
      try { ctl.close(); } catch {}
    }
    const queued = () => (closed ? 0 : Math.max(0, -(ctl?.desiredSize ?? 0)));
    const handleRef = { ids, close, queued };
    const onEnded = (id: string) => {
      if (!ids.includes(id)) return;
      send("subscription-ended", { subscription: id });
      ids = ids.filter((x) => x !== id);
      if (!ids.length) close();
    };

    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctl = c;
        open.add(handleRef);
        for (const s of mine) subs.attached(s, true);
        ctl.enqueue(enc.encode(`retry: 2000\n: Stoke stream for ${ids.join(",")}\n\n`));
        // The handshake's id (on a fresh connection) is the latest event number, so even a client
        // that sees no event before a disconnect resumes exactly (or is told about a gap).
        mine.forEach((s, k) => send("fhir-notification", notificationBundle({ base, subscription: s.id, topic: topicUrl(s.topic), status: s.status, type: "handshake", eventsSinceStart: s.count }), last == null && k === mine.length - 1 ? bus.latest : undefined));
        // Resume: replay what was missed, or say it can't be.
        if (last != null) {
          const missed = bus.since(last);
          if (missed === "gap") send("gap", { lastEventId: String(last), oldest: String(bus.oldestComplete), subscriptions: ids }, bus.latest);
          else missed.forEach(deliver);
        }
        if (closed) return; // replay exceeded the queue limit
        unlisten = bus.listen(deliver);
        unclose = subs.onClose(onEnded);
        // Presence and other current-state topics: what is true now, then live messages.
        const sendReplay = (s: Sub) => { for (const r of replay?.(s) ?? []) send(r.event, { topic: r.topic, subscriptions: [s.id], attrs: r.attrs, actor: r.actor, data: r.data, replay: true }); };
        mine.forEach(sendReplay);
        if (closed) return;
        unupdate = subs.onUpdate((id) => { if (!ids.includes(id)) return; const s = subs.get(id); if (s) sendReplay(s); });
        const hb = Math.min(...mine.map((s) => s.heartbeat ?? 30)) * 1000;
        timers.push(setInterval(() => { for (const s of current()) send("heartbeat", notificationBundle({ base, subscription: s.id, topic: topicUrl(s.topic), status: s.status, type: "heartbeat", eventsSinceStart: s.count })); }, hb));
        timers.push(setInterval(() => { if (!closed) try { ctl.enqueue(enc.encode(": keepalive\n\n")); } catch { close(); } }, KEEPALIVE_MS));
        if (observe && who.method === "picked" && who.practitioner) {
          unobserve = observe(who.practitioner, send);
          if (closed) unobserve();
        }
        onOpen?.();
      },
      cancel() { close(); },
    }, new ByteLengthQueuingStrategy({ highWaterMark: 64_000 }));
    if (req.signal?.aborted) close();
    else if (!closed) req.signal?.addEventListener("abort", close, { once: true });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive",
        "x-accel-buffering": "no", "access-control-allow-origin": "*",
      },
    });
  }

  return { handle, count: () => open.size, closeAll: () => [...open].forEach((o) => o.close()) };
}
