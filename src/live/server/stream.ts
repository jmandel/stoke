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
// Fanout is indexed by subscription id via a single bus listener + `subs.matching(e)`, so each
// bus event touches only matching streams instead of scanning every open connection.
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

export type Observe = (person: string, send: (event: string, data: object) => void) => () => void;

interface StreamHandle {
  ids: string[];
  close: () => void;
  queued: () => number;
  deliverMatching: (e: BusEvent, matching: Sub[]) => void;
  onEnded: (id: string) => void;
  onUpdated: (id: string) => void;
}

export function streams(bus: Bus, subs: Subscriptions, base: string, replay?: Replay, observe?: Observe) {
  const open = new Set<StreamHandle>();
  /** subId -> open streams listening to that subscription (O(matching) fanout). */
  const bySub = new Map<string, Set<StreamHandle>>();
  const queuedAll = () => { let n = 0; for (const o of open) n += o.queued(); return n; };

  function attachSub(id: string, h: StreamHandle) {
    let set = bySub.get(id);
    if (!set) bySub.set(id, (set = new Set()));
    set.add(h);
  }
  function detachSub(id: string, h: StreamHandle) {
    const set = bySub.get(id);
    if (!set) return;
    set.delete(h);
    if (!set.size) bySub.delete(id);
  }

  // One shared bus listener routes each event via subs.matching(e) -> bySub in O(matching).
  const unlistenBus = bus.listen((e) => {
    if (!open.size) return;
    const matched = subs.matching(e);
    if (!matched.length) return;
    const perStream = new Map<StreamHandle, Sub[]>();
    for (const s of matched) {
      const targets = bySub.get(s.id);
      if (!targets) continue;
      for (const h of targets) {
        let list = perStream.get(h);
        if (!list) perStream.set(h, (list = []));
        list.push(s);
      }
    }
    for (const [h, list] of perStream) h.deliverMatching(e, list);
  });

  // One shared close/update dispatcher indexed by subId.
  const unlistenClose = subs.onClose((id) => {
    const targets = bySub.get(id);
    if (!targets) return;
    for (const h of [...targets]) h.onEnded(id);
  });
  const unlistenUpdate = subs.onUpdate((id) => {
    const targets = bySub.get(id);
    if (!targets) return;
    for (const h of [...targets]) h.onUpdated(id);
  });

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
    let unobserve = () => {};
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
    const deliverMatching = (e: BusEvent, to: Sub[]) => {
      if (closed || !to.length) return;
      if (e.kind === "message") { send(e.event, { topic: e.topic, subscriptions: to.map((s) => s.id), attrs: e.attrs, actor: e.actor, data: e.data }, e.seq); return; }
      to.forEach((s, k) => send("fhir-notification", subs.bundleFor(s, [e]), k === to.length - 1 ? e.seq : undefined));
    };
    /** Every frame for one event during Last-Event-ID replay. */
    const deliver = (e: BusEvent) => {
      const to = current().filter((s) => subs.accepts(s, e) && (s.status === "active" || s.status === "error"));
      deliverMatching(e, to);
    };
    const sendReplay = (s: Sub) => {
      for (const r of replay?.(s) ?? []) send(r.event, { topic: r.topic, subscriptions: [s.id], attrs: r.attrs, actor: r.actor, data: r.data, replay: true });
    };
    const onEnded = (id: string) => {
      if (!ids.includes(id)) return;
      detachSub(id, handleRef);
      send("subscription-ended", { subscription: id });
      ids = ids.filter((x) => x !== id);
      handleRef.ids = ids;
      if (!ids.length) close();
    };
    const onUpdated = (id: string) => {
      if (closed || !ids.includes(id)) return;
      const s = subs.get(id);
      if (s) sendReplay(s);
    };
    function close() {
      if (closed) return;
      closed = true;
      req.signal?.removeEventListener("abort", close);
      timers.forEach(clearInterval);
      unobserve();
      for (const id of ids) detachSub(id, handleRef);
      for (const s of current()) subs.attached(s, false);
      open.delete(handleRef);
      try { ctl.close(); } catch {}
    }
    const queued = () => (closed ? 0 : Math.max(0, -(ctl?.desiredSize ?? 0)));
    const handleRef: StreamHandle = { ids, close, queued, deliverMatching, onEnded, onUpdated };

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
        for (const id of ids) attachSub(id, handleRef);
        // Presence and other current-state topics: what is true now, then live messages.
        mine.forEach(sendReplay);
        if (closed) return;
        const hb = Math.min(...mine.map((s) => s.heartbeat ?? 30)) * 1000;
        timers.push(setInterval(() => { for (const s of current()) send("heartbeat", notificationBundle({ base, subscription: s.id, topic: topicUrl(s.topic), status: s.status, type: "heartbeat", eventsSinceStart: s.count })); }, hb));
        timers.push(setInterval(() => { if (!closed) try { ctl.enqueue(enc.encode(": keepalive\n\n")); } catch { close(); } }, KEEPALIVE_MS));
        // Security #12: subscribe both picked and GitHub sessions to access-invalidation events.
        if (observe && (who.method === "picked" || who.method === "github") && who.practitioner) {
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

  return {
    handle,
    count: () => open.size,
    closeAll: () => {
      [...open].forEach((o) => o.close());
      unlistenBus();
      unlistenClose();
      unlistenUpdate();
    },
  };
}
