// Co-editing on the proxy (docs/realtime-design.md, section 5; docs/security-model.md, "Co-editing"):
// POST /fhir/$process-message with a doc message Bundle (src/live/doc.ts).
//
//  - Never stored: nothing goes to HAPI. Each doc being edited has a session in memory: its Yjs
//    state (every update since the session was seeded from saved text, merged), its lineage, the
//    latest checkpoint (base) and its editors (last message, latest awareness). A joiner gets the
//    saved text plus everything typed since as one Yjs update. The session goes when no editor has
//    sent anything for SESSION_IDLE_MS; the next editor seeds a new one from the saved draft.
//  - Who: an account or an agent token that may WRITE the doc's resource: the same rules and token
//    scope as a PUT of the page's draft (`mayWrite`, from server.ts; allowed answers are cached for
//    30 s). The proxy stamps who (and via) on every message it fans out, and the name in awareness
//    states, so cursors cannot be labelled with someone else's name.
//  - Limits: DOC_MAX_BYTES per message, MAX_STATE per doc, MAX_DOCS sessions, and a token bucket
//    per account or token sized for typing (DOC_BURST, then one per DOC_REFILL_MS), separate from
//    presence's.
//  - Contributors: everyone who sent an update to a doc is listed for its next saves (server.ts
//    adds them to the draft's author[] and the Provenance), until the page is published from the
//    draft or the draft is deleted.
import { createHash, randomUUID } from "node:crypto";
import * as Y from "yjs";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { BASE_RE, CS_DOC, DOC_BURST, DOC_CODES, DOC_REFILL_MS, DOC_DISPLAY, DOC_MAX_BYTES, DOC_PARAMS, DOC_RE, LINEAGE_RE, fromBase64, toBase64, type DocCode } from "../doc";
import { SESSION_RE } from "../presence";
import type { Actor, MessageEvent } from "./bus";
import type { factsBuilder } from "./facts";

export const MAX_STATE = 2_000_000;
export const MAX_DOCS = 300;
/**
 * All docs' state together. A Y.Doc in memory takes ~20x its encoded size when its updates are
 * many unmergeable 1-character items (each from its own client id), so 300 docs at the 2 MB cap
 * could take ~13 GB; this keeps the worst case under ~1 GB. Real pages are tens of kB.
 */
export const MAX_TOTAL_STATE = 40_000_000;
export const EDITOR_TTL_MS = 45_000;
export const SESSION_IDLE_MS = 90_000;
/** Replay cursors only of editors heard from this recently (a tab renews every RENEW_MS, src/wiki/coedit.ts). */
const REPLAY_AWARENESS_MS = 12_000;
const MAX_AWARENESS = 4_000, MAX_SOURCE = 100, ALLOW_MS = 30_000;

export interface DocPrincipal { practitioner?: string; method?: string; tokenId?: string; scope?: string; agent?: { device: string; label: string } }
export class DocError extends Error { constructor(public status: number, message: string, public code = "invalid") { super(message); } }

interface Editor { who: string; expires: number; seen: number; awareness?: Uint8Array }
interface Session { doc: string; lineage: string; ydoc: Y.Doc; approx: number; base?: string; hash?: string; editors: Map<string, Editor>; active: number }

interface Deps {
  publish: (m: { topic: string; event: string; attrs: MessageEvent["attrs"]; data: any; actor?: Actor; replay?: boolean }) => unknown;
  facts: ReturnType<typeof factsBuilder>;
  /** Why this principal may not write the doc's resource (undefined: it may). */
  mayWrite: (p: DocPrincipal, doc: string, structuredPages: boolean) => Promise<string | undefined>;
  now?: () => number;
}

export function docService(d: Deps) {
  const now = d.now ?? Date.now;
  const sessions = new Map<string, Session>();
  const contributors = new Map<string, Set<string>>();
  const allowed = new Map<string, number>();
  const buckets = new Map<string, { tokens: number; at: number }>();

  function take(key: string): boolean {
    const t = now();
    const b = buckets.get(key) ?? { tokens: DOC_BURST, at: t };
    b.tokens = Math.min(DOC_BURST, b.tokens + (t - b.at) / DOC_REFILL_MS);
    b.at = t;
    buckets.set(key, b);
    if (buckets.size > 10_000) for (const [k, v] of buckets) if (v.tokens >= DOC_BURST) buckets.delete(k);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  function sweep() {
    const t = now();
    for (const [doc, s] of sessions) {
      for (const [k, e] of s.editors) if (e.expires <= t) s.editors.delete(k);
      if (!s.editors.size && t - s.active >= SESSION_IDLE_MS) { s.ydoc.destroy(); sessions.delete(doc); }
    }
    for (const [k, until] of allowed) if (until <= t) allowed.delete(k);
  }

  // ---------- checking a message ----------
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
  function stampAwareness(u: Uint8Array, name: string, who: string): { bytes: Uint8Array; left: boolean } {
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
    return { bytes: encoding.toUint8Array(enc), left: state === null };
  }

  /** Apply a Yjs update to a session (refused if malformed or the doc would grow too large). */
  function apply(s: Session, u: Uint8Array) {
    if (s.approx + u.length > MAX_STATE) {
      s.approx = Y.encodeStateAsUpdate(s.ydoc).length;
      if (s.approx + u.length > MAX_STATE) throw new DocError(413, `A doc's state is at most ${MAX_STATE} bytes`, "too-costly");
    }
    const total = () => { let n = u.length; for (const x of sessions.values()) n += x.approx; return n; };
    if (total() > MAX_TOTAL_STATE) s.approx = Y.encodeStateAsUpdate(s.ydoc).length; // approx overcounts typing; measure this one
    if (total() > MAX_TOTAL_STATE) throw new DocError(503, "Too much is being edited on this server right now; try again shortly", "transient");
    try { Y.applyUpdate(s.ydoc, u, "remote"); } catch { throw new DocError(422, "update is not a Yjs update"); }
    s.approx += u.length;
  }

  async function nameOf(who: string) {
    const person = await d.facts.cached(`Practitioner/${who}`);
    return (person?.name?.[0]?.text || [person?.name?.[0]?.given?.join(" "), person?.name?.[0]?.family].filter(Boolean).join(" ") || who) as string;
  }

  function broadcast(p: DocPrincipal, m: {doc:string; session:string; lineage:string; source:string}, whoName:string, t:number) {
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

  // The caller authenticates a one-page grant on every request. Keep checking
  // the text and broadcasting the change in one synchronous turn. There is
  // no agent-owned document, leader election or synthetic typing timer.
  function liveDraft(doc: string) {
    sweep();
    const s = sessions.get(doc);
    if (!s || !s.editors.size) return;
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
        broadcast(p, {doc, session: randomUUID(), lineage: s.lineage, source: "Stoke agent"}, name, now())("checkpoint", {base:ref, hash});
      },
      replace(p: DocPrincipal, name: string, from: number, length: number, insert: string) {
        if (!p.agent || !p.practitioner || !take(p.practitioner + "|" + p.tokenId))
          throw new DocError(429, "Slow down and read the draft again", "throttled");
        // Build the minimal update on a copy so the usual size checks run
        // before changing anyone’s document. Relative positions follow typing.
        const copy = new Y.Doc();
        try {
          Y.applyUpdate(copy, Y.encodeStateAsUpdate(s.ydoc));
          const body = copy.getText("markdown");
          let update!: Uint8Array;
          copy.once("update", u => { update = u; });
          copy.transact(() => {
            if (length) body.delete(from, length);
            if (insert) body.insert(from, insert);
          });
          if (update.length > DOC_MAX_BYTES) throw new DocError(413, "Edit a shorter passage");
          const pos = (offset:number) => Y.createRelativePositionFromTypeIndex(body, offset);
          const state = {
            cursor: { anchor: pos(from), head: pos(from + insert.length) },
            user: { name: name + " via agent", who: p.practitioner, color: "#8151bd", colorLight: "#8151bd33" },
          };
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, 1);
          // One transient cursor per device, refreshed by each real edit.
          const id = createHash("sha256").update(p.agent.device).digest().readUInt32BE();
          encoding.writeVarUint(enc, id);
          encoding.writeVarUint(enc, ++cursorClock);
          encoding.writeVarString(enc, JSON.stringify(state));
          const send = broadcast(p, {doc, session: "agent-" + id, lineage: s.lineage, source: "Stoke agent"}, name, now());
          apply(s, update);
          contribute(doc, p.practitioner);
          send("update", { update });
          send("awareness", { update: encoding.toUint8Array(enc) });
        } finally { copy.destroy(); }
      },
    };
  }
  let cursorClock = Date.now();
  function contribute(doc: string, who: string) {
    const c = contributors.get(doc) ?? new Set<string>();
    c.add(who);
    contributors.set(doc, c);
  }

  /**
   * One message from a client: the response message, or a DocError. `raw` is the request body
   * text (already size-checked by the caller, checked again here).
   */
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
      const e = s!.editors.get(m.session) ?? { who, expires: 0, seen: 0 };
      e.who = who; e.expires = t + EDITOR_TTL_MS; e.seen = t;
      s!.editors.set(m.session, e);
      s!.active = t;
      return e;
    };
    const contributed = () => contribute(m.doc, who);

    if (m.code === "join") {
      if (!s) {
        if (sessions.size >= MAX_DOCS) throw new DocError(503, "Too many docs are being edited on this server right now; try again shortly", "transient");
        s = { doc: m.doc, lineage: m.lineage, ydoc: new Y.Doc(), approx: 0, base: m.base, editors: new Map(), active: t };
        apply(s, m.update!);
        sessions.set(m.doc, s);
        editor();
        out.push({ name: "fresh", valueBoolean: true });
      } else if (s.lineage === m.lineage) {
        // The same history (a reconnect): take what the joiner has that the session lacks, and
        // pass it on; answer with what the joiner lacks.
        const before = Y.encodeStateVector(s.ydoc);
        // A reconnect carries the whole local copy. Charge only the missing
        // changes, otherwise repeated joins exhaust the shared state budget.
        let news: Uint8Array;
        try { news = Y.diffUpdate(m.update!, before); }
        catch { throw new DocError(422, "update is not a Yjs update"); }
        if (news.length > 2) { // 2 bytes: an empty update
          apply(s, news);
          fanOut("update", { update: news });
          contributed();
        }
        editor();
        out.push({ name: "fresh", valueBoolean: false });
      } else {
        // Another history (seeded separately, or from before a restart): the joiner starts over
        // from the session's state and merges its own text.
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
        // Others' cursors, from editors heard from lately (a tab renews its awareness every 15 s).
        ...[...s.editors].filter(([k, e]) => k !== m.session && e.awareness && t - e.seen < REPLAY_AWARENESS_MS).map(([, e]) => ({
          name: "awareness", part: [{ name: "update", valueBase64Binary: toBase64(e.awareness!) }, { name: "age", valueInteger: t - e.seen }],
        })),
      );
    } else {
      if (!s) throw new DocError(409, `No one is editing ${m.doc} on this server now (it may have restarted): join first`, "conflict");
      if (s.lineage !== m.lineage) throw new DocError(409, `${m.doc} is being edited from another copy (lineage ${s.lineage}): join again`, "conflict");
      const e = editor();
      if (m.code === "update") {
        apply(s, m.update!);
        contributed();
        fanOut("update", { update: m.update, base: m.base });
      } else if (m.code === "awareness") {
        const a = stampAwareness(m.update!, p.method === "token" && p.agent ? `${whoName} via agent (${p.agent.label})` : whoName, who);
        if (a.left) s.editors.delete(m.session); else e.awareness = a.bytes;
        fanOut("awareness", { update: a.bytes });
      } else {
        s.base = m.base; s.hash = m.hash;
        fanOut("checkpoint", { base: m.base, hash: m.hash });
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
  const contributorsOf = (doc: string) => [...(contributors.get(doc) ?? [])];
  /**
   * The draft was deleted (discarded): its contributors start over, and a session no
   * one is in any more goes (the next editor seeds from the page, not from the old session).
   */
  const forget = (doc: string) => {
    contributors.delete(doc);
    sweep();
    const s = sessions.get(doc);
    if (s && !s.editors.size) { s.ydoc.destroy(); sessions.delete(doc); }
  };

  const timer = setInterval(sweep, 5_000);
  (timer as any).unref?.();
  return {
    process, liveDraft, contributorsOf, forget, sweep,
    /** The page was published from the doc: contributors count again from here. */
    published: (doc: string) => { contributors.delete(doc); },
    session: (doc: string) => { const s = sessions.get(doc); return s && { lineage: s.lineage, base: s.base, editors: s.editors.size, text: s.ydoc.getText("markdown").toString() }; },
    count: () => sessions.size, stop: () => clearInterval(timer),
  };
}
export type Docs = ReturnType<typeof docService>;
