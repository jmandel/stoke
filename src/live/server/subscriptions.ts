// Subscription lifecycle (docs/realtime-design.md, "2. Subscriptions"; docs/security-model.md,
// "Subscriptions"). Every Subscription is created, changed and deleted only
// through the proxy, one at a time (POST Subscription, PUT/DELETE Subscription/<id>). The rules:
//
//  - Shape: the R4 backport profile. criteria = a topic canonical (src/live/topics.ts), filters in
//    criteria's backport-filter-criteria extensions ("Task?space=SIA"; only the topic's canFilterBy
//    names; `*` = any value), channel rest-hook (HTTPS endpoint) or our `sse` channel (channel.type
//    rest-hook + backport-channel-type sse, endpoint = the proxy's $stream), content empty | id-only
//    (default) | full-resource, heartbeatPeriod 5-3600 s.
//  - Owner: the proxy stamps subscription-owner = the acting Practitioner, or "Anonymous". A body
//    naming another owner is refused (403). Only the owner may change or delete it, stream it, or
//    ask its $status/$events (an anonymous one: only from the same client address).
//  - Token scope: a token's Subscriptions stay inside its scope (space:, issue:, form: limit topics
//    and filters to that object; account: anything). They record the token and stop when it does.
//  - Caps: at most MAX_PER_OWNER live Subscriptions per account, MAX_ANON per client address.
//  - Anonymous visitors: sse only, topics that need no write access, end at most END_TAB from now.
//  - rest-hook: HTTPS only (plain http only to loopback outside production; private addresses are
//    refused in production). A handshake notification is POSTed on create (and on re-activation);
//    if the endpoint does not answer 2xx the Subscription is not stored (422). Deliveries retry
//    with backoff; after MAX_FAILURES failures in a row the Subscription is suspended (status error).
//  - Browser tabs: sse with end ~15 min ahead; the proxy renews end while the tab's stream is
//    connected, and the sweeper deletes Subscriptions whose end has passed.
//  - Where they live: sse Subscriptions made without an agent token (browser tabs, anonymous or
//    signed in) are held in this process's memory only: same id, resource, rules, caps, reads
//    (GET Subscription/<id>, searches by _id and status) and deletes, but no HAPI write on open,
//    navigate or close. They are gone after a restart; a tab's stream then gets 404 and the tab
//    makes new ones. rest-hook Subscriptions, and every Subscription an agent token makes, are
//    stored in HAPI and survive restarts. Tab Subscriptions an older version stored in HAPI are
//    deleted from it at startup.
//  - Subscriptions are listener state, not workspace data: they get no Provenance, and their own
//    changes are not events.
import { randomBytes, createHmac, createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { parseScope } from "../../agent/model";
import { BP, BROWSER_TAB_TAG, CS_CHANNEL_TYPE, EXT_SUB, TOPICS, attrsAccept, filtersAccept, formatFilters, parseFilters, topicCode, topicDef, topicUrl, triggers, type Filters } from "../topics";
import { notificationBundle, statusParameters, type NotifiedEvent } from "../notification";
import type { Bus, BusEvent } from "./bus";
import type { factsBuilder } from "./facts";
import { privateHostRefusal } from "./publicAddress";

// Three per browser tab (space, object, presence): twelve tabs per account, plus agents.
export const MAX_PER_OWNER = 40;
// Without an account there is nothing to count against but the client address, and a whole venue can
// share one (NAT). Tab Subscriptions are in memory (~2 kB each) and a refused tab polls instead, which
// costs more, so the per-address cap is only a fairness bound: no one address can take more than half
// of MAX_ANON_TOTAL, which bounds memory (docs/realtime-design.md, Delivery limits). ANON_SUBSCRIPTIONS_PER_ADDRESS overrides.
export const MAX_ANON = Number(process.env.ANON_SUBSCRIPTIONS_PER_ADDRESS || 1500);
export const MAX_ANON_TOTAL = 3000;
export const END_TAB = 15 * 60_000;
// Allow a full heartbeat watchdog (75 s) and the longest retry (15 s).
export const TAB_RECONNECT_MS = 90_000;
const isTab = (raw: any) => Array.isArray(raw.meta?.tag) &&
  raw.meta.tag.some((t: any) => t?.system === BROWSER_TAB_TAG.system && t.code === BROWSER_TAB_TAG.code);
export const MAX_FILTERS = 6;
export const MAX_VALUES = 20;
export const MAX_FAILURES = 6;
const RETRY_MS = [1_000, 5_000, 30_000, 120_000, 600_000];
const RENEW_BEFORE = 10 * 60_000;
const SWEEP_EVERY = 60_000;
const RECENT_PER_SUB = 500;

export type Channel = "sse" | "rest-hook";
export type Content = "empty" | "id-only" | "full-resource";
export interface LivePrincipal { practitioner?: string; method?: string; tokenId?: string; scope?: string; ip?: string }

export interface Sub {
  id: string; version?: string; raw: any;
  topic: string; filters: Filters;
  channel: Channel; endpoint?: string; headers: string[]; content: Content;
  heartbeat?: number; timeout: number; maxCount: number;
  end?: number; status: string;
  owner?: string; client?: string; token?: string;
  /** Held in this process only (a browser tab's sse Subscription), never stored in HAPI. */
  memory?: boolean;
  // runtime (this process)
  count: number; recent: number[];
  streams: number; tabIdleSince?: number;
  failures: number; queue: BusEvent[]; sending: boolean; retryAt?: number;
}

type Deny = (status: number, message: string, code?: string) => Error;
interface Deps {
  upstream: string; publicUrl: string; production: boolean; pepper: string;
  facts: ReturnType<typeof factsBuilder>;
  deny: Deny;
  /** Is the agent token (Basic id) still active? */
  tokenActive: (tokenId: string) => Promise<boolean>;
  bus: Bus;
  /** Delays between rest-hook retries (tests shorten them). */
  retryMs?: number[];
}

const ext = (r: any, url: string) => (r?.extension || []).find((e: any) => e.url === url);

export function subscriptions(d: Deps) {
  const base = `${d.publicUrl}/fhir`;
  const streamUrl = `${base}/$stream`;
  const subs = new Map<string, Sub>();
  // channel.header values are secrets an endpoint checks, and Subscriptions are readable by
  // anyone, so they are stored encrypted ("Name: enc1:<iv>.<tag>.<data>", AES-256-GCM).
  const headerKey = createHash("sha256").update(`subscription-header:${d.pepper}`).digest();
  const sealHeader = (h: string) => {
    const i = h.indexOf(":"), name = h.slice(0, i).trim(), value = h.slice(i + 1).trim();
    if (value.startsWith("enc1:")) return `${name}: ${value}`;
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", headerKey, iv);
    const data = Buffer.concat([c.update(value, "utf8"), c.final()]);
    return `${name}: enc1:${iv.toString("base64url")}.${c.getAuthTag().toString("base64url")}.${data.toString("base64url")}`;
  };
  const openHeader = (h: string) => {
    const m = /^([^:]+):\s*enc1:([^.]+)\.([^.]+)\.(.*)$/.exec(h);
    if (!m) return h;
    try {
      const dc = createDecipheriv("aes-256-gcm", headerKey, Buffer.from(m[2], "base64url"));
      dc.setAuthTag(Buffer.from(m[3], "base64url"));
      return `${m[1]}: ${Buffer.concat([dc.update(Buffer.from(m[4], "base64url")), dc.final()]).toString("utf8")}`;
    } catch { return `${m[1]}: `; }
  };
  const clientHash = (ip?: string) => createHmac("sha256", d.pepper).update(`client:${ip ?? "?"}`).digest("base64url").slice(0, 22);

  async function hapi(method: string, path: string, body?: any) {
    const r = await fetch(`${d.upstream}/${path}`, { method, headers: { "content-type": "application/fhir+json", accept: "application/fhir+json", "cache-control": "no-cache" }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json: any; try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
    return { ok: r.ok, status: r.status, json, etag: r.headers.get("etag") };
  }

  // ---------- reading a stored Subscription ----------
  function parse(raw: any): Sub | undefined {
    const topic = topicCode(raw?.criteria);
    if (!topic || !ext(raw, EXT_SUB.owner)) return;
    const fs = parseFilters((raw._criteria?.extension || []).filter((e: any) => e.url === BP.filterCriteria).map((e: any) => e.valueString));
    if (typeof fs === "string") return;
    const ctype = raw.channel?._type?.extension?.find((e: any) => e.url === BP.channelType)?.valueCoding;
    const owner = ext(raw, EXT_SUB.owner)?.valueReference?.reference?.replace("Practitioner/", "");
    return {
      id: raw.id, version: raw.meta?.versionId, raw, topic, filters: stripWild(fs),
      channel: ctype?.system === CS_CHANNEL_TYPE && ctype.code === "sse" ? "sse" : "rest-hook",
      endpoint: raw.channel?.endpoint, headers: (raw.channel?.header || []).map(openHeader),
      content: raw.channel?._payload?.extension?.find((e: any) => e.url === BP.payloadContent)?.valueCode ?? "id-only",
      heartbeat: ext(raw.channel, BP.heartbeatPeriod)?.valueUnsignedInt, timeout: ext(raw.channel, BP.timeout)?.valueUnsignedInt ?? 10,
      maxCount: ext(raw.channel, BP.maxCount)?.valuePositiveInt ?? 20,
      end: raw.end ? Date.parse(raw.end) : undefined, status: raw.status,
      owner, client: ext(raw, EXT_SUB.client)?.valueString, token: ext(raw, EXT_SUB.token)?.valueReference?.reference?.replace("Basic/", ""),
      count: 0, recent: [], streams: 0, failures: 0, queue: [], sending: false,
    };
  }
  const stripWild = (fs: Filters): Filters => Object.fromEntries(Object.entries(fs).filter(([, v]) => !v.includes("*")));
  /** Store a freshly parsed Subscription, carrying over what this process knows about the previous version. */
  const keep = (s: Sub, prev?: Sub) => {
    if (prev) {
      s.count = prev.count; s.recent = prev.recent; s.streams = prev.streams;
      // A status change (e.g. re-activated after a suspension) starts delivery afresh.
      if (prev.status === s.status) { s.failures = prev.failures; s.retryAt = prev.retryAt; s.queue = prev.queue; }
    }
    // A tab may vanish between its POST and its first stream. A successful
    // PUT also gives a waiting client a fresh window to attach.
    if (s.memory && !s.streams && isTab(s.raw)) s.tabIdleSince = Date.now();
    subs.set(s.id, s);
    return s;
  };

  /** Kept in memory: an sse Subscription not made with an agent token (a browser tab). */
  const inMemory = (channel: Channel, p: LivePrincipal) => channel === "sse" && p.method !== "token";

  /**
   * Load every Subscription this proxy manages (owner extension) at boot. Tab Subscriptions that
   * an older version stored in HAPI are deleted there (their tabs make new ones on reconnect).
   */
  async function load() {
    let url: string | undefined = `Subscription?_count=500`;
    let n = 0;
    const stale: string[] = [];
    while (url) {
      const r = await hapi("GET", url);
      if (!r.ok) throw new Error(`could not list Subscriptions: ${r.status}`);
      for (const e of r.json.entry || []) {
        const s = parse(e.resource);
        if (!s) continue;
        if (s.channel === "sse" && !s.token) { stale.push(s.id); continue; }
        keep(s); n++;
      }
      url = r.json.link?.find((l: any) => l.relation === "next")?.url?.replace(/^.*?\/fhir\/?/, "");
    }
    for (const id of stale) await hapi("DELETE", `Subscription/${id}`).catch(() => undefined);
    if (stale.length) console.log(`live: deleted ${stale.length} browser-tab Subscription(s) stored by an older version (tabs now keep them in memory)`);
    return n;
  }

  /** A memory Subscription's resource as a read returns it: the stored shape, with id and meta. */
  function memoryResource(out: any, id: string, version: number) {
    return { ...out, id, meta: { ...(out.meta || {}), versionId: String(version), lastUpdated: new Date().toISOString() } };
  }

  // ---------- the rules ----------
  const owns = (s: Sub, p: LivePrincipal) => (s.owner ? s.owner === p.practitioner : !p.practitioner && s.client === clientHash(p.ip));
  const abandoned = (s: Sub, now: number) =>
    s.memory && !s.streams && s.tabIdleSince != null && now - s.tabIdleSince >= TAB_RECONNECT_MS;
  const live = (s: Sub) => s.status === "active" || s.status === "requested" || s.status === "error";

  function checkEndpoint(u: string | undefined): string | undefined {
    if (process.env.STOKE_DEMO === "1") return "Outbound webhooks are disabled in the local demo. Use the event stream instead.";
    let url: URL;
    try { url = new URL(u ?? ""); } catch { return "a rest-hook Subscription needs channel.endpoint, an https:// URL"; }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const loopback = host === "localhost" || host === "::1" || /^127\./.test(host);
    if (url.protocol === "http:" && !(loopback && !d.production)) return `channel.endpoint must be https:// (got ${url.protocol}//)`;
    if (url.protocol !== "https:" && url.protocol !== "http:") return "channel.endpoint must be https://";
    if (d.production && (loopback || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/.test(host) || /^(fc|fd|fe80)/i.test(host) || host.endsWith(".local") || host.endsWith(".internal")))
      return "channel.endpoint must be a public address";
    if (url.username || url.password) return "channel.endpoint must not carry credentials; use channel.header";
  }

  /** Where a reference lives (its space key), for scope checks. */
  async function spaceOfRef(ref: string): Promise<string | undefined> {
    const [t, id] = ref.replace(/#.*$/, "").split("/");
    if (!t || !id) return;
    const r = await d.facts.cached(`${t}/${id}`);
    if (!r) return;
    return (await d.facts.build(t, id, undefined, "update", r, undefined)).space;
  }

  /** A token's scope limits topics and filters to its object. Returns why not, or undefined. */
  async function scopeRefusal(scope: string | undefined, topic: string, fs: Filters): Promise<string | undefined> {
    const s = scope ? parseScope(scope) : undefined;
    if (!s || s.kind === "account") return;
    const only = (name: string, ok: (v: string) => boolean | Promise<boolean>) => async () => {
      const vs = fs[name];
      if (!vs?.length) return false;
      for (const v of vs) if (!(await ok(v))) return false;
      return true;
    };
    let allowed = false;
    if (s.kind === "space") {
      const key = await d.facts.groupKey(s.id);
      const inSpace = async (ref: string) => (await spaceOfRef(ref)) === key;
      const isMe = (v: string) => v === key || v === s.id || v === `Group/${s.id}`;
      const checks: Record<string, () => Promise<boolean>> = {
        "space-activity": only("space", isMe), "issue-changed": only("space", isMe), "form-response-submitted": only("space", isMe),
        "form-request-completed": only("space", isMe), "decision-decided": only("space", isMe),
        "object-activity": only("focus", inSpace),
        "comment-posted": async () => (await only("space", isMe)()) || (await only("focus", inSpace)()),
        presence: async () => (await only("space", isMe)()) || (await only("subject", inSpace)()),
        "doc-update": only("doc", inSpace),
      };
      allowed = Boolean(key) && (await checks[topic]?.()) === true;
    } else if (s.kind === "draft") {
      allowed = topic === "object-activity" && await only("focus", v=>v==="Composition/"+s.id)();
    } else if (s.kind === "issue" || s.kind === "issues") {
      const ids = s.kind === "issues" ? s.ids : [s.id];
      const isTask = (v: string) => ids.some(id => v === `Task/${id}`);
      const checks: Record<string, () => Promise<boolean>> = {
        "object-activity": only("focus", isTask), "comment-posted": only("focus", isTask),
        presence: only("subject", isTask), "doc-update": only("doc", (v) => ids.some(id => v.startsWith(`Task/${id}#`))),
      };
      allowed = (await checks[topic]?.()) === true;
    } else if (s.kind === "form") {
      const isForm = (v: string) => v.split("|")[0] === s.url;
      const isQ = async (ref: string) => { const [t, id] = ref.split("/"); return t === "Questionnaire" && (await d.facts.cached(`Questionnaire/${id}`))?.url === s.url; };
      if (topic === "form-response-submitted") allowed = await only("form", isForm)();
      else if (topic === "object-activity") allowed = await only("focus", isQ)();
    }
    if (allowed) return;
    if (s.kind === "all-issues") return "This issue grant does not authorize subscriptions";
    const what = s.kind === "space" ? `the space Group/${s.id} (filter space=<its key>, or focus=<a resource in it>)`
      : s.kind === "draft" ? `Composition/${s.id} (object-activity with focus=Composition/${s.id})`
      : s.kind === "issues" ? "the selected issues (focus=Task/<id>)"
      : s.kind === "issue" ? `Task/${s.id} (object-activity or comment-posted with focus=Task/${s.id})`
      : `the form ${s.url} (form-response-submitted with form=${s.url}, or object-activity on the form)`;
    return `The agent token's scope ${scope} allows Subscriptions only about ${what}; ${topic} with ${formatFilters(fs).join(" & ") || "no filters"} is outside it`;
  }

  /**
   * Check and stamp a Subscription write (throws Denied). Returns the resource to store, already
   * activated (status active, or the requested status off), or nothing for a delete.
   */
  async function prepare(method: "POST" | "PUT", body: any, cur: Sub | undefined, p: LivePrincipal): Promise<any> {
    const deny = d.deny;
    if (body?.resourceType !== "Subscription") throw deny(400, `${method} Subscription needs a Subscription resource in the body`, "invalid");
    if (cur && !owns(cur, p)) throw deny(403, `Only the owner of Subscription/${cur.id} (${cur.owner ? `Practitioner/${cur.owner}` : "an anonymous visitor"}) can change it`);
    // Owner: stamped by the proxy; a body naming someone else is a forgery.
    const claimed = ext(body, EXT_SUB.owner)?.valueReference;
    const me = p.practitioner ? `Practitioner/${p.practitioner}` : undefined;
    if (claimed && (claimed.reference ?? undefined) !== me && !(!me && !claimed.reference)) throw deny(403, `subscription-owner is stamped by the server; it would be ${me ?? "Anonymous"}, not ${claimed.reference ?? claimed.display}`);
    if (ext(body, EXT_SUB.token) || ext(body, EXT_SUB.client)) {
      const same = cur && JSON.stringify(ext(body, EXT_SUB.token) ?? null) === JSON.stringify(ext(cur.raw, EXT_SUB.token) ?? null) && JSON.stringify(ext(body, EXT_SUB.client) ?? null) === JSON.stringify(ext(cur.raw, EXT_SUB.client) ?? null);
      if (!same) throw deny(403, "subscription-token and subscription-client are stamped by the server");
    }
    const topic = topicCode(body.criteria);
    if (!topic) throw deny(422, `criteria must be one of this server's topics: ${TOPICS.map((t) => topicUrl(t.code)).join(", ")}`, "invalid");
    const def = topicDef(topic)!;
    const filterStrings = (body._criteria?.extension || []).filter((e: any) => e.url === BP.filterCriteria).map((e: any) => String(e.valueString ?? ""));
    const fs = parseFilters(filterStrings);
    if (typeof fs === "string") throw deny(422, fs, "invalid");
    const names = def.filters.map((x) => x.name);
    for (const [k, v] of Object.entries(fs)) {
      if (!names.includes(k)) throw deny(422, `${topic} can be filtered by ${names.join(", ")}, not ${k}`, "invalid");
      if (v.length > MAX_VALUES) throw deny(422, `At most ${MAX_VALUES} values per filter`, "invalid");
    }
    if (Object.keys(fs).length > MAX_FILTERS) throw deny(422, `At most ${MAX_FILTERS} filters`, "invalid");
    const real = stripWild(fs);
    if (topic === "object-activity" && !real.focus) throw deny(422, "object-activity needs a focus filter, e.g. focus=Task/<id>", "invalid");
    if (topic === "doc-update" && !real.doc) throw deny(422, "doc-update needs a doc filter, e.g. doc=Task/<id>#description", "invalid");

    // Channel.
    const ctype = body.channel?._type?.extension?.find((e: any) => e.url === BP.channelType)?.valueCoding;
    const channel: Channel = ctype ? (ctype.system === CS_CHANNEL_TYPE && ctype.code === "sse" ? "sse" : (() => { throw deny(422, `The only custom channel is ${CS_CHANNEL_TYPE}|sse`, "invalid"); })()) : body.channel?.type === "rest-hook" ? "rest-hook" : (() => { throw deny(422, `channel.type must be rest-hook (or the custom sse channel: channel._type backport-channel-type ${CS_CHANNEL_TYPE}|sse)`, "invalid"); })();
    if (channel === "rest-hook") {
      const bad = checkEndpoint(body.channel?.endpoint) ?? (d.production ? await privateHostRefusal(new URL(body.channel.endpoint).hostname) : undefined);
      if (bad) throw deny(422, bad.startsWith("channel.endpoint") ? bad : `channel.endpoint must be a public address: ${bad}`, "invalid");
      const hs = body.channel?.header || [];
      if (hs.length > 5 || hs.some((h: any) => typeof h !== "string" || h.length > 1000 || !/^[A-Za-z0-9-]+:\s?.+$/.test(h) || /[\r\n]/.test(h))) throw deny(422, "channel.header: at most 5 \"Name: value\" strings", "invalid");
      // A sealed value (as stored, and as anyone can read it) is kept only on the Subscription it
      // was sealed for, going to the same endpoint: copied anywhere else, the server would unseal it
      // and send the secret to whoever chose that endpoint.
      const sealed = hs.filter((h: string) => /^[^:]+:\s*enc1:/.test(h));
      const keeps = cur && cur.endpoint === body.channel?.endpoint ? (cur.raw?.channel?.header || []) as string[] : [];
      if (sealed.some((h: string) => !keeps.includes(h))) throw deny(422, "channel.header: an encrypted value (enc1:…) can only be kept on its own Subscription with the same endpoint; send the header's value in plain text", "invalid");
    }
    const content: Content = body.channel?._payload?.extension?.find((e: any) => e.url === BP.payloadContent)?.valueCode ?? "id-only";
    if (!["empty", "id-only", "full-resource"].includes(content)) throw deny(422, "backport-payload-content must be empty, id-only or full-resource", "invalid");
    const hb = ext(body.channel, BP.heartbeatPeriod)?.valueUnsignedInt;
    if (hb != null && !(Number.isInteger(hb) && hb >= 5 && hb <= 3600)) throw deny(422, "heartbeatPeriod must be 5 to 3600 seconds", "invalid");
    const timeout = ext(body.channel, BP.timeout)?.valueUnsignedInt;
    if (timeout != null && !(Number.isInteger(timeout) && timeout >= 1 && timeout <= 30)) throw deny(422, "timeout must be 1 to 30 seconds", "invalid");

    // Who.
    const now = Date.now();
    let end = body.end ? Date.parse(body.end) : undefined;
    if (body.end && !Number.isFinite(end)) throw deny(422, "end must be an instant", "invalid");
    if (end != null && end > now + 366 * 864e5) throw deny(422, "end must be within a year", "invalid");
    if (!p.practitioner) {
      if (channel !== "sse") throw deny(401, "Without an account a Subscription must use the sse channel (choose an account or use an agent token for rest-hook)", "login");
      if (def.writeOnly) throw deny(401, `${topic} needs an account that may write the doc`, "login");
      end = Math.min(end ?? now + END_TAB, now + END_TAB);
    }
    if (p.method === "token") {
      const why = await scopeRefusal(p.scope, topic, real);
      if (why) throw deny(403, why);
    }
    if (!cur) {
      // Reclaim abandoned tabs before applying the caps, even between sweeps.
      const client = p.practitioner ? undefined : clientHash(p.ip);
      let mine = 0, anonymous = 0;
      for (const s of subs.values()) {
        if (abandoned(s, now)) { forget(s.id); continue; }
        if (!live(s)) continue;
        if (!s.owner) anonymous++;
        if (p.practitioner ? s.owner === p.practitioner : !s.owner && s.client === client) mine++;
      }
      const cap = p.practitioner ? MAX_PER_OWNER : MAX_ANON;
      if (mine >= cap) throw deny(429, `At most ${cap} live Subscriptions per ${p.practitioner ? "account" : "client address without an account"}; delete some first (GET /fhir/Subscription?status=active lists them)`, "throttled");
      if (!p.practitioner && anonymous >= MAX_ANON_TOTAL) throw deny(429, `At most ${MAX_ANON_TOTAL} live Subscriptions without an account on this server; choose an account to get live updates`, "throttled");
    }

    // The stored resource: the client's fields, normalized, with the server's stamps.
    const wanted = body.status === "off" ? "off" : "active";
    const filterExt = Object.keys(real).length
      ? Object.entries(real).map(([k, v]) => ({ url: BP.filterCriteria, valueString: `${resourceFor(def, k)}?${k}=${v.join(",")}` }))
      // HAPI's validator wants at least one "Type?…" filter; `*` means any value.
      : [{ url: BP.filterCriteria, valueString: `${resourceFor(def, def.filters[0].name)}?${def.filters[0].name}=*` }];
    const out: any = {
      resourceType: "Subscription", ...(cur ? { id: cur.id } : {}),
      meta: {
        profile: [BP.subscriptionProfile],
        ...(inMemory(channel, p) && (!cur || cur.memory) && isTab(body) ? { tag: [BROWSER_TAB_TAG] } : {}),
      },
      extension: [
        { url: EXT_SUB.owner, valueReference: me ? { reference: me } : { display: "Anonymous" } },
        ...(p.method === "token" && p.tokenId ? [{ url: EXT_SUB.token, valueReference: { reference: `Basic/${p.tokenId}` } }] : cur?.token ? [ext(cur.raw, EXT_SUB.token)] : []),
        ...(!me ? [{ url: EXT_SUB.client, valueString: clientHash(p.ip) }] : []),
      ],
      status: wanted,
      ...(end != null ? { end: new Date(end).toISOString() } : {}),
      reason: String(body.reason ?? (channel === "sse" ? "Live updates" : "Notifications")).slice(0, 200),
      criteria: topicUrl(topic),
      _criteria: { extension: filterExt },
      channel: {
        extension: [
          { url: BP.heartbeatPeriod, valueUnsignedInt: hb ?? (channel === "sse" ? 30 : 3600) },
          ...(timeout != null ? [{ url: BP.timeout, valueUnsignedInt: timeout }] : []),
          ...(ext(body.channel, BP.maxCount) ? [{ url: BP.maxCount, valuePositiveInt: Math.min(100, Math.max(1, Number(ext(body.channel, BP.maxCount).valuePositiveInt) || 20)) }] : []),
        ],
        type: "rest-hook",
        ...(channel === "sse" ? { _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse", display: "Server-sent events (Stoke $stream)" } }] } } : {}),
        endpoint: channel === "sse" ? streamUrl : body.channel.endpoint,
        payload: "application/fhir+json",
        _payload: { extension: [{ url: BP.payloadContent, valueCode: content }] },
        ...(channel === "rest-hook" && body.channel?.header?.length ? { header: body.channel.header.map(sealHeader) } : {}),
      },
    };
    // rest-hook: a handshake before it is stored as active (on create, or when re-activated).
    if (channel === "rest-hook" && wanted === "active" && (!cur || cur.status !== "active" || cur.endpoint !== out.channel.endpoint)) {
      const probe = parse({ ...out, id: cur?.id ?? "pending" })!;
      const why = await post(probe, notificationBundle({ base, subscription: cur?.id ?? "pending", topic: out.criteria, status: "requested", type: "handshake" }));
      if (why) throw deny(422, `The rest-hook handshake to ${out.channel.endpoint} failed (${why}); nothing was stored`, "invalid");
    }
    return out;
  }
  const resourceFor = (def: (typeof TOPICS)[number], filter: string) =>
    def.filters.find((x) => x.name === filter)?.resource ?? def.triggers[0]?.resource ?? "Basic";

  /** One Subscription write through the proxy: POST Subscription, PUT or DELETE Subscription/<id>. */
  async function write(method: string, id: string | undefined, body: any, p: LivePrincipal, ifMatch?: string): Promise<{ status: number; body: any; etag?: string; location?: string }> {
    const cur = id ? subs.get(id) ?? (await fetchSub(id)) : undefined;
    if (id && !cur) {
      const r = await hapi("GET", `Subscription/${id}`);
      if (r.ok) throw d.deny(403, `Subscription/${id} is not managed by this server and can't be changed here`);
      if (method === "DELETE") return { status: 404, body: outcome("not-found", `Subscription/${id} does not exist`) };
      throw d.deny(method === "PUT" ? 404 : 400, `Subscription/${id} does not exist; create Subscriptions with POST /fhir/Subscription`, "not-found");
    }
    if (ifMatch && cur) {
      const v = ifMatch.match(/^W\/"(.*)"$/)?.[1] ?? ifMatch;
      if (cur.version && v !== cur.version) throw d.deny(409, `Subscription/${cur.id} has changed: version ${cur.version} is current, not ${v}`, "conflict");
    }
    if (method === "DELETE") {
      if (!owns(cur!, p)) throw d.deny(403, `Only the owner of Subscription/${cur!.id} can delete it`);
      if (!cur!.memory) {
        const r = await hapi("DELETE", `Subscription/${cur!.id}`);
        if (!r.ok) return { status: r.status, body: r.json };
      }
      forget(cur!.id);
      return { status: 200, body: outcome("informational", `Subscription/${cur!.id} deleted`, "information") };
    }
    if (method === "PUT" && body?.id !== id) throw d.deny(400, `Resource id ${body?.id ?? "(missing)"} does not match Subscription/${id}`, "invalid");
    const out = await prepare(method as "POST" | "PUT", body, cur, p);
    const channel: Channel = out.channel?._type ? "sse" : "rest-hook";
    // A Subscription keeps the store it was made in; one changed from sse to rest-hook (or made by a
    // token) is stored in HAPI, under the same id.
    const memory = cur ? cur.memory && channel === "sse" : inMemory(channel, p);
    let json: any;
    if (memory) {
      json = memoryResource(out, cur?.id ?? crypto.randomUUID(), cur ? Number(cur.version ?? 0) + 1 : 1);
    } else {
      const r = cur ? await hapi("PUT", `Subscription/${cur.id}`, out) : await hapi("POST", "Subscription", out);
      if (!r.ok) return { status: r.status, body: r.json };
      json = r.json;
    }
    const s = parse(json);
    if (s) { s.memory = memory; keep(s, cur); }
    if (s && cur) for (const fn of updaters) fn(s.id);
    return { status: cur ? 200 : 201, body: json, etag: `W/"${json.meta?.versionId}"`, location: `${base}/Subscription/${json.id}/_history/${json.meta?.versionId}` };
  }
  async function fetchSub(id: string) {
    const r = await hapi("GET", `Subscription/${id}`);
    const s = r.ok ? parse(r.json) : undefined;
    return s ? keep(s) : undefined;
  }
  function forget(id: string) {
    const s = subs.get(id);
    subs.delete(id);
    if (s) for (const fn of closers) fn(id);
  }
  const closers = new Set<(id: string) => void>();
  /** Told when a client changes a Subscription (PUT), e.g. new filters: presence replays for it. */
  const updaters = new Set<(id: string) => void>();

  /** Server-side status change (renewal, suspension, sweep). */
  async function setStored(s: Sub, patch: Record<string, any>) {
    if (s.memory) {
      if (subs.get(s.id) !== s) return;
      const n = parse(memoryResource({ ...s.raw, ...patch }, s.id, Number(s.version ?? 0) + 1));
      if (n) { n.memory = true; keep(n, s); }
      return;
    }
    const cur = await hapi("GET", `Subscription/${s.id}`);
    if (!cur.ok) { if (cur.status === 404 || cur.status === 410) forget(s.id); return; }
    const r = await hapi("PUT", `Subscription/${s.id}`, { ...cur.json, ...patch });
    if (r.ok) { const n = parse(r.json); if (n) keep(n, s); }
  }

  // ---------- matching ----------
  /** The Subscriptions an event goes to. */
  function matching(e: BusEvent): Sub[] {
    const out: Sub[] = [];
    for (const s of subs.values()) {
      if (s.status !== "active" && s.status !== "error") continue;
      if (s.end && s.end < Date.now()) continue;
      if (accepts(s, e)) out.push(s);
    }
    return out;
  }
  function accepts(s: Sub, e: BusEvent): boolean {
    if (e.kind === "change") return triggers(s.topic, e.facts) && filtersAccept(s.filters, e.facts);
    if (e.kind === "computed" || e.kind === "message") return e.topic === s.topic && attrsAccept(s.filters, e.attrs);
    return false;
  }

  /** One event as the notification's event entry. */
  function notified(e: BusEvent, content: Content): NotifiedEvent {
    if (e.kind === "change") {
      const ref = `${e.facts.type}/${e.facts.id}${e.facts.version ? `/_history/${e.facts.version}` : ""}`;
      return { n: e.seq, at: e.at, focus: ref, method: e.facts.action === "delete" ? "DELETE" : e.facts.action === "create" ? "POST" : "PUT", resource: content === "full-resource" ? e.resource : undefined, additional: e.facts.about.slice(0, 5) };
    }
    if (e.kind === "computed") return { n: e.seq, at: e.at, focus: e.focus };
    return { n: e.seq, at: e.at };
  }
  function bundleFor(s: Sub, events: BusEvent[], type: "event-notification" | "heartbeat" | "query-event" = "event-notification", error?: string[]) {
    return notificationBundle({
      base, subscription: s.id, topic: topicUrl(s.topic), status: s.status, type, eventsSinceStart: s.count,
      events: events.map((e) => notified(e, s.content)), content: s.content, error,
    });
  }

  // On every bus event: count it per Subscription, and queue it for rest-hooks. SSE connections
  // listen on the bus themselves (stream.ts) and use `matching`.
  d.bus.listen((e) => {
    for (const s of matching(e)) {
      s.count++;
      s.recent.push(e.seq);
      if (s.recent.length > RECENT_PER_SUB) s.recent.splice(0, s.recent.length - RECENT_PER_SUB);
      if (s.channel === "rest-hook" && s.status === "active" && e.kind !== "message") { s.queue.push(e); pump(s); }
    }
  });

  // ---------- rest-hook delivery ----------
  /** POST a bundle; undefined when the endpoint answered 2xx, else why not. */
  async function post(s: Sub, bundle: any): Promise<string | undefined> {
    const headers: Record<string, string> = { "content-type": "application/fhir+json", "user-agent": "Stoke-subscriptions" };
    for (const h of s.headers) { const i = h.indexOf(":"); headers[h.slice(0, i).trim()] = h.slice(i + 1).trim(); }
    try {
      // Again at each delivery: the name may resolve somewhere else by now.
      const inside = d.production ? await privateHostRefusal(new URL(s.endpoint!).hostname) : undefined;
      if (inside) return inside;
      const r = await fetch(s.endpoint!, { method: "POST", headers, body: JSON.stringify(bundle), redirect: "manual", signal: AbortSignal.timeout(s.timeout * 1000) });
      await r.arrayBuffer().catch(() => {});
      return r.status >= 200 && r.status < 300 ? undefined : `HTTP ${r.status}`;
    } catch (e: any) { return e?.name === "TimeoutError" ? `no answer in ${s.timeout} s` : String(e?.message ?? e); }
  }
  async function pump(s: Sub) {
    if (s.sending || !s.queue.length) return;
    if (s.retryAt && s.retryAt > Date.now()) { setTimeout(() => pump(s), s.retryAt - Date.now()); return; }
    s.sending = true;
    try {
      if (s.token && !(await d.tokenActive(s.token))) {
        s.queue = [];
        await setStored(s, { status: "off", error: undefined, reason: `${s.raw.reason ?? ""} (stopped: its agent token is no longer active)`.trim() });
        return;
      }
      const batch = s.queue.slice(0, s.maxCount);
      const why = await post(s, bundleFor(s, batch));
      if (!why) {
        s.queue.splice(0, batch.length);
        s.failures = 0; s.retryAt = undefined;
      } else {
        s.failures++;
        console.error(`live: rest-hook Subscription/${s.id} delivery failed (${s.failures}): ${why}`);
        if (s.failures >= MAX_FAILURES) {
          s.queue = [];
          await setStored(s, { status: "error" });
          return;
        }
        const delays = d.retryMs ?? RETRY_MS;
        s.retryAt = Date.now() + delays[Math.min(s.failures - 1, delays.length - 1)];
      }
    } finally {
      s.sending = false;
      if (s.queue.length && s.status === "active") setTimeout(() => pump(s), Math.max(0, (s.retryAt ?? 0) - Date.now()));
    }
  }

  // ---------- renewal and the sweeper ----------
  /** A stream attached to these Subscriptions: renew their end while connected. */
  function attached(s: Sub, on: boolean) {
    s.streams += on ? 1 : -1;
    if (s.memory && isTab(s.raw)) s.tabIdleSince = s.streams ? undefined : Date.now();
    if (on) renew(s);
  }
  function renew(s: Sub) {
    if (s.channel !== "sse" || !s.end || s.end - Date.now() > RENEW_BEFORE) return;
    setStored(s, { end: new Date(Date.now() + END_TAB).toISOString() }).catch(() => {});
  }
  async function sweep() {
    const now = Date.now();
    for (const [k, binding] of bindings) if (binding.until <= now) bindings.delete(k);
    for (const s of [...subs.values()]) {
      // A previous HAPI delete may have yielded while this entry changed.
      if (subs.get(s.id) !== s) continue;
      if (abandoned(s, now)) { forget(s.id); continue; }
      if (s.streams > 0) { renew(s); continue; }
      if (s.end && s.end < now) {
        if (s.memory) { forget(s.id); continue; }
        const r = await hapi("DELETE", `Subscription/${s.id}`).catch(() => undefined);
        if (r?.ok || r?.status === 404 || r?.status === 410) forget(s.id);
      }
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  function start() { timer ??= setInterval(() => sweep().catch((e) => console.error("live: sweep failed:", e?.message)), SWEEP_EVERY); }
  function stop() { if (timer) clearInterval(timer); timer = undefined; }

  // ---------- $status and $events ----------
  function statusOf(s: Sub) {
    return statusParameters({ base, subscription: s.id, topic: topicUrl(s.topic), status: s.status, type: "query-status", eventsSinceStart: s.count, error: s.failures ? [`${s.failures} delivery failure(s) in a row`] : undefined });
  }
  function events(s: Sub, since?: number, until?: number, content?: Content) {
    const from = since ?? (s.recent[0] ?? d.bus.latest + 1);
    const { events: evs, complete } = d.bus.range(from, until);
    const mine = evs.filter((e) => accepts(s, e) && e.kind !== "message");
    const view = { ...s, content: content ?? s.content };
    return bundleFor(view as Sub, mine, "query-event", complete ? undefined : [`events before ${d.bus.oldestComplete + 1} are no longer available (the server keeps about 10 minutes); refetch instead`]);
  }

  // ---------- binding tokens (for EventSource, which can't send headers) ----------
  const bindings = new Map<string, { subs: string[]; p: LivePrincipal; until: number }>();
  function bindingToken(ids: string[], p: LivePrincipal) {
    const t = `jfb_${randomBytes(24).toString("base64url")}`;
    // A freshly issued one-minute token must have time to bind.
    for (const id of ids) {
      const s = subs.get(id);
      if (s?.tabIdleSince != null) s.tabIdleSince = Date.now();
    }
    bindings.set(t, { subs: ids, p, until: Date.now() + 60_000 });
    for (const [k, v] of bindings) if (v.until < Date.now()) bindings.delete(k);
    return { token: t, expires: new Date(Date.now() + 60_000).toISOString() };
  }
  /** Single use: the token is gone once redeemed. */
  function redeem(t: string) {
    const b = bindings.get(t);
    bindings.delete(t);
    return b && b.until > Date.now() ? b : undefined;
  }

  return {
    load, write, prepare, parse, owns, matching, accepts, bundleFor, attached, sweep, start, stop, statusOf, events, bindingToken, redeem,
    get: (id: string) => subs.get(id), fetch: fetchSub, all: () => [...subs.values()], onClose: (fn: (id: string) => void) => { closers.add(fn); return () => { closers.delete(fn); }; },
    onUpdate: (fn: (id: string) => void) => { updaters.add(fn); return () => { updaters.delete(fn); }; }, clientHash,
  };
}
export type Subscriptions = ReturnType<typeof subscriptions>;

export const outcome = (code: string, text: string, severity = "error") => ({ resourceType: "OperationOutcome", issue: [{ severity, code, diagnostics: text }] });
