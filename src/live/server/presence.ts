// Presence on the proxy (docs/realtime-design.md, "Presence"; docs/security-model.md,
// "Presence"): POST /fhir/$process-message with a presence message Bundle (src/live/presence.ts).
//
//  - Never stored: nothing goes to HAPI. The message is checked, stamped, fanned out on the bus
//    (topic presence, attrs {subject, space}; SSE event `presence`) and kept in an in-memory
//    replay buffer for late joiners.
//  - Who: the principal from the normal identity layer (picked account, GitHub or token). The proxy
//    stamps `who` (and `via` for agent tokens), MessageHeader.sender, `space` and Bundle.timestamp;
//    whatever the client sent there is replaced. Anonymous visitors may watch presence, not send it.
//  - The subject must exist (and be a type presence can be about). A token's scope must cover it:
//    issue:<id> only that Task, space:<id> the space's Group and what is in the space, form:<url>
//    that form and its responses, account anything.
//  - Limits: MAX_BYTES per message, a token bucket per principal (BURST, then one per REFILL_MS),
//    at most MAX_PER_WHO buffered sessions-on-subjects per person and MAX_ENTRIES in all.
//  - Replay buffer: indexed by subject, space, and who so heartbeat writes and filtered replays
//    never copy the full buffer. `left` removes an entry; entries expire `ttl` seconds after
//    arrival. Replayed messages carry the ttl that remains.
import { randomUUID } from "node:crypto";
import { parseScope } from "../../agent/model";
import { attrsAccept, type Filters } from "../topics";
import { CS_PRESENCE, PRESENCE_DISPLAY, PRESENCE_PARAMS, PRESENCE_STATES, PRESENCE_TTL, SESSION_RE, SUBJECT_RE, TTL_MAX, TTL_MIN, type PresenceState } from "../presence";
import type { Actor, MessageEvent } from "./bus";
import type { factsBuilder } from "./facts";

export const MAX_BYTES = 16_000;
export const BURST = 30;
export const REFILL_MS = 2_000;
export const MAX_PER_WHO = 50;
export const MAX_ENTRIES = 20_000;
export const MAX_BUCKETS = 10_000;
const MAX_SECTION = 200, MAX_SOURCE = 100;

export interface PresencePrincipal { practitioner?: string; method?: string; tokenId?: string; scope?: string; agent?: { device: string; label: string } }
interface Entry { subject: string; space?: string; who: string; session: string; bundle: any; actor: Actor; arrived: number; expires: number }
export class PresenceError extends Error { constructor(public status: number, message: string, public code = "invalid") { super(message); } }

interface Deps {
  publish: (m: { topic: string; event: string; attrs: MessageEvent["attrs"]; data: any; actor?: Actor; replay?: boolean }) => unknown;
  facts: ReturnType<typeof factsBuilder>;
  now?: () => number;
}

export function presenceService(d: Deps) {
  const now = d.now ?? Date.now;
  /** subject -> (who|session) -> entry */
  const buffer = new Map<string, Map<string, Entry>>();
  /** Secondary indexes: who -> entries, space -> entries */
  const byWho = new Map<string, Set<Entry>>();
  const bySpace = new Map<string, Set<Entry>>();
  let size = 0;
  const buckets = new Map<string, { tokens: number; at: number }>();

  function take(key: string): boolean {
    const t = now();
    const b = buckets.get(key) ?? { tokens: BURST, at: t };
    b.tokens = Math.min(BURST, b.tokens + (t - b.at) / REFILL_MS);
    b.at = t;
    buckets.delete(key);
    buckets.set(key, b);
    if (buckets.size > MAX_BUCKETS) {
      const staleMs = BURST * REFILL_MS;
      for (const [k, v] of buckets) {
        if (k === key) continue;
        if (t - v.at >= staleMs || buckets.size > MAX_BUCKETS) buckets.delete(k);
        if (buckets.size <= MAX_BUCKETS) break;
      }
    }
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // ---------- the indexed buffer ----------
  function unindex(e: Entry) {
    const ws = byWho.get(e.who);
    if (ws) {
      ws.delete(e);
      if (!ws.size) byWho.delete(e.who);
    }
    if (e.space) {
      const ss = bySpace.get(e.space);
      if (ss) {
        ss.delete(e);
        if (!ss.size) bySpace.delete(e.space);
      }
    }
  }
  function drop(subject: string, key: string) {
    const m = buffer.get(subject);
    const old = m?.get(key);
    if (!old) return;
    m!.delete(key);
    size--;
    unindex(old);
    if (!m!.size) buffer.delete(subject);
  }
  function sweep() {
    const t = now();
    for (const [subject, m] of buffer) {
      for (const [k, e] of m) if (e.expires <= t) drop(subject, k);
    }
  }
  function put(e: Entry) {
    const key = `${e.who}|${e.session}`;
    let m = buffer.get(e.subject);
    if (!m) buffer.set(e.subject, (m = new Map()));
    const prev = m.get(key);
    if (prev) {
      unindex(prev);
    } else {
      size++;
    }
    m.set(key, e);
    let ws = byWho.get(e.who);
    if (!ws) byWho.set(e.who, (ws = new Set()));
    ws.add(e);
    if (e.space) {
      let ss = bySpace.get(e.space);
      if (!ss) bySpace.set(e.space, (ss = new Set()));
      ss.add(e);
    }
    // Per-person cap in O(entries_for_who) instead of O(MAX_ENTRIES).
    if (ws.size > MAX_PER_WHO) {
      const mine = [...ws].sort((a, b) => a.arrived - b.arrived);
      for (let i = 0; i < mine.length - MAX_PER_WHO; i++) {
        const x = mine[i];
        drop(x.subject, `${x.who}|${x.session}`);
      }
    }
    if (size > MAX_ENTRIES) {
      sweep();
      if (size > MAX_ENTRIES) {
        all()
          .sort((a, b) => a.arrived - b.arrived)
          .slice(0, size - MAX_ENTRIES)
          .forEach((x) => drop(x.subject, `${x.who}|${x.session}`));
      }
    }
  }
  const all = () => {
    const out: Entry[] = [];
    for (const m of buffer.values()) for (const e of m.values()) out.push(e);
    return out;
  };

  /** Candidate entries for a presence filter, using subject/space indexes when available. */
  function candidates(filters: Filters): Iterable<Entry> {
    if (filters.subject?.length) {
      const out: Entry[] = [];
      const seen = new Set<string>();
      for (const raw of filters.subject) {
        const sub = raw.replace(/^Group\//, "");
        for (const key of raw === sub ? [raw] : [raw, sub]) {
          if (seen.has(key)) continue;
          seen.add(key);
          const m = buffer.get(key);
          if (m) for (const e of m.values()) out.push(e);
        }
      }
      return out;
    }
    if (filters.space?.length) {
      const out: Entry[] = [];
      const seen = new Set<string>();
      for (const raw of filters.space) {
        const sp = raw.replace(/^Group\//, "");
        if (seen.has(sp)) continue;
        seen.add(sp);
        const ss = bySpace.get(sp);
        if (ss) for (const e of ss) out.push(e);
      }
      return out;
    }
    return all();
  }

  /** The buffered messages a Subscription with these filters should see now (ttl = what remains). */
  function replay(filters: Filters): { attrs: MessageEvent["attrs"]; actor: Actor; data: any }[] {
    const t = now();
    const out: { attrs: MessageEvent["attrs"]; actor: Actor; data: any }[] = [];
    const expired: Entry[] = [];
    for (const e of candidates(filters)) {
      if (e.expires <= t) { expired.push(e); continue; }
      if (!attrsAccept(filters, { subject: e.subject, space: e.space })) continue;
      out.push({
        attrs: { subject: e.subject, space: e.space },
        actor: e.actor,
        data: withTtl(e.bundle, Math.max(1, Math.ceil((e.expires - t) / 1000))),
      });
    }
    for (const e of expired) drop(e.subject, `${e.who}|${e.session}`);
    return out;
  }
  const withTtl = (b: any, ttl: number) => {
    const c = structuredClone(b);
    const p = c.entry[1].resource.parameter.find((x: any) => x.name === "ttl");
    if (p) p.valueInteger = ttl;
    return c;
  };

  // ---------- checking a message ----------
  /** Shape only (no lookups): what the message says, or a PresenceError. */
  function parse(b: any) {
    const bad = (m: string): never => { throw new PresenceError(422, m); };
    if (b?.resourceType !== "Bundle" || b.type !== "message") bad("$process-message takes a FHIR message: a Bundle with type = message");
    if (!Array.isArray(b.entry) || b.entry.length !== 2) bad("A presence message has exactly two entries: a MessageHeader and its Parameters");
    const h = b.entry[0]?.resource;
    if (h?.resourceType !== "MessageHeader") bad("The first entry must be a MessageHeader");
    const code = h.eventCoding?.code;
    if (h.eventCoding?.system !== CS_PRESENCE) bad(`MessageHeader.eventCoding must come from ${CS_PRESENCE} (the only messages this server accepts are presence messages)`);
    if (!PRESENCE_STATES.includes(code)) bad(`eventCoding.code must be one of ${PRESENCE_STATES.join(", ")}`);
    const focus = h.focus?.[0]?.reference;
    const pe = b.entry[1];
    if (pe?.resource?.resourceType !== "Parameters") bad("The second entry must be the Parameters payload");
    if (!/^urn:uuid:[0-9a-fA-F-]{8,64}$/.test(pe.fullUrl ?? "")) bad("The Parameters entry needs a urn:uuid fullUrl (it exists only in the message)");
    if (focus !== pe.fullUrl) bad("MessageHeader.focus must point at the Parameters entry (its urn:uuid fullUrl)");
    const params: any[] = pe.resource.parameter;
    if (!Array.isArray(params) || params.length > 12) bad("Parameters.parameter: at most 12");
    const seen = new Set<string>();
    for (const x of params) {
      if (!PRESENCE_PARAMS.includes(x?.name)) bad(`Unknown parameter ${JSON.stringify(x?.name)}; presence takes ${PRESENCE_PARAMS.join(", ")}`);
      if (seen.has(x.name)) bad(`Parameter ${x.name} appears twice`);
      seen.add(x.name);
    }
    const get = (n: string) => params.find((x) => x.name === n);
    const subject = get("subject")?.valueReference?.reference;
    if (typeof subject !== "string" || !SUBJECT_RE.test(subject)) bad("subject must be a valueReference to the resource viewed, e.g. Task/<id> (Task, Group, Questionnaire, QuestionnaireResponse, Composition or Basic)");
    const session = get("session")?.valueString;
    if (typeof session !== "string" || !SESSION_RE.test(session)) bad("session must be a valueString of 8-64 letters, digits, - or _ (random per tab or agent instance)");
    const state = (get("state")?.valueCode ?? code) as PresenceState;
    if (state !== code) bad(`state (${state}) must match the eventCoding code (${code})`);
    const ttlRaw = get("ttl")?.valueInteger;
    const ttl = ttlRaw == null ? PRESENCE_TTL : ttlRaw;
    if (!Number.isInteger(ttl) || ttl < TTL_MIN || ttl > TTL_MAX) bad(`ttl must be an integer from ${TTL_MIN} to ${TTL_MAX} seconds`);
    const section = get("section")?.valueString;
    if (get("section") && (typeof section !== "string" || !section || section.length > MAX_SECTION)) bad(`section must be a valueString of at most ${MAX_SECTION} characters`);
    const source = String(h.source?.name ?? "").slice(0, MAX_SOURCE).replace(/[\u0000-\u001f]/g, "");
    return { subject: subject as string, session: session as string, state, ttl: ttl as number, section, source };
  }

  /** Does the token's scope cover this subject? Returns why not. */
  async function scopeRefusal(p: PresencePrincipal, subject: string, space: string | undefined, r: any): Promise<string | undefined> {
    if (p.method !== "token") return;
    const s = p.scope ? parseScope(p.scope) : undefined;
    if (!s) return `The agent token's scope is not readable`;
    if (s.kind === "account") return;
    const type = subject.split("/")[0];
    if (s.kind === "draft" && subject === "Composition/" + s.id) return;
    if (s.kind === "issues" && s.ids.some((id) => subject === "Task/" + id)) return;
    if (s.kind === "issue" && subject === `Task/${s.id}`) return;
    if (s.kind === "space") {
      if (subject === `Group/${s.id}`) return;
      const key = await d.facts.groupKey(s.id);
      if (key && space === key) return;
    }
    if (s.kind === "form") {
      if (type === "Questionnaire" && r?.url === s.url) return;
      if (type === "QuestionnaireResponse" && String(r?.questionnaire ?? "").split("|")[0] === s.url) return;
    }
    return `The agent token's scope ${p.scope} does not cover ${subject}; presence may only be sent about what the token may work on`;
  }

  /** Where the subject lives (its space key). */
  async function spaceOf(subject: string, r: any): Promise<string | undefined> {
    const [type, id] = subject.split("/");
    const x = await d.facts.build(type, id, undefined, "update", r, undefined);
    if (x.space) return x.space;
    const g = r?.subject?.reference;
    if (typeof g === "string" && g.startsWith("Group/")) return d.facts.groupKey(g.slice(6));
  }

  /**
   * One message from a client. Returns the response message (200) or throws PresenceError.
   * `raw` is the request body text (already size-checked by the caller, checked again here).
   */
  async function process(raw: string, p: PresencePrincipal): Promise<any> {
    if (!p.practitioner) throw new PresenceError(401, "Presence is sent by an account or an agent token; without one you can see presence but not send it (choose an account, or send Authorization: Bearer <agent token>)", "login");
    if (raw.length > MAX_BYTES) throw new PresenceError(413, `A presence message is at most ${MAX_BYTES} bytes`, "too-costly");
    let body: any;
    try { body = JSON.parse(raw); } catch { throw new PresenceError(400, "The request body is not valid JSON", "structure"); }
    const m = parse(body);
    const r = await d.facts.cached(m.subject);
    if (!r || r.resourceType !== m.subject.split("/")[0]) throw new PresenceError(422, `${m.subject} does not exist`, "not-found");
    const space = await spaceOf(m.subject, r);
    const why = await scopeRefusal(p, m.subject, space, r);
    if (why) throw new PresenceError(403, why, "forbidden");
    if (!take(`${p.practitioner}|${p.tokenId ?? ""}`)) throw new PresenceError(429, `Too many presence messages: at most ${BURST} at once, then one every ${REFILL_MS / 1000} s per account or token (a heartbeat every 20 s is plenty)`, "throttled");

    // The stamped message: the server says who, when and where.
    const who = p.practitioner;
    const person = await d.facts.cached(`Practitioner/${who}`);
    const whoName: string = person?.name?.[0]?.text || [person?.name?.[0]?.given?.join(" "), person?.name?.[0]?.family].filter(Boolean).join(" ") || who;
    const via = p.method === "token" && p.agent ? { reference: `Device/${p.agent.device}`, display: p.agent.label } : undefined;
    const t = now();
    const id = randomUUID(), hid = randomUUID(), pid = randomUUID();
    const params = [
      { name: "who", valueReference: { reference: `Practitioner/${who}`, display: whoName } },
      ...(via ? [{ name: "via", valueReference: via }] : []),
      { name: "subject", valueReference: { reference: m.subject } },
      ...(space ? [{ name: "space", valueString: space }] : []),
      { name: "session", valueString: m.session },
      { name: "state", valueCode: m.state },
      { name: "ttl", valueInteger: m.ttl },
      ...(m.section ? [{ name: "section", valueString: m.section }] : []),
    ];
    const header = {
      resourceType: "MessageHeader", id: hid,
      eventCoding: { system: CS_PRESENCE, code: m.state, display: PRESENCE_DISPLAY[m.state] },
      source: { name: m.source || "client", endpoint: `urn:stoke:session:${m.session}` },
      sender: { reference: `Practitioner/${who}`, display: whoName },
      focus: [{ reference: `urn:uuid:${pid}` }],
    };
    const bundle = {
      resourceType: "Bundle", id, type: "message", timestamp: new Date(t).toISOString(),
      entry: [{ fullUrl: `urn:uuid:${hid}`, resource: header }, { fullUrl: `urn:uuid:${pid}`, resource: { resourceType: "Parameters", id: pid, parameter: params } }],
    };
    const actor: Actor = { practitioner: who, method: (p.method ?? "picked") as Actor["method"], ...(p.agent && p.method === "token" ? { via: { device: p.agent.device, label: p.agent.label } } : {}) };
    if (m.state === "left") drop(m.subject, `${who}|${m.session}`);
    else put({ subject: m.subject, space, who, session: m.session, bundle, actor, arrived: t, expires: t + m.ttl * 1000 });
    d.publish({ topic: "presence", event: "presence", attrs: { subject: m.subject, space }, data: bundle, actor, replay: false });

    // The response message ($process-message, synchronous): ok, with the stamped payload.
    return {
      resourceType: "Bundle", id: randomUUID(), type: "message", timestamp: new Date(t).toISOString(),
      entry: [
        { fullUrl: `urn:uuid:${randomUUID()}`, resource: {
          resourceType: "MessageHeader", eventCoding: header.eventCoding,
          source: { name: "Stoke", endpoint: "urn:stoke:proxy" },
          response: { identifier: id, code: "ok" },
          focus: [{ reference: `urn:uuid:${pid}` }],
        } },
        bundle.entry[1],
      ],
    };
  }

  const timer = setInterval(sweep, 15_000);
  (timer as any).unref?.();

  return {
    process,
    replay,
    sweep,
    parse,
    size: () => (sweep(), size),
    bucketCount: () => buckets.size,
    entries: () => (sweep(), all()),
    stop: () => clearInterval(timer),
  };
}
export type Presence = ReturnType<typeof presenceService>;
