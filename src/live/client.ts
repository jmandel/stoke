// The browser side of live events (docs/realtime-design.md, "Clients"). One stream per tab.
//
// What the page shows is registered with watchSpace(key) / watchObject("Task/x") /
// watchPresence("space:KEY" | "subject:Task/x") / watchDoc("Composition/<page id>-draft"); the
// client keeps at most five Subscriptions in proxy memory for the tab (sse channel, end ~15 min, renewed by
// the proxy while the stream is connected):
//   - space-activity with space=<the spaces watched>
//   - object-activity with focus=<the objects watched>
//   - presence with space=<the spaces whose presence is shown> (or subject=<…> when no space is)
//   - doc-update with doc=<the docs being co-edited> (src/wiki/coedit.ts)
//   - site-activity with kind=<the kinds the page's live lists show> (src/blocks: every list on
//     the page shares this one Subscription; watchKind)
// and changes their filters with PUT on navigation. It reads GET /fhir/$stream?subscription=…
// with fetch() (the acting-as header goes along), resumes with Last-Event-ID, and deletes the
// Subscriptions when the tab goes away (pagehide, best effort; the sweeper removes the rest).
//
// Listeners get a Notice per notification: the refs it is about and whether every change in it
// was made by this tab (`own`, matched by version: src/fhir.ts records the versions this tab
// wrote). On `gap` (events lost, e.g. across a server restart) every listener is told to refetch.
// While the stream is down, `status` is "polling" and pages fall back to their timers (useLive).
import { useEffect, useRef, useSyncExternalStore } from "react";
import { FHIR_BASE, ownWrites } from "../fhir";
import { BP, BROWSER_TAB_TAG, CS_CHANNEL_TYPE, topicUrl } from "./topics";
import { readNotification } from "./notification";

export type LiveStatus = "off" | "connecting" | "live" | "polling";
export interface Notice {
  /** "space", "object" or "kind": which of the tab's Subscriptions it came through; "gap": refetch everything. */
  slot: "space" | "object" | "kind" | "gap";
  /** Changed resources, versioned ("Task/x/_history/3"), and what they are about (partOf, subject, form). */
  refs: string[];
  /** Just the changed resources (versioned), without what they are about. */
  focus: string[];
  /** Every change in it was written by this tab. */
  own: boolean;
}

const HEARTBEAT_GRACE_MS = 75_000;
const BACKOFF = [1000, 2000, 4000, 8000, 15000];

let actingAs = "";
let enabled = false;
let suspended = false;
let syncing: { dirty: boolean } | undefined;
let status: LiveStatus = "off";
const statusSubs = new Set<() => void>();
const listeners = new Set<(n: Notice) => void>();
const spaces = new Map<string, number>();
const objects = new Map<string, number>();
const presenceWatch = new Map<string, number>();
const presenceListeners = new Set<(frame: any) => void>();
const docWatch = new Map<string, number>();
const docListeners = new Set<(frame: any) => void>();
const docReady = new Set<() => void>();
const kinds = new Map<string, number>();
type SlotName = "space" | "object" | "presence" | "doc" | "kind";
const SLOTS: SlotName[] = ["space", "object", "presence", "doc", "kind"];
interface Slot { id?: string; want?: string }
const slots: Record<SlotName, Slot> = { space: {}, object: {}, presence: {}, doc: {}, kind: {} };
let lastEventId: string | undefined;
let conn: AbortController | undefined;
let connIds = "";
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let syncTimer: ReturnType<typeof setTimeout> | undefined;

function setStatus(s: LiveStatus) {
  if (status === s) return;
  status = s;
  statusSubs.forEach((f) => f());
}
export const liveStatus = () => status;
export function useLiveStatus(): LiveStatus {
  return useSyncExternalStore((f) => (statusSubs.add(f), () => statusSubs.delete(f)), () => status);
}

const headers = (extra: Record<string, string> = {}) => ({ accept: "application/fhir+json", "content-type": "application/fhir+json", ...(actingAs ? { "x-stoke-acting-as": actingAs } : {}), ...extra });

/** Who the tab acts as; Subscriptions belong to their owner, so a change of account starts over. */
export function setLiveIdentity(id: string) {
  if (id === actingAs) return;
  const old = actingAs;
  dropAll(old);
  actingAs = id;
  schedule();
}
/** Live updates on (the default) or paused (no stream, no Subscriptions). */
export function setLiveEnabled(on: boolean) {
  if (on === enabled) return;
  enabled = on;
  if (!on) { dropAll(actingAs); setStatus("off"); } else schedule();
}

function bump(m: Map<string, number>, k: string, d: number) {
  const n = (m.get(k) ?? 0) + d;
  if (n > 0) m.set(k, n); else m.delete(k);
  schedule();
}
export function watchSpace(key: string) { bump(spaces, key, 1); return () => bump(spaces, key, -1); }
export function watchObject(ref: string) { bump(objects, ref, 1); return () => bump(objects, ref, -1); }
/** Changes to every resource of a kind (issue, page, response, form, account), site-wide: the live lists on a page. */
export function watchKind(kind: string) { bump(kinds, kind, 1); return () => bump(kinds, kind, -1); }
export function onNotice(fn: (n: Notice) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }
/** Presence shown on the page: "space:SIA" (everyone in the space) or "subject:Task/x". */
export function watchPresence(key: string) { bump(presenceWatch, key, 1); return () => bump(presenceWatch, key, -1); }
/** `event: presence` frames ({topic, attrs, actor, data: the message Bundle, replay?}). */
export function onPresenceFrame(fn: (frame: any) => void) { presenceListeners.add(fn); return () => { presenceListeners.delete(fn); }; }
/** A doc being co-edited on this page (its `event: doc-update` frames come to onDocFrame). */
export function watchDoc(doc: string) { bump(docWatch, doc, 1); return () => bump(docWatch, doc, -1); }
/** `event: doc-update` frames ({topic, attrs, actor, data: the doc message Bundle}). */
export function onDocFrame(fn: (frame: any) => void) { docListeners.add(fn); return () => { docListeners.delete(fn); }; }
/** Called whenever the stream (re)attaches the doc Subscription: from then on no doc frame is missed. */
export function onDocReady(fn: () => void) { docReady.add(fn); return () => { docReady.delete(fn); }; }
/** Whether the doc Subscription is on the live stream now. */
export const docLive = () => status === "live" && Boolean(slots.doc.id) && connIds.split(",").includes(slots.doc.id!);

function schedule() {
  if (!enabled || suspended) return;
  if (syncing) { syncing.dirty = true; return; }
  clearTimeout(syncTimer);
  // Defer anonymous read-only SSE subscription setup until after initial render so
  // browsing public pages doesn't fire 3× POST /fhir/Subscription waterfalls at t=50ms.
  // Signed-in users, active co-editing (docWatch), and already-connected streams sync immediately.
  const delayMs =
    typeof document !== "undefined" && !actingAs && !docWatch.size && !conn
      ? 1200
      : 50;
  syncTimer = setTimeout(() => { sync().catch(() => {}); }, delayMs);
}

const TOPIC_OF: Record<SlotName, string> = { space: "space-activity", object: "object-activity", presence: "presence", doc: "doc-update", kind: "site-activity" };
function subscriptionBody(slot: SlotName, filter: string, id?: string) {
  return {
    resourceType: "Subscription", ...(id ? { id } : {}), status: "requested",
    meta: { tag: [BROWSER_TAB_TAG] },
    reason: `Live updates for a browser tab (${slot})`,
    end: new Date(Date.now() + 15 * 60_000).toISOString(),
    criteria: topicUrl(TOPIC_OF[slot]),
    _criteria: { extension: [{ url: BP.filterCriteria, valueString: filter }] },
    channel: {
      extension: [{ url: BP.heartbeatPeriod, valueUnsignedInt: 30 }],
      type: "rest-hook",
      _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
      payload: "application/fhir+json",
      _payload: { extension: [{ url: BP.payloadContent, valueCode: "id-only" }] },
    },
  };
}

/** Make the tab's Subscriptions match what is watched, then (re)connect the stream if their ids changed. */
async function sync() {
  if (!enabled || suspended) return;
  // One batch at a time. Watches can change while a POST is in flight. Reconcile
  // against the latest filters after it finishes instead of creating a second ID.
  if (syncing) { syncing.dirty = true; return; }
  const batch = syncing = { dirty: false };
  const want = {
    space: spaces.size ? `space=${[...spaces.keys()].slice(0, 20).join(",")}` : undefined,
    object: objects.size ? `focus=${[...objects.keys()].slice(0, 20).join(",")}` : undefined,
    presence: presenceFilter(),
    doc: docWatch.size ? `doc=${[...docWatch.keys()].slice(0, 20).join(",")}` : undefined,
    kind: kinds.size ? `kind=${[...kinds.keys()].sort().join(",")}` : undefined,
  };
  await Promise.all(SLOTS.map((k) => syncSlot(k, want[k])));
  if (syncing !== batch) return; // page hidden, owner changed or stream invalidated
  syncing = undefined;
  if (batch.dirty) return schedule();
  const ids = SLOTS.map((k) => slots[k].id).filter(Boolean).join(",");
  if (!ids) { disconnect(); setStatus(SLOTS.some(k => want[k]) ? "polling" : "off"); return; }
  if (ids !== connIds || !conn) connect(ids);
}

/** One presence filter: the spaces shown (which covers the objects in them), else the subjects. */
function presenceFilter() {
  const keys = [...presenceWatch.keys()];
  const spaces = keys.filter((k) => k.startsWith("space:")).map((k) => k.slice(6));
  const subjects = keys.filter((k) => k.startsWith("subject:")).map((k) => k.slice(8));
  if (spaces.length) return `space=${spaces.slice(0, 20).join(",")}`;
  if (subjects.length) return `subject=${subjects.slice(0, 20).join(",")}`;
}

async function syncSlot(k: SlotName, filter: string | undefined) {
  const s = slots[k];
  const owner = actingAs;
  if (s.want === filter && Boolean(s.id) === Boolean(filter)) return;
  s.want = filter;
  try {
    if (!filter) {
      if (s.id) { const id = s.id; s.id = undefined; await release(id, owner); }
      return;
    }
    if (s.id) {
      const r = await fetch(`${FHIR_BASE}/Subscription/${s.id}`, { method: "PUT", headers: headers(), body: JSON.stringify(subscriptionBody(k, filter, s.id)) });
      if (slots[k] !== s || r.ok) return;
      if (![403, 404, 410].includes(r.status)) throw new Error(`HTTP ${r.status}`);
      s.id = undefined; // swept or gone: make a new one
    }
    const r = await fetch(`${FHIR_BASE}/Subscription`, { method: "POST", headers: headers(), body: JSON.stringify(subscriptionBody(k, filter)) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const { id } = await r.json();
    // This slot may already have been retired, possibly under a different owner.
    if (slots[k] !== s) { await release(id, owner); return; }
    s.id = id;
  } catch {
    if (slots[k] !== s) return;
    s.want = undefined; // try again on the next sync
    setStatus("polling");
    retry();
  }
}

function disconnect() {
  conn?.abort();
  conn = undefined;
  connIds = "";
}

function retry() {
  clearTimeout(retryTimer);
  const ms = BACKOFF[Math.min(failures, BACKOFF.length - 1)];
  failures++;
  retryTimer = setTimeout(() => { if (enabled && !suspended) { disconnect(); sync().catch(() => {}); } }, ms);
}

function connect(ids: string) {
  disconnect();
  const ac = new AbortController();
  conn = ac;
  connIds = ids;
  if (status !== "live") setStatus("connecting");
  read(ac, ids).catch(() => {}).finally(() => {
    if (conn !== ac) return; // replaced on purpose
    conn = undefined;
    connIds = "";
    setStatus(enabled ? "polling" : "off");
    retry();
  });
}

async function read(ac: AbortController, ids: string) {
  const r = await fetch(`${FHIR_BASE}/$stream?subscription=${ids}`, { headers: headers(lastEventId ? { "last-event-id": lastEventId, accept: "text/event-stream" } : { accept: "text/event-stream" }), signal: ac.signal, cache: "no-store" });
  if (conn !== ac) return;
  if (r.status === 404 || r.status === 403) {
    // Even a single missing ID rejects the entire stream. Retire its siblings
    // before rebuilding, preserving the replay cursor for this same owner.
    dropAll(actingAs, true);
    setStatus("polling");
    retry();
    return;
  }
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let watchdog = setTimeout(() => ac.abort(), HEARTBEAT_GRACE_MS);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || conn !== ac) return;
      clearTimeout(watchdog);
      watchdog = setTimeout(() => ac.abort(), HEARTBEAT_GRACE_MS);
      buf += value;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = "message", data = "", id: string | undefined;
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
          else if (line.startsWith("id:")) id = line.slice(3).trim();
        }
        if (event !== "message") handle(event, data);
        if (id) lastEventId = id;
      }
    }
  } finally { clearTimeout(watchdog); }
}

function handle(event: string, data: string) {
  let d: any;
  try { d = data ? JSON.parse(data) : undefined; } catch { return; }
  if (event === "fhir-notification") {
    const n = readNotification(d);
    if (n.type === "handshake") {
      failures = 0; setStatus("live");
      if (n.subscription && n.subscription === slots.doc.id) for (const fn of docReady) { try { fn(); } catch (e) { console.error(e); } }
      return;
    }
    if (n.type !== "event-notification") return;
    const slot = n.subscription === slots.object.id ? "object" : n.subscription === slots.kind.id ? "kind" : "space";
    const params = d.entry?.[0]?.resource?.parameter || [];
    const refs: string[] = [];
    const focus: string[] = [];
    for (const p of params.filter((x: any) => x.name === "notification-event")) {
      for (const part of p.part || []) {
        const ref = part.valueReference?.reference?.replace(/^.*?\/fhir\//, "");
        if (!ref) continue;
        refs.push(ref);
        if (part.name === "focus") focus.push(ref);
      }
    }
    const own = focus.length > 0 && focus.every((f) => ownWrites.has(f));
    emit({ slot, refs, focus, own });
  } else if (event === "presence") {
    for (const fn of presenceListeners) { try { fn(d); } catch (e) { console.error(e); } }
  } else if (event === "doc-update") {
    for (const fn of docListeners) { try { fn(d); } catch (e) { console.error(e); } }
  } else if (event === "access" && typeof d?.stamp === "string") {
    if (accessStamp && accessStamp !== d.stamp) location.reload();
    else if (accessStamp) emit({ slot: "gap", refs: [], focus: [], own: false });
    accessStamp = d.stamp;
  } else if (event === "gap") {
    emit({ slot: "gap", refs: [], focus: [], own: false });
  } else if (event === "subscription-ended") {
    for (const k of SLOTS) if (slots[k].id === d?.subscription) { slots[k].id = undefined; slots[k].want = undefined; }
    schedule();
  } else if (event === "heartbeat") {
    if (status !== "live") setStatus("live");
  }
}
let accessStamp: string | undefined;
function emit(n: Notice) {
  for (const fn of listeners) { try { fn(n); } catch (e) { console.error(e); } }
}

/** Delete the tab's Subscriptions (as `who`); keepalive so it survives the page going away. */
function release(id: string, who: string) {
  return fetch(`${FHIR_BASE}/Subscription/${id}`, { method: "DELETE", keepalive: true, headers: { accept: "application/fhir+json", ...(who ? { "x-stoke-acting-as": who } : {}) } }).catch(() => {});
}

function dropAll(who: string, preserveCursor = false) {
  clearTimeout(syncTimer);
  clearTimeout(retryTimer);
  syncing = undefined;
  disconnect();
  for (const k of SLOTS) {
    const id = slots[k].id;
    slots[k] = {};
    if (id) void release(id, who);
  }
  if (!preserveCursor) { lastEventId = undefined; failures = 0; }
}

if (typeof window !== "undefined") {
  // An open TCP stream can appear live long after a laptop switches networks.
  // Reuse subscriptions and the replay cursor, but require a fresh handshake.
  window.addEventListener("offline", () => {
    if (!enabled || suspended || !conn) return;
    disconnect();
    setStatus("polling");
    retry();
  });
  window.addEventListener("online", () => {
    if (!enabled || suspended) return;
    clearTimeout(retryTimer);
    failures = 0;
    disconnect();
    schedule();
  });
  window.addEventListener("pagehide", () => {
    suspended = true;
    dropAll(actingAs, true);
    setStatus("off");
  });
  window.addEventListener("pageshow", () => {
    if (!suspended) return;
    suspended = false;
    schedule();
  });
}

/** Test hook: the tab's Subscription ids. */
export const liveDebug = () => ({ status, space: slots.space.id, object: slots.object.id, presence: slots.presence.id, doc: slots.doc.id, kind: slots.kind.id, lastEventId });

/**
 * A page's live data: watch `space` (a space key, or several joined by commas: a tracker's spaces)
 * and/or `object`, call `onChange` for notices about them (not for this tab's own writes), and while
 * the stream is down call `fallback` every `pollMs`.
 */
export function useLive(spec: { space?: string; object?: string }, onChange: (n: Notice) => void, fallback?: () => void, pollMs = 7000) {
  const cb = useRef(onChange);
  cb.current = onChange;
  const fb = useRef(fallback);
  fb.current = fallback;
  const st = useLiveStatus();
  useEffect(() => {
    const offs: (() => void)[] = [];
    if (spec.space) for (const key of spec.space.split(",")) offs.push(watchSpace(key));
    if (spec.object) offs.push(watchObject(spec.object));
    offs.push(onNotice((n) => {
      if (n.own) return;
      if (n.slot === "gap") return cb.current(n);
      if (spec.object && n.slot === "object" && n.refs.some((r) => r === spec.object || r.startsWith(`${spec.object}/_history/`))) return cb.current(n);
      if (spec.space && n.slot === "space") return cb.current(n);
    }));
    return () => offs.forEach((f) => f());
  }, [spec.space, spec.object]);
  // Polling fallback, only while the stream is not live (paused live updates poll nothing).
  useEffect(() => {
    if (st !== "polling" || !fb.current) return;
    const t = setInterval(() => { if (document.visibilityState === "visible") fb.current?.(); }, pollMs);
    return () => clearInterval(t);
  }, [st, pollMs]);
  // Back from polling to live needs no catch-up here: the stream resumes from Last-Event-ID
  // (replaying what was missed) or sends `gap`, which reaches onChange.
}
if (typeof window !== "undefined") (window as any).__liveDebug = liveDebug;
