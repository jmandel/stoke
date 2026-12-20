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
import type { Content, LivePrincipal, Sub, Subscriptions } from "./subscriptions";
import { notificationBundle } from "../notification";
import { BP, topicUrl } from "../topics";
import { notePush } from "../../opsMetrics";

export const MAX_PER_STREAM = 5;
/**
 * Bytes waiting for slow clients: one stream may hold MAX_QUEUED, all streams together
 * MAX_QUEUED_ALL. Past either, the most-backlogged stream is closed instead of the server
 * holding its frames.
 */
export const MAX_QUEUED = 512_000;
export const MAX_QUEUED_ALL = 16_000_000;
export const MAX_STREAMS_PER_ANON_IP = 16;
export const MAX_STREAMS_PER_OWNER = 64;
export const MAX_STREAMS_GLOBAL = 2_000;
const KEEPALIVE_MS = 15_000;
const TICKER_MS = 1_000;
const enc = new TextEncoder();
const KEEPALIVE_BYTES = enc.encode(": keepalive\n\n");

type Refuse = (status: number, code: string, text: string) => Response;

/** Current-state replay for message topics (presence): what a Subscription should see on attach. */
export type Replay = (s: Sub) => { event: string; topic: string; attrs: any; actor?: any; data: any }[];

export type Observe = (person: string, send: (event: string, data: object) => void) => () => void;

export interface StreamOptions {
  maxQueued?: number;
  maxQueuedAll?: number;
  maxStreamsPerAnonIp?: number;
  maxStreamsPerOwner?: number;
  maxStreamsGlobal?: number;
  keepaliveMs?: number;
  tickMs?: number;
  authCheckMs?: number;
  now?: () => number;
  /** Optional instrumentation hook invoked once per shared payload serialization. */
  onSerialize?: (key: string) => void;
  /** Optional check that a bearer/agent token is still active (closes open streams when revoked/expired). */
  tokenActive?: (tokenId: string) => Promise<boolean>;
  /** Optional check that the stream owner is still an active practitioner. */
  practitionerActive?: (id: string) => Promise<boolean>;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/**
 * Pre-serializes the event-invariant portions of an SSE frame ONCE per BusEvent + content-mode,
 * avoiding O(N_streams) notificationBundle / JSON.stringify / TextEncoder.encode during spikes.
 */
export interface PreparedEvent {
  kind: BusEvent["kind"];
  frameForMessage?: (subIds: string[]) => Uint8Array;
  frameForNotification?: (sub: Sub, includeId: boolean) => Uint8Array;
}

export function prepareEventPayload(
  e: BusEvent,
  base: string,
  onSerialize?: (key: string) => void,
): PreparedEvent {
  if (e.kind === "message") {
    onSerialize?.(`message:${e.event}`);
    const prefixBytes = enc.encode(
      `${e.seq != null ? `id: ${e.seq}\n` : ""}event: ${e.event}\ndata: {"topic":${JSON.stringify(e.topic)},"subscriptions":`,
    );
    const suffixBytes = enc.encode(
      `,"attrs":${JSON.stringify(e.attrs)}${e.actor !== undefined ? `,"actor":${JSON.stringify(e.actor)}` : ""},"data":${JSON.stringify(e.data)}}\n\n`,
    );
    return {
      kind: "message",
      frameForMessage: (subIds: string[]) => concatBytes([prefixBytes, enc.encode(JSON.stringify(subIds)), suffixBytes]),
    };
  }

  // Change or computed event -> fhir-notification Bundle (R4 Backport).
  const timestamp = new Date().toISOString();
  const bundleId = crypto.randomUUID();
  const statusId = crypto.randomUUID();
  const focus =
    e.kind === "change"
      ? `${e.facts.type}/${e.facts.id}${e.facts.version ? `/_history/${e.facts.version}` : ""}`
      : e.focus;
  const method =
    e.kind === "change"
      ? e.facts.action === "delete"
        ? "DELETE"
        : e.facts.action === "create"
          ? "POST"
          : "PUT"
      : undefined;
  const additional = e.kind === "change" ? e.facts.about.slice(0, 5) : undefined;
  const resource = e.kind === "change" ? e.resource : undefined;

  const notifEvent = {
    name: "notification-event",
    part: [
      { name: "event-number", valueString: String(e.seq) },
      { name: "timestamp", valueInstant: e.at },
      ...(focus ? [{ name: "focus", valueReference: { reference: focus.startsWith("http") ? focus : `${base}/${focus}` } }] : []),
      ...(additional || []).map((a) => ({ name: "additional-context", valueReference: { reference: a.startsWith("http") ? a : `${base}/${a}` } })),
    ],
  };

  const headNoIdStr =
    `event: fhir-notification\ndata: {"resourceType":"Bundle","id":${JSON.stringify(bundleId)},"meta":{"profile":[${JSON.stringify(BP.notificationProfile)}]},"type":"history","timestamp":${JSON.stringify(timestamp)},"entry":[{"fullUrl":${JSON.stringify(`urn:uuid:${statusId}`)},"resource":{"resourceType":"Parameters","id":${JSON.stringify(statusId)},"meta":{"profile":[${JSON.stringify(BP.statusProfile)}]},"parameter":[{"name":"subscription","valueReference":{"reference":`;
  const headNoIdBytes = enc.encode(headNoIdStr);
  const headWithIdBytes = enc.encode(`id: ${e.seq}\n${headNoIdStr}`);
  const notifEventBytes = enc.encode(`${JSON.stringify(notifEvent)}]},"request":{"method":"GET","url":`);

  const tailsByContent = new Map<Content, Uint8Array>();
  function tailFor(content: Content): Uint8Array {
    let cached = tailsByContent.get(content);
    if (cached) return cached;
    onSerialize?.(`fhir-notification:${content}`);
    let extraEntry = "";
    if (content !== "empty" && focus) {
      const plain = focus.replace(/\/_history\/.*$/, "");
      const entryObj: any = {
        fullUrl: `${base}/${plain}`,
        ...(content === "full-resource" && resource ? { resource } : {}),
        request: { method: method ?? "PUT", url: plain },
        response: { status: method === "DELETE" ? "204" : method === "POST" ? "201" : "200" },
      };
      extraEntry = `,${JSON.stringify(entryObj)}`;
    }
    cached = enc.encode(`},"response":{"status":"200"}}${extraEntry}]}\n\n`);
    tailsByContent.set(content, cached);
    return cached;
  }

  return {
    kind: e.kind,
    frameForNotification: (sub: Sub, includeId: boolean) => {
      const subMidBytes = enc.encode(
        `${JSON.stringify(`${base}/Subscription/${sub.id}`)}}},{"name":"topic","valueCanonical":${JSON.stringify(topicUrl(sub.topic))}},{"name":"status","valueCode":${JSON.stringify(sub.status)}},{"name":"type","valueCode":"event-notification"},{"name":"events-since-subscription-start","valueString":${JSON.stringify(String(sub.count))}},`,
      );
      const subUrlBytes = enc.encode(JSON.stringify(`${base}/Subscription/${sub.id}/$status`));
      return concatBytes([
        includeId ? headWithIdBytes : headNoIdBytes,
        subMidBytes,
        notifEventBytes,
        subUrlBytes,
        tailFor(sub.content),
      ]);
    },
  };
}

interface StreamHandle {
  ids: string[];
  close: () => void;
  queued: () => number;
  deliverMatching: (e: BusEvent, matching: Sub[], prepared?: PreparedEvent) => void;
  onEnded: (id: string) => void;
  onUpdated: (id: string) => void;
  tick: (t: number) => void;
}

export function streams(
  bus: Bus,
  subs: Subscriptions,
  base: string,
  replay?: Replay,
  observe?: Observe,
  opts?: StreamOptions,
) {
  const maxQueued = opts?.maxQueued ?? MAX_QUEUED;
  const maxQueuedAll = opts?.maxQueuedAll ?? MAX_QUEUED_ALL;
  const maxStreamsPerAnonIp = opts?.maxStreamsPerAnonIp ?? MAX_STREAMS_PER_ANON_IP;
  const maxStreamsPerOwner = opts?.maxStreamsPerOwner ?? MAX_STREAMS_PER_OWNER;
  const maxStreamsGlobal = opts?.maxStreamsGlobal ?? MAX_STREAMS_GLOBAL;
  const keepaliveMs = opts?.keepaliveMs ?? KEEPALIVE_MS;
  const tickMs = opts?.tickMs ?? TICKER_MS;
  const authCheckMs = opts?.authCheckMs ?? 30_000;
  const now = opts?.now ?? Date.now;
  const onSerialize = opts?.onSerialize;
  const tokenActive = opts?.tokenActive;
  const practitionerActive = opts?.practitionerActive;

  const open = new Set<StreamHandle>();
  const perAnonIp = new Map<string, number>();
  const perOwner = new Map<string, number>();
  /** subId -> open streams listening to that subscription (O(matching) fanout). */
  const bySub = new Map<string, Set<StreamHandle>>();
  let totalQueuedBytes = 0;

  // Single shared server-level ticker wheel replacing 2 setInterval timers per stream.
  let ticker: ReturnType<typeof setInterval> | undefined;
  function ensureTicker() {
    if (ticker) return;
    ticker = setInterval(() => {
      const t = now();
      for (const h of [...open]) h.tick(t);
    }, tickMs);
    (ticker as any).unref?.();
  }
  function maybeStopTicker() {
    if (!open.size && ticker) {
      clearInterval(ticker);
      ticker = undefined;
    }
  }

  function enforceGlobalBackpressure() {
    // O(1) fast path: only scan open streams when totalQueuedBytes exceeds maxQueuedAll.
    while (totalQueuedBytes > maxQueuedAll) {
      let worst: StreamHandle | undefined;
      let worstQueued = 0;
      let actualTotal = 0;
      for (const o of open) {
        const q = o.queued();
        actualTotal += q;
        if (q > worstQueued) {
          worstQueued = q;
          worst = o;
        }
      }
      totalQueuedBytes = actualTotal;
      if (totalQueuedBytes <= maxQueuedAll || !worst || worstQueued <= 0) break;
      worst.close();
    }
  }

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

  // One shared bus listener routes each event via subs.matching(e) -> bySub in O(matching),
  // pre-serializing the event's shared payload once across all matching streams.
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
    if (!perStream.size) return;
    const prepared = prepareEventPayload(e, base, onSerialize);
    for (const [h, list] of perStream) h.deliverMatching(e, list, prepared);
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
    if (open.size >= maxStreamsGlobal) {
      return refuse(429, "throttled", "Too many concurrent live streams on this server; retry shortly");
    }
    const ownerKey = who.practitioner;
    const anonIpKey = !ownerKey ? (who.ip ?? "unknown") : undefined;
    if (ownerKey && (perOwner.get(ownerKey) ?? 0) >= maxStreamsPerOwner) {
      return refuse(429, "throttled", "Too many concurrent live streams for this account");
    }
    if (anonIpKey && (perAnonIp.get(anonIpKey) ?? 0) >= maxStreamsPerAnonIp) {
      return refuse(429, "throttled", "Too many concurrent anonymous live streams from this address");
    }
    const mine: Sub[] = [];
    for (const id of ids) {
      const s = subs.get(id);
      if (!s) return refuse(404, "not-found", `Subscription/${id} does not exist (or is not managed by this server)`);
      if (!subs.owns(s, who)) return refuse(403, "forbidden", `Only the owner of Subscription/${id} may stream it`);
    }
    mine.push(...ids.map((id) => subs.get(id)!));
    const lastRaw = req.headers.get("last-event-id") ?? url.searchParams.get("lastEventId");
    const last = lastRaw != null && /^\d+$/.test(lastRaw) ? Number(lastRaw) : undefined;

    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let unobserve = () => {};
    let hbMs = Math.min(...mine.map((s) => s.heartbeat ?? 30)) * 1000;
    let nextHeartbeatAt = now() + hbMs;
    let nextKeepaliveAt = now() + keepaliveMs;
    let nextAuthCheckAt = now() + authCheckMs;
    let authChecking = false;

    let lastQueued = 0;
    const queued = () => (closed ? 0 : Math.max(0, -(ctl?.desiredSize ?? 0)));
    const syncQueued = () => {
      const q = queued();
      totalQueuedBytes = Math.max(0, totalQueuedBytes + (q - lastQueued));
      lastQueued = q;
      return q;
    };
    const enqueueBytes = (bytes: Uint8Array) => {
      if (closed) return;
      try { ctl.enqueue(bytes); } catch { close(); return; }
      // A client that doesn't read would make the server hold every frame: drop it instead. It
      // reconnects with Last-Event-ID and is replayed what it missed (or told of the gap).
      if (syncQueued() > maxQueued) { close(); return; }
      enforceGlobalBackpressure();
    };
    const send = (event: string, data: any, id?: number) => {
      if (closed) return;
      notePush(event);
      enqueueBytes(enc.encode(`${id != null ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    };
    const current = () => ids.map((id) => subs.get(id)).filter(Boolean) as Sub[];
    const deliverMatching = (e: BusEvent, to: Sub[], prepared?: PreparedEvent) => {
      if (closed || !to.length) return;
      if (e.kind === "message") {
        notePush(e.event);
        if (prepared?.frameForMessage) {
          enqueueBytes(prepared.frameForMessage(to.map((s) => s.id)));
        } else {
          enqueueBytes(
            enc.encode(
              `${e.seq != null ? `id: ${e.seq}\n` : ""}event: ${e.event}\ndata: ${JSON.stringify({ topic: e.topic, subscriptions: to.map((s) => s.id), attrs: e.attrs, actor: e.actor, data: e.data })}\n\n`,
            ),
          );
        }
        return;
      }
      const prep = prepared ?? prepareEventPayload(e, base, onSerialize);
      for (let k = 0; k < to.length && !closed; k++) {
        notePush("fhir-notification");
        enqueueBytes(prep.frameForNotification!(to[k], k === to.length - 1));
      }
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
    const tick = (t: number) => {
      if (closed) return;
      if (!authChecking && t >= nextAuthCheckAt && (who.tokenId || who.practitioner)) {
        nextAuthCheckAt = t + authCheckMs;
        const tokenIds = new Set<string>(who.tokenId ? [who.tokenId] : []);
        for (const s of current()) if (s.token) tokenIds.add(s.token);
        if ((tokenActive && tokenIds.size) || (practitionerActive && who.practitioner)) {
          authChecking = true;
          void (async () => {
            try {
              if (practitionerActive && who.practitioner && !(await practitionerActive(who.practitioner))) {
                close();
                return;
              }
              if (tokenActive) {
                for (const tid of tokenIds) {
                  if (!(await tokenActive(tid))) {
                    close();
                    return;
                  }
                }
              }
            } catch {
              close();
            } finally {
              authChecking = false;
            }
          })();
        }
      }
      if (t >= nextHeartbeatAt) {
        nextHeartbeatAt = t + hbMs;
        for (const s of current()) {
          if (closed) return;
          send("heartbeat", notificationBundle({ base, subscription: s.id, topic: topicUrl(s.topic), status: s.status, type: "heartbeat", eventsSinceStart: s.count }));
        }
      }
      if (!closed && t >= nextKeepaliveAt) {
        nextKeepaliveAt = t + keepaliveMs;
        enqueueBytes(KEEPALIVE_BYTES);
      }
    };
    function close() {
      if (closed) return;
      closed = true;
      syncQueued();
      req.signal?.removeEventListener("abort", close);
      unobserve();
      for (const id of ids) detachSub(id, handleRef);
      for (const s of current()) subs.attached(s, false);
      if (open.delete(handleRef)) {
        if (ownerKey) {
          const n = (perOwner.get(ownerKey) ?? 1) - 1;
          if (n <= 0) perOwner.delete(ownerKey); else perOwner.set(ownerKey, n);
        } else if (anonIpKey) {
          const n = (perAnonIp.get(anonIpKey) ?? 1) - 1;
          if (n <= 0) perAnonIp.delete(anonIpKey); else perAnonIp.set(anonIpKey, n);
        }
      }
      maybeStopTicker();
      try { ctl.close(); } catch {}
    }
    const handleRef: StreamHandle = { ids, close, queued, deliverMatching, onEnded, onUpdated, tick };

    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctl = c;
        open.add(handleRef);
        if (ownerKey) perOwner.set(ownerKey, (perOwner.get(ownerKey) ?? 0) + 1);
        else if (anonIpKey) perAnonIp.set(anonIpKey, (perAnonIp.get(anonIpKey) ?? 0) + 1);
        for (const s of mine) subs.attached(s, true);
        enqueueBytes(enc.encode(`retry: 2000\n: Stoke stream for ${ids.join(",")}\n\n`));
        if (closed) return;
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
        const t = now();
        hbMs = Math.min(...mine.map((s) => s.heartbeat ?? 30)) * 1000;
        nextHeartbeatAt = t + hbMs;
        nextKeepaliveAt = t + keepaliveMs;
        ensureTicker();
        // Security #12: subscribe picked, GitHub, and token sessions to access-invalidation events.
        if (observe && (who.method === "picked" || who.method === "github" || who.method === "token") && who.practitioner) {
          unobserve = observe(who.practitioner, send);
          if (closed) unobserve();
        }
        onOpen?.();
      },
      pull() { syncQueued(); },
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
    tickerActive: () => ticker !== undefined,
    closeAll: () => {
      [...open].forEach((o) => o.close());
      maybeStopTicker();
      unlistenBus();
      unlistenClose();
      unlistenUpdate();
    },
  };
}
