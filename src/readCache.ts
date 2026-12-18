// The proxy's read cache (docs/fhir-design.md, "Read cache"): GET /fhir responses, kept until a
// write could have changed them.
//
//  - What is cached: 200 answers to GET reads and searches, keyed by path + query, Accept and
//    Prefer. Reads are open and the proxy forwards no identity to HAPI on a read, so one answer
//    serves every principal (identity is still checked first: a bad or revoked token is refused
//    before the cache is asked). Subscriptions and everything src/live answers are not cached.
//  - Invalidation is exact and synchronous: every write the proxy commits (server.ts `send`,
//    account creation, token minting) calls `wroteResources` / `wrote` before its response goes
//    back, so the writer's next read, and everyone else's, sees the write (read-your-writes).
//  - What an answer depends on (`depsOf`):
//      - one resource (`Task/x`, its `_history`, one version): writes of that resource;
//      - a search of one type with filters this module understands (`Task?space=Group/g-sia`,
//        `Composition?subject=Group/a,Group/b&category=…|home&status=final,amended`): writes of that
//        type whose resource matched every filter before or after the write (a resource that matches
//        neither before nor after can't have entered, left or changed the result). A filter it does
//        not understand (a modifier, `_text`, a parameter not listed in PARAMS) is left out of the
//        judgement, which only widens what may match: `Composition?_text=x&status=final,amended` is
//        still untouched by a draft's save (status preliminary);
//      - anything else of a type (`Task/_history`, `Task?_sort=…`): any write of the type;
//      - answers that may draw on other types (_include, _revinclude, _has, _filter, chained parameters,
//        operations, system-level searches and _history, paging links): any write.
//    A write whose earlier version is not known (an update the proxy added itself, or one seen only
//    by type) counts as matching everything of its type.
//  - Writes that bypass the proxy (admin scripts) are seen by the backstop poll (every 4 s) and
//    invalidate by type; TTL_MS is a safety net for anything else.
//  - Identical requests in flight are coalesced: the second waits for the first's answer, unless a
//    write since the first was sent could have changed it (then it goes to HAPI itself, and the
//    first's answer is not kept).
//  - Bounded: at most maxBytes of bodies (LRU), and no single answer above maxEntryBytes.
//  - `Cache-Control: no-store` on a request bypasses the cache. (The SPA sends no-cache on every
//    read to get past HAPI's own time-based search cache; this cache is write-invalidated, so it
//    honours no-cache by being current, not by skipping.)

import { EXT } from "./model";

export interface Cached { transient?: boolean; status: number; headers: [string, string][]; /** The body (small answers), or */ body?: string; /** the body gzipped (anything of 1 kB or more: kept only compressed). */ gz?: Uint8Array<ArrayBuffer>; /** Raw bytes: passed on, never kept. */ raw?: ArrayBuffer }

/** A write the proxy knows about: the resource before and after (absent for a create or a delete). */
export interface CacheWrite { type: string; id?: string; before?: any; after?: any; unknownBefore?: boolean }

/**
 * What an answer depends on: `"*"` (any write), or writes of `type` — all of them, those of one
 * resource (`id`), or those whose resource passes `match` before or after the write.
 */
export type Dep = "*" | { type: string; id?: string; match?: (r: any, id: string | undefined) => boolean; why?: string; /** Only a resource entering or leaving the result matters (a count). */ membership?: boolean };

// The proxy can keep an answer longer than the server keeps its search
// snapshot. A cache hit must never hand out a stale continuation, even on
// the first page. Check before gzip, and also cover internal plain reads.
// A literal in resource text can only cause a conservative cache miss.
export function hasContinuation(text: string) {
  return text.includes("_cursor=") || text.includes("_getpages=");
}
function reusable(value: Cached) {
  return value.status === 200 && !value.raw && !value.transient &&
    !(value.body && hasContinuation(value.body));
}

interface Entry { value: Cached; bytes: number; at: number; deps: Dep[]; load?: () => Promise<Cached>; hits: number; lastHit: number; refreshing?: boolean }
/** An answer read this often within WARM_WINDOW_MS is fetched again at once when a write drops it. */
const WARM_MIN_HITS = 3, WARM_WINDOW_MS = 120_000, WARM_MAX_PER_WRITE = 16;
/** A hot answer this close to its lifetime's end is fetched again in the background on a hit, so readers never wait for its expiry. */
const REFRESH_AHEAD_MS = 60_000;

/** Types whose writes change the CapabilityStatement (metadata). */
const META_TYPES = ["SearchParameter", "StructureDefinition", "OperationDefinition", "CapabilityStatement", "ImplementationGuide"];

/** "Task/x/_history/3" or "https://…/fhir/Task/x" -> "Task/x". */
const baseRef = (ref: string) => /([A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64})(\/_history\/[^/]+)?$/.exec(ref)?.[1] ?? ref;
const REF = /^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}$/;
const arr = (x: any): any[] => (x == null ? [] : Array.isArray(x) ? x : [x]);

/**
 * How a search parameter value is matched against a resource: `token` (codes, Codings, Identifiers),
 * `ref` (References, compared as Type/id), `uri` (canonical or uri strings, compared without a |version).
 * Each extractor lists what the resource holds for that parameter.
 */
type Kind = "token" | "ref" | "uri";
type Extract = (r: any) => any[];
const codings = (xs: any[]) => xs.flatMap((c) => arr(c?.coding));
const linkTargets = (r: any) => arr(r.extension).filter((e: any) => /\/link$/.test(e?.url ?? "")).flatMap((e: any) => arr(e.extension).filter((x: any) => x?.url === "target").map((x: any) => x.valueReference));
/** The search parameters whose filters the cache can judge, per type (as HAPI defines them). */
const extValues = (r: any, url: string) => arr(r.extension).filter((e: any) => e?.url === url);
const PARAMS: Record<string, Record<string, [Kind, Extract]>> = {
  Task: {
    // Its tracker and the space that owns it (issue-tracker, issue-space), and custom field tokens (issue-field index).
    tracker: ["ref", (r) => extValues(r, EXT.issueTracker).map((e: any) => e.valueReference)],
    space: ["ref", (r) => extValues(r, EXT.issueSpace).map((e: any) => e.valueReference)],
    field: ["token", (r) => extValues(r, EXT.issueField).flatMap((e: any) => arr(e.extension).filter((x: any) => x?.url === "index").map((x: any) => x.valueCoding))],
    identifier: ["token", (r) => arr(r.identifier)],
    status: ["token", (r) => arr(r.status)],
    owner: ["ref", (r) => arr(r.owner)],
    requester: ["ref", (r) => arr(r.requester)],
    "part-of": ["ref", (r) => arr(r.partOf)],
    "link-target": ["ref", linkTargets],
    // The workflow state (Task.businessStatus), type (Task.code), priority; involves = assignee, reporter, issue-involved.
    "business-status": ["token", (r) => codings(arr(r.businessStatus))],
    code: ["token", (r) => codings(arr(r.code))],
    label: ["token", (r) => extValues(r, EXT.label).map((e: any) => e.valueCoding)],
    resolution: ["token", (r) => codings(arr(r.statusReason))],
    priority: ["token", (r) => arr(r.priority)],
    involves: ["ref", (r) => [...arr(r.owner), ...arr(r.requester), ...extValues(r, EXT.involved).map((e: any) => e.valueReference)]],
  },
  Basic: {
    code: ["token", (r) => codings(arr(r.code))],
    subject: ["ref", (r) => arr(r.subject)],
    author: ["ref", (r) => arr(r.author)],
  },
  Composition: {
    subject: ["ref", (r) => arr(r.subject)],
    category: ["token", (r) => codings(arr(r.category))],
    type: ["token", (r) => codings(arr(r.type))],
    status: ["token", (r) => arr(r.status)],
  },
  QuestionnaireResponse: {
    subject: ["ref", (r) => arr(r.subject)],
    questionnaire: ["uri", (r) => arr(r.questionnaire)],
    status: ["token", (r) => arr(r.status)],
    author: ["ref", (r) => arr(r.author)],
  },
  Questionnaire: {
    url: ["uri", (r) => arr(r.url)],
    status: ["token", (r) => arr(r.status)],
  },
  Communication: {
    "part-of": ["ref", (r) => arr(r.partOf)],
    recipient: ["ref", (r) => arr(r.recipient)],
    sender: ["ref", (r) => arr(r.sender)],
  },
  Provenance: { target: ["ref", (r) => arr(r.target)] },
  Group: { identifier: ["token", (r) => arr(r.identifier)] },
  Practitioner: { identifier: ["token", (r) => arr(r.identifier)] },
};
/** Parameters that shape the answer but not which resources are in it. */
const RESULT_PARAMS = new Set(["_count", "_sort", "_elements", "_summary", "_total", "_format", "_pretty", "_offset"]);

/**
 * Does one value of a token parameter (`code`, `system|code`, `|code`, `system|`) match what the
 * resource holds (plain codes, Codings, Identifiers)? Value forms not understood match (conservative).
 */
function tokenMatch(value: string, held: any[]): boolean {
  const bar = value.indexOf("|");
  const sys = bar >= 0 ? value.slice(0, bar) : undefined, code = bar >= 0 ? value.slice(bar + 1) : value;
  return held.some((h) => {
    // A plain code (Task.status): HAPI indexes it with the element's system, so compare the code alone.
    if (typeof h === "string" || typeof h === "boolean" || typeof h === "number") return code === "" || String(h) === code;
    const hs: string | undefined = h?.system, hv = h?.code ?? h?.value;
    if (sys === undefined) return hv === code;
    if (sys === "") return !hs && hv === code;
    if (code === "") return hs === sys;
    return hs === sys && hv === code;
  });
}
const refMatch = (value: string, held: any[]) => held.some((h) => typeof h?.reference === "string" && baseRef(h.reference) === value);
const uriMatch = (value: string, held: any[]) => held.some((h) => typeof h === "string" && h.split("|")[0] === value.split("|")[0]);

/**
 * A matcher for the filters of `Type?query`: true when a resource may be in the result. Every filter
 * must hold (repeated parameters too); a comma list is any of its values. Filters it can't judge are
 * left out. Count reuse needs exact matching for every filter, so allow it only for Task searches.
 */
function matcherOf(type: string, query: string): { match?: (r: any, id: string | undefined) => boolean; complete: boolean } {
  const known = PARAMS[type] ?? {};
  const tests: ((r: any, id: string | undefined) => boolean)[] = [];
  /** Every filter judged exactly (none left out). */
  let complete = type === "Task";
  for (const [key, raw] of new URLSearchParams(query)) {
    if (RESULT_PARAMS.has(key)) continue;
    if (raw.includes("\\") || raw === "") { complete = false; continue; } // escaped commas or an empty value: not judged (as if absent)
    const values = raw.split(",");
    if (values.some((v) => !v || v !== v.trim())) { complete = false; continue; }
    if (key === "_id") {
      if (!values.every((v) => /^[A-Za-z0-9.-]{1,64}$/.test(v))) { complete = false; continue; }
      tests.push((_r, id) => id !== undefined && values.includes(id));
      continue;
    }
    // Task.status is required and single-valued. Avoid inferring how a server treats
    // :not when the field is missing or has multiple codings.
    const negated = type === "Task" && key === "status:not";
    const name = negated ? "status" : key;
    const p = Object.hasOwn(known, name) ? known[name] : undefined;
    // A modifier (name:contains), _text, _lastUpdated, a parameter not listed: not judged. Leaving a
    // filter out only widens what may match, so the rest still decide (a resource failing them can't be in the result).
    if (!p) { complete = false; continue; }
    const [kind, extract] = p;
    if (kind === "ref" && !values.every((v) => REF.test(v))) { complete = false; continue; }
    if (kind === "token" && values.some((v) => v.split("|").length > 2 || v === "|" ||
        ((name === "status" || name === "priority") && v.includes("|")))) { complete = false; continue; }
    // Refs with versions or external base URLs, and identifiers, may depend on server-specific normalization.
    if (name === "link-target" || name === "identifier") complete = false;
    const any = (r: any) => { const held = extract(r); return values.some((v) => (kind === "token" ? tokenMatch(v, held) : kind === "ref" ? refMatch(v, held) : uriMatch(v, held))); };
    tests.push(negated ? (r) => !any(r) : any);
  }
  return { match: tests.length ? (r, id) => tests.every((t) => t(r, id)) : undefined, complete: complete && tests.length > 0 };
}

/**
 * What an answer for this GET (path relative to the FHIR base, with query) depends on; undefined:
 * not cacheable.
 */
export function depsOf(path: string): Dep[] | undefined {
  const [pathname, query = ""] = path.split(/\?([\s\S]*)/, 2);
  const parts = pathname.split("/");
  const first = parts[0];
  // Not cached: Subscriptions (some held in memory), Binary (images: up to ~7 MB, served by src/binary), base operations.
  if (first === "Subscription" || first === "SubscriptionTopic" || first === "Binary" || pathname.startsWith("$")) return;
  if (first === "metadata") return META_TYPES.map((type) => ({ type }));
  if (!/^[A-Z][A-Za-z]+$/.test(first)) return ["*"]; // the base: system search, _history, paging links
  if (parts.some((s) => s.startsWith("$"))) return ["*"]; // operations
  const q = new URLSearchParams(query);
  // A Boolean expression can traverse references in either direction.
  // Parameter names alone cannot establish its dependencies.
  for (const k of q.keys()) if (/^_(include|revinclude|has)|\./.test(k) || k === "_filter") return ["*"];
  // One resource (Type/id, its _history or one version): only writes of that resource.
  if (parts[1] && parts[1] !== "_history" && parts[1] !== "_search") return [{ type: first, id: parts[1] }];
  if (parts.length > 1) return [{ type: first }]; // type-level _history, _search
  const { match, complete } = matcherOf(first, query);
  // A count (`_summary=count`) changes only when a resource enters or leaves the result, which needs every
  // filter judged: an edit that keeps an issue in the same state (a comment stamping who is involved) leaves
  // the status counts of its tracker alone.
  const membership = complete && q.getAll("_summary").length === 1 && q.get("_summary") === "count";
  return [match ? { type: first, match, why: query, ...(membership ? { membership: true } : {}) } : { type: first }];
}

/** Does this write (or one seen only by type, without `before`/`after`) affect an answer with this dependency? */
export function affects(d: Dep, w: CacheWrite): boolean {
  if (d === "*") return true;
  if (d.type !== w.type) return false;
  if (d.id !== undefined) return w.id === undefined || w.id === d.id;
  if (!d.match || w.unknownBefore || (!w.before && !w.after)) return true;
  if (d.membership) return Boolean(w.before != null && d.match(w.before, w.id)) !== Boolean(w.after != null && d.match(w.after, w.id));
  return [w.before, w.after].some((r) => r != null && d.match!(r, w.id));
}

/**
 * What a committed transaction wrote, for the read cache: each entry's type and id (from HAPI's
 * answer), the resource before (the version the rules checked, including a comment's Task index update) and
 * after, with urn:uuid references resolved to what HAPI created. An update or delete the proxy
 * added itself (Provenance cleanup, a form request closed) has no known before: its type is
 * invalidated whole, as is any write still holding an unresolved urn:uuid reference.
 */
export function cacheWrites(tx: any, res: any, checked: { type: string; id?: string; current?: any }[]): CacheWrite[] {
  const created = new Map<string, string>();
  (tx.entry || []).forEach((e: any, k: number) => {
    const loc = /([A-Z][A-Za-z]+\/[^/]+)\/_history\//.exec(res?.entry?.[k]?.response?.location ?? "")?.[1];
    if (e.fullUrl && loc) created.set(e.fullUrl, loc);
  });
  const before = new Map(checked.filter((w) => w.id && w.current).map((w) => [`${w.type}/${w.id}`, w.current]));
  return (tx.entry || []).map((e: any, k: number) => {
    const method = e.request?.method;
    const url = String(e.request?.url ?? "");
    const type = url.split(/[/?]/)[0];
    const id = /([A-Z][A-Za-z]+)\/([^/]+)\/_history\//.exec(res?.entry?.[k]?.response?.location ?? "")?.[2] ?? url.split("/")[1];
    let after = method === "DELETE" ? undefined : res.entry?.[k]?.resource ?? e.resource ?? {};
    let unresolved = false;
    // Only a transaction that creates something has urn:uuid references to resolve (a co-edit save, a
    // PUT of a whole page, has none: no need to serialise it again here).
    if (after && created.size && /urn:uuid:/.test(JSON.stringify(after))) {
      after = JSON.parse(JSON.stringify(after).replace(/urn:uuid:[0-9a-f-]{36}/g, (u) => { const r = created.get(u); if (!r) unresolved = true; return r ?? u; }));
    }
    const prev = before.get(`${type}/${id}`);
    return { type, id, before: prev, after, unknownBefore: unresolved || (method !== "POST" && !prev) };
  });
}

export function readCache(opts: { maxBytes?: number; maxEntryBytes?: number; ttlMs?: number; warm?: boolean } = {}) {
  const warmOn = opts.warm ?? true;
  const maxBytes = opts.maxBytes ?? 64 * 2 ** 20, maxEntryBytes = opts.maxEntryBytes ?? 2 * 2 ** 20, ttl = opts.ttlMs ?? 5 * 60_000;
  const entries = new Map<string, Entry>();
  /** Partitioned dependency indexes (R3): eliminate O(entries) scan on every write. */
  const wildcards = new Set<string>();
  const byType = new Map<string, Set<string>>();
  const byResource = new Map<string, Set<string>>();
  const byTypeResources = new Map<string, Set<string>>();
  const addBucket = (map: Map<string, Set<string>>, bucket: string, key: string) => {
    let set = map.get(bucket);
    if (!set) { set = new Set(); map.set(bucket, set); }
    set.add(key);
  };
  const removeBucket = (map: Map<string, Set<string>>, bucket: string, key: string) => {
    const set = map.get(bucket);
    if (!set) return;
    set.delete(key);
    if (!set.size) map.delete(bucket);
  };
  const indexAdd = (key: string, deps: Dep[]) => {
    for (const d of deps) {
      if (d === "*") wildcards.add(key);
      else if (d.id !== undefined) {
        addBucket(byResource, `${d.type}/${d.id}`, key);
        addBucket(byTypeResources, d.type, key);
      } else {
        addBucket(byType, d.type, key);
      }
    }
  };
  const indexRemove = (key: string, deps: Dep[]) => {
    for (const d of deps) {
      if (d === "*") wildcards.delete(key);
      else if (d.id !== undefined) {
        removeBucket(byResource, `${d.type}/${d.id}`, key);
        removeBucket(byTypeResources, d.type, key);
      } else {
        removeBucket(byType, d.type, key);
      }
    }
  };
  const storeEntry = (key: string, entry: Entry) => {
    entries.set(key, entry);
    indexAdd(key, entry.deps);
    bytes += entry.bytes;
  };
  /** Requests in flight, with the write sequence number when each was sent. */
  const inflight = new Map<string, { p: Promise<Cached>; seq: number; deps: Dep[]; clients?: ReturnType<typeof clients> }>();
  // A cache miss may serve several callers. Abandon queued work only when
  // every caller is gone. A background load has no caller to disconnect.
  function clients() {
    const controller = new AbortController();
    let count = 0;
    function join(signal?: AbortSignal) {
      count++;
      const leave = () => { if (--count === 0) controller.abort(); };
      if (signal?.aborted) leave();
      else signal?.addEventListener("abort", leave, { once: true });
      return () => signal?.removeEventListener("abort", leave);
    }
    return { join, signal: controller.signal };
  }
  /** Writes since the oldest request in flight was sent (to judge what those requests may have missed). */
  let log: { seq: number; w: CacheWrite }[] = [];
  let seq = 0;
  let bytes = 0;
  const stats = { hits: 0, misses: 0, coalesced: 0, bypassed: 0, stored: 0, evicted: 0, invalidations: 0, dropped: 0, warmed: 0, refreshed: 0, since: new Date().toISOString() };

  /** The hit history of answers a write just dropped, until they are fetched again (bounded). */
  const warmHistory = new Map<string, { hits: number; lastHit: number }>();
  const drop = (k: string) => {
    const e = entries.get(k);
    if (!e) return;
    bytes -= e.bytes; entries.delete(k); indexRemove(k, e.deps);
    if (e.hits) { warmHistory.set(k, { hits: e.hits, lastHit: e.lastHit }); if (warmHistory.size > 5000) warmHistory.delete(warmHistory.keys().next().value!); }
  };
  /** Has a write since `since` possibly changed an answer with these deps? */
  const staleSince = (deps: Dep[], since: number) => {
    if (since >= seq) return false;
    if (!log.length || log[0].seq > since + 1) return true; // the log no longer reaches back that far
    return log.some((l) => l.seq > since && deps.some((d) => affects(d, l.w)));
  };
  const prune = () => {
    let min = seq;
    for (const f of inflight.values()) min = Math.min(min, f.seq);
    if (log.length && log[0].seq <= min) log = log.filter((l) => l.seq > min);
  };

  function record(ws: CacheWrite[]) {
    if (!ws.length) return;
    for (const w of ws) { seq++; if (inflight.size) log.push({ seq, w }); }
    const candidates = new Set<string>(wildcards);
    for (const w of ws) {
      const typeKeys = byType.get(w.type);
      if (typeKeys) for (const k of typeKeys) candidates.add(k);
      if (w.id !== undefined) {
        const resKeys = byResource.get(`${w.type}/${w.id}`);
        if (resKeys) for (const k of resKeys) candidates.add(k);
      } else {
        const allTypeRes = byTypeResources.get(w.type);
        if (allTypeRes) for (const k of allTypeRes) candidates.add(k);
      }
    }
    const warm: [string, Entry][] = [];
    for (const k of candidates) {
      const e = entries.get(k);
      if (e && ws.some((w) => e.deps.some((d) => affects(d, w)))) {
        drop(k); stats.dropped++;
        if (warmOn && e.load && e.hits >= WARM_MIN_HITS && Date.now() - e.lastHit < WARM_WINDOW_MS && warm.length < WARM_MAX_PER_WRITE) warm.push([k, e]);
      }
    }
    stats.invalidations++;
    // Hot answers are fetched again right away (after the caller's write is committed: next tick), so the
    // next reader finds them or joins the request instead of paying a whole miss. Always a fresh read.
    if (warm.length) setTimeout(() => { for (const [k, e] of warm) if (!entries.has(k) && !inflight.has(k)) { stats.warmed++; get(k, e.deps, e.load!).catch(() => {}); } }, 0);
    if (log.length > 50_000) log = log.slice(-25_000); // a request still in flight that old is judged stale
  }
  /** Writes of these types whose resources are not known (the backstop, token records): everything of the type. */
  const wrote = (types: Iterable<string>) => record([...new Set(types)].map((type) => ({ type, unknownBefore: true })));
  /**
   * Writes whose resources are known: `before` and `after` are the resource before and after the
   * write (absent for a create or a delete). An update or delete whose before is not known
   * invalidates everything of its type.
   */
  const wroteResources = (ws: CacheWrite[]) => record(ws);

  /**
   * The answer for `key`: from the cache when still current, else from `load` (coalesced with an
   * identical request in flight). `how` says which.
   */
  async function get(key: string, deps: Dep[], load: (signal?: AbortSignal) => Promise<Cached>, bypass = false, signal?: AbortSignal): Promise<{ value: Cached; how: "hit" | "miss" | "coalesced" | "bypass" }> {
    if (bypass) { stats.bypassed++; return { value: await load(signal), how: "bypass" }; }
    const e = entries.get(key);
    if (e) {
      if (Date.now() - e.at < ttl) {
        entries.delete(key); entries.set(key, e); // most recently used goes last
        stats.hits++;
        // Hits in the recent window (decayed: older than the window starts over).
        e.hits = Date.now() - e.lastHit < WARM_WINDOW_MS ? e.hits + 1 : 1;
        e.lastHit = Date.now();
        if (warmOn && e.load && !e.refreshing && e.hits >= WARM_MIN_HITS && Date.now() - e.at > ttl - REFRESH_AHEAD_MS) refreshAhead(key, e);
        return { value: e.value, how: "hit" };
      }
      drop(key);
    }
    const f = inflight.get(key);
    if (f && !f.clients?.signal.aborted && !staleSince(f.deps, f.seq)) {
      stats.coalesced++;
      const detach = f.clients?.join(signal);
      try { return { value: await f.p, how: "coalesced" }; }
      finally { detach?.(); }
    }
    stats.misses++;
    // A re-fetch keeps the answer's hit history (so a hot answer stays hot across writes).
    const prevHits = warmHistory.get(key)?.hits ?? 0, prevLastHit = warmHistory.get(key)?.lastHit ?? 0;
    warmHistory.delete(key);
    const listeners = signal ? clients() : undefined;
    const detach = listeners?.join(signal);
    const mine = { p: load(listeners?.signal), seq, deps, clients: listeners }; // seq before the request goes out: a write after this may make the answer stale
    inflight.set(key, mine);
    try {
      const value = await mine.p;
      const size = (value.body?.length ?? 0) * 2 + (value.gz?.byteLength ?? 0) + 200;
      if (reusable(value) && size <= maxEntryBytes && !staleSince(deps, mine.seq)) {
        drop(key);
        storeEntry(key, { value, bytes: size, at: Date.now(), deps, load, hits: prevHits, lastHit: prevLastHit });
        stats.stored++;
        for (const k of entries.keys()) { if (bytes <= maxBytes) break; drop(k); stats.evicted++; }
      }
      return { value, how: "miss" };
    } finally {
      detach?.();
      if (inflight.get(key) === mine) inflight.delete(key);
      prune();
    }
  }

  /** Fetch a hot entry again before it expires; the new answer replaces it unless a write made it stale meanwhile. */
  function refreshAhead(key: string, e: Entry) {
    e.refreshing = true;
    const from = seq;
    e.load!().then((value) => {
      const size = (value.body?.length ?? 0) * 2 + (value.gz?.byteLength ?? 0) + 200;
      if (entries.get(key) !== e || !reusable(value) || size > maxEntryBytes || staleSince(e.deps, from)) return;
      drop(key);
      storeEntry(key, { ...e, value, bytes: size, at: Date.now(), refreshing: false });
      stats.refreshed++;
    }, () => {}).finally(() => { e.refreshing = false; });
  }

  /**
   * Keep `value` as the answer for `key` now: for an answer the caller knows is current at this moment
   * (the version a write just made, as HAPI returned it). Any later write that may change it drops it.
   */
  function put(key: string, deps: Dep[], value: Cached) {
    const size = (value.body?.length ?? 0) * 2 + (value.gz?.byteLength ?? 0) + 200;
    drop(key);
    if (!reusable(value) || size > maxEntryBytes) return;
    storeEntry(key, { value, bytes: size, at: Date.now(), deps, hits: 0, lastHit: 0 });
    stats.stored++;
    for (const k of entries.keys()) { if (bytes <= maxBytes) break; drop(k); stats.evicted++; }
  }

  return {
    get, wrote, wroteResources, put,
    // A derived answer (such as a list's total) can be reused while its
    // original entry is still current and writes have not invalidated it.
    revision: () => seq,
    peek: (key: string) => {
      const e = entries.get(key);
      return e && Date.now() - e.at < ttl ? e.value : undefined;
    },
    stats: () => ({ ...stats, entries: entries.size, bytes, maxBytes, inflight: inflight.size, log: log.length, hitRate: stats.hits + stats.misses + stats.coalesced ? +((stats.hits + stats.coalesced) / (stats.hits + stats.misses + stats.coalesced)).toFixed(3) : 0 }),
    clear: () => { seq++; entries.clear(); wildcards.clear(); byType.clear(); byResource.clear(); byTypeResources.clear(); bytes = 0; },
  };
}
export type ReadCache = ReturnType<typeof readCache>;
