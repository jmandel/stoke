// Co-editing on the proxy (docs/realtime-design.md, section 5; docs/security-model.md, "Co-editing"):
// Native Bun WebSocket endpoint (`/ws/doc/<docId>`) carrying binary Yjs sync + awareness frames
// with server-side debounced persistence (plus backward-compatible `$process-message` support).
//
//  - Each doc being edited has a session in memory: its Yjs document (Y.Text "markdown", Y.Map "meta",
//    and for structured pages Y.Map("fields") with nested Y.Text), its lineage, latest checkpoint
//    (base + hash), connected WebSockets, and editors (awareness).
//  - Server-side debounced persistence (`d.persist`): replaces browser tab leader election and
//    64 KB keepalive PUTs. Changes debounce (`saveIdleMs` / `saveMaxMs`) and flush immediately when
//    the last editor disconnects, broadcasting `{ type: "checkpoint", base, hash }` to all peers.
//  - Rate limiting & memory hygiene: fixed token-bucket eviction (`now - v.at >= BURST * REFILL_MS`,
//    capped at MAX_BUCKETS) and bounded/swept `contributors` map.
import { createHash, randomUUID } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import * as Y from "yjs";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import {
  BASE_RE, CS_DOC, DOC_BURST, DOC_CODES, DOC_REFILL_MS, DOC_DISPLAY, DOC_MAX_BYTES, DOC_PARAMS, DOC_RE, LINEAGE_RE,
  WS_MSG_SYNC, WS_SYNC_STEP1, WS_SYNC_STEP2, WS_SYNC_UPDATE,
  decodeWsFrame, encodeWsAwareness, encodeWsMeta, encodeWsSync, fromBase64, toBase64,
  type DocCode,
} from "../doc";
import { SESSION_RE } from "../presence";
import { threeWay } from "../../wiki/merge";
import { docHash, type StructuredData } from "../../wiki/structured";
import { applyToText, mergeIntoStructuredDoc, readStructuredDoc, seedStructuredDoc } from "../../wiki/structuredDoc";
import type { Actor, MessageEvent } from "./bus";
import type { factsBuilder } from "./facts";

export const MAX_STATE = 2_000_000;
export const MAX_DOCS = 300;
export const MAX_TOTAL_STATE = 12_000_000;
export const MAX_BUCKETS = 10_000;
export const MAX_CONTRIBUTOR_DOCS = 2_000;
export const CONTRIBUTOR_TTL_MS = 24 * 60 * 60_000;
export const EDITOR_TTL_MS = 45_000;
export const SESSION_IDLE_MS = 90_000;
export const DEFAULT_SAVE_IDLE_MS = 2_000;
export const DEFAULT_SAVE_MAX_MS = 4_000;
export const DEFAULT_RETRY_BASE_MS = 1_000;
export const DEFAULT_RETRY_MAX_MS = 30_000;
/** What the rooms that one account has open may hold together. */
export const MAX_USER_STATE = 4_000_000;
export const MAX_ROOMS_PER_USER = 20;
export const MAX_SOCKETS_PER_USER = 16;
export const MAX_SOCKETS = 1_000;
/** A sync reply costs the sender one more message for each of these bytes. */
const SYNC_COST_BYTES = 16_000;
export const MAX_WS_VIOLATIONS = 5;
export const WS_MAX_PAYLOAD_BYTES = DOC_MAX_BYTES + 4096;
const MAX_SEED_RETRIES = 4;
const REPLAY_AWARENESS_MS = 12_000;
const AUTH_REVERIFY_MS = 60_000;
/** How soon a save looks again for typing that an editor's own newer save has and the room lacks. */
const STALE_RETRY_MS = 500;
/** How many earlier contents of a room are kept while it can't be saved. */
const MAX_HELD = 4;
const NON_RETRYABLE_STATUSES = new Set([401, 403, 404, 422]);
const MAX_AWARENESS = 4_000, MAX_SOURCE = 100, ALLOW_MS = 30_000;
const textEncoder = new TextEncoder();

export interface DocPrincipal { practitioner?: string; method?: string; tokenId?: string; scope?: string; agent?: { device: string; label: string } }
export class DocError extends Error { constructor(public status: number, message: string, public code = "invalid") { super(message); } }

export interface DocWsData {
  kind: "doc";
  doc: string;
  session: string;
  lineage?: string;
  principal: DocPrincipal;
  whoName: string;
}

export type DocSeed = (doc: string) => Promise<{
  title: string;
  markdown: string;
  structured?: StructuredData | null;
  before?: string;
  after?: string;
  /** Whether each typed field of the form repeats, by linkId. */
  repeats?: Record<string, boolean>;
  base: string;
} | undefined>;

/** What a live room holds. */
export interface RoomContent {
  title: string;
  markdown: string;
  structured: StructuredData | null;
  before?: string;
  after?: string;
}

export type DocPersist = (doc: string, snap: RoomContent & {
  base?: string;
  /** The newest save whose editor confirmed that the room has everything in it (null: none is known). */
  seen?: string | null;
  /** What the room held at earlier attempts to save it. */
  held?: RoomContent[];
  /** Typing of an editor's newer save may never arrive: merge that save instead of answering `stale`. */
  late?: boolean;
  lineage: string;
  contributors: string[];
  actor: DocPrincipal;
}) => Promise<DocSaved | undefined>;

export interface DocSaved {
  /** Nothing was saved: an editor of this room saved this newer version, and its typing hasn't arrived here. */
  stale?: string;
  /** The save includes typing that the room never received: adding it there would repeat it when it arrives. */
  late?: boolean;
  base: string;
  hash: string;
  mergedTitle?: string;
  mergedMarkdown?: string;
  mergedStructured?: StructuredData;
  mergedBefore?: string;
  mergedAfter?: string;
}

interface Editor { who: string; expires: number; seen: number; awareness?: Uint8Array; clientId?: number; clock?: number; ws?: ServerWebSocket<DocWsData> }
interface Session {
  doc: string;
  lineage: string;
  ydoc: Y.Doc;
  approx: number;
  base?: string;
  hash?: string;
  /** The newest save whose editor confirmed that the document has everything in it (see DocPersist). */
  seen?: string;
  /** Contents of the document at attempts to save it that failed or had to wait. */
  held: RoomContent[];
  /** Since when a newer save has been waiting for its typing to arrive. */
  staleSince?: number;
  /** What is saved has text that this document lacks: its editors must start over from that. */
  outdated?: boolean;
  editors: Map<string, Editor>;
  sockets: Set<ServerWebSocket<DocWsData>>;
  active: number;
  lastAuthCheck: number;
  dirty: boolean;
  dirtySince: number;
  dirtySeq: number;
  savingSeq?: number;
  discarded?: boolean;
  retryAttempts: number;
  persistExhausted: boolean;
  lastActor?: DocPrincipal;
  saveTimer?: ReturnType<typeof setTimeout>;
  saving?: Promise<void>;
}

interface Deps {
  publish: (m: { topic: string; event: string; attrs: MessageEvent["attrs"]; data: any; actor?: Actor; replay?: boolean }) => unknown;
  facts: ReturnType<typeof factsBuilder>;
  /** Why this principal may not write the doc's resource (undefined: it may). */
  mayWrite: (p: DocPrincipal, doc: string, structuredPages: boolean) => Promise<string | undefined>;
  /** Optional check that a bearer/agent token is still active (not revoked/expired). */
  tokenActive?: (tokenId: string) => Promise<boolean>;
  /** Optional server-side seeder for native WebSocket rooms. */
  seed?: DocSeed;
  /** Optional server-side debounced persistence for native WebSocket rooms. */
  persist?: DocPersist;
  /** Verify whether a practitioner is still active (closes open WS on deactivation). */
  practitionerActive?: (id: string) => Promise<boolean>;
  saveIdleMs?: number;
  saveMaxMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxRoomsPerUser?: number;
  maxSocketsPerUser?: number;
  maxSockets?: number;
  maxDocs?: number;
  maxWsViolations?: number;
  now?: () => number;
}

/** Run a change on a doc and return the one Yjs update it made (undefined: it changed nothing). */
function captureUpdate(ydoc: Y.Doc, change: () => void, origin: string): Uint8Array | undefined {
  let update: Uint8Array | undefined;
  const on = (u: Uint8Array) => { update = u; };
  ydoc.on("update", on);
  try { ydoc.transact(change, origin); } finally { ydoc.off("update", on); }
  return update;
}

const USER_BUDGET = "Your account has too much open for editing; close a draft and try again";
const stateSize = (ydoc: Y.Doc) => Y.encodeStateAsUpdate(ydoc).length;

const randomLineage = () => `l${randomUUID().replace(/-/g, "").slice(0, 24)}`;

export function docService(d: Deps) {
  const now = d.now ?? Date.now;
  const saveIdleMs = d.saveIdleMs ?? DEFAULT_SAVE_IDLE_MS;
  const saveMaxMs = d.saveMaxMs ?? DEFAULT_SAVE_MAX_MS;
  const retryBaseMs = d.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const retryMaxMs = d.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
  const maxRoomsPerUser = d.maxRoomsPerUser ?? MAX_ROOMS_PER_USER;
  const maxSocketsPerUser = d.maxSocketsPerUser ?? MAX_SOCKETS_PER_USER;
  const maxSockets = d.maxSockets ?? MAX_SOCKETS;
  const maxDocs = d.maxDocs ?? MAX_DOCS;
  const maxWsViolations = d.maxWsViolations ?? MAX_WS_VIOLATIONS;
  const sessions = new Map<string, Session>();
  const pendingUpgrades = new Map<string, Set<string>>();
  const seeding = new Map<string, { task: Promise<Session>; stale: boolean }>();
  const contributors = new Map<string, { set: Set<string>; at: number }>();
  const allowed = new Map<string, number>();
  const buckets = new Map<string, { tokens: number; at: number }>();
  /** Connections whose typing was refused and not sent again yet. */
  const lostTyping = new WeakSet<ServerWebSocket<DocWsData>>();
  const wsViolations = new WeakMap<ServerWebSocket<DocWsData>, number>();
  let stopping = false;

  function take(key: string, cost = 1): boolean {
    const t = now();
    const b = buckets.get(key) ?? { tokens: DOC_BURST, at: t };
    b.tokens = Math.min(DOC_BURST, b.tokens + (t - b.at) / DOC_REFILL_MS);
    b.at = t;
    buckets.delete(key);
    buckets.set(key, b);
    if (buckets.size > MAX_BUCKETS) {
      const staleMs = DOC_BURST * DOC_REFILL_MS;
      for (const [k, v] of buckets) {
        if (k === key) continue;
        if (t - v.at >= staleMs || buckets.size > MAX_BUCKETS) buckets.delete(k);
        if (buckets.size <= MAX_BUCKETS) break;
      }
    }
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }

  function destroySession(doc: string, s: Session) {
    if (s.saveTimer) { clearTimeout(s.saveTimer); s.saveTimer = undefined; }
    s.ydoc.destroy();
    sessions.delete(doc);
  }

  function uniqueEditors(s: Session, t = now()): number {
    const people = new Set<string>();
    for (const e of s.editors.values()) {
      if (e.expires > t) people.add(e.who);
    }
    return people.size;
  }

  function sweep() {
    const t = now();
    for (const [doc, s] of sessions) {
      let evicted = false;
      for (const [k, e] of s.editors) {
        if (e.expires <= t) {
          s.editors.delete(k);
          evicted = true;
          if (e.clientId !== undefined && s.sockets.size > 0) {
            broadcastWs(s, encodeWsAwareness(removeAwarenessBytes(e.clientId, e.clock ?? 0)));
          }
        }
      }
      if (evicted && s.sockets.size > 0) {
        broadcastWs(s, encodeWsMeta({ type: "editors", editors: uniqueEditors(s, t) }));
      }
      if (s.sockets.size > 0 && t - s.lastAuthCheck >= AUTH_REVERIFY_MS) {
        s.lastAuthCheck = t;
        void revalidateAuth(doc);
      }
      // Never sweep a room that has unpersisted edits (unless persist retries are exhausted) or an in-flight save.
      if (!s.editors.size && !s.sockets.size && !s.saving && (!s.dirty || s.persistExhausted) && t - s.active >= SESSION_IDLE_MS) {
        destroySession(doc, s);
      }
    }
    for (const [k, until] of allowed) if (until <= t) allowed.delete(k);
    for (const [doc, rec] of contributors) {
      if (!sessions.has(doc) && t - rec.at >= CONTRIBUTOR_TTL_MS) contributors.delete(doc);
    }
  }

  function userRooms(practitioner: string, excludeDoc: string): Set<string> {
    const t = now();
    const docsSet = new Set<string>();
    for (const [roomDoc, room] of sessions) {
      if (roomDoc === excludeDoc) continue;
      let present = false;
      for (const ws of room.sockets) {
        if (ws.data.principal.practitioner === practitioner) {
          present = true;
          break;
        }
      }
      if (!present) {
        for (const ed of room.editors.values()) {
          if (ed.who === practitioner && ed.expires > t) {
            present = true;
            break;
          }
        }
      }
      if (present) docsSet.add(roomDoc);
    }
    const inflight = pendingUpgrades.get(practitioner);
    if (inflight) {
      for (const roomDoc of inflight) {
        if (roomDoc !== excludeDoc) docsSet.add(roomDoc);
      }
    }
    return docsSet;
  }

  /** Re-verify write/token authorization for open WS connections (called on ACL/policy invalidation or periodic sweep). */
  async function revalidateAuth(targetDoc?: string): Promise<void> {
    if (!targetDoc) {
      allowed.clear();
    } else {
      const needle = `|${targetDoc}|`;
      for (const k of allowed.keys()) {
        if (k.includes(needle)) allowed.delete(k);
      }
    }
    const entries: [string, Session][] = targetDoc
      ? (sessions.has(targetDoc) ? [[targetDoc, sessions.get(targetDoc)!]] : [])
      : [...sessions.entries()];
    const t = now();
    for (const [doc, s] of entries) {
      s.lastAuthCheck = t;
      for (const ws of [...s.sockets]) {
        const p = ws.data.principal;
        let revoked = false;
        if (p.practitioner && d.practitionerActive) {
          const active = await d.practitionerActive(p.practitioner).catch(() => false);
          if (!active) revoked = true;
        }
        if (!revoked && p.tokenId && d.tokenActive) {
          const active = await d.tokenActive(p.tokenId).catch(() => false);
          if (!active) revoked = true;
        }
        if (!revoked) {
          const why = await d.mayWrite(p, doc, true).catch(() => "Authorization check failed");
          if (why) revoked = true;
        }
        if (revoked) {
          try { ws.close(1008, "Authorization revoked"); } catch {}
        }
      }
    }
  }

  /** Whether an account's open rooms would hold too much with `doc` at this size. */
  function overUserBudget(who: string, doc: string, size: number): boolean {
    for (const other of userRooms(who, doc)) size += sessions.get(other)?.approx ?? 0;
    return size > MAX_USER_STATE;
  }

  /** Make room for a new session, or for `bytes` more in `growing`, by closing rooms that nobody uses. */
  function ensureCapacity(bytes = 0, growing?: Session) {
    const full = () => {
      let total = bytes;
      for (const s of sessions.values()) total += s.approx;
      return total > MAX_TOTAL_STATE || (!growing && sessions.size >= maxDocs);
    };
    if (!full()) return;
    if (growing) growing.approx = stateSize(growing.ydoc);
    else sweep();
    while (full()) {
      let victimDoc: string | undefined;
      let victim: Session | undefined;
      for (const [doc, s] of sessions) {
        if (s === growing || s.sockets.size > 0 || s.editors.size > 0 || (s.dirty && !s.persistExhausted) || s.saving) continue;
        if (!victim || s.active < victim.active) {
          victimDoc = doc;
          victim = s;
        }
      }
      if (!victimDoc || !victim) {
        throw new DocError(503, "Too much is being edited on this server right now; try again shortly", "transient");
      }
      destroySession(victimDoc, victim);
    }
  }

  function contribute(doc: string, who: string) {
    const t = now();
    let rec = contributors.get(doc);
    if (!rec) {
      if (contributors.size >= MAX_CONTRIBUTOR_DOCS) {
        for (const [k, v] of contributors) {
          if (!sessions.has(k) && (t - v.at >= CONTRIBUTOR_TTL_MS || contributors.size >= MAX_CONTRIBUTOR_DOCS)) {
            contributors.delete(k);
          }
          if (contributors.size < MAX_CONTRIBUTOR_DOCS) break;
        }
      }
      rec = { set: new Set<string>(), at: t };
    } else {
      contributors.delete(doc);
    }
    rec.set.add(who);
    rec.at = t;
    contributors.set(doc, rec);
  }

  // ---------- checking a legacy $process-message bundle ----------
  function parse(b: any) {
    const bad = (m: string): never => { throw new DocError(422, m); };
    if (b?.resourceType !== "Bundle" || b.type !== "message") bad("$process-message takes a FHIR message: a Bundle with type = message");
    if (!Array.isArray(b.entry) || b.entry.length !== 2) bad("A doc message has exactly two entries: a MessageHeader and its Parameters");
    const h = b.entry[0]?.resource;
    if (h?.resourceType !== "MessageHeader") bad("The first entry must be a MessageHeader");
    const code = h.eventCoding?.code as DocCode;
    if (!DOC_CODES.includes(code)) bad(`eventCoding.code must be one of ${DOC_CODES.join(", ")} (system ${CS_DOC})`);
    const pe = b.entry[1];
    if (pe?.resource?.resourceType !== "Parameters") bad("The second entry must be the Parameters payload");
    if (!/^urn:uuid:[0-9a-fA-F-]{8,64}$/.test(pe.fullUrl ?? "")) bad("The Parameters entry needs a urn:uuid fullUrl (it exists only in the message)");
    if (h.focus?.[0]?.reference !== pe.fullUrl) bad("MessageHeader.focus must point at the Parameters entry (its urn:uuid fullUrl)");
    const params: any[] = pe.resource.parameter;
    if (!Array.isArray(params) || params.length > 10) bad("Parameters.parameter: at most 10");
    const seen = new Set<string>();
    for (const x of params) {
      if (!DOC_PARAMS.includes(x?.name)) bad(`Unknown parameter ${JSON.stringify(x?.name)}; doc messages take ${DOC_PARAMS.join(", ")}`);
      if (seen.has(x.name)) bad(`Parameter ${x.name} appears twice`);
      seen.add(x.name);
    }
    const get = (n: string) => params.find((x) => x.name === n);
    const doc = get("doc")?.valueString;
    if (typeof doc !== "string" || !DOC_RE.test(doc)) bad("doc must be a valueString naming a wiki page's draft: Composition/<page id>-draft");
    const session = get("session")?.valueString;
    if (typeof session !== "string" || !SESSION_RE.test(session)) bad("session must be a valueString of 8-64 letters, digits, - or _ (random per tab or agent instance)");
    const lineage = get("lineage")?.valueString;
    if (typeof lineage !== "string" || !LINEAGE_RE.test(lineage)) bad("lineage must be a valueString of 8-64 letters, digits, - or _ (random per seeded copy)");
    const base = get("base")?.valueString;
    if (base != null && (typeof base !== "string" || !BASE_RE.test(base) || !belongs(base, doc))) bad(`base must be a versioned reference to the draft or its page: ${doc}/_history/<n> or Composition/<page id>/_history/<n>`);
    const bin = (n: string) => {
      const v = get(n)?.valueBase64Binary;
      if (v == null) return undefined;
      if (typeof v !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) bad(`${n} must be valueBase64Binary`);
      return fromBase64(v);
    };
    const update = bin("update"), state = bin("state");
    const hash = get("hash")?.valueString;
    if (hash != null && (typeof hash !== "string" || hash.length > 40)) bad("hash must be a short valueString");
    if ((code === "update" || code === "awareness" || code === "join") && !update?.length) bad(`A ${code} message needs an update (valueBase64Binary)`);
    if (code === "checkpoint" && !base) bad("A checkpoint names the saved version: base");
    const source = String(h.source?.name ?? "").slice(0, MAX_SOURCE).replace(/[\u0000-\u001f]/g, "");
    return { structuredPages: get("structuredPages")?.valueBoolean === true, code, doc: doc as string, session: session as string, lineage: lineage as string, base, update, state, hash, source };
  }
  const belongs = (base: string, doc: string) => base.startsWith(`${doc}/_history/`) || base.startsWith(`${doc.replace(/-draft$/, "")}/_history/`);

  /** One awareness update with exactly one client; its state's name is replaced by the sender's. */
  function stampAwareness(u: Uint8Array, name: string, who: string): { bytes: Uint8Array; left: boolean; client: number; clock: number } {
    let client: number, clock: number, state: any;
    try {
      const dec = decoding.createDecoder(u);
      if (decoding.readVarUint(dec) !== 1) throw new Error();
      client = decoding.readVarUint(dec); clock = decoding.readVarUint(dec);
      const json = decoding.readVarString(dec);
      if (json.length > MAX_AWARENESS) throw new DocError(413, `An awareness state is at most ${MAX_AWARENESS} characters`, "too-costly");
      state = JSON.parse(json);
    } catch (e) {
      if (e instanceof DocError) throw e;
      throw new DocError(422, "update must be a y-protocols awareness update for exactly one client");
    }
    if (state !== null && (typeof state !== "object" || Array.isArray(state))) throw new DocError(422, "An awareness state is an object (or null when leaving)");
    if (state) state.user = { ...(typeof state.user === "object" && state.user ? state.user : {}), name, who };
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 1); encoding.writeVarUint(enc, client); encoding.writeVarUint(enc, clock);
    encoding.writeVarString(enc, JSON.stringify(state));
    return { bytes: encoding.toUint8Array(enc), left: state === null, client, clock };
  }

  function removeAwarenessBytes(client: number, clock: number): Uint8Array {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 1);
    encoding.writeVarUint(enc, client);
    encoding.writeVarUint(enc, clock + 1);
    encoding.writeVarString(enc, "null");
    return encoding.toUint8Array(enc);
  }

  /** Apply a Yjs update to a session (refused if malformed or the doc would grow too large). */
  function apply(s: Session, u: Uint8Array, who: string) {
    const refused = () => s.approx + u.length > MAX_STATE ? new DocError(413, `A doc's state is at most ${MAX_STATE} bytes`, "too-costly")
      : overUserBudget(who, s.doc, s.approx + u.length) ? new DocError(429, USER_BUDGET, "throttled") : undefined;
    if (refused()) s.approx = stateSize(s.ydoc);
    const why = refused();
    if (why) throw why;
    ensureCapacity(u.length, s);
    try { Y.applyUpdate(s.ydoc, u, "remote"); } catch { throw new DocError(422, "update is not a Yjs update"); }
    s.approx += u.length;
  }

  async function nameOf(who: string) {
    const person = await d.facts.cached(`Practitioner/${who}`);
    return (person?.name?.[0]?.text || [person?.name?.[0]?.given?.join(" "), person?.name?.[0]?.family].filter(Boolean).join(" ") || who) as string;
  }

  function broadcastWs(s: Session, frame: Uint8Array, except?: ServerWebSocket<DocWsData>) {
    for (const sock of s.sockets) {
      if (sock === except) continue;
      try { sock.send(frame); } catch {}
    }
  }

  function broadcast(p: DocPrincipal, m: { doc: string; session: string; lineage: string; source: string }, whoName: string, t: number) {
    const who = p.practitioner!;
    const via = p.method === "token" && p.agent ? { reference: `Device/${p.agent.device}`, display: p.agent.label } : undefined;
    const actor: Actor = { practitioner: who, method: (p.method ?? "picked") as Actor["method"], ...(p.agent && p.method === "token" ? { via: { device: p.agent.device, label: p.agent.label } } : {}) };
    return (code: DocCode, extra: { update?: Uint8Array; base?: string; hash?: string }) => {
      const pid = randomUUID();
      const bundle = {
        resourceType: "Bundle", id: randomUUID(), type: "message", timestamp: new Date(t).toISOString(),
        entry: [
          { fullUrl: `urn:uuid:${randomUUID()}`, resource: {
            resourceType: "MessageHeader", eventCoding: { system: CS_DOC, code, display: DOC_DISPLAY[code] },
            source: { name: m.source || "client", endpoint: `urn:stoke:session:${m.session}` },
            sender: { reference: `Practitioner/${who}`, display: whoName },
            focus: [{ reference: `urn:uuid:${pid}` }],
          } },
          { fullUrl: `urn:uuid:${pid}`, resource: { resourceType: "Parameters", parameter: [
            { name: "who", valueReference: { reference: `Practitioner/${who}`, display: whoName } },
            ...(via ? [{ name: "via", valueReference: via }] : []),
            { name: "doc", valueString: m.doc }, { name: "session", valueString: m.session }, { name: "lineage", valueString: m.lineage },
            ...(extra.base ? [{ name: "base", valueString: extra.base }] : []),
            ...(extra.update ? [{ name: "update", valueBase64Binary: toBase64(extra.update) }] : []),
            ...(extra.hash ? [{ name: "hash", valueString: extra.hash }] : []),
          ] } },
        ],
      };
      d.publish({ topic: "doc-update", event: "doc-update", attrs: { doc: m.doc }, data: bundle, actor, replay: false });
    };
  }

  // ---------- Server-side debounced persistence ----------
  async function flushPersist(s: Session): Promise<void> {
    if (!d.persist || !s.dirty || !s.lastActor || s.discarded) return;
    if (s.saving) {
      const prevSeq = s.savingSeq ?? s.dirtySeq;
      await s.saving;
      // Re-flush immediately when new edits arrived during the in-flight save;
      // failed-save retries are driven by the exponential-backoff timer.
      if (s.dirty && !s.discarded && sessions.get(s.doc) === s && s.dirtySeq !== prevSeq) return flushPersist(s);
      return;
    }
    if (s.saveTimer) { clearTimeout(s.saveTimer); s.saveTimer = undefined; }
    const actor = s.lastActor;
    s.savingSeq = s.dirtySeq;
    s.dirty = false;
    s.dirtySince = 0;
    let failed = false, waiting = false;
    const run = (async () => {
      try {
        const save = async (late: boolean) => {
          const rawTitle = s.ydoc.getMap("meta").get("title");
          const title = typeof rawTitle === "string" ? rawTitle : "";
          const markdown = s.ydoc.getText("markdown").toString();
          const structuredRead = readStructuredDoc(s.ydoc);
          const content: RoomContent = {
            title,
            markdown,
            structured: structuredRead?.data ?? null,
            before: structuredRead?.before,
            after: structuredRead?.after,
          };
          const held = [...s.held];
          // If this attempt is stored but its answer is lost, or it must wait, it shows later on
          // that text missing from the document was removed, not still on its way.
          s.held = [...held, content].slice(-MAX_HELD);
          const res = await d.persist!(s.doc, {
            ...content,
            base: s.base,
            seen: s.seen ?? null,
            held,
            ...(late ? { late } : {}),
            lineage: s.lineage,
            contributors: contributorsOf(s.doc),
            actor,
          });
          return { title, markdown, structuredRead, snapHash: docHash(title, markdown, structuredRead), res };
        };
        // Once nobody is connected, nothing more can arrive.
        const late = () => stopping || !s.sockets.size || (s.staleSince !== undefined && now() - s.staleSince >= saveMaxMs);
        let saved = await save(late());
        // An editor saved this draft itself, and what it typed isn't here yet: its save can overtake
        // its typing. Saving now would undo it, so look again soon. If the typing doesn't arrive in
        // time, or can't any more, save both together.
        if (saved.res?.stale) {
          if (s.discarded || sessions.get(s.doc) !== s) return;
          s.staleSince ??= now();
          if (!late()) {
            s.dirty = true;
            s.dirtySince ||= now();
            waiting = true;
            return;
          }
          s.savingSeq = s.dirtySeq;
          s.dirty = false;
          s.dirtySince = 0;
          saved = await save(true);
        }
        const { title, markdown, structuredRead, snapHash, res } = saved;
        if (s.discarded || sessions.get(s.doc) !== s) return;
        s.retryAttempts = 0;
        s.persistExhausted = false;
        s.staleSince = undefined;
        s.held = [];
        if (res) {
          if (res.late) s.outdated = true;
          // If persistence 3-way merged external draft changes (e.g. $tick or agent write),
          // fold them into the live room so connected peers stay in sync and don't revert them.
          const structuredMerge = structuredRead && (res.mergedStructured || res.mergedBefore !== undefined || res.mergedAfter !== undefined);
          if (res.mergedTitle !== undefined || res.mergedMarkdown !== undefined || structuredMerge) {
            const update = captureUpdate(s.ydoc, () => {
              if (res.mergedTitle !== undefined && s.ydoc.getMap("meta").get("title") === title) {
                s.ydoc.getMap("meta").set("title", res.mergedTitle);
              }
              if (res.mergedMarkdown !== undefined && !structuredRead) {
                const body = s.ydoc.getText("markdown");
                applyToText(body, threeWay(markdown, body.toString(), res.mergedMarkdown));
              }
              if (structuredMerge) {
                mergeIntoStructuredDoc(s.ydoc, structuredRead, {
                  data: res.mergedStructured ?? structuredRead.data,
                  before: res.mergedBefore ?? structuredRead.before,
                  after: res.mergedAfter ?? structuredRead.after,
                }, "server-merge");
              }
            }, "server-merge");
            if (update && update.length > 2 && !s.outdated) broadcastWs(s, encodeWsSync(WS_SYNC_UPDATE, update));
          }
          // Adding up updates overstates the size, so measure it again at each save.
          s.approx = stateSize(s.ydoc);
          s.base = res.base;
          s.hash = res.hash || snapHash;
          if (!s.outdated) broadcastWs(s, encodeWsMeta({ type: "checkpoint", base: res.base, hash: s.hash }));
        }
        // Its editors still hold the missing typing as changes to this document. They merge it as
        // text with the saved draft when they open that anew. First save what came in meanwhile.
        if (s.outdated && !s.dirty) reopen(s, "The draft was reopened to include changes saved from another window.");
      } catch (e: any) {
        if (s.discarded || sessions.get(s.doc) !== s) return;
        if (e?.reload) {
          reopen(s, String(e.message));
          return;
        }
        failed = true;
        s.dirty = true;
        s.dirtySince ||= now();
        const status = typeof e?.status === "number" ? e.status : undefined;
        const nonRetryable = status !== undefined && NON_RETRYABLE_STATUSES.has(status);
        if (nonRetryable) {
          // If another connected socket has a different principal, fall back once before giving up.
          let fallbackActor: DocPrincipal | undefined;
          if (s.retryAttempts === 0) {
            for (const ws of s.sockets) {
              const p = ws.data.principal;
              if (p.practitioner !== actor?.practitioner || p.tokenId !== actor?.tokenId) {
                fallbackActor = p;
                break;
              }
            }
          }
          if (fallbackActor) {
            s.lastActor = fallbackActor;
            s.retryAttempts += 1;
          } else {
            s.retryAttempts += 1;
            s.persistExhausted = true;
          }
        } else {
          // Transient errors (5xx, DB blip, network) keep retrying at the capped backoff
          // instead of giving up after ~3s and letting sweep() drop dirty edits.
          s.retryAttempts += 1;
        }
        broadcastWs(s, encodeWsMeta({ type: "error", message: String(e?.message ?? "Save failed") }));
      } finally {
        s.saving = undefined;
        s.savingSeq = undefined;
        if (!stopping && !s.discarded && sessions.get(s.doc) === s) {
          if (failed && !s.persistExhausted) {
            const backoff = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(10, s.retryAttempts - 1));
            if (s.saveTimer) clearTimeout(s.saveTimer);
            s.saveTimer = setTimeout(() => {
              s.saveTimer = undefined;
              if (sessions.get(s.doc) === s) void flushPersist(s).catch(() => {});
            }, backoff);
            (s.saveTimer as any).unref?.();
          } else if (waiting && s.sockets.size) {
            if (s.saveTimer) clearTimeout(s.saveTimer);
            s.saveTimer = setTimeout(() => {
              s.saveTimer = undefined;
              if (sessions.get(s.doc) === s) void flushPersist(s).catch(() => {});
            }, Math.min(saveIdleMs, STALE_RETRY_MS));
            (s.saveTimer as any).unref?.();
          } else if (!failed && s.dirty && !s.saveTimer) {
            if (s.sockets.size === 0 || s.outdated) {
              void flushPersist(s).catch(() => {});
            } else {
              const elapsed = now() - (s.dirtySince || now());
              const delay = elapsed >= saveMaxMs ? 0 : Math.min(saveIdleMs, saveMaxMs - elapsed);
              s.saveTimer = setTimeout(() => {
                s.saveTimer = undefined;
                if (sessions.get(s.doc) === s) void flushPersist(s).catch(() => {});
              }, delay);
              (s.saveTimer as any).unref?.();
            }
          }
        }
      }
    })();
    s.saving = run;
    await run;
  }

  /** Close a room whose saved draft it can no longer write. Its editors reconnect to the saved draft. */
  function reopen(s: Session, why: string) {
    s.discarded = true;
    s.dirty = false;
    s.dirtySince = 0;
    if (s.saveTimer) { clearTimeout(s.saveTimer); s.saveTimer = undefined; }
    sessions.delete(s.doc);
    broadcastWs(s, encodeWsMeta({ type: "error", status: 409, message: why }));
    const sockets = [...s.sockets];
    s.sockets.clear();
    s.editors.clear();
    for (const ws of sockets) {
      try { ws.close(1012, "Draft changed"); } catch {}
    }
    s.ydoc.destroy();
  }

  function schedulePersist(s: Session, actor: DocPrincipal) {
    if (!d.persist) return;
    const t = now();
    s.dirty = true;
    s.persistExhausted = false;
    s.retryAttempts = 0;
    s.dirtySeq += 1;
    s.lastActor = actor;
    if (!s.dirtySince) s.dirtySince = t;
    if (s.saveTimer) clearTimeout(s.saveTimer);
    const elapsed = t - s.dirtySince;
    const delay = elapsed >= saveMaxMs ? 0 : Math.min(saveIdleMs, saveMaxMs - elapsed);
    s.saveTimer = setTimeout(() => {
      s.saveTimer = undefined;
      if (sessions.get(s.doc) === s) void flushPersist(s).catch(() => {});
    }, delay);
    (s.saveTimer as any).unref?.();
  }

  // ---------- Native Bun WebSocket endpoint (/ws/doc/<docId>) ----------
  async function getOrSeedSession(doc: string): Promise<Session> {
    const existing = sessions.get(doc);
    const existingIdle = existing && existing.sockets.size === 0 && existing.editors.size === 0 && !existing.dirty && !existing.saving;
    if (existing && (!existingIdle || !d.seed)) return existing;
    const inflight = seeding.get(doc);
    if (inflight) return inflight.task;
    if (!existing) ensureCapacity();
    // forget() marks a pending seed stale: what it read may be the discarded draft, so read again.
    const entry = { stale: false } as { task: Promise<Session>; stale: boolean };
    entry.task = (async () => {
      let seeded: Awaited<ReturnType<DocSeed>>;
      for (let tries = 0; ; tries++) {
        entry.stale = false;
        seeded = d.seed ? await d.seed(doc) : undefined;
        if (stopping) throw new DocError(503, "The server is restarting; try again shortly", "transient");
        if (!entry.stale) break;
        if (tries >= MAX_SEED_RETRIES) throw new DocError(503, "The draft keeps being discarded; try again shortly", "transient");
      }
      const current = sessions.get(doc);
      if (current) {
        const stillIdle = current.sockets.size === 0 && current.editors.size === 0 && !current.dirty && !current.saving;
        if (!stillIdle || !seeded || seeded.base === current.base) return current;
        destroySession(doc, current);
      }
      const t = now();
      const ydoc = new Y.Doc();
      let base: string | undefined;
      let hash: string | undefined;
      if (seeded) {
        ydoc.transact(() => {
          ydoc.getMap("meta").set("title", seeded.title);
          if (!seeded.structured && seeded.markdown) ydoc.getText("markdown").insert(0, seeded.markdown);
        });
        if (seeded.structured) {
          seedStructuredDoc(ydoc, seeded.structured, { before: seeded.before, after: seeded.after }, seeded.repeats);
        }
        base = seeded.base;
        hash = docHash(seeded.title, seeded.structured ? "" : seeded.markdown, readStructuredDoc(ydoc));
      }
      const approx = stateSize(ydoc);
      try { ensureCapacity(approx); } catch (e) { ydoc.destroy(); throw e; }
      const s: Session = {
        doc,
        lineage: randomLineage(),
        ydoc,
        approx,
        base,
        hash,
        editors: new Map(),
        sockets: new Set(),
        held: [],
        active: t,
        lastAuthCheck: t,
        dirty: false,
        dirtySince: 0,
        dirtySeq: 0,
        retryAttempts: 0,
        persistExhausted: false,
      };
      sessions.set(doc, s);
      return s;
    })();
    seeding.set(doc, entry);
    try {
      return await entry.task;
    } finally {
      if (seeding.get(doc) === entry) seeding.delete(doc);
    }
  }

  async function wsUpgrade(req: Request, server: Server<any>, p: DocPrincipal): Promise<Response | undefined> {
    if (!p.practitioner) {
      return Response.json({ error: "Co-editing requires an authenticated account or agent token" }, { status: 401 });
    }
    const url = new URL(req.url);
    let doc = url.searchParams.get("doc") ?? "";
    if (!doc) {
      const m = /^\/ws\/doc\/(.+)$/.exec(url.pathname);
      if (m) {
        try { doc = decodeURIComponent(m[1]); } catch { return Response.json({ error: "Invalid doc path" }, { status: 400 }); }
      }
    }
    if (!DOC_RE.test(doc)) {
      return Response.json({ error: "doc must name a wiki page draft: Composition/<page id>-draft" }, { status: 400 });
    }
    const key = `${p.practitioner}|${p.tokenId ?? ""}`;
    if (!take(key)) {
      return Response.json({ error: "Rate limit exceeded" }, { status: 429 });
    }
    // Enforce per-account room cap BEFORE any await (counting sockets, editors, and in-flight upgrades).
    if (userRooms(p.practitioner, doc).size >= maxRoomsPerUser) {
      return Response.json({ error: "Too many concurrent editing rooms for one account" }, { status: 429 });
    }
    let inflight = pendingUpgrades.get(p.practitioner);
    if (!inflight) {
      inflight = new Set();
      pendingUpgrades.set(p.practitioner, inflight);
    }
    const reserved = !inflight.has(doc);
    if (reserved) inflight.add(doc);
    try {
      const ak = `${key}|${doc}|true`;
      if (!((allowed.get(ak) ?? 0) > now())) {
        const why = await d.mayWrite(p, doc, true);
        if (why) return Response.json({ error: why }, { status: 403 });
        allowed.set(ak, now() + ALLOW_MS);
      }
      const whoName = await nameOf(p.practitioner);
      try {
        const s = await getOrSeedSession(doc);
        if (overUserBudget(p.practitioner, doc, s.approx)) throw new DocError(429, USER_BUDGET, "throttled");
      } catch (e: any) {
        return Response.json({ error: e?.message ?? "Unable to open doc session" }, { status: e?.status ?? 503 });
      }
      // Counted after the last await, so that requests at the same time can't all pass.
      const open = [...sessions.values()].flatMap((s) => [...s.sockets]);
      if (open.length >= maxSockets) return Response.json({ error: "Too many editors are connected right now; try again shortly" }, { status: 503 });
      if (open.filter((ws) => ws.data.principal.practitioner === p.practitioner).length >= maxSocketsPerUser) {
        return Response.json({ error: "Too many editing connections for one account" }, { status: 429 });
      }
      const session = url.searchParams.get("session");
      const lineage = url.searchParams.get("lineage");
      const data: DocWsData = {
        kind: "doc",
        doc,
        session: session && SESSION_RE.test(session) ? session : randomUUID().replace(/-/g, "").slice(0, 16),
        lineage: lineage && LINEAGE_RE.test(lineage) ? lineage : undefined,
        principal: p,
        whoName,
      };
      if ((server as Server<DocWsData>).upgrade(req, { data })) return undefined;
      return Response.json({ error: "WebSocket upgrade failed" }, { status: 400 });
    } finally {
      if (reserved) {
        inflight.delete(doc);
        if (!inflight.size) pendingUpgrades.delete(p.practitioner);
      }
    }
  }

  function recordViolation(ws: ServerWebSocket<DocWsData>, status: number, message: string, closeCode: 1008 | 1009) {
    const count = (wsViolations.get(ws) ?? 0) + 1;
    wsViolations.set(ws, count);
    try { ws.send(encodeWsMeta({ type: "error", status, message })); } catch {}
    if (count >= maxWsViolations) {
      ws.close(closeCode, closeCode === 1009 ? "Message too big" : "Policy violation");
    }
  }

  const wsHandlers = {
    maxPayloadLength: WS_MAX_PAYLOAD_BYTES,
    // Disconnect a client that doesn't read. The limit must exceed a whole document (MAX_STATE).
    backpressureLimit: 4 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws: ServerWebSocket<DocWsData>) {
      const { doc, session, principal } = ws.data;
      const s = sessions.get(doc);
      if (!s) { ws.close(1011, "Session unavailable"); return; }
      const t = now();
      const prev = s.editors.get(session);
      if (prev?.clientId !== undefined) {
        // Evict stale awareness cursor from an earlier socket sharing the same session id.
        broadcastWs(s, encodeWsAwareness(removeAwarenessBytes(prev.clientId, prev.clock ?? 0)), ws);
      }
      s.sockets.add(ws);
      s.editors.set(session, { who: principal.practitioner!, expires: t + EDITOR_TTL_MS, seen: t, ws });
      s.active = t;
      // Welcome metadata + sync handshake + active cursors.
      // Only skip full initial state (WS_SYNC_STEP2) when the client explicitly presents a
      // matching room lineage (proving this CoSession instance still holds the document);
      // reopening a page in the same tab creates a fresh CoSession with no lineage and MUST
      // receive WS_SYNC_STEP2.
      const reconnecting = Boolean(ws.data.lineage && ws.data.lineage === s.lineage);
      const uniquePeople = uniqueEditors(s, t);
      ws.send(encodeWsMeta({ type: "welcome", lineage: s.lineage, base: s.base, hash: s.hash, editors: uniquePeople }));
      if (!reconnecting) {
        ws.send(encodeWsSync(WS_SYNC_STEP2, Y.encodeStateAsUpdate(s.ydoc)));
      }
      ws.send(encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(s.ydoc)));
      for (const [k, e] of s.editors) {
        if (k !== session && e.awareness && t - e.seen < REPLAY_AWARENESS_MS) {
          ws.send(encodeWsAwareness(e.awareness));
        }
      }
      broadcastWs(s, encodeWsMeta({ type: "editors", editors: uniquePeople }), ws);
    },

    message(ws: ServerWebSocket<DocWsData>, raw: string | Buffer | Uint8Array) {
      const { doc, session, principal, whoName } = ws.data;
      const s = sessions.get(doc);
      if (!s) { ws.close(1011, "Session gone"); return; }
      // Check byte length before allocating/encoding string payloads.
      const byteLength = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
      if (byteLength > DOC_MAX_BYTES) {
        recordViolation(ws, 413, `Message exceeds ${DOC_MAX_BYTES} bytes`, 1009);
        return;
      }
      const bytes = typeof raw === "string"
        ? textEncoder.encode(raw)
        : raw instanceof Uint8Array
          ? raw
          : new Uint8Array(raw);
      const key = `${principal.practitioner}|${principal.tokenId ?? ""}`;
      if (!take(key)) {
        // The first two bytes of a frame say whether it held typing, which is now lost until a full sync.
        if (bytes[0] === WS_MSG_SYNC && bytes[1] !== WS_SYNC_STEP1) lostTyping.add(ws);
        ws.send(encodeWsMeta({ type: "error", status: 429, message: "Rate limit exceeded" }));
        return;
      }
      const frame = decodeWsFrame(bytes);
      if (!frame) {
        recordViolation(ws, 400, "Malformed doc WebSocket frame", 1008);
        return;
      }
      const t = now();
      const existingEd = s.editors.get(session);
      const ownsSession = !existingEd?.ws || existingEd.ws === ws;
      const ed = existingEd ?? { who: principal.practitioner!, expires: 0, seen: 0, ws };
      if (ownsSession) {
        ed.expires = t + EDITOR_TTL_MS;
        ed.seen = t;
        ed.ws = ws;
        s.editors.set(session, ed);
      }
      s.active = t;

      if (frame.kind === "sync") {
        if (frame.subtag === WS_SYNC_STEP1) {
          try {
            const diff = Y.encodeStateAsUpdate(s.ydoc, frame.payload);
            // A few bytes can ask for the whole document, so the reply counts by its size.
            if (!take(key, Math.min(DOC_BURST / 2, diff.length / SYNC_COST_BYTES))) {
              ws.send(encodeWsMeta({ type: "error", status: 429, message: "Rate limit exceeded" }));
              return;
            }
            ws.send(encodeWsSync(WS_SYNC_STEP2, diff));
            ws.send(encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(s.ydoc)));
          } catch {
            recordViolation(ws, 422, "Invalid Yjs state vector", 1008);
          }
          return;
        }
        if (frame.subtag === WS_SYNC_STEP2 || frame.subtag === WS_SYNC_UPDATE) {
          try {
            apply(s, frame.payload, principal.practitioner!);
          } catch (e: any) {
            lostTyping.add(ws);
            const status = e?.status ?? 422;
            const message = e?.message ?? "Invalid Yjs update";
            if (status === 503 || status === 429) ws.send(encodeWsMeta({ type: "error", status, message }));
            else recordViolation(ws, status, message, status === 413 ? 1009 : 1008);
            return;
          }
          // A full sync has everything that was refused before.
          if (frame.subtag === WS_SYNC_STEP2) lostTyping.delete(ws);
          contribute(doc, principal.practitioner!);
          broadcastWs(s, encodeWsSync(WS_SYNC_UPDATE, frame.payload), ws);
          schedulePersist(s, principal);
        }
        return;
      }

      if (frame.kind === "meta") {
        // An editor saved the draft itself, after sending the typing in it over this same connection.
        const m = frame.meta, prefix = `${doc}/_history/`;
        const version = (ref?: string) => (ref?.startsWith(prefix) ? Number(ref.slice(prefix.length)) : 0);
        if (m?.type === "checkpoint" && typeof m.base === "string" && BASE_RE.test(m.base) && !lostTyping.has(ws) &&
            version(m.base) > version(s.seen)) s.seen = m.base;
        return;
      }

      if (frame.kind === "awareness") {
        try {
          const stampedName = principal.method === "token" && principal.agent ? `${whoName} via agent (${principal.agent.label})` : whoName;
          const a = stampAwareness(frame.payload, stampedName, principal.practitioner!);
          if (!ownsSession) return;
          if (a.left) {
            s.editors.delete(session);
            broadcastWs(s, encodeWsAwareness(a.bytes), ws);
            broadcastWs(s, encodeWsMeta({ type: "editors", editors: uniqueEditors(s, t) }), ws);
          } else {
            if (ed.clientId !== undefined && ed.clientId !== a.client) {
              broadcastWs(s, encodeWsAwareness(removeAwarenessBytes(ed.clientId, ed.clock ?? 0)), ws);
            }
            ed.awareness = a.bytes;
            ed.clientId = a.client;
            ed.clock = a.clock;
            broadcastWs(s, encodeWsAwareness(a.bytes), ws);
          }
        } catch (e: any) {
          const status = e?.status ?? 422;
          recordViolation(ws, status, e?.message ?? "Invalid awareness update", status === 413 ? 1009 : 1008);
        }
      }
    },

    close(ws: ServerWebSocket<DocWsData>) {
      const { doc, session } = ws.data;
      const s = sessions.get(doc);
      if (!s || s.discarded) return;
      const prev = s.editors.get(session);
      s.sockets.delete(ws);
      // Only remove editor state if this closing socket still owns the session; a stale half-open
      // socket closing after a fresh reconnect must never evict the live reconnected peer.
      const ownsSession = !prev?.ws || prev.ws === ws;
      if (ownsSession) s.editors.delete(session);
      s.active = now();
      const uniquePeople = uniqueEditors(s);
      if (s.sockets.size > 0) {
        if (ownsSession) {
          if (prev?.clientId !== undefined) {
            broadcastWs(s, encodeWsAwareness(removeAwarenessBytes(prev.clientId, prev.clock ?? 0)));
          }
          broadcastWs(s, encodeWsMeta({ type: "editors", editors: uniquePeople }));
        }
      } else if (s.dirty && d.persist) {
        // Last editor closed: flush debounced changes immediately on the server (no browser keepalive PUT!).
        void flushPersist(s).catch(() => {});
      }
    },
  };

  // ---------- Live passage edit helper ----------
  function liveDraft(doc: string) {
    sweep();
    const s = sessions.get(doc);
    if (!s || (!s.editors.size && !s.sockets.size)) return;
    const text = s.ydoc.getText("markdown");
    const title = s.ydoc.getMap("meta").get("title");
    if (typeof title !== "string" || !s.base) throw new DocError(409, "Wait for the editor to finish opening", "conflict");
    const base = s.base;
    return {
      title, markdown: text.toString(), lineage: s.lineage, base,
      saved(p: DocPrincipal, name: string, ref: string, hash: string) {
        if (sessions.get(doc) !== s || s.base !== base) return;
        s.base = ref;
        s.hash = hash;
        broadcastWs(s, encodeWsMeta({ type: "checkpoint", base: ref, hash }));
        broadcast(p, { doc, session: randomUUID(), lineage: s.lineage, source: "Stoke agent" }, name, now())("checkpoint", { base: ref, hash });
      },
      replace(p: DocPrincipal, name: string, from: number, length: number, insert: string) {
        if (!p.agent || !p.practitioner || !take(p.practitioner + "|" + p.tokenId))
          throw new DocError(429, "Slow down and read the draft again", "throttled");
        const copy = new Y.Doc();
        try {
          Y.applyUpdate(copy, Y.encodeStateAsUpdate(s.ydoc));
          const body = copy.getText("markdown");
          let update!: Uint8Array;
          copy.once("update", (u) => { update = u; });
          copy.transact(() => {
            if (length) body.delete(from, length);
            if (insert) body.insert(from, insert);
          });
          if (update.length > DOC_MAX_BYTES) throw new DocError(413, "Edit a shorter passage");
          const pos = (offset: number) => Y.createRelativePositionFromTypeIndex(body, offset);
          const state = {
            cursor: { anchor: pos(from), head: pos(from + insert.length) },
            user: { name: name + " via agent", who: p.practitioner, color: "#8151bd", colorLight: "#8151bd33" },
          };
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, 1);
          const id = createHash("sha256").update(p.agent.device).digest().readUInt32BE();
          encoding.writeVarUint(enc, id);
          encoding.writeVarUint(enc, ++cursorClock);
          encoding.writeVarString(enc, JSON.stringify(state));
          const awarenessBytes = encoding.toUint8Array(enc);
          const send = broadcast(p, { doc, session: "agent-" + id, lineage: s.lineage, source: "Stoke agent" }, name, now());
          apply(s, update, p.practitioner);
          contribute(doc, p.practitioner);
          broadcastWs(s, encodeWsSync(WS_SYNC_UPDATE, update));
          broadcastWs(s, encodeWsAwareness(awarenessBytes));
          send("update", { update });
          send("awareness", { update: awarenessBytes });
        } finally { copy.destroy(); }
      },
    };
  }
  let cursorClock = Date.now();

  /** Legacy $process-message handler (preserved for existing FHIR message tests/clients). */
  async function process(raw: string, p: DocPrincipal): Promise<any> {
    if (!p.practitioner) throw new DocError(401, "Co-editing needs an account or an agent token that may write the doc (choose an account, or send Authorization: Bearer <agent token>)", "login");
    if (raw.length > DOC_MAX_BYTES) throw new DocError(413, `A doc message is at most ${DOC_MAX_BYTES} bytes`, "too-costly");
    let body: any;
    try { body = JSON.parse(raw); } catch { throw new DocError(400, "The request body is not valid JSON", "structure"); }
    const m = parse(body);
    const key = `${p.practitioner}|${p.tokenId ?? ""}`;
    if (!take(key)) throw new DocError(429, `Too many doc messages: at most ${DOC_BURST} at once, then ${Math.round(1000 / DOC_REFILL_MS)} a second per account or token (send typing in batches of about 50 ms)`, "throttled");
    const ak = `${key}|${m.doc}|${m.structuredPages}`;
    if (!((allowed.get(ak) ?? 0) > now())) {
      const why = await d.mayWrite(p, m.doc, m.structuredPages);
      if (why) throw new DocError(403, `Only someone who may write ${m.doc} may edit it: ${why}`, "forbidden");
      allowed.set(ak, now() + ALLOW_MS);
    }
    sweep();
    const t = now();
    const who = p.practitioner;
    const whoName = await nameOf(who);
    const fanOut = broadcast(p, m, whoName, t);
    const out: any[] = [];
    let s = sessions.get(m.doc);
    const editor = () => {
      const existing = s!.editors.get(m.session);
      const alreadyActive = Boolean(existing && existing.who === who && existing.expires > t);
      if (!alreadyActive && userRooms(who, m.doc).size >= maxRoomsPerUser) {
        throw new DocError(429, "Too many concurrent editing rooms for one account", "throttled");
      }
      const e = existing ?? { who, expires: 0, seen: 0 };
      e.who = who; e.expires = t + EDITOR_TTL_MS; e.seen = t;
      s!.editors.set(m.session, e);
      s!.active = t;
      return e;
    };
    const contributed = () => contribute(m.doc, who);

    if (m.code === "join") {
      if (userRooms(who, m.doc).size >= maxRoomsPerUser) {
        throw new DocError(429, "Too many concurrent editing rooms for one account", "throttled");
      }
      if (!s) {
        ensureCapacity();
        s = { doc: m.doc, lineage: m.lineage, ydoc: new Y.Doc(), approx: 0, base: m.base, editors: new Map(), sockets: new Set(), held: [], active: t, lastAuthCheck: t, dirty: false, dirtySince: 0, dirtySeq: 0, retryAttempts: 0, persistExhausted: false };
        apply(s, m.update!, who);
        sessions.set(m.doc, s);
        editor();
        out.push({ name: "fresh", valueBoolean: true });
      } else if (s.lineage === m.lineage) {
        const before = Y.encodeStateVector(s.ydoc);
        let news: Uint8Array;
        try { news = Y.diffUpdate(m.update!, before); }
        catch { throw new DocError(422, "update is not a Yjs update"); }
        if (news.length > 2) {
          apply(s, news, who);
          broadcastWs(s, encodeWsSync(WS_SYNC_UPDATE, news));
          fanOut("update", { update: news });
          contributed();
        }
        editor();
        out.push({ name: "fresh", valueBoolean: false });
      } else {
        editor();
        out.push({ name: "fresh", valueBoolean: false });
      }
      const sv = s.lineage === m.lineage ? m.state : undefined;
      out.push(
        { name: "lineage", valueString: s.lineage },
        ...(s.base ? [{ name: "base", valueString: s.base }] : []),
        ...(s.hash ? [{ name: "hash", valueString: s.hash }] : []),
        { name: "update", valueBase64Binary: toBase64(sv ? Y.encodeStateAsUpdate(s.ydoc, sv) : Y.encodeStateAsUpdate(s.ydoc)) },
        { name: "state", valueBase64Binary: toBase64(Y.encodeStateVector(s.ydoc)) },
        ...[...s.editors].filter(([k, e]) => k !== m.session && e.awareness && t - e.seen < REPLAY_AWARENESS_MS).map(([, e]) => ({
          name: "awareness", part: [{ name: "update", valueBase64Binary: toBase64(e.awareness!) }, { name: "age", valueInteger: t - e.seen }],
        })),
      );
    } else {
      if (!s) throw new DocError(409, `No one is editing ${m.doc} on this server now (it may have restarted): join first`, "conflict");
      if (s.lineage !== m.lineage) throw new DocError(409, `${m.doc} is being edited from another copy (lineage ${s.lineage}): join again`, "conflict");
      if (m.code === "awareness") {
        const a = stampAwareness(m.update!, p.method === "token" && p.agent ? `${whoName} via agent (${p.agent.label})` : whoName, who);
        if (a.left) {
          s.editors.delete(m.session);
        } else {
          const e = editor();
          e.awareness = a.bytes;
        }
        broadcastWs(s, encodeWsAwareness(a.bytes));
        fanOut("awareness", { update: a.bytes });
      } else {
        editor();
        if (m.code === "update") {
          apply(s, m.update!, who);
          contributed();
          broadcastWs(s, encodeWsSync(WS_SYNC_UPDATE, m.update!));
          fanOut("update", { update: m.update, base: m.base });
        } else {
          s.base = m.base; s.hash = m.hash;
          broadcastWs(s, encodeWsMeta({ type: "checkpoint", base: m.base!, hash: m.hash }));
          fanOut("checkpoint", { base: m.base, hash: m.hash });
        }
      }
      out.push({ name: "lineage", valueString: s.lineage });
    }
    return {
      resourceType: "Bundle", id: randomUUID(), type: "message", timestamp: new Date(t).toISOString(),
      entry: [
        { fullUrl: `urn:uuid:${randomUUID()}`, resource: {
          resourceType: "MessageHeader", eventCoding: { system: CS_DOC, code: m.code, display: DOC_DISPLAY[m.code] },
          source: { name: "Stoke", endpoint: "urn:stoke:proxy" },
          response: { identifier: body.id ?? randomUUID(), code: "ok" },
          focus: [{ reference: "urn:uuid:00000000-0000-4000-8000-000000000001" }],
        } },
        { fullUrl: "urn:uuid:00000000-0000-4000-8000-000000000001", resource: { resourceType: "Parameters", parameter: [{ name: "doc", valueString: m.doc }, ...out] } },
      ],
    };
  }

  /** Practitioner ids who sent updates to the doc (for the draft's author[] and Provenance). */
  const contributorsOf = (doc: string) => [...(contributors.get(doc)?.set ?? [])];
  /** The draft was deleted (discarded): invalidate the live room, close all sockets with 4009, and never flush. */
  const forget = (doc: string) => {
    contributors.delete(doc);
    const pendingSeed = seeding.get(doc);
    if (pendingSeed) pendingSeed.stale = true;
    const s = sessions.get(doc);
    if (!s) return;
    s.discarded = true;
    s.dirty = false;
    s.dirtySince = 0;
    if (s.saveTimer) { clearTimeout(s.saveTimer); s.saveTimer = undefined; }
    sessions.delete(doc);
    const sockets = [...s.sockets];
    s.sockets.clear();
    s.editors.clear();
    for (const ws of sockets) {
      try { ws.close(4009, "Draft discarded"); } catch {}
    }
    if (s.saving) {
      void s.saving.finally(() => { try { s.ydoc.destroy(); } catch {} });
    } else {
      s.ydoc.destroy();
    }
  };

  /**
   * Apply a server-side markdown transform (e.g. $rename or $tick) into an active
   * live co-editing Y.Doc via minimal 3-way diff, broadcast the Yjs update to all connected peers,
   * and schedule persistence so concurrent typing is preserved and never overwrites the transform.
   */
  function transformLiveMarkdown(
    doc: string,
    transform: (md: string) => string,
    actor: DocPrincipal,
  ): boolean {
    const s = sessions.get(doc);
    if (!s || s.discarded) return false;
    const structured = readStructuredDoc(s.ydoc);
    const edits: (() => void)[] = [];
    const editText = (text: Y.Text) => {
      const before = text.toString();
      const after = transform(before);
      if (after !== before) edits.push(() => applyToText(text, threeWay(before, before, after)));
    };
    if (structured) {
      const meta = s.ydoc.getMap("structured");
      for (const side of ["before", "after"] as const) {
        const next = structured[side] && transform(structured[side]);
        if (next !== structured[side]) edits.push(() => meta.set(side, next));
      }
      const fieldsMap = s.ydoc.getMap("fields");
      for (const item of structured.data.qr.item ?? []) {
        const raw = fieldsMap.get(item.linkId);
        if (raw instanceof Y.Text) editText(raw);
      }
    } else {
      editText(s.ydoc.getText("markdown"));
    }
    if (!edits.length) return false;
    const update = captureUpdate(s.ydoc, () => edits.forEach((edit) => edit()), "server-transform");
    if (update && update.length > 2) {
      s.approx += update.length;
      s.active = now();
      if (actor.practitioner) contribute(doc, actor.practitioner);
      broadcastWs(s, encodeWsSync(WS_SYNC_UPDATE, update));
      schedulePersist(s, actor);
      return true;
    }
    return false;
  }

  const timer = setInterval(sweep, 5_000);
  (timer as any).unref?.();
  return {
    process, liveDraft, transformLiveMarkdown, contributorsOf, forget, sweep, revalidateAuth,
    ws: { upgrade: wsUpgrade, handlers: wsHandlers },
    /** The page was published from the doc: contributors count again from here. */
    published: (doc: string) => { contributors.delete(doc); },
    session: (doc: string) => { const s = sessions.get(doc); return s && { lineage: s.lineage, base: s.base, editors: s.editors.size, dirty: s.dirty, retryAttempts: s.retryAttempts, persistExhausted: s.persistExhausted, text: s.ydoc.getText("markdown").toString() }; },
    count: () => sessions.size,
    bucketCount: () => buckets.size,
    contributorDocCount: () => contributors.size,
    stop: async (timeoutMs = 5_000): Promise<void> => {
      stopping = true;
      clearInterval(timer);
      const pending = [...sessions];
      // Close all active WebSockets with 1012 (Service Restart) and cancel debounce timers
      // so no new edits arrive while dirty rooms are flushing to persistence.
      const flushes: Promise<void>[] = [];
      for (const [, s] of pending) {
        if (s.saveTimer) {
          clearTimeout(s.saveTimer);
          s.saveTimer = undefined;
        }
        for (const ws of [...s.sockets]) {
          try { ws.close(1012, "Service Restart"); } catch {}
        }
        s.sockets.clear();
        if (s.dirty && d.persist && s.lastActor) {
          flushes.push(flushPersist(s));
        } else if (s.saving) {
          flushes.push(s.saving);
        }
      }
      if (flushes.length) {
        let timerHandle: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled(flushes).then(() => {}),
            new Promise<void>((resolve) => {
              timerHandle = setTimeout(resolve, timeoutMs);
              (timerHandle as any).unref?.();
            }),
          ]);
        } finally {
          if (timerHandle) clearTimeout(timerHandle);
        }
      }
      for (const [doc, s] of [...sessions]) destroySession(doc, s);
    },
  };
}
export type Docs = ReturnType<typeof docService>;
