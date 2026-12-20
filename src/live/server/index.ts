// Live events on the proxy (docs/realtime-design.md, sections 1, 2 and 7): the event bus, topics,
// stored Subscriptions, the SSE channel, rest-hook delivery, the backstop reader and computed
// events. server.ts wires this in at four places:
//   - `committed(tx, res, principal)` right after a proxy transaction succeeded (the one emit site);
//   - `route(req, path, principal, ip, lease)` in the proxy, for Subscription writes, the operations
//     ($status, $events, $binding-token), SubscriptionTopic reads and $process-message (bodies
//     are read under the proxy's shared body budget, `lease`);
//   - the `/fhir/$stream` route (`stream`);
//   - RULES.Subscription, which refuses Subscriptions inside transaction Bundles.
//
// API for presence (E3) and co-editing (E4):
//   live.publishMessage({ topic: "presence", event: "presence", attrs: { subject: "Task/x", space: "SIA" }, data, actor })
//     sends `event: presence` to every SSE connection whose Subscriptions are on that topic and
//     whose filters accept the attrs (subject=…, space=…, doc=…). It is kept for Last-Event-ID
//     replay unless replay: false. Returns the numbered event.
//   live.presence (presence.ts) and live.docs (docs.ts): POST /fhir/$process-message is answered
//     in `route`, by the MessageHeader's event system (CodeSystem/doc: co-editing; else presence).
//     The presence buffer replays to presence Subscriptions when a stream attaches or their
//     filters change; a co-editor gets the doc's session state in the answer to its join.
//   live.bus.listen(fn) sees every event (changes, computed, messages) once it is numbered.
//   live.computed.register(def) adds a computed event (see computed.ts).
//   live.subs.matching(e) / live.subs.get(id) / live.subs.owns(sub, principal) for custom fan-out.
import { Bus, type Actor, type ChangeEvent, type MessageEvent } from "./bus";
import { factsBuilder } from "./facts";
import { subscriptions, outcome, type LivePrincipal, type SubscriptionHeaderStore } from "./subscriptions";
import { streams } from "./stream";
import { backstop, SILENT_TYPES, type ExternalWrites, type Found } from "./backstop";
import { computedEvents } from "./computed";
import { presenceService, PresenceError } from "./presence";
import { docService, DocError, type DocPersist, type DocPrincipal, type DocSeed } from "./docs";
import { CS_DOC, DOC_MAX_BYTES } from "../doc";
import { TOPICS, topicBasic, topicCode } from "../topics";
import { type BodyLease, readLimited } from "../../binary/server";

export interface LiveDeps {
  observe?: import("./stream").Observe;
  upstream: string; publicUrl: string; production: boolean;
  /** Keys the anonymous client-address hashes (SESSION_SECRET). */
  pepper: string;
  /** Native PG mode: retires the 4-second HTTP `_history` polling backstop (R3). */
  native?: boolean;
  /** Optional in-process FHIR fetcher (R1: eliminates loopback HTTP on native PG). */
  fhirFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  /** Optional scoped FHIR fetcher for Subscription storage (`system:subscription` on native PG). */
  subscriptionFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  /** Optional owner-scoped webhook header store (R2: PG-backed instead of AES in public FHIR). */
  headerStore?: SubscriptionHeaderStore;
  read: (path: string) => Promise<any>;
  deny: (status: number, message: string, code?: string) => Error;
  tokenActive: (tokenId: string) => Promise<boolean>;
  practitionerActive?: (id: string) => Promise<boolean>;
  /** Co-editing: why this principal may not write the doc (a wiki page's draft), or undefined. */
  mayWriteDoc: (p: DocPrincipal, doc: string, structuredPages: boolean) => Promise<string | undefined>;
  /** Optional server-side Yjs seed/persist hooks for WebSocket co-editing (R4). */
  docSeed?: DocSeed;
  docPersist?: DocPersist;
  /** The backstop saw a version of this type that the proxy did not write (an admin script, the token routes). */
  externalWrite?: ExternalWrites;
}
/** What server.ts's Principal carries that live events need. */
export interface ProxyPrincipal { practitioner?: string; method?: string; tokenId?: string; scope?: string; agent?: { device: string; label: string } }

export function liveEvents(d: LiveDeps) {
  const bus = new Bus();
  const facts = factsBuilder(d.read);
  const subFetch = d.subscriptionFetch ?? d.fhirFetch;
  const subs = subscriptions({
    upstream: d.upstream, publicUrl: d.publicUrl, production: d.production, pepper: d.pepper,
    facts, deny: d.deny, tokenActive: d.tokenActive, practitionerActive: d.practitionerActive, mayWriteDoc: d.mayWriteDoc, bus,
    ...(subFetch ? { fhirFetch: subFetch } : {}),
    ...(d.headerStore ? { headerStore: d.headerStore } : {}),
  });
  const base = `${d.publicUrl}/fhir`;
  const computed = computedEvents(bus);
  // Presence: $process-message in, `event: presence` out, with a replay buffer for late joiners.
  const presence = presenceService({ publish: (m) => bus.publish<MessageEvent>({ kind: "message", ...m }), facts });
  // Co-editing: native WebSocket Yjs + legacy $process-message fallback; sessions in memory (docs.ts).
  const docs = docService({
    publish: (m) => bus.publish<MessageEvent>({ kind: "message", ...m }),
    facts,
    mayWrite: d.mayWriteDoc,
    tokenActive: d.tokenActive,
    practitionerActive: d.practitionerActive,
    ...(d.docSeed ? { seed: d.docSeed } : {}),
    ...(d.docPersist ? { persist: d.docPersist } : {}),
  });
  bus.listen((e) => { if (e.kind === "change" && e.facts.type === "Composition" && e.facts.action === "delete") docs.forget(`Composition/${e.facts.id}`); });
  const sse = streams(
    bus,
    subs,
    base,
    (s) => (s.topic === "presence" ? presence.replay(s.filters).map((r) => ({ event: "presence", topic: "presence", ...r })) : []),
    d.observe,
    { tokenActive: d.tokenActive, practitionerActive: d.practitionerActive },
  );

  const upstreamRead = async (path: string) => {
    const r = d.fhirFetch
      ? await d.fhirFetch(path, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } })
      : await fetch(`${d.upstream}/${path}`, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
    return r.ok ? r.json() : undefined;
  };

  /** Publish one committed change (from the proxy or the backstop). */
  async function emitChange(f: Found, actor: Actor, source: ChangeEvent["source"]) {
    if (SILENT_TYPES.has(f.type)) return;
    facts.invalidate(f.type, f.id);
    const v = Number(f.version);
    // The version before: for an update, the previous version; for a delete, the last stored one.
    const prev = f.method === "POST" || !(v > 1) ? undefined : await upstreamRead(`${f.type}/${f.id}/_history/${v - 1}`);
    const x = await facts.build(f.type, f.id, f.version, f.method === "DELETE" ? "delete" : f.method === "POST" || !prev ? "create" : "update", f.resource, prev);
    if (f.type === "Basic" && x.kind === "other") return; // agent-token records and other non-workspace Basics
    bus.publish<ChangeEvent>({ kind: "change", facts: x, resource: f.resource, actor, source });
  }
  const back = backstop(d.native ? "" : d.upstream, (f, actor) => emitChange(f, actor, "backstop"), d.externalWrite);
  if (d.native) back.retire();

  /**
   * The post-commit hook: `tx` is the transaction the proxy sent and `res` HAPI's response (same
   * order). Every created, updated or deleted resource becomes an event; Provenance does not.
   */
  function committed(tx: any, res: any, p: ProxyPrincipal) {
    const actor: Actor = { practitioner: p.practitioner, method: (p.method ?? (p.practitioner ? "picked" : "anonymous")) as Actor["method"], ...(p.agent ? { via: { device: p.agent.device, label: p.agent.label } } : {}) };
    const found: Found[] = [];
    (tx?.entry || []).forEach((e: any, k: number) => {
      const loc = res?.entry?.[k]?.response?.location as string | undefined;
      const m = /(?:^|\/)([A-Z][A-Za-z]+)\/([^/]+)\/_history\/([^/?]+)/.exec(loc ?? "");
      if (m) back.mark(m[1], m[2], m[3]); // the backstop skips what the proxy wrote (Provenance too)
      if (!m || SILENT_TYPES.has(m[1])) return;
      const method = e.request?.method as Found["method"];
      const resource = method === "DELETE" ? undefined : (res.entry[k].resource ?? (e.resource ? { ...e.resource, id: m[2], meta: { ...(e.resource.meta || {}), versionId: m[3], lastUpdated: res.entry[k].response?.lastModified } } : undefined));
      found.push({ type: m[1], id: m[2], version: m[3], method, resource });
    });
    (async () => { for (const f of found) await emitChange(f, actor, "proxy"); })().catch((e) => console.error("live: emit failed:", e?.message));
  }

  /** Publish a non-FHIR-change event (presence, doc-update) to the matching streams. */
  function publishMessage(m: { topic: string; event: string; attrs: MessageEvent["attrs"]; data: any; actor?: Actor; replay?: boolean }) {
    return bus.publish<MessageEvent>({ kind: "message", ...m });
  }

  const json = (body: any, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/fhir+json", "access-control-allow-origin": "*", "access-control-expose-headers": "etag, location", ...headers } });
  const refuse = (status: number, code: string, text: string) => json(outcome(code, text), status);
  const lp = (p: ProxyPrincipal, ip?: string): LivePrincipal => ({ practitioner: p.practitioner, method: p.method, tokenId: p.tokenId, scope: p.scope, ip });
  const mineOr403 = (id: string, p: LivePrincipal) => {
    const s = subs.get(id);
    if (!s) return { error: refuse(404, "not-found", `Subscription/${id} does not exist (or is not managed by this server)`) };
    if (!subs.owns(s, p)) return { error: refuse(403, "forbidden", `Only the owner of Subscription/${id} may ask this`) };
    return { s };
  };

  /**
   * Requests this module answers inside /fhir (undefined: not ours). `path` is relative to /fhir,
   * with the query string. Subscription searches and reads go to HAPI as usual.
   */
  async function route(req: Request, path: string, p: ProxyPrincipal, ip?: string, lease?: BodyLease): Promise<Response | undefined> {
    const [pathname, query = ""] = path.split("?");
    // A body is read within `max` bytes and the proxy's shared in-flight budget (`lease`, held
    // until the answer is sent); a refusal is the Response to send.
    const readBody = async (max: number, what: string): Promise<string | Response> => {
      const r = await readLimited(req, max, lease);
      if ("text" in r) return r.text;
      if (r.refused === "busy") return json(outcome("transient", "The server is busy receiving other large requests; retry in a few seconds"), 503, { "retry-after": "2" });
      return refuse(413, "too-costly", `${what} is at most ${max} bytes`);
    };
    const q = new URLSearchParams(query);
    const who = lp(p, ip);
    // SubscriptionTopic/<code>: the topic as its R4 Basic (canonicals resolve on this server).
    const tm = /^SubscriptionTopic(?:\/([a-z-]+))?$/.exec(pathname);
    if (tm && req.method === "GET") {
      if (tm[1]) {
        const t = TOPICS.find((x) => x.code === tm[1]);
        return t ? json(topicBasic(t, { version: "1.0.0", date: "2026-12-11" })) : refuse(404, "not-found", `No topic ${tm[1]}`);
      }
      return json({ resourceType: "Bundle", type: "searchset", total: TOPICS.length, entry: TOPICS.map((t) => ({ fullUrl: `${base}/Basic/topic-${t.code}`, resource: topicBasic(t, { version: "1.0.0", date: "2026-12-11" }) })) });
    }
    // $process-message: presence and co-editing messages; never forwarded to HAPI.
    if (pathname === "$process-message") {
      if (req.method !== "POST") return refuse(405, "not-supported", "$process-message is POST (a FHIR message Bundle)");
      const raw = await readBody(DOC_MAX_BYTES, "A message");
      if (raw instanceof Response) return raw;
      let system: string | undefined;
      try { system = JSON.parse(raw)?.entry?.[0]?.resource?.eventCoding?.system; } catch {}
      try {
        return json(system === CS_DOC ? await docs.process(raw, p) : await presence.process(raw, p));
      } catch (e: any) {
        if (e instanceof PresenceError || e instanceof DocError) return refuse(e.status, e.code, e.message);
        console.error("live: $process-message failed:", e?.message);
        return refuse(500, "exception", "The message could not be checked, so it was not sent");
      }
    }
    if (!/^Subscription(\/|$|\?)/.test(path)) return;
    try {
      // Operations.
      let m = /^Subscription\/([A-Za-z0-9.-]{1,64})\/\$(status|events|binding-token)$/.exec(pathname);
      if (m && (req.method === "GET" || req.method === "POST")) {
        const { s, error } = mineOr403(m[1], who);
        if (error) return error;
        if (m[2] === "status") return json({ resourceType: "Bundle", type: "searchset", total: 1, entry: [{ resource: subs.statusOf(s!), search: { mode: "match" } }] });
        if (m[2] === "binding-token") {
          const t = subs.bindingToken([s!.id], who);
          return json({ resourceType: "Parameters", parameter: [{ name: "token", valueString: t.token }, { name: "expiration", valueDateTime: t.expires }, { name: "subscription", valueString: s!.id }, { name: "websocket-url", valueUrl: `${base}/$stream?subscription=${s!.id}&binding-token=${t.token}` }] }, 200, { "cache-control": "no-store" });
        }
        const num = (name: string) => { const v = q.get(name); return v != null && /^\d+$/.test(v) ? Number(v) : undefined; };
        const content = q.get("content") as any;
        return json(subs.events(s!, num("eventsSinceNumber"), num("eventsUntilNumber"), ["empty", "id-only", "full-resource"].includes(content) ? content : undefined));
      }
      if (pathname === "Subscription/$status" && req.method === "GET") {
        const ids = q.getAll("id").flatMap((x) => x.split(","));
        const statuses = q.getAll("status").flatMap((x) => x.split(","));
        const mine = subs.all().filter((s) => subs.owns(s, who) && (!ids.length || ids.includes(s.id)) && (!statuses.length || statuses.includes(s.status)));
        return json({ resourceType: "Bundle", type: "searchset", total: mine.length, entry: mine.map((s) => ({ resource: subs.statusOf(s), search: { mode: "match" } })) });
      }
      if (req.method === "GET" || req.method === "HEAD") return read(pathname, q, who);
      if (req.method === "PATCH") return refuse(403, "forbidden", "Subscriptions are changed with PUT Subscription/<id> (the whole resource), not PATCH");
      // Writes: one Subscription at a time.
      m = /^Subscription(?:\/([A-Za-z0-9.-]{1,64}))?$/.exec(path);
      if (!m) return refuse(403, "forbidden", `Conditional and bulk requests (${req.method} ${path}) are not allowed; address one Subscription by id`);
      if (req.method === "POST" ? m[1] : !m[1]) return refuse(403, "forbidden", req.method === "POST" ? "POST to Subscription to create one" : `${req.method} needs an id: Subscription/<id>`);
      if (!["POST", "PUT", "DELETE"].includes(req.method)) return refuse(405, "not-supported", `${req.method} is not supported`);
      const text = req.method === "DELETE" ? "" : await readBody(50_000, "A Subscription");
      if (text instanceof Response) return text;
      let body: any;
      try { body = text ? JSON.parse(text) : undefined; } catch { return refuse(400, "structure", "The request body is not valid JSON"); }
      const r = await subs.write(req.method, m[1], body, who, req.headers.get("if-match") ?? undefined);
      return json(r.body, r.status, { ...(r.etag ? { etag: r.etag } : {}), ...(r.location ? { location: r.location } : {}) });
    } catch (e: any) {
      if (typeof e?.status === "number" && e.message) return refuse(e.status, e.code ?? "forbidden", e.message);
      console.error("live: Subscription request failed:", e?.message);
      return refuse(500, "exception", "The Subscription request could not be checked, so nothing was done");
    }
  }

  /**
   * Reads of Subscriptions: enforces ownership (`subs.owns(s, who)`) on both single reads and
   * searches so neither active browser-tab Subscriptions nor stored webhook Subscriptions leak
   * across principals or to unauthenticated callers.
   */
  async function read(pathname: string, q: URLSearchParams, who: LivePrincipal): Promise<Response | undefined> {
    const m = /^Subscription\/([A-Za-z0-9.-]{1,64})(?:\/_history(?:\/([^/]+))?)?$/.exec(pathname);
    if (m) {
      const { s, error } = mineOr403(m[1], who);
      if (error) return error;
      const raw = s!.raw;
      if (s!.memory) {
        const etag = { etag: `W/"${raw.meta?.versionId}"` };
        if (pathname.endsWith("/_history")) return json({ resourceType: "Bundle", type: "history", total: 1, entry: [{ fullUrl: `${base}/Subscription/${s!.id}`, resource: raw, request: { method: raw.meta?.versionId === "1" ? "POST" : "PUT", url: `Subscription/${s!.id}` }, response: { status: "200" } }] });
        if (m[2] && m[2] !== raw.meta?.versionId) return refuse(404, "not-found", `Subscription/${s!.id} has no version ${m[2]} (it is held in memory, which keeps only the current version)`);
        return json(raw, 200, etag);
      }
      // Owned stored Subscription: serve from subscription-scoped store/upstream.
      const subPath = `${pathname}${q.size ? `?${q}` : ""}`;
      const r = subFetch
        ? await subFetch(subPath, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } })
        : await fetch(`${d.upstream}/${subPath}`, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
      return new Response(await r.text(), { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/fhir+json", "cache-control": "private, no-store" } });
    }
    if (pathname !== "Subscription") return refuse(403, "forbidden", "Address a single Subscription or search GET /fhir/Subscription");
    const ids = q.getAll("_id").flatMap((x) => x.split(",")).filter(Boolean);
    const statuses = q.getAll("status").flatMap((x) => x.split(",")).filter(Boolean);
    const mine = subs.all().filter(
      (s) =>
        subs.owns(s, who) &&
        (!ids.length || ids.includes(s.id)) &&
        (!statuses.length || statuses.includes(s.status)),
    );
    const count = Math.max(0, Math.min(200, Number(q.get("_count") ?? 200) || 200));
    const bundle: any = {
      resourceType: "Bundle",
      type: "searchset",
      total: mine.length,
    };
    if (q.get("_summary") !== "count") {
      bundle.entry = mine.slice(0, count).map((s) => ({
        fullUrl: `${base}/Subscription/${s.id}`,
        resource: s.raw,
        search: { mode: "match" },
      }));
    }
    return json(bundle, 200, { "cache-control": "private, no-store" });
  }

  /** GET /fhir/$stream */
  function stream(req: Request, p: ProxyPrincipal, ip?: string) {
    return sse.handle(req, lp(p, ip), refuse);
  }

  async function start() {
    const n = await subs.load().catch((e) => { console.error("live: could not load Subscriptions:", e.message); return 0; });
    subs.start();
    back.start();
    console.log(`live: ${n} stored Subscription(s); topics ${TOPICS.map((t) => t.code).join(", ")}`);
  }

  /** Cheap counts for ops (/ops/stats). */
  const stats = () => {
    const all = subs.all();
    return { streams: sse.count(), subscriptions: { inMemory: all.filter((s) => s.memory).length, stored: all.filter((s) => !s.memory).length }, busLatest: bus.latest, busBuffer: bus.buffered };
  };

  return { bus, subs, computed, stats, presence, docs, committed, publishMessage, route, stream, start, backstop: back, streams: sse, topicCode };
}
export type Live = ReturnType<typeof liveEvents>;
