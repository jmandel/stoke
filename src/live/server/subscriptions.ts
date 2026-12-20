// Subscription lifecycle (docs/realtime-design.md, "2. Subscriptions"; docs/security-model.md,
// "Subscriptions"). Every Subscription is created, changed and deleted only through the proxy,
// one at a time (POST Subscription, PUT/DELETE Subscription/<id>).
//
//  - SSRF hardening: private, loopback, link-local, metadata, CGNAT, and special IPv6 addresses
//    are blocked unconditionally (opt-out ONLY via explicit STOKE_ALLOW_LOOPBACK_WEBHOOKS=1 or
//    test `allowLoopback: true`, never NODE_ENV !== "production"). Outbound deliveries pin the
//    validated resolved IP on the socket (eliminating DNS rebinding TOCTOU) and reject sensitive
//    headers (Host, Content-Length, Transfer-Encoding, Metadata-Flavor, X-Forwarded-*, etc.).
//  - Secret headers: stored in owner-scoped storage (`SubscriptionHeaderStore`, PG-backed via
//    `pgSubscriptionHeaderStore`) rather than AES-encrypted inside public Subscription resources,
//    so rotating SESSION_SECRET never breaks deliveries and secret values never leak on reads.
//  - Indexed fanout: Subscriptions are indexed by (topic, filterName, filterValue) so `matching(e)`
//    runs in O(matching) rather than scanning every active Subscription.
import { randomBytes, createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { SQL } from "bun";
import { withLockTimeoutRetry } from "../../engine/generations/online";
import { parseScope } from "../../agent/model";
import { BP, BROWSER_TAB_TAG, CS_CHANNEL_TYPE, EXT_SUB, TOPICS, attrsAccept, filtersAccept, formatFilters, parseFilters, topicCode, topicDef, topicUrl, triggers, type Filters } from "../topics";
import { notificationBundle, statusParameters, type NotifiedEvent } from "../notification";
import type { Bus, BusEvent } from "./bus";
import type { factsBuilder } from "./facts";
import { resolvePublicAddress, isLoopbackAddress } from "./publicAddress";

// Three per browser tab (space, object, presence): twelve tabs per account, plus agents.
export const MAX_PER_OWNER = 40;
export const MAX_ANON = Number(process.env.ANON_SUBSCRIPTIONS_PER_ADDRESS || 1500);
export const MAX_ANON_TOTAL = 3000;
export const MAX_BINDINGS = 10_000;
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
const STORED_PLACEHOLDER = "[stored]";

const BLOCKED_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "proxy-authorization",
  "proxy-connection",
  "metadata-flavor",
  "x-google-metadata-request",
  "x-aws-ec2-metadata-token",
  "x-aws-ec2-metadata-token-ttl-seconds",
  "forwarded",
  "x-real-ip",
  "x-client-ip",
  "true-client-ip",
  "cf-connecting-ip",
  "cookie",
  "origin",
  "referer",
  "content-type",
  "user-agent",
]);

export function isBlockedWebhookHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return true;
  if (BLOCKED_HEADER_NAMES.has(lower)) return true;
  if (lower.startsWith("x-forwarded-") || lower.startsWith("x-stoke-") || lower.startsWith("sec-")) return true;
  return false;
}

export interface SubscriptionHeaderStore {
  get(subId: string, owner: string): Promise<string[]>;
  set(subId: string, owner: string, headers: string[]): Promise<void>;
  delete(subId: string, owner: string): Promise<void>;
}

/** Owner-scoped PostgreSQL storage for rest-hook webhook headers (zero SESSION_SECRET encryption). */
export function pgSubscriptionHeaderStore(db: SQL): SubscriptionHeaderStore {
  let ensured: Promise<void> | undefined;
  const ensure = () => (ensured ??= withLockTimeoutRetry(db, async (tx) => {
    await tx`
      create table if not exists public.subscription_headers (
        sub_id text not null,
        owner text not null,
        headers jsonb not null default '[]'::jsonb,
        updated_at timestamptz not null default now(),
        primary key (sub_id, owner)
      )
    `;
  }).then(() => {}, (e) => { ensured = undefined; throw e; }));
  return {
    async get(subId: string, owner: string) {
      await ensure();
      const [row] = await db`select headers from public.subscription_headers where sub_id=${subId} and owner=${owner}`;
      const list = typeof row?.headers === "string" ? JSON.parse(row.headers) : row?.headers;
      return Array.isArray(list) ? list.filter((x: unknown): x is string => typeof x === "string") : [];
    },
    async set(subId: string, owner: string, headers: string[]) {
      await ensure();
      if (!headers.length) {
        await db`delete from public.subscription_headers where sub_id=${subId} and owner=${owner}`;
        return;
      }
      await db`
        insert into public.subscription_headers (sub_id, owner, headers, updated_at)
        values (${subId}, ${owner}, ${JSON.stringify(headers)}::jsonb, now())
        on conflict (sub_id, owner) do update set headers = excluded.headers, updated_at = now()
      `;
    },
    async delete(subId: string, owner: string) {
      await ensure();
      await db`delete from public.subscription_headers where sub_id=${subId} and owner=${owner}`;
    },
  };
}

function memoryHeaderStore(): SubscriptionHeaderStore {
  const map = new Map<string, string[]>();
  const k = (subId: string, owner: string) => `${owner}|${subId}`;
  return {
    async get(subId, owner) { return [...(map.get(k(subId, owner)) ?? [])]; },
    async set(subId, owner, headers) {
      if (!headers.length) map.delete(k(subId, owner));
      else map.set(k(subId, owner), [...headers]);
    },
    async delete(subId, owner) { map.delete(k(subId, owner)); },
  };
}

/** Pinned-IP HTTP/HTTPS POST so the socket connects ONLY to the already-validated IP. */
function postPinned(
  url: URL,
  resolved: { address: string; family: 4 | 6 },
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const payload = Buffer.from(body, "utf8");
    const reqHeaders: Record<string, string | number> = {
      ...headers,
      "content-length": payload.byteLength,
    };
    const lookupFn: any = (_h: string, opts: any, cb: any) => {
      if (typeof opts === "function") {
        opts(null, resolved.address, resolved.family);
        return;
      }
      if (opts && opts.all) cb(null, [{ address: resolved.address, family: resolved.family }]);
      else cb(null, resolved.address, resolved.family);
    };
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn();
    };
    const req = reqFn(
      {
        protocol: url.protocol,
        hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: reqHeaders,
        lookup: lookupFn,
        ...(isHttps && !isIP(hostname) ? { servername: hostname } : {}),
        timeout: timeoutMs,
      } as any,
      (res) => {
        const status = res.statusCode ?? 0;
        res.destroy();
        finish(() => resolve(status));
      },
    );
    const timeoutErr = () => {
      const err = new Error("TimeoutError");
      err.name = "TimeoutError";
      return err;
    };
    // Total wall-clock deadline (defeats trickling 1-byte-per-500ms responses that reset idle timeout).
    const deadline = setTimeout(() => req.destroy(timeoutErr()), timeoutMs);
    (deadline as any).unref?.();
    req.on("timeout", () => req.destroy(timeoutErr()));
    req.on("error", (err) => finish(() => reject(err)));
    req.on("close", () => finish(() => reject(new Error("Connection closed"))));
    req.end(payload);
  });
}

export type Channel = "sse" | "rest-hook";
export type Content = "empty" | "id-only" | "full-resource";
export interface LivePrincipal { practitioner?: string; method?: string; tokenId?: string; scope?: string; ip?: string }

const MAX_REST_HOOK_QUEUE = 256;
const HANDSHAKE_WINDOW_MS = 60_000;
const MAX_HANDSHAKES_PER_OWNER = 20;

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
  failures: number; queue: BusEvent[]; inFlight?: Set<BusEvent>; sending: boolean; retryAt?: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  dead?: boolean;
}

type Deny = (status: number, message: string, code?: string) => Error;
interface Deps {
  upstream: string; publicUrl: string; production: boolean; pepper: string;
  facts: ReturnType<typeof factsBuilder>;
  deny: Deny;
  /** Is the agent token (Basic id) still active? Rejects on transient lookup errors. */
  tokenActive: (tokenId: string) => Promise<boolean>;
  /** Optional check that a practitioner owner is still active. Rejects on transient errors. */
  practitionerActive?: (id: string) => Promise<boolean>;
  /** Optional write-access check for writeOnly topics (e.g. doc-update). */
  mayWriteDoc?: (p: LivePrincipal, doc: string, structuredPages: boolean) => Promise<string | undefined>;
  bus: Bus;
  /** Delays between rest-hook retries (tests shorten them). */
  retryMs?: number[];
  /** Explicit opt-in for loopback webhooks (tests only; overrides STOKE_ALLOW_LOOPBACK_WEBHOOKS). */
  allowLoopback?: boolean;
  /** Optional custom DNS resolver (for tests). */
  resolveHost?: (host: string) => Promise<{ address: string; family?: number }[]>;
  /** Optional in-process FHIR fetcher (avoids loopback HTTP to UPSTREAM). */
  fhirFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  /** Owner-scoped storage for webhook headers (defaults to in-memory map). */
  headerStore?: SubscriptionHeaderStore;
}

const ext = (r: any, url: string) => (r?.extension || []).find((e: any) => e.url === url);

// Filter priority for indexing: prefer the most selective filter on each Subscription.
const INDEX_PRIORITY = ["doc", "focus", "subject", "space", "form", "assignee", "owner", "mentioned", "track", "event", "type", "status", "kind"];
const normVal = (filter: string, v: string) => {
  if (filter === "assignee" || filter === "owner" || filter === "mentioned") return v.replace(/^Practitioner\//, "");
  if (filter === "track" || filter === "event" || filter === "space" || filter === "subject") return v.replace(/^Group\//, "");
  return v;
};

interface TopicBucket {
  unfiltered: Set<Sub>;
  /** filterName -> normalized value -> Set<Sub> */
  byFilter: Map<string, Map<string, Set<Sub>>>;
}

/** Candidate change topics per FHIR resource type (avoids checking unrelated topics). */
const CHANGE_TOPICS_BY_TYPE: Record<string, string[]> = {};
for (const t of TOPICS) {
  if (t.source !== "write") continue;
  for (const tr of t.triggers) {
    (CHANGE_TOPICS_BY_TYPE[tr.resource] ??= []).push(t.code);
  }
}

export function subscriptions(d: Deps) {
  const base = `${d.publicUrl}/fhir`;
  const streamUrl = `${base}/$stream`;
  const subs = new Map<string, Sub>();
  const subLocks = new Map<string, Promise<unknown>>();
  const handshakeLog = new Map<string, number[]>();
  const headerStore = d.headerStore ?? memoryHeaderStore();
  function withSubLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = subLocks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.then(() => {}, () => {});
    subLocks.set(id, tail);
    void tail.finally(() => { if (subLocks.get(id) === tail) subLocks.delete(id); });
    return next;
  }
  function checkHandshakeRate(owner: string): boolean {
    const now = Date.now();
    const cutoff = now - HANDSHAKE_WINDOW_MS;
    const hits = (handshakeLog.get(owner) ?? []).filter((t) => t > cutoff);
    if (hits.length >= MAX_HANDSHAKES_PER_OWNER) {
      handshakeLog.set(owner, hits);
      return false;
    }
    hits.push(now);
    handshakeLog.set(owner, hits);
    return true;
  }
  const clientHash = (ip?: string) => createHmac("sha256", d.pepper).update(`client:${ip ?? "?"}`).digest("base64url").slice(0, 22);
  const loopbackAllowed = () => d.allowLoopback === true || process.env.STOKE_ALLOW_LOOPBACK_WEBHOOKS === "1";

  // ---------- (topic, filterValue) index ----------
  const topicIndex = new Map<string, TopicBucket>();
  const indexedMeta = new WeakMap<Sub, { topic: string; filter?: string; keys?: string[] }>();

  function getBucket(topic: string): TopicBucket {
    let b = topicIndex.get(topic);
    if (!b) topicIndex.set(topic, (b = { unfiltered: new Set(), byFilter: new Map() }));
    return b;
  }
  function unindexSub(s: Sub) {
    const meta = indexedMeta.get(s);
    if (!meta) return;
    indexedMeta.delete(s);
    const b = topicIndex.get(meta.topic);
    if (!b) return;
    if (!meta.filter) {
      b.unfiltered.delete(s);
    } else {
      const fm = b.byFilter.get(meta.filter);
      if (fm && meta.keys) {
        for (const k of meta.keys) {
          const set = fm.get(k);
          if (set) {
            set.delete(s);
            if (!set.size) fm.delete(k);
          }
        }
        if (!fm.size) b.byFilter.delete(meta.filter);
      }
    }
    if (!b.unfiltered.size && !b.byFilter.size) topicIndex.delete(meta.topic);
  }
  function indexSub(s: Sub) {
    unindexSub(s);
    const b = getBucket(s.topic);
    const chosen = INDEX_PRIORITY.find((name) => s.filters[name]?.length) ?? Object.keys(s.filters).find((name) => s.filters[name]?.length);
    if (!chosen) {
      b.unfiltered.add(s);
      indexedMeta.set(s, { topic: s.topic });
      return;
    }
    let fm = b.byFilter.get(chosen);
    if (!fm) b.byFilter.set(chosen, (fm = new Map()));
    const keys = [...new Set(s.filters[chosen].map((v) => normVal(chosen, v)))];
    for (const k of keys) {
      let set = fm.get(k);
      if (!set) fm.set(k, (set = new Set()));
      set.add(s);
    }
    indexedMeta.set(s, { topic: s.topic, filter: chosen, keys });
  }

  async function hapi(method: string, path: string, body?: any) {
    const init: RequestInit = {
      method,
      headers: { "content-type": "application/fhir+json", accept: "application/fhir+json", "cache-control": "no-cache" },
      body: body ? JSON.stringify(body) : undefined,
    };
    const r = d.fhirFetch ? await d.fhirFetch(path, init) : await fetch(`${d.upstream}/${path}`, init);
    const text = await r.text();
    let json: any; try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
    return { ok: r.ok, status: r.status, json, etag: r.headers.get("etag") };
  }

  // ---------- reading a stored Subscription ----------
  function parse(raw: any, resolvedHeaders?: string[]): Sub | undefined {
    const topic = topicCode(raw?.criteria);
    if (!topic || !ext(raw, EXT_SUB.owner)) return;
    const fs = parseFilters((raw._criteria?.extension || []).filter((e: any) => e.url === BP.filterCriteria).map((e: any) => e.valueString));
    if (typeof fs === "string") return;
    const ctype = raw.channel?._type?.extension?.find((e: any) => e.url === BP.channelType)?.valueCoding;
    const owner = ext(raw, EXT_SUB.owner)?.valueReference?.reference?.replace("Practitioner/", "");
    return {
      id: raw.id, version: raw.meta?.versionId, raw, topic, filters: stripWild(fs),
      channel: ctype?.system === CS_CHANNEL_TYPE && ctype.code === "sse" ? "sse" : "rest-hook",
      endpoint: raw.channel?.endpoint,
      headers: resolvedHeaders ?? [],
      content: raw.channel?._payload?.extension?.find((e: any) => e.url === BP.payloadContent)?.valueCode ?? "id-only",
      heartbeat: ext(raw.channel, BP.heartbeatPeriod)?.valueUnsignedInt, timeout: ext(raw.channel, BP.timeout)?.valueUnsignedInt ?? 10,
      maxCount: ext(raw.channel, BP.maxCount)?.valuePositiveInt ?? 20,
      end: raw.end ? Date.parse(raw.end) : undefined, status: raw.status,
      owner,
      client: ext(raw, EXT_SUB.client)?.valueString,
      token: ext(raw, EXT_SUB.token)?.valueString ?? ext(raw, EXT_SUB.token)?.valueReference?.reference?.replace("Basic/", ""),
      count: 0, recent: [], streams: 0, failures: 0, queue: [], sending: false,
    };
  }
  const stripWild = (fs: Filters): Filters => Object.fromEntries(Object.entries(fs).filter(([, v]) => !v.includes("*")));
  function retireSub(old: Sub) {
    old.dead = true;
    if (old.retryTimer) { clearTimeout(old.retryTimer); old.retryTimer = undefined; }
    unindexSub(old);
  }
  /** Store a freshly parsed Subscription, carrying over what this process knows about the previous version. */
  const keep = (s: Sub, prev?: Sub) => {
    const existing = subs.get(s.id);
    const prior = existing ?? prev;
    if (existing) retireSub(existing);
    if (prev && prev !== existing) retireSub(prev);
    if (prior) {
      s.count = prior.count; s.recent = prior.recent; s.streams = prior.streams;
      if (prior.status === s.status && s.status === "active") {
        s.failures = prior.failures;
        s.retryAt = prior.retryAt;
        const pending = prior.inFlight?.size ? prior.queue.filter((e) => !prior.inFlight!.has(e)) : prior.queue;
        s.queue = pending.slice(-MAX_REST_HOOK_QUEUE);
      }
      prior.queue = [];
    }
    if (s.memory && !s.streams && isTab(s.raw)) s.tabIdleSince = Date.now();
    subs.set(s.id, s);
    indexSub(s);
    if (s.channel === "rest-hook" && s.status === "active" && s.queue.length) pump(s);
    return s;
  };

  /** Kept in memory: an sse Subscription not made with an agent token (a browser tab). */
  const inMemory = (channel: Channel, p: LivePrincipal) => channel === "sse" && p.method !== "token";

  /** Load every Subscription this proxy manages (owner extension) at boot. */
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
        if (s.channel === "rest-hook" && s.owner) {
          s.headers = await headerStore.get(s.id, s.owner);
        }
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
    const allowLoop = loopbackAllowed();
    const isLoopHost = host === "localhost" || isLoopbackAddress(host);
    if (url.protocol === "http:") {
      if (!(allowLoop && isLoopHost)) return `channel.endpoint must be https:// (got ${url.protocol}//)`;
    } else if (url.protocol !== "https:") {
      return "channel.endpoint must be https://";
    }
    if (url.username || url.password) return "channel.endpoint must not carry credentials; use channel.header";
    if (host.endsWith(".local") || host.endsWith(".internal")) return "channel.endpoint must be a public address";
    if (!allowLoop && isLoopHost) return "channel.endpoint must be a public address";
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
      allowed = topic === "object-activity" && await only("focus", (v) => v === "Composition/" + s.id)();
    } else if (s.kind === "issue" || s.kind === "issues") {
      const ids = s.kind === "issues" ? s.ids : [s.id];
      const isTask = (v: string) => ids.some((id) => v === `Task/${id}`);
      const checks: Record<string, () => Promise<boolean>> = {
        "object-activity": only("focus", isTask), "comment-posted": only("focus", isTask),
        presence: only("subject", isTask), "doc-update": only("doc", (v) => ids.some((id) => v.startsWith(`Task/${id}#`))),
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

  /** Redact secret values from headers stored on the public Subscription resource. */
  const redactHeader = (h: string) => {
    const i = h.indexOf(":");
    return `${h.slice(0, i).trim()}: ${STORED_PLACEHOLDER}`;
  };

  /**
   * Check and stamp a Subscription write (throws Denied). Returns the public resource to store
   * and the plaintext secret headers to persist in owner-scoped `headerStore`.
   */
  async function prepareWithHeaders(method: "POST" | "PUT", body: any, cur: Sub | undefined, p: LivePrincipal): Promise<{ resource: any; headers: string[] }> {
    const deny = d.deny;
    if (body?.resourceType !== "Subscription") throw deny(400, `${method} Subscription needs a Subscription resource in the body`, "invalid");
    if (cur && !owns(cur, p)) throw deny(403, `Only the owner of Subscription/${cur.id} (${cur.owner ? `Practitioner/${cur.owner}` : "an anonymous visitor"}) can change it`);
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
    let resolvedHeaders: string[] = [];
    if (channel === "rest-hook") {
      const bad = checkEndpoint(body.channel?.endpoint);
      if (bad) throw deny(422, bad.startsWith("channel.endpoint") ? bad : `channel.endpoint must be a public address: ${bad}`, "invalid");
      const endpointUrl = new URL(body.channel.endpoint);
      const resolved = await resolvePublicAddress(endpointUrl.hostname, { allowLoopback: loopbackAllowed(), resolve: d.resolveHost });
      if (resolved.refused) throw deny(422, `channel.endpoint must be a public address: ${resolved.refused}`, "invalid");

      const hs = body.channel?.header || [];
      if (!Array.isArray(hs) || hs.length > 5 || hs.some((h: any) => typeof h !== "string" || h.length > 1000 || !/^[A-Za-z0-9-]+:\s?.+$/.test(h) || /[\r\n]/.test(h))) {
        throw deny(422, 'channel.header: at most 5 "Name: value" strings', "invalid");
      }
      const sameEndpoint = Boolean(cur && cur.endpoint === body.channel?.endpoint);
      const existingByName = new Map<string, string>();
      if (sameEndpoint && cur) {
        for (const eh of cur.headers) {
          const i = eh.indexOf(":");
          if (i > 0) existingByName.set(eh.slice(0, i).trim().toLowerCase(), eh);
        }
      }
      for (const h of hs) {
        const i = h.indexOf(":");
        const name = h.slice(0, i).trim();
        const value = h.slice(i + 1).trim();
        if (isBlockedWebhookHeader(name)) {
          throw deny(422, `channel.header: "${name}" is not allowed on webhook deliveries`, "invalid");
        }
        if (value === STORED_PLACEHOLDER) {
          const prev = existingByName.get(name.toLowerCase());
          if (!prev) throw deny(422, `channel.header: "${name}" placeholder can only be kept on the same Subscription and endpoint`, "invalid");
          resolvedHeaders.push(prev);
        } else {
          resolvedHeaders.push(`${name}: ${value}`);
        }
      }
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
    if (def.writeOnly && d.mayWriteDoc) {
      const docs = real.doc ?? [];
      if (!docs.length) throw deny(422, `${topic} requires a doc filter`, "invalid");
      for (const doc of docs) {
        const why = await d.mayWriteDoc(p, doc, true);
        if (why) throw deny(403, why);
      }
    }
    if (p.method === "token") {
      const why = await scopeRefusal(p.scope, topic, real);
      if (why) throw deny(403, why);
    }
    if (!cur) {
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

    const wanted = body.status === "off" ? "off" : "active";
    const filterExt = Object.keys(real).length
      ? Object.entries(real).map(([k, v]) => ({ url: BP.filterCriteria, valueString: `${resourceFor(def, k)}?${k}=${v.join(",")}` }))
      : [{ url: BP.filterCriteria, valueString: `${resourceFor(def, def.filters[0].name)}?${def.filters[0].name}=*` }];
    const out: any = {
      resourceType: "Subscription", ...(cur ? { id: cur.id } : {}),
      meta: {
        profile: [BP.subscriptionProfile],
        ...(inMemory(channel, p) && (!cur || cur.memory) && isTab(body) ? { tag: [BROWSER_TAB_TAG] } : {}),
      },
      extension: [
        { url: EXT_SUB.owner, valueReference: me ? { reference: me } : { display: "Anonymous" } },
        ...(p.method === "token" && p.tokenId
          ? [d.headerStore ? { url: EXT_SUB.token, valueString: p.tokenId } : { url: EXT_SUB.token, valueReference: { reference: `Basic/${p.tokenId}` } }]
          : cur?.token
            ? [ext(cur.raw, EXT_SUB.token)]
            : []),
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
        // Public resource carries only redacted header names; secrets live in owner-scoped headerStore.
        ...(channel === "rest-hook" && resolvedHeaders.length ? { header: resolvedHeaders.map(redactHeader) } : {}),
      },
    };
    if (channel === "rest-hook" && wanted === "active" && (!cur || cur.status !== "active" || cur.endpoint !== out.channel.endpoint)) {
      if (p.practitioner && !checkHandshakeRate(p.practitioner)) {
        throw deny(429, "Too many rest-hook handshake attempts; retry shortly", "throttled");
      }
      const probe = parse({ ...out, id: cur?.id ?? "pending" }, resolvedHeaders)!;
      const why = await post(probe, notificationBundle({ base, subscription: cur?.id ?? "pending", topic: out.criteria, status: "requested", type: "handshake" }));
      if (why) {
        const safeWhy = /^(HTTP \d{3}|no answer in \d+ s|host is not a public address|channel\.endpoint |Outbound webhooks )/.test(why)
          ? why
          : "endpoint could not be reached";
        throw deny(422, `The rest-hook handshake to ${out.channel.endpoint} failed (${safeWhy}); nothing was stored`, "invalid");
      }
    }
    return { resource: out, headers: resolvedHeaders };
  }
  async function prepare(method: "POST" | "PUT", body: any, cur: Sub | undefined, p: LivePrincipal): Promise<any> {
    return (await prepareWithHeaders(method, body, cur, p)).resource;
  }
  const resourceFor = (def: (typeof TOPICS)[number], filter: string) =>
    def.filters.find((x) => x.name === filter)?.resource ?? def.triggers[0]?.resource ?? "Basic";

  /** One Subscription write through the proxy: POST Subscription, PUT or DELETE Subscription/<id>. */
  async function write(method: string, id: string | undefined, body: any, p: LivePrincipal, ifMatch?: string): Promise<{ status: number; body: any; etag?: string; location?: string }> {
    const run = async () => writeUnlocked(method, id, body, p, ifMatch);
    return id ? withSubLock(id, run) : run();
  }
  async function writeUnlocked(method: string, id: string | undefined, body: any, p: LivePrincipal, ifMatch?: string): Promise<{ status: number; body: any; etag?: string; location?: string }> {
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
      if (cur!.owner) await headerStore.delete(cur!.id, cur!.owner).catch(() => {});
      forget(cur!.id);
      return { status: 200, body: outcome("informational", `Subscription/${cur!.id} deleted`, "information") };
    }
    if (method === "PUT" && body?.id !== id) throw d.deny(400, `Resource id ${body?.id ?? "(missing)"} does not match Subscription/${id}`, "invalid");
    const { resource: out, headers: secretHeaders } = await prepareWithHeaders(method as "POST" | "PUT", body, cur, p);
    const channel: Channel = out.channel?._type ? "sse" : "rest-hook";
    const memory = cur ? cur.memory && channel === "sse" : inMemory(channel, p);
    let json: any;
    if (memory) {
      json = memoryResource(out, cur?.id ?? crypto.randomUUID(), cur ? Number(cur.version ?? 0) + 1 : 1);
    } else {
      const r = cur ? await hapi("PUT", `Subscription/${cur.id}`, out) : await hapi("POST", "Subscription", out);
      if (!r.ok) return { status: r.status, body: r.json };
      json = r.json;
    }
    if (channel === "rest-hook" && p.practitioner) {
      await headerStore.set(json.id, p.practitioner, secretHeaders);
    }
    const s = parse(json, secretHeaders);
    if (s) { s.memory = memory; keep(s, cur); }
    if (s && cur) for (const fn of updaters) fn(s.id);
    return { status: cur ? 200 : 201, body: json, etag: `W/"${json.meta?.versionId}"`, location: `${base}/Subscription/${json.id}/_history/${json.meta?.versionId}` };
  }
  async function fetchSub(id: string) {
    const r = await hapi("GET", `Subscription/${id}`);
    const s = r.ok ? parse(r.json) : undefined;
    if (s && s.channel === "rest-hook" && s.owner) {
      s.headers = await headerStore.get(s.id, s.owner);
    }
    return s ? keep(s) : undefined;
  }
  function forget(id: string) {
    const s = subs.get(id);
    if (s) {
      retireSub(s);
      s.queue = [];
    }
    subs.delete(id);
    if (s) for (const fn of closers) fn(id);
  }
  const closers = new Set<(id: string) => void>();
  const updaters = new Set<(id: string) => void>();

  /** Server-side status change (renewal, suspension, sweep). */
  async function setStored(s: Sub, patch: Record<string, any>) {
    await withSubLock(s.id, async () => {
      if (subs.get(s.id) !== s) return;
      if (s.memory) {
        const n = parse(memoryResource({ ...s.raw, ...patch }, s.id, Number(s.version ?? 0) + 1), s.headers);
        if (n) { n.memory = true; keep(n, s); }
        return;
      }
      const cur = await hapi("GET", `Subscription/${s.id}`);
      if (subs.get(s.id) !== s) return;
      if (!cur.ok) { if (cur.status === 404 || cur.status === 410) forget(s.id); return; }
      const r = await hapi("PUT", `Subscription/${s.id}`, { ...cur.json, ...patch });
      if (subs.get(s.id) !== s) return;
      if (r.ok) { const n = parse(r.json, s.headers); if (n) keep(n, s); }
    });
  }

  // ---------- indexed O(matching) dispatch ----------
  function filterValuesForEvent(e: BusEvent, filter: string): string[] {
    if (e.kind === "change") {
      const x = e.facts;
      switch (filter) {
        case "kind": return [x.kind];
        case "space": return [x.space, x.prevSpace].filter(Boolean).map((v) => normVal("space", v!));
        case "focus": return [`${x.type}/${x.id}`, ...x.about];
        case "type": return x.issueType ? [x.issueType] : [];
        case "assignee": return x.assignee ? [normVal("assignee", x.assignee)] : [];
        case "owner": return x.owner ? [normVal("owner", x.owner)] : [];
        case "status": return x.column ? [x.column] : [];
        case "mentioned": return (x.mentioned || []).map((v) => normVal("mentioned", v));
        case "form": return [x.form, x.formVersion].filter(Boolean) as string[];
        case "track": return [x.track, x.trackKey].filter(Boolean).map((v) => normVal("track", v!));
        case "event": return [x.event, x.eventKey].filter(Boolean).map((v) => normVal("event", v!));
        default: return [];
      }
    }
    const raw = e.attrs[filter];
    if (raw == null) return [];
    return (Array.isArray(raw) ? raw : [raw]).filter(Boolean).map((v) => normVal(filter, v));
  }

  /** The Subscriptions an event goes to, resolved via (topic, filterValue) index. */
  function matching(e: BusEvent): Sub[] {
    const now = Date.now();
    const candidateTopics = e.kind === "change" ? (CHANGE_TOPICS_BY_TYPE[e.facts.type] ?? []) : [e.topic];
    if (!candidateTopics.length) return [];
    const seen = new Set<Sub>();
    const out: Sub[] = [];
    const consider = (s: Sub) => {
      if (seen.has(s)) return;
      seen.add(s);
      if (s.status !== "active" && s.status !== "error") return;
      if (s.end && s.end < now) return;
      if (accepts(s, e)) out.push(s);
    };
    for (const topic of candidateTopics) {
      const b = topicIndex.get(topic);
      if (!b) continue;
      if (e.kind === "change" && !triggers(topic, e.facts)) continue;
      for (const s of b.unfiltered) consider(s);
      for (const [filter, valueMap] of b.byFilter) {
        const vals = filterValuesForEvent(e, filter);
        for (const v of vals) {
          const set = valueMap.get(v);
          if (set) for (const s of set) consider(s);
        }
      }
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

  d.bus.listen((e) => {
    for (const s of matching(e)) {
      s.count++;
      s.recent.push(e.seq);
      if (s.recent.length > RECENT_PER_SUB) s.recent.splice(0, s.recent.length - RECENT_PER_SUB);
      if (s.channel === "rest-hook" && s.status === "active" && e.kind !== "message") {
        if (s.queue.length >= MAX_REST_HOOK_QUEUE) s.queue.shift();
        s.queue.push(e);
        pump(s);
      }
    }
  });

  // ---------- rest-hook delivery (IP-pinned, SSRF-hardened) ----------
  /** POST a bundle; undefined when the endpoint answered 2xx, else why not. */
  async function post(s: Sub, bundle: any): Promise<string | undefined> {
    const endpointBad = checkEndpoint(s.endpoint);
    if (endpointBad) return endpointBad;
    const url = new URL(s.endpoint!);
    const headers: Record<string, string> = { "content-type": "application/fhir+json", "user-agent": "Stoke-subscriptions" };
    for (const h of s.headers) {
      const i = h.indexOf(":");
      if (i <= 0) continue;
      const name = h.slice(0, i).trim();
      if (isBlockedWebhookHeader(name)) continue;
      headers[name] = h.slice(i + 1).trim();
    }
    try {
      const resolved = await resolvePublicAddress(url.hostname, { allowLoopback: loopbackAllowed(), resolve: d.resolveHost });
      if (resolved.refused !== undefined || !resolved.address) return resolved.refused ?? "host is not a public address";
      const status = await postPinned(url, { address: resolved.address, family: resolved.family! }, headers, JSON.stringify(bundle), s.timeout * 1000);
      return status >= 200 && status < 300 ? undefined : `HTTP ${status}`;
    } catch (e: any) {
      return e?.name === "TimeoutError" ? `no answer in ${s.timeout} s` : String(e?.message ?? e);
    }
  }
  function schedulePump(s: Sub, delayMs: number) {
    if (s.dead || subs.get(s.id) !== s || s.status !== "active" || s.retryTimer) return;
    s.retryTimer = setTimeout(() => {
      s.retryTimer = undefined;
      pump(s);
    }, Math.max(0, delayMs));
    (s.retryTimer as any).unref?.();
  }
  /** Check whether a subscription's credentials (token or owner) are confirmed inactive vs active vs transiently unavailable. */
  async function credentialState(s: Sub): Promise<"active" | "inactive" | "transient"> {
    try {
      if (s.token) {
        return (await d.tokenActive(s.token)) ? "active" : "inactive";
      }
      if (s.owner && d.practitionerActive) {
        return (await d.practitionerActive(s.owner)) ? "active" : "inactive";
      }
      return "active";
    } catch {
      return "transient";
    }
  }
  async function pump(s: Sub) {
    if (s.dead || subs.get(s.id) !== s || s.status !== "active" || s.sending || !s.queue.length) return;
    if (s.retryAt && s.retryAt > Date.now()) { schedulePump(s, s.retryAt - Date.now()); return; }
    s.sending = true;
    try {
      const cred = await credentialState(s);
      if (cred === "inactive") {
        s.queue = [];
        if (!s.dead && subs.get(s.id) === s) {
          const whyOff = s.token ? "its agent token is no longer active" : "its owner account is no longer active";
          await setStored(s, { status: "off", error: undefined, reason: `${s.raw.reason ?? ""} (stopped: ${whyOff})`.trim() });
        }
        return;
      }
      if (cred === "transient") {
        const delays = d.retryMs ?? RETRY_MS;
        s.retryAt = Date.now() + delays[0];
        return;
      }
      if (s.dead || subs.get(s.id) !== s || s.status !== "active") return;
      const batch = s.queue.slice(0, s.maxCount);
      if (!batch.length) return;
      const sent = new Set(batch);
      s.inFlight = sent;
      const why = await post(s, bundleFor(s, batch));
      s.inFlight = undefined;
      if (s.dead || subs.get(s.id) !== s || s.status !== "active") {
        // If this subscription was superseded by a PUT while a delivery was in flight and delivery failed,
        // transfer the undelivered batch back to the replacement subscription so no events are lost.
        if (why) {
          const cur = subs.get(s.id);
          if (cur && cur !== s && cur.status === "active" && cur.channel === "rest-hook") {
            const existing = new Set(cur.queue);
            const requeue = batch.filter((e) => !existing.has(e));
            cur.queue = [...requeue, ...cur.queue].slice(-MAX_REST_HOOK_QUEUE);
            schedulePump(cur, Math.max(0, (cur.retryAt ?? 0) - Date.now()));
          }
        }
        return;
      }
      if (!why) {
        // Remove only the exact delivered events so queue overflow during delivery cannot drop undelivered items.
        s.queue = s.queue.filter((e) => !sent.has(e));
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
      s.inFlight = undefined;
      s.sending = false;
      if (!s.dead && subs.get(s.id) === s && s.queue.length && s.status === "active") {
        schedulePump(s, Math.max(0, (s.retryAt ?? 0) - Date.now()));
      }
    }
  }

  // ---------- renewal and the sweeper ----------
  function attached(s: Sub, on: boolean) {
    s.streams += on ? 1 : -1;
    if (s.memory && isTab(s.raw)) s.tabIdleSince = s.streams ? undefined : Date.now();
    if (on) renew(s);
  }
  function renew(s: Sub) {
    if (s.channel !== "sse" || !s.end || s.end - Date.now() > RENEW_BEFORE) return;
    if (s.token || (s.owner && d.practitionerActive)) {
      void credentialState(s).then((state) => {
        if (subs.get(s.id) !== s) return;
        if (state === "inactive") { forget(s.id); return; }
        if (state === "transient") return;
        setStored(s, { end: new Date(Date.now() + END_TAB).toISOString() }).catch(() => {});
      });
      return;
    }
    setStored(s, { end: new Date(Date.now() + END_TAB).toISOString() }).catch(() => {});
  }
  async function sweep() {
    const now = Date.now();
    for (const [k, binding] of bindings) if (binding.until <= now) bindings.delete(k);
    for (const [owner, hits] of handshakeLog) {
      const kept = hits.filter((t) => t > now - HANDSHAKE_WINDOW_MS);
      if (kept.length) handshakeLog.set(owner, kept); else handshakeLog.delete(owner);
    }
    for (const s of [...subs.values()]) {
      if (subs.get(s.id) !== s) continue;
      if (s.token || (s.owner && d.practitionerActive)) {
        const state = await credentialState(s);
        if (subs.get(s.id) !== s) continue;
        if (state === "inactive") {
          const whyOff = s.token ? "its agent token is no longer active" : "its owner account is no longer active";
          if (!s.memory) await setStored(s, { status: "off", reason: `${s.raw.reason ?? ""} (stopped: ${whyOff})`.trim() }).catch(() => {});
          forget(s.id);
          continue;
        }
        if (state === "transient") continue;
      }
      if (abandoned(s, now)) { forget(s.id); continue; }
      if (s.streams > 0) { renew(s); continue; }
      if (s.end && s.end < now) {
        await withSubLock(s.id, async () => {
          const cur = subs.get(s.id);
          if (cur !== s || cur.streams > 0 || !(cur.end && cur.end < Date.now())) return;
          if (cur.memory) { forget(cur.id); return; }
          const r = await hapi("DELETE", `Subscription/${cur.id}`).catch(() => undefined);
          if (subs.get(s.id) !== s) return;
          if (r?.ok || r?.status === 404 || r?.status === 410) {
            if (cur.owner) await headerStore.delete(cur.id, cur.owner).catch(() => {});
            forget(cur.id);
          }
        });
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

  // ---------- binding tokens (bounded, single use) ----------
  const bindings = new Map<string, { subs: string[]; p: LivePrincipal; until: number }>();
  function bindingToken(ids: string[], p: LivePrincipal) {
    const now = Date.now();
    for (const [k, v] of bindings) if (v.until <= now) bindings.delete(k);
    while (bindings.size >= MAX_BINDINGS) {
      const oldest = bindings.keys().next().value;
      if (oldest === undefined) break;
      bindings.delete(oldest);
    }
    const t = `jfb_${randomBytes(24).toString("base64url")}`;
    for (const id of ids) {
      const s = subs.get(id);
      if (s?.tabIdleSince != null) s.tabIdleSince = now;
    }
    bindings.set(t, { subs: ids, p, until: now + 60_000 });
    return { token: t, expires: new Date(now + 60_000).toISOString() };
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
    bindingCount: () => bindings.size,
  };
}
export type Subscriptions = ReturnType<typeof subscriptions>;

export const outcome = (code: string, text: string, severity = "error") => ({ resourceType: "OperationOutcome", issue: [{ severity, code, diagnostics: text }] });
