// Presence in the browser (docs/realtime-design.md, "Presence"): what this tab tells others,
// and who else is here.
//
// Sending: pages say what they show with useHere(subject, space) (the most recently mounted one
// wins, so an issue opened over a board is what the tab is "on"), and editors say what they edit
// with useEditing(subject, section, active). The tab sends a presence message
// (POST /fhir/$process-message) when that changes, re-sends it every 20 s (ttl 60), says `idle`
// while hidden, and `left` for the old subject on navigation and on pagehide. Only with an account
// and with live updates on; anonymous visitors only watch.
//
// Receiving: `event: presence` frames on the tab's stream (src/live/client.ts, presence
// Subscription filtered by the spaces shown). usePeople({subject} | {space}) lists who else is
// there (one entry per person, or per person's agent), expiring each entry `ttl` seconds after it
// arrived. This tab's own session is never listed, nor the same person in another tab.
import { useEffect, useSyncExternalStore } from "react";
import { FHIR_BASE } from "../fhir";
import { onPresenceFrame, watchPresence } from "./client";
import { PRESENCE_HEARTBEAT_MS, PRESENCE_TTL, presenceBundle, readPresence, type PresenceInfo, type PresenceState } from "./presence";

const SESSION = (() => {
  const a = new Uint8Array(12);
  (globalThis.crypto ?? { getRandomValues: (x: Uint8Array) => x.map(() => Math.floor(Math.random() * 256)) }).getRandomValues(a);
  return "tab-" + [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
})();
export const presenceSession = () => SESSION;

// ---------- who else is here ----------
interface Entry extends PresenceInfo { expiresAt: number }
const entries = new Map<string, Entry>();
let version = 0;
const subs = new Set<() => void>();
const changed = () => { version++; subs.forEach((f) => f()); };
let me = "";
let on = false;

onPresenceFrame((frame) => {
  const p = readPresence(frame?.data);
  if (!p?.who || !p.subject || !p.session) return;
  if (p.session === SESSION) return;
  const key = `${p.who}|${p.session}|${p.subject}`;
  if (p.state === "left") { if (entries.delete(key)) changed(); return; }
  entries.set(key, { ...p, expiresAt: Date.now() + p.ttl * 1000 });
  changed();
});
if (typeof window !== "undefined") setInterval(() => {
  const t = Date.now();
  let any = false;
  for (const [k, e] of entries) if (e.expiresAt <= t) { entries.delete(k); any = true; }
  if (any) changed();
}, 1000);

export interface Person { who: string; name: string; via?: { device: string; label: string }; state: PresenceState; section?: string; subject: string; session: string }
const RANK: Record<string, number> = { editing: 3, viewing: 2, idle: 1, left: 0 };

/** Who else is on `subject`, or anywhere in `space`: one per person (and per agent), most active state first. */
function people(f: { subject?: string; space?: string }): Person[] {
  const by = new Map<string, Person>();
  for (const e of entries.values()) {
    if (f.subject ? e.subject !== f.subject : e.space !== f.space) continue;
    if (e.who === me && !e.via) continue; // yourself, in another tab
    const k = `${e.who}|${e.via?.device ?? ""}`;
    const cur = by.get(k);
    const p: Person = { who: e.who!, name: e.whoName ?? e.who!, via: e.via, state: e.state, section: e.section, subject: e.subject, session: e.session };
    if (!cur || RANK[p.state] > RANK[cur.state]) by.set(k, p);
  }
  return [...by.values()].sort((a, b) => RANK[b.state] - RANK[a.state] || a.name.localeCompare(b.name));
}

/** Who else is here (watching presence for the space, or the subject when there is no space). */
export function usePeople(f: { subject?: string; space?: string }): Person[] {
  useEffect(() => {
    const key = f.space ? `space:${f.space}` : f.subject ? `subject:${f.subject}` : undefined;
    return key ? watchPresence(key) : undefined;
  }, [f.subject, f.space]);
  useSyncExternalStore((fn) => (subs.add(fn), () => subs.delete(fn)), () => version);
  return f.subject || f.space ? people(f) : [];
}
/** People (other than you) editing this section of the subject now: for the "save anyway?" warning. */
export function othersEditing(subject: string, section: string): Person[] {
  return people({ subject }).filter((p) => p.state === "editing" && p.section === section);
}

// ---------- what this tab says ----------
/** level: 0 for a space page, 1 for an object shown in it (an issue opened over the board wins). */
interface Here { n: number; level: number; subject: string; space?: string }
interface Editing { n: number; subject: string; section?: string }
const here: Here[] = [];
const editing: Editing[] = [];
let counter = 0;
let sent: { subject: string; state: PresenceState; section?: string; as: string } | undefined;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let pending: ReturnType<typeof setTimeout> | undefined;

function desired(): { subject: string; state: PresenceState; section?: string } | undefined {
  const top = [...here].sort((a, b) => a.level - b.level || a.n - b.n).pop();
  if (!top) return;
  const ed = [...editing].reverse().find((e) => e.subject === top.subject);
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return { subject: top.subject, state: "idle" };
  return ed ? { subject: top.subject, state: "editing", section: ed.section } : { subject: top.subject, state: "viewing" };
}

function post(as: string, m: { subject: string; state: PresenceState; section?: string }, keepalive = false) {
  const body = JSON.stringify(presenceBundle({ ...m, session: SESSION, ttl: PRESENCE_TTL, source: "Stoke browser tab" }));
  return fetch(`${FHIR_BASE}/$process-message`, {
    method: "POST", keepalive, body,
    headers: { accept: "application/fhir+json", "content-type": "application/fhir+json", ...(as ? { "x-stoke-acting-as": as } : {}) },
  }).catch(() => undefined);
}

/** Send what changed (or, with `force`, re-send it as a heartbeat). */
function update(force = false) {
  clearTimeout(pending);
  const want = on && me ? desired() : undefined;
  if (sent && (!want || want.subject !== sent.subject || sent.as !== me)) {
    post(sent.as, { subject: sent.subject, state: "left" });
    sent = undefined;
  }
  if (!want) return;
  if (!force && sent && sent.state === want.state && sent.section === want.section) return;
  sent = { ...want, as: me };
  post(me, want);
}
/** Coalesce bursts (mount/unmount during navigation) into one message. */
const schedule = () => { clearTimeout(pending); pending = setTimeout(() => update(), 60); };

/** Who the tab acts as and whether live updates are on (from the app shell). */
export function setPresenceIdentity(id: string, live: boolean) {
  if (id === me && live === on) return;
  me = id; on = live;
  update();
  changed();
}

if (typeof window !== "undefined") {
  heartbeat = setInterval(() => update(true), PRESENCE_HEARTBEAT_MS);
  document.addEventListener("visibilitychange", () => update());
  window.addEventListener("pagehide", () => { if (sent) { post(sent.as, { subject: sent.subject, state: "left" }, true); sent = undefined; } });
  window.addEventListener("pageshow", (e) => { if ((e as PageTransitionEvent).persisted) update(true); });
}

/** This page shows `subject` (in `space`): tell others while it is mounted. `level` 0 = a space page. */
export function useHere(subject: string | undefined, space?: string, level = 1) {
  useEffect(() => {
    if (!subject) return;
    const h = { n: ++counter, level, subject, space };
    here.push(h);
    schedule();
    return () => { here.splice(here.indexOf(h), 1); schedule(); };
  }, [subject, space, level]);
}
/** An editor for `section` (or some part) of `subject` is open (advisory: others see "… is editing"). */
export function useEditing(subject: string | undefined, section: string | undefined, active: boolean) {
  useEffect(() => {
    if (!subject || !active) return;
    const e = { n: ++counter, subject, section };
    editing.push(e);
    schedule();
    return () => { editing.splice(editing.indexOf(e), 1); schedule(); };
  }, [subject, section, active]);
}

/** Test hook. */
export const presenceDebug = () => ({ session: SESSION, sent, entries: [...entries.values()] });
if (typeof window !== "undefined") (window as any).__presenceDebug = presenceDebug;
void heartbeat;
