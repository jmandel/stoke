// /fhir and /fhir/* routing, search, HAPI fallback, directory caching, and SSE stream route.
// Implements:
//  - R1: zero loopback HTTP on native PG (direct FhirStore/Engine/ScopedService calls), direct shell.index in fhirBaseRoute
//  - R3: async zlib compression (no Bun.gzipSync), no .replaceAll(UPSTREAM) on $directory, structured JSON total parsing
//  - Security #3: strict Origin + Sec-Fetch-Site: same-origin CSRF + JSON Content-Type on /fhir/* writes
//  - Security #8: removes text/html from fromHapi passthrough allowlist
//  - Bug fixes: guarded decodeURIComponent() (400 instead of 500 URIError)
import { unitHomePath } from "../community/unitHome";
import { atIngress, currentClient } from "./ingress";
import { membershipPath } from "../community/membership";
import { contactPath, directoryScope, reviewPath } from "../community/account";
import { describeStoke, stokeOperation } from "../conformance/operations";
import { analytics, analyticsRoot, describeAnalytics } from "../analytics/server";
import { restarting, type requestDrain } from "../serverDrain";
import { startEventPath } from "../engine/service/connectathon";
import { collectionOperation } from "../engine/service/collections";
import { formsDirectoryOperation } from "../engine/service/formsDirectory";
import { isCollection } from "../forms/collection";
import { isPageSubmission } from "../forms/model";
import { hasExpressions } from "../forms/sdc";
import { responseProblems } from "../forms/validateResponse";
import { answerRules, lifecycleProblem } from "../forms/responseLifecycle";
import { maxSearchParameters } from "../engine/query";
import { serializeResource, validateResource } from "../engine/wire";
import { parseJson } from "../engine/wire/codec";
import { DocError } from "../live/server/docs";
import { editDraft } from "../live/server/draftEdit";
import { coordination, designate } from "../ballot/authority";
import { cycleCommand, cycleList } from "../ballot/cycles-operation";
import { ballotCommand, BallotError, ballotAccess, serialize as ballotExclusive, type IO as BallotIO } from "../ballot/operation";
import { draftIdOf } from "../wiki/model";
import { JSON_PATCH_TYPE } from "../patch";
import { queuedSearch, searchConcurrency } from "../searchConcurrency";
import { taskSearchWindow } from "../taskSearchWindow";
import { taskSearchWithTotal } from "../readCacheTotals";
import { cacheWrites, depsOf, hasContinuation, type CacheWrite, type ReadCache } from "../readCache";
import { MAX_IMAGE_BODY } from "../binary/model";
import { type BodyLease, type UploadAdmission, bodyBudget, readLimited, type binaryProxy, type uploadLimits } from "../binary/server";
import { noteCache, serverTiming } from "../opsMetrics";
import { orSearch } from "../orSearch";
import { MAX_BRANCHES } from "../query";
import { scanAll } from "../scan";
import { workspaceAccounts } from "../model";
import type { NativeEngine } from "../engine/proxy";
import type { Live } from "../live/server";
import type { workflowServer } from "../workflow/server";
import { Denied, outcome, type Auth, type Principal } from "./auth";
import { allowedOriginsFor, checkCsrf, checkJsonContentType, jsonNestingExceeds, safeDecodeURIComponent } from "./csrf";
import { GZIP_MIN, acceptsGzip, compressGzip, decompressGzip } from "./compression";
import { createSearchRateLimiter, type RateLimitVerdict } from "./rateLimit";
import type { FhirStore } from "./fhirStore";
import { sanitizePractitioner, type WritePipeline } from "./writeRules";
import type { WikiOps } from "./wikiOps";
import { scopeTag } from "../engine/events/refresh";

const PUBLIC_REFRESH_TAG = scopeTag("public");
const AUTHORITY_REFRESH_TAG = scopeTag("authority");
const DIRECTORY_REFRESH_TAG = scopeTag(directoryScope);

/**
 * Route PG LISTEN/NOTIFY (`stoke_refresh`) tags to global public and community caches.
 * Private scopes (`user:<id>`, `calendar:<id>`, committee/answer scopes)
 * can never affect public-scope `readCache`, `$directory`, `$community`, or `knownPractitioner`.
 */
export function handleRefreshNotification(
  tag: string,
  actions: {
    clearCache: () => void;
    invalidateDirectory: () => void;
    invalidatePractitioner: () => void;
    invalidateCommunity?: () => void;
  },
): "all" | "cache" | "community" | "ignored" {
  if (tag === "reconnect" || tag === PUBLIC_REFRESH_TAG) {
    actions.clearCache();
    actions.invalidateDirectory();
    actions.invalidatePractitioner();
    actions.invalidateCommunity?.();
    return "all";
  }
  if (tag === DIRECTORY_REFRESH_TAG) {
    actions.invalidateCommunity?.();
    return "community";
  }
  if (tag === AUTHORITY_REFRESH_TAG) {
    actions.clearCache();
    return "cache";
  }
  return "ignored";
}

export const MAX_BODY = 2_000_000;
const MAX_SEARCH_BODY = 1_000_000;
export const SEARCH_POST = /^\/fhir\/[A-Z][A-Za-z]+\/_search$/;
export const SCOPED_SEARCH_POST = /^\/fhir\/(?:[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}\/(?:[A-Z][A-Za-z]+|\*)\/)?_search$/;
const DIRECTORY_MS = 5 * 60_000;
const UNSTORED_MIN_COUNT = 100;

/** A failure to reach upstream at all (connection refused or reset, a timeout): answered 503 with Retry-After. */
export const upstreamDown = (e: unknown) =>
  /ECONNRESET|ECONNREFUSED|ConnectionRefused|ConnectionClosed|socket connection was closed|Timeout|timed out|EPIPE|FailedToOpenSocket/i.test(
    `${(e as any)?.code ?? ""} ${(e as any)?.name ?? ""} ${(e as Error)?.message ?? ""}`,
  );

export interface FhirRouteDeps {
  store: FhirStore;
  native?: NativeEngine;
  auth: Auth;
  cache: ReadCache;
  cacheOn: boolean;
  publicBase: () => string;
  publicUrl: string;
  extraOrigins: string[];
  ballotDemo: boolean;
  accounts: (req: Request, body: string) => Response;
  outlineJson: (spaceId: string) => Promise<string>;
  read: (path: string) => Promise<any>;
  readCached: (path: string, fresh?: boolean) => Promise<any>;
  primeCurrent: (resource: any) => void;
  updateViews: (changes: CacheWrite[]) => void;
  pipeline: WritePipeline;
  wikiOps: WikiOps;
  workflows: ReturnType<typeof workflowServer>;
  live: Live;
  binary: ReturnType<typeof binaryProxy>;
  uploads: ReturnType<typeof uploadLimits>;
  clientIp: (req: Request) => string | undefined;
  requests: ReturnType<typeof requestDrain>;
  serveIndex: (req: Request) => Response | Promise<Response>;
  searchRateLimiter?: { check: (ip: string | undefined, cost?: number) => RateLimitVerdict };
  practitionerRateLimiter?: { check: (ip: string | undefined, cost?: number) => RateLimitVerdict };
  submissionRateLimiter?: { check: (ip: string | undefined, cost?: number) => RateLimitVerdict };
}

/** Rate-limit cost of a Binary search or history, next to 1 for an ordinary search. */
const BINARY_LIST_COST = 20;

export function createFhirRouter(d: FhirRouteDeps) {
  const bodies = bodyBudget(Number(process.env.STOKE_BODY_BUDGET ?? 24_000_000));
  const runSearch = searchConcurrency();
  const searchRateLimit = d.searchRateLimiter ?? createSearchRateLimiter();
  const practitionerRateLimit =
    d.practitionerRateLimiter ??
    createSearchRateLimiter({
      ratePerSec: Number(process.env.STOKE_PRACTITIONER_RATE_PER_SEC ?? 0.2),
      burst: Number(process.env.STOKE_PRACTITIONER_BURST ?? 10),
      bypassLoopback: false,
    });
  // Responses to public forms, the one thing anyone can save without an account. The burst
  // lets a room full of people behind one address answer the same survey.
  const submissionRateLimit =
    d.submissionRateLimiter ??
    createSearchRateLimiter({
      ratePerSec: Number(process.env.STOKE_SUBMISSION_RATE_PER_SEC ?? 0.5),
      burst: Number(process.env.STOKE_SUBMISSION_BURST ?? 60),
    });
  const searchStats = {
    unstored: 0,
    retried: 0,
    totalsReused: 0,
    totalsRetried: 0,
    windowsBuilt: 0,
    windowsReused: 0,
    windowsRetried: 0,
  };

  const originsFor = (req: Request) => allowedOriginsFor(req, [d.publicUrl, ...d.extraOrigins]);

  /** Send a FHIR response to the browser, rewriting external upstream URLs only when needed. */
  function fhirResponse(body: any, status: number, headers = new Headers()) {
    const out = new Headers();
    const targetBase = `${d.publicBase()}/fhir`;
    const needRewrite = d.store.base !== targetBase;
    headers.forEach((v, k) => {
      if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) return;
      out.set(k, needRewrite ? v.replace(d.store.base, targetBase) : v);
    });
    out.set("access-control-allow-origin", "*");
    out.set("access-control-expose-headers", "etag, location, content-location, last-modified");
    out.set("x-content-type-options", "nosniff");
    const text =
      body == null
        ? ""
        : typeof body === "string"
          ? body
          : typeof body === "object" && typeof body.resourceType === "string"
            ? serializeResource(body)
            : JSON.stringify(body);
    const outText = needRewrite && text.includes(d.store.base) ? text.replaceAll(d.store.base, targetBase) : text;
    return new Response(outText, { status, headers: out });
  }

  let directory: { json?: string; byId?: Map<string, any>; at: number; pending?: Promise<{ json: string; byId: Map<string, any> }> } | undefined;
  function invalidateDirectory() {
    directory = undefined;
  }

  function loadDirectory(): Promise<{ json: string; byId: Map<string, any> }> {
    const fresh = directory?.json !== undefined && directory.byId !== undefined && Date.now() - directory.at < DIRECTORY_MS;
    if (fresh) return Promise.resolve({ json: directory!.json!, byId: directory!.byId! });
    if (!directory?.pending) {
      const pending = (async () => {
        let people: any[];
        if (d.native?.sharedReads) {
          people = [];
          const { scanCurrent } = await import("../engine/current");
          await scanCurrent(d.native.sharedReads.db, d.native.sharedReads.access, "Practitioner", (r) => people.push(r));
          people.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        } else {
          people = await scanAll("Practitioner?_count=1000&_elements=active,meta,name,photo,extension,telecom", d.read);
        }
        const accounts = workspaceAccounts(people);
        const byId = new Map<string, any>(accounts.map((u: any) => [u.id, u]));
        return { json: JSON.stringify(accounts), byId };
      })();
      const prev = directory?.json !== undefined && directory.byId !== undefined ? { json: directory.json, byId: directory.byId } : undefined;
      directory = { json: prev?.json, byId: prev?.byId, at: directory?.at ?? 0, pending };
      pending.then(
        (res) => {
          if (directory?.pending === pending) directory = { json: res.json, byId: res.byId, at: Date.now() };
        },
        () => {
          if (directory?.pending === pending) directory = prev ? { json: prev.json, byId: prev.byId, at: Date.now() } : undefined;
        },
      );
    }
    return directory.json !== undefined && directory.byId !== undefined
      ? Promise.resolve({ json: directory.json, byId: directory.byId })
      : directory.pending!;
  }

  function directoryJson(): Promise<string> {
    return loadDirectory().then((d) => d.json);
  }
  function directoryUser(id: string): Promise<any | undefined> {
    return loadDirectory().then((d) => d.byId.get(id));
  }

  /**
   * External HAPI unstored search probe (legacy non-native mode only).
   * Uses structured JSON parsing instead of regex `"total"` extraction.
   */
  async function searchFromHapi(path: string, headers: Headers): Promise<Response> {
    const [pathname, query = ""] = path.split("?");
    const params = new URLSearchParams(query);
    const count = Number(params.get("_count"));
    const countOnly = params.get("_summary") === "count";
    if (!/^[A-Z][A-Za-z]+$/.test(pathname) || !(count > 0 && count <= 1000) || (count < UNSTORED_MIN_COUNT && !countOnly)) {
      return fromHapi(path, headers);
    }
    const h = new Headers(headers);
    h.set("cache-control", `no-store, max-results=${count}`);
    const res = await fromHapi(path, h);
    if (res.status !== 200) return fromHapi(path, headers);
    const text = await res.text();
    let total: number | undefined;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.resourceType === "Bundle" && typeof parsed.total === "number" && Number.isSafeInteger(parsed.total)) {
        total = parsed.total;
      }
    } catch {
      total = undefined;
    }
    if (!countOnly && (total === undefined || total >= count)) {
      searchStats.retried++;
      return fromHapi(path, headers);
    }
    searchStats.unstored++;
    return new Response(text, { status: res.status, headers: res.headers });
  }

  /**
   * Forward a request to the backing FhirStore (in-process Engine on native PG, or external HAPI).
   * Security #8: text/html is NOT in the passthrough allowlist — non-JSON/XML responses are
   * served strictly as application/octet-stream attachments with sandbox CSP.
   */
  async function fromHapi(path: string, headers: Headers, method = "GET", body?: string): Promise<Response> {
    const long = !d.store.native && method === "GET" && path.length > 6000 && /^[A-Z][A-Za-z]+\?/.test(path);
    const r = long
      ? await d.store.fetch(`${path.slice(0, path.indexOf("?"))}/_search`, {
          method: "POST",
          headers: (() => {
            const h = new Headers(headers);
            h.set("content-type", "application/x-www-form-urlencoded");
            return h;
          })(),
          body: path.slice(path.indexOf("?") + 1),
        })
      : await d.store.fetch(path, { method, headers, body });

    if (method === "GET" && /^metadata(\?|$)/.test(path) && r.ok && /json/.test(r.headers.get("content-type") ?? "")) {
      const cs = await r.json();
      describeStoke(cs, process.env.STOKE_DEMO === "1");
      cs.patchFormat = [JSON_PATCH_TYPE, "application/fhir+json"];
      cs.software = { name: "Stoke", ...(cs.software?.name ? { version: `on ${cs.software.name} ${cs.software.version ?? ""}`.trim() } : {}) };
      cs.implementation = {
        ...(cs.implementation || {}),
        description: `Stoke (${d.publicBase()}); guide for agents: ${d.publicBase()}/llms.txt`,
        url: `${d.publicBase()}/fhir`,
      };
      if (analyticsRoot) for (const rest of cs.rest || []) if (rest.mode === "server") describeAnalytics(rest);
      for (const rest of cs.rest || []) {
        rest.documentation = `Stoke: a workspace that lives in FHIR, on this server. Access depends on the resource and caller. Agents: start at ${d.publicBase()}/llms.txt (full guide ${d.publicBase()}/llms-full.txt).`;
      }
      return fhirResponse(cs, 200, new Headers({ "content-type": r.headers.get("content-type")! }));
    }

    // Security #8: Only allow FHIR/plain JSON and XML passthrough. NEVER pass through text/html!
    if (!/^application\/(fhir\+)?(json|xml)\b/i.test(r.headers.get("content-type") ?? "application/json")) {
      return new Response(method === "HEAD" ? null : await r.arrayBuffer(), {
        status: r.status,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": "attachment",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
          "access-control-allow-origin": "*",
        },
      });
    }
    const out = new Headers();
    for (const h of ["content-type", "etag", "last-modified", "location", "content-location"]) {
      const v = r.headers.get(h);
      if (v) out.set(h, v);
    }
    if (/xml\b/i.test(out.get("content-type") ?? "")) {
      out.set("content-security-policy", "default-src 'none'; sandbox");
      out.set("x-content-type-options", "nosniff");
    }
    out.set("cache-control", "private, no-cache");
    return fhirResponse(await r.text(), r.status, out);
  }

  async function searchByPost(req: Request, lease?: BodyLease): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.includes("//")) {
      return fhirResponse(
        outcome("invalid", "Malformed path"),
        400,
        new Headers({ "content-type": "application/fhir+json" }),
      );
    }
    if (req.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") {
      return fhirResponse(
        outcome("not-supported", "POST _search takes a form body (application/x-www-form-urlencoded)"),
        415,
        new Headers({ "content-type": "application/fhir+json" }),
      );
    }
    const read = await readLimited(req, MAX_SEARCH_BODY, lease);
    if ("refused" in read) {
      if (read.refused === "busy") {
        return fhirResponse(
          outcome("transient", "The server is busy receiving other large requests; retry in a few seconds"),
          503,
          new Headers({ "content-type": "application/fhir+json", "retry-after": "2" }),
        );
      }
      return fhirResponse(
        outcome("too-costly", `A search body is limited to ${MAX_SEARCH_BODY} bytes`),
        413,
        new Headers({ "content-type": "application/fhir+json" }),
      );
    }
    const params = new URLSearchParams(url.search);
    for (const [k, v] of new URLSearchParams(read.text)) params.append(k, v);
    if (params.size > maxSearchParameters) {
      return fhirResponse(
        outcome("too-costly", `A search is limited to ${maxSearchParameters} parameters`),
        422,
        new Headers({ "content-type": "application/fhir+json" }),
      );
    }
    const headers = new Headers();
    for (const h of ["accept", "accept-encoding", "cache-control", "prefer", "authorization", "x-stoke-acting-as", "x-stoke-time", "cookie"]) {
      const v = req.headers.get(h);
      if (v !== null) headers.set(h, v);
    }
    const path = url.pathname.slice(0, -"/_search".length);
    return proxyRequest(new Request(`${url.origin}${path}?${params}`, { method: "GET", headers, signal: req.signal }));
  }

  function proxy(req: Request): Promise<Response> {
    return atIngress(req, d.clientIp, async () => {
      if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return proxyRequest(req);
      const lease = bodies.lease();
      try {
        if (req.method === "POST") {
          const path = new URL(req.url).pathname;
          if (SEARCH_POST.test(path) || (d.native?.service && SCOPED_SEARCH_POST.test(path))) return await searchByPost(req, lease);
        }
        return await proxyRequest(req, lease);
      } finally {
        lease.release();
      }
    });
  }

  /** Why a bearer credential may not use Subscriptions, or undefined if it may. Fails closed. */
  async function subscriptionGrant(req: Request, p?: Principal): Promise<Response | undefined> {
    const refuse = (status: number, code: string, text: string) =>
      fhirResponse(outcome(code, text), status, new Headers({ "content-type": "application/fhir+json" }));
    try {
      const { agent, method } = p ?? (await d.auth.principal(req));
      if (agent ? agent.scope.kind === "account" : method !== "token") return undefined;
      return refuse(403, "forbidden", "This agent token is limited to part of the workspace and cannot use Subscriptions");
    } catch (e) {
      if (e instanceof Denied) return refuse(e.status, e.code, e.message);
      return refuse(503, "transient", "Could not establish who this request acts as; nothing was done");
    }
  }

  async function proxyRequest(req: Request, lease?: BodyLease): Promise<Response> {
    const client = currentClient();
    const reqIp = client?.ip;
    const hasForwardingHeaders = client?.forwarded ?? false;
    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          "access-control-allow-headers":
            "accept, content-type, if-match, if-none-match, if-none-exist, x-stoke-collection-version, prefer, cache-control, x-stoke-acting-as, x-stoke-restore-from, x-stoke-doc-lineage, authorization, last-event-id",
          "access-control-expose-headers": "etag, location, content-location, last-modified",
          "access-control-max-age": "86400",
        },
      });
    }
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/fhir\/?/, "") + url.search;
    const refuse = (status: number, code: string, text: string, errPath?: string) =>
      fhirResponse(outcome(code, text, errPath), status, new Headers({ "content-type": "application/fhir+json" }));
    const throttled = (message: string, retryAfterSec?: number): Response => {
      const r = refuse(429, "throttled", message);
      if (retryAfterSec !== undefined) r.headers.set("retry-after", String(retryAfterSec));
      return r;
    };
    if (url.pathname.includes("//")) {
      return refuse(400, "invalid", "Malformed path");
    }
    const pageOp = /^Composition\/([A-Za-z0-9.-]{1,64})\/\$(render|tick|rename|move|archive|restore)(?:\?(.*))?$/.exec(path);

    // Guard decodeURIComponent() against malformed `%` escapes in both path and query (400 instead of 500 URIError).
    if (safeDecodeURIComponent(url.pathname) === undefined) {
      return refuse(400, "invalid", "Malformed URL encoding in path");
    }
    const decodedSearch = safeDecodeURIComponent(url.search);
    if (decodedSearch === undefined) {
      return refuse(400, "invalid", "Malformed URL encoding in query string");
    }
    if (/jft_|access_token=/i.test(decodedSearch)) {
      return refuse(400, "security", "Send agent tokens only in the Authorization header, never in the URL");
    }

    const isWriteMethod = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    const operationPath = url.pathname.slice("/fhir/".length);
    const isReadOnlyPost =
      req.method === "POST" &&
      (pageOp?.[2] === "render" ||
        /^[A-Z][A-Za-z]+(\/[A-Za-z0-9.-]{1,64})?\/\$validate(\?|$)/.test(path) ||
        /^Task(?:\/[A-Za-z0-9.-]{1,64})?\/\$populate(?:\?|$)/.test(path));

    // Security #3: Enforce strict CSRF (Origin + Sec-Fetch-Site: same-origin) and JSON Content-Type
    // on ALL mutating /fhir/* requests before dispatching to any handler.
    if (isWriteMethod && !isReadOnlyPost) {
      const csrfErr = checkCsrf(req, originsFor(req));
      if (csrfErr) return refuse(403, "forbidden", csrfErr);
      const isEmptyOk =
        req.method === "DELETE" ||
        (req.method === "POST" &&
          (/^Composition\/[A-Za-z0-9.-]{1,64}\/\$publish$/.test(path) ||
            /^Subscription\/[A-Za-z0-9.-]{1,64}\/\$(status|events|binding-token)$/.test(operationPath)));
      const hasBody = Number(req.headers.get("content-length") ?? 0) > 0;
      const ctErr = checkJsonContentType(req, {
        allowPatch: req.method === "PATCH",
        allowEmpty: isEmptyOk,
        hasBody,
      });
      if (ctErr) return refuse(415, "not-supported", ctErr);
    }

    const scoped = d.native?.service;
    const scopedGet = (pathname: string) => d.native!.scopedGet(pathname);

    if (
      scoped &&
      ((req.method === "GET" && operationPath === "metadata") ||
        (scoped.contactsEnabled &&
          (contactPath.test(operationPath) ||
            reviewPath.test(operationPath) ||
            unitHomePath.test(operationPath) ||
            membershipPath.test(operationPath))))
    ) {
      const { signed, actor, method } = d.auth.stewardClaim(req);
      if (req.method === "POST") {
        const payload = await readLimited(req, 16384, lease);
        if ("refused" in payload) return refuse(413, "too-costly", "Request body too large");
        req = new Request(req.url, { method: "POST", headers: req.headers, body: payload.text, signal: req.signal });
      }
      const result = await scoped.handle(req, actor, method, signed?.githubId);
      if (result.ok && req.method === "POST") {
        if (unitHomePath.test(operationPath)) d.cache.wrote(["Organization", "Group", "Provenance"]);
        if (membershipPath.test(operationPath)) d.cache.wrote(["PractitionerRole", "Provenance"]);
      }
      return result;
    }

    if (scoped && req.headers.has("authorization") && /^Composition(?:\/|$)/.test(operationPath)) {
      try {
        const editing = operationPath.endsWith("/$edit-draft") && !url.search && (req.method === "GET" || req.method === "POST");
        const input = editing && req.method === "POST" ? await readLimited(req, 512_000, lease) : undefined;
        if (input && "refused" in input) return refuse(413, "too-costly", "Edit a shorter passage");
        const editPage = editing ? /^Composition\/([a-zA-Z0-9.-]{1,64})\/\$edit-draft$/.exec(operationPath)?.[1] : undefined;
        const grant = await scoped.draftAgent(req, editPage);
        if (editing && !grant) return refuse(403, "forbidden", "A draft grant is required");
        if (grant && grant.agent.scope.kind === "draft") {
          const page = "Composition/" + grant.agent.scope.id;
          const draft = "Composition/" + draftIdOf(grant.agent.scope.id);
          if (editing && operationPath === page + "/$edit-draft") {
            const p = { practitioner: grant.practitioner, method: grant.method, agent: grant.agent, tokenId: grant.agent.token };
            if (input) {
              const why = await d.wikiOps.mayWriteDoc(p, draft, true);
              if (why) return refuse(403, "forbidden", why);
            }
            return await editDraft(d.live.docs, p, grant.snapshot, input?.text, (body, headers) =>
              d.pipeline.write(new Request(req.url, { method: "PUT", headers }), draft, body, p),
            );
          }
          if (req.method === "GET") {
            if (operationPath === page + "/$render" && (!url.search || url.search === "?draft=true")) {
              return await d.wikiOps.renderPage(grant.agent.scope.id, url.searchParams.get("draft") === "true", {});
            }
            if (
              (!url.search && (operationPath === page || operationPath === draft)) ||
              (operationPath === "Composition" &&
                url.searchParams.size === 1 &&
                url.searchParams.get("_id") === draftIdOf(grant.agent.scope.id))
            ) {
              const headers = new Headers(req.headers);
              headers.delete("authorization");
              return await scoped.handle(new Request(req.url, { headers, signal: req.signal }));
            }
          }
          if (
            req.method !== "PUT" ||
            operationPath !== draft ||
            url.search ||
            ["x-stoke-time", "x-stoke-doc-lineage", "x-stoke-restore-from", "if-none-exist"].some((h) => req.headers.has(h))
          ) {
            return refuse(403, "forbidden", "This token can only save its shared draft");
          }
          const payload = await readLimited(req, MAX_BODY, lease);
          if ("refused" in payload) return refuse(413, "too-costly", "Request body too large");
          if (jsonNestingExceeds(payload.text)) {
            return refuse(400, "structure", "JSON nesting limit exceeded");
          }
          let json;
          try {
            json = JSON.parse(payload.text);
          } catch {
            return refuse(400, "structure", "Expected a draft Composition");
          }
          return await d.pipeline.write(req, draft, json, grant);
        }
      } catch (e) {
        if (e instanceof Denied) return refuse(e.status, e.code, e.message);
        if (e instanceof DocError) return refuse(e.status, e.code, e.message);
        if (e instanceof d.native!.SearchError) return refuse(e.status, "processing", e.message);
        return refuse(503, "transient", "Check the shared draft before retrying");
      }
    }

    const isLivePath =
      /^Subscription(?:Topic)?(?:\/|$|\?)/.test(operationPath) || operationPath === "$process-message";
    if (
      !d.native &&
      req.method === "GET" &&
      (url.searchParams.getAll("_type").some((t) => t.split(",").includes("Subscription")) ||
        operationPath === "_history" ||
        operationPath.startsWith("Subscription/_history"))
    ) {
      return refuse(403, "forbidden", "Subscription resources are private");
    }
    // Subscriptions belong to the token's owner, and the live service authorizes by
    // owner alone. A token limited to some issues, a draft, a form or a space must not
    // reach the owner's other Subscriptions, so refuse it before dispatch.
    if (req.headers.has("authorization") && /^Subscription(?:\/|$)/.test(operationPath)) {
      const refused = await subscriptionGrant(req);
      if (refused) return refused;
    }
    const isValidateOp =
      req.method === "POST" && /^[A-Z][A-Za-z]+(\/[A-Za-z0-9.-]{1,64})?\/\$validate(\?|$)/.test(path);
    const isPublicProxyOp =
      /^\/fhir\/(?:\$sql-(?:run|export)$|(?:ViewDefinition|Library)\/analytics-)/.test(url.pathname) ||
      (req.method === "GET" && operationPath === "Practitioner/$directory") ||
      (req.method === "GET" && /^Group\/[A-Za-z0-9.-]{1,64}\/\$outline$/.test(operationPath)) ||
      ((req.method === "GET" || req.method === "POST") && pageOp?.[2] === "render") ||
      (Boolean(d.native) && isValidateOp);
    if (scoped && req.headers.has("authorization") && !isLivePath && !isPublicProxyOp) {
      if (req.method === "POST") {
        const payload = await readLimited(req, MAX_BODY, lease);
        if ("refused" in payload) return refuse(413, "too-costly", "Request body too large");
        return scoped.handle(new Request(req.url, { method: "POST", headers: req.headers, body: payload.text, signal: req.signal }));
      }
      return scoped.handle(req);
    }

    const reading = req.method === "GET" || req.method === "HEAD";
    const binaryPath = reading && /^\/fhir\/Binary(?:\/|$)/.test(url.pathname);
    // A page can show many images, so reading one file is not rate limited. Searches and
    // history return many files in one response and cost more than other searches.
    const binaryRead = binaryPath && /^\/fhir\/Binary\/(?!_)[A-Za-z0-9.-]{1,64}$/.test(url.pathname);
    const binaryList = binaryPath && /^\/fhir\/Binary(?:\/[A-Za-z0-9.-]{1,64})?(?:\/_history)?\/?$/.test(url.pathname);
    // The history of the whole system, or of a type, is as large: the system's includes file contents.
    const wideHistory = reading && /^\/fhir\/(?:[A-Z][A-Za-z]+\/)?_history\/?$/.test(url.pathname);
    // So is a search of the whole system, unless it names only other types.
    const types = url.searchParams.getAll("_type").flatMap((t) => t.split(",")).map((t) => t.trim()).filter(Boolean);
    const systemSearch = reading && /^\/fhir\/?$/.test(url.pathname) && Boolean(url.search) && (!types.length || types.includes("Binary"));
    const checkAnonGetSearchRate = (): Response | undefined => {
      if ((!reading && !isReadOnlyPost) || binaryRead) return undefined;
      const isExpensiveSearch =
        Boolean(url.search) ||
        /\/\$/.test(url.pathname) ||
        /\/_history(?:\/|$)/.test(url.pathname) ||
        /^\/fhir\/[A-Z][A-Za-z]+\/?$/.test(url.pathname);
      if (!isExpensiveSearch) return undefined;
      const cost = pageOp?.[2] === "render" || /\/\$validate$/.test(url.pathname) ? 6 : binaryList || wideHistory || systemSearch ? BINARY_LIST_COST : /(?:^|[?&])(?:_content|_text|_filter)=/i.test(url.search) ? 2 : 1;
      const verdict = searchRateLimit.check(reqIp, cost, { hasForwardingHeaders });
      return verdict.allowed ? undefined : throttled("Too many search requests; please retry shortly.", verdict.retryAfterSec);
    };
    let p: Principal;
    try {
      if (scoped && (binaryPath || (req.method === "GET" && (scopedGet(url.pathname) || collectionOperation.test(operationPath) || formsDirectoryOperation.test(operationPath))))) {
        if (req.headers.get("x-stoke-time")) return refuse(403, "forbidden", "X-Stoke-Time requires the import credential");
        const claim = d.auth.browserClaim(req);
        const cookie = req.headers.get("cookie") ?? "";
        const isAnonPublic =
          req.method === "GET" &&
          !binaryPath &&
          !claim &&
          !cookie.includes("stoke_session=") &&
          !req.headers.has("authorization") &&
          !req.headers.has("x-stoke-acting-as");
        // Rate-limit ALL unauthenticated GET searches (!claim), regardless of junk
        // stoke_session / X-Stoke-Acting-As headers that fail verification.
        if (!claim) {
          const limited = checkAnonGetSearchRate();
          if (limited) return limited;
        }
        if (isAnonPublic && d.cacheOn && !/no-store/i.test(req.headers.get("cache-control") ?? "")) {
          const deps = depsOf(path) ?? (["*"] as const);
          const prefer = (req.headers.get("prefer") ?? "").trim().toLowerCase();
          const cacheKey = `public-scoped\n${url.pathname}${url.search}\n${req.headers.get("accept") ?? ""}\n${prefer}`;
          const { value } = await d.cache.get(cacheKey, deps, async () => {
            const res = await scoped.handle(req, undefined, undefined);
            const body = await res.text();
            const hdrs = [...res.headers].filter(([k]) => !["cache-control", "content-encoding", "content-length"].includes(k.toLowerCase()));
            if (res.status === 200) {
              const etag = 'W/"' + new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 24) + '"';
              hdrs.push(["etag", etag]);
            }
            return body.length >= GZIP_MIN
              ? { status: res.status, headers: hdrs, gz: await compressGzip(body), transient: hasContinuation(body) }
              : { status: res.status, headers: hdrs, body, transient: hasContinuation(body) };
          });
          const outHeaders = new Headers(value.headers);
          if (value.status === 200) {
            outHeaders.set("cache-control", "public, max-age=15, stale-while-revalidate=60");
            outHeaders.set("vary", "Cookie, Authorization, X-Stoke-Acting-As, Accept-Encoding, Prefer");
            const etag = outHeaders.get("etag");
            if (etag && req.headers.get("if-none-match") === etag) {
              return new Response(null, { status: 304, headers: outHeaders });
            }
          } else {
            outHeaders.set("cache-control", "private, no-store");
          }
          if (value.gz && acceptsGzip(req)) {
            outHeaders.set("content-encoding", "gzip");
            return new Response(value.gz as Uint8Array<ArrayBuffer>, { status: value.status, headers: outHeaders });
          }
          return new Response(value.body ?? (value.gz ? await decompressGzip(value.gz) : ""), { status: value.status, headers: outHeaders });
        }
        return scoped.handle(req, claim && "Practitioner/" + claim.id, claim?.method);
      }
      p = await d.auth.principal(req);
      if (!p.practitioner) {
        const limited = checkAnonGetSearchRate();
        if (limited) return limited;
      }
    } catch (e) {
      if (e instanceof Denied) return refuse(e.status, e.code, e.message);
      return refuse(503, "transient", "Could not establish who this request acts as; nothing was done");
    }

    const op = req.method === "GET" && stokeOperation(url.pathname, process.env.STOKE_DEMO === "1");
    if (op) return fhirResponse(op, 200, new Headers({ "content-type": "application/fhir+json" }));
    if (/^\/fhir\/(?:\$sql-(?:run|export)$|(?:ViewDefinition|Library)\/analytics-)/.test(url.pathname)) {
      return analytics(req, d.publicBase(), analyticsRoot, d.read, {
        clientIp: reqIp,
        authenticated: Boolean(p.practitioner),
        principal: p.practitioner,
      });
    }

    const participantRequest = (request: Request) => {
      if (!p.practitioner || (p.method !== "picked" && p.method !== "github")) {
        return refuse(401, "login", "Choose an account");
      }
      return scoped!.handle(request, "Practitioner/" + p.practitioner, p.method);
    };
    if (scoped && operationPath === "Basic/$tracker-rules") return participantRequest(req);

    const popOp = req.method === "GET" && /^Task\/(?:([A-Za-z0-9.-]{1,64})\/)?\$populate$/.exec(url.pathname.replace(/^\/fhir\/?/, ""));
    if (popOp) {
      try {
        if (scoped?.trackerIntake && !popOp[1]) return await participantRequest(req);
        if (scoped && popOp[1]) return await d.native!.populate(popOp[1], Object.fromEntries(url.searchParams), p.practitioner);
        return await d.workflows.populate(popOp[1], Object.fromEntries(url.searchParams), p);
      } catch (e) {
        if (e instanceof Denied) return refuse(e.status, e.code, e.message);
        if (d.native && e instanceof d.native.SearchError) return refuse(e.status, "invalid", e.message);
        console.error("$populate failed:", (e as Error)?.message);
        return refuse(500, "exception", "The form could not be pre-filled");
      }
    }

    if (req.method === "GET" && url.pathname.replace(/^\/fhir\/?/, "") === "Task/$or") {
      if (d.native) {
        // R1: Dispatch Task/$or directly in-process via FhirStore (zero loopback HTTP!).
        const result = await d.store.fetch("Task/$or" + url.search, { headers: { accept: "application/fhir+json" } });
        return fhirResponse(
          await result.text(),
          result.status,
          new Headers({ "content-type": "application/fhir+json", "cache-control": "no-store" }),
        );
      }
      const branches = url.searchParams.getAll("branch");
      if (
        !branches.length ||
        branches.length > MAX_BRANCHES ||
        branches.some((b) => !/^Task\?[^#]*$/.test(b) || /[?&]_(sort|count|elements|include|revinclude)=/.test(b))
      ) {
        return refuse(400, "invalid", "Task/$or takes 1 to 24 branch=Task?… searches (no _sort, _count or _elements of their own)");
      }
      const count = Math.max(1, Math.min(500, Number(url.searchParams.get("_count")) || 50));
      const offset = Math.max(0, Number(url.searchParams.get("_offset")) || 0);
      if (!Number.isSafeInteger(count) || !Number.isSafeInteger(offset)) {
        return refuse(400, "invalid", "Expected integer page size and offset");
      }
      const sort = url.searchParams.get("_sort") || "-_lastUpdated";
      try {
        const useCache = d.cacheOn && !req.headers.get("cache-control")?.includes("no-store");
        const out = await orSearch(
          {
            async get(qPath) {
              const r = await d.readCached(qPath, !useCache);
              if (!r) throw new Error("A branch of the search could not be read.");
              return r;
            },
            async sortedIds(load) {
              if (!useCache) return load();
              const key = "union\n" + JSON.stringify([branches, sort]);
              const deps = branches.flatMap((branch) => depsOf(branch) ?? ["*" as const]);
              const { value } = await d.cache.get(key, deps, async () => ({
                status: 200,
                headers: [],
                body: JSON.stringify(await load()),
              }));
              return JSON.parse(value.body!);
            },
          },
          branches,
          sort,
          count,
          offset,
          url.searchParams.get("_total") === "accurate",
        );
        return fhirResponse(out.bundle, 200, new Headers({ "content-type": "application/fhir+json" }));
      } catch (e) {
        console.error("$or failed:", (e as Error)?.message);
        return refuse(500, "exception", `The search could not be run: ${(e as Error)?.message}`);
      }
    }

    if (req.method === "GET" && url.pathname.replace(/^\/fhir\/?/, "") === "Practitioner/$directory") {
      try {
        // R3: Avoid full-string .replaceAll(UPSTREAM, ...) on every $directory request.
        const rawDir = await directoryJson();
        const dirText =
          !d.store.native && rawDir.includes(d.store.base)
            ? rawDir.replaceAll(d.store.base, `${d.publicBase()}/fhir`)
            : rawDir;
        const response = d.accounts(req, dirText);
        if (p.method === "github" && p.practitioner) {
          response.headers.set("x-stoke-signed-practitioner", p.practitioner);
          response.headers.set("cache-control", "private, no-store");
        }
        return response;
      } catch (e) {
        console.error("$directory failed:", (e as Error)?.message);
        return refuse(503, "transient", "The account list could not be read");
      }
    }

    const outlineOp = req.method === "GET" && /^Group\/([A-Za-z0-9.-]{1,64})\/\$outline$/.exec(url.pathname.replace(/^\/fhir\/?/, ""));
    if (outlineOp) {
      if (scoped) {
        try {
          const json = await scoped.outlineJson(outlineOp[1], p.agent ? undefined : p.practitioner && "Practitioner/" + p.practitioner);
          const etag = 'W/"' + new Bun.CryptoHasher("sha256").update(json).digest("hex").slice(0, 24) + '"';
          const isAnon = !p.practitioner && !(req.headers.get("cookie") ?? "").includes("stoke_session=") && !req.headers.has("authorization") && !req.headers.has("x-stoke-acting-as");
          const headers = {
            "cache-control": isAnon ? "public, max-age=30, stale-while-revalidate=120" : "private, no-cache",
            vary: "Cookie, Authorization, X-Stoke-Acting-As, Accept-Encoding",
            "content-type": "application/json",
            etag,
          };
          if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
          return new Response(json, { headers });
        } catch (e) {
          if (e instanceof d.native!.SearchError) return refuse(e.status, "processing", e.message);
          return refuse(500, "exception", "Outline unavailable");
        }
      }
      try {
        return fhirResponse(await d.outlineJson(outlineOp[1]), 200, new Headers({ "content-type": "application/json", "cache-control": "no-cache" }));
      } catch (e) {
        console.error("$outline failed:", (e as Error)?.message);
        return refuse(503, "transient", "The page outline could not be read");
      }
    }

    if (pageOp?.[2] === "render" && (req.method === "GET" || req.method === "POST")) {
      try {
        return await d.wikiOps.renderPage(pageOp[1], /(^|&)draft=true(&|$)/.test(pageOp[3] ?? ""), p);
      } catch (e) {
        if (e instanceof Denied) return refuse(e.status, e.code, e.message);
        console.error("$render failed:", (e as Error)?.message);
        return refuse(500, "exception", "The page could not be rendered");
      }
    }

    const ballotUser = !p.agent && p.method !== "import" ? p.practitioner : undefined;
    const ballotIO: BallotIO = {
      read: d.read,
      coordinate: d.native?.coordinateBallot,
      send: (writes) => d.pipeline.send(writes as any, p, writes.length === 1),
    };
    if (
      d.ballotDemo &&
      req.method === "GET" &&
      ["Basic/$cycles", "Basic/$ballot-roles", "Basic/$ballot-roles?context=issue", "Basic/$ballot-seats"].includes(path)
    ) {
      if (!ballotUser && path !== "Basic/$cycles") return refuse(403, "forbidden", "Choose a demo participant.");
      const user = ballotUser ?? "";
      try {
        const data =
          path === "Basic/$cycles"
            ? await cycleList(user, ballotIO)
            : path === "Basic/$ballot-seats"
              ? await coordination(user, d.read, Date.now())
              : await ballotAccess(user, d.read, path === "Basic/$ballot-roles?context=issue");
        return Response.json(data, { headers: { "cache-control": "private, no-store" } });
      } catch {
        return refuse(503, "exception", "Ballot data could not be read.");
      }
    }

    const liveResponse = await d.live.route(req, path, p, reqIp, lease);
    if (liveResponse) return fhirResponse(await liveResponse.text(), liveResponse.status, liveResponse.headers);

    if (/\$binary-access/.test(path)) {
      return refuse(403, "forbidden", "$binary-access-read and $binary-access-write are not available; read images as GET /fhir/Binary/<id>");
    }
    const image = await d.binary.serve(req, path);
    if (image) return image;

    const headers = new Headers();
    for (const h of ["accept", "content-type", "prefer", "cache-control"]) {
      const v = req.headers.get(h);
      if (v) headers.set(h, v);
    }

    let body: string | undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const upload = req.method === "POST" && path === "Binary";
      if (upload && !/json/.test(req.headers.get("content-type") ?? "")) {
        return refuse(415, "not-supported", "POST Binary takes a FHIR JSON Binary (Content-Type: application/fhir+json) with contentType, securityContext and base64 data");
      }
      if (upload && !p.practitioner) {
        return refuse(401, "login", "Choose an account (X-Stoke-Acting-As: <Practitioner id>) or send an agent token to upload images");
      }
      let admitted: UploadAdmission | undefined;
      const declared = Number(req.headers.get("content-length") ?? 0);
      if (upload) {
        admitted = d.uploads.admit(p.tokenId ?? p.practitioner!, reqIp, declared);
        if ("refused" in admitted) {
          return throttled(admitted.refused.message, admitted.refused.retryAfter);
        }
      }
      const max = upload ? MAX_IMAGE_BODY : MAX_BODY;
      const payload = await readLimited(req, max, lease);
      if (admitted && "settle" in admitted) {
        admitted.settle("text" in payload ? Buffer.byteLength(payload.text) : payload.refused === "busy" || declared > max ? 0 : max);
      }
      if ("refused" in payload) {
        if (payload.refused === "busy") {
          const r = refuse(503, "transient", "The server is busy receiving other large requests; retry in a few seconds");
          r.headers.set("retry-after", "2");
          return r;
        }
        return refuse(413, "too-costly", `Request bodies are limited to ${max} bytes`);
      }
      const text = payload.text;
      if (text && jsonNestingExceeds(text)) {
        return fhirResponse(outcome("structure", "JSON nesting limit exceeded"), 400, new Headers({ "content-type": "application/fhir+json" }));
      }
      let json: any;
      try {
        json = text ? parseJson(text) : undefined;
      } catch {
        return fhirResponse(outcome("structure", "The request body is not valid JSON"), 400, new Headers({ "content-type": "application/fhir+json" }));
      }
      if (scoped && req.method === "POST" && startEventPath.test(operationPath)) {
        const result = await participantRequest(new Request(req.url, { method: req.method, headers: req.headers, body: text, signal: req.signal }));
        if (result.ok) d.cache.wrote(["Composition", "Questionnaire", "Basic", "Provenance"]);
        return result;
      }
      if (scoped && isCollection(json) && req.method === "PUT" && /^Basic\/fc-[A-Za-z0-9.-]{1,61}$/.test(path)) {
        return participantRequest(new Request(req.url, { method: req.method, headers: req.headers, body: text, signal: req.signal }));
      }
      if (scoped && req.method === "PUT" && /^List\/my-agenda-[a-f0-9]{24}$/.test(path)) {
        // Private user:<id> agenda Lists never enter the public readCache.
        return participantRequest(new Request(req.url, { method: req.method, headers: req.headers, body: text, signal: req.signal }));
      }
      if (
        scoped &&
        isPageSubmission(json) &&
        ((path === "QuestionnaireResponse" && req.method === "POST") ||
          (/^QuestionnaireResponse\/[A-Za-z0-9.-]{1,64}$/.test(path) && req.method === "PUT"))
      ) {
        return participantRequest(new Request(req.url, { method: req.method, headers: req.headers, body: text, signal: req.signal }));
      }
      if (
        scoped &&
        ((path === "Communication" && req.method === "POST") ||
          (/^Communication\/[A-Za-z0-9.-]{1,64}$/.test(path) && req.method === "PUT")) &&
        json?.partOf?.[0]?.reference?.startsWith?.("Task/")
      ) {
        const result = await participantRequest(new Request(req.url, { method: req.method, headers: req.headers, body: text, signal: req.signal }));
        if (result.ok) {
          const savedText = await result.clone().text();
          let saved: any;
          try { saved = JSON.parse(savedText); } catch {}
          if (saved?.resourceType === "Communication" && saved.id) {
            d.cache.wrote(["Communication", "Task"]);
            // Emit live SSE/webhook events only when the parent Task is publicly visible (never leak restricted comments).
            const targetRef = json.partOf[0].reference;
            if (await d.read(targetRef)) {
              const version = saved.meta?.versionId ?? "1";
              d.live.committed(
                { entry: [{ request: { method: req.method, url: path }, resource: saved }] },
                { entry: [{ resource: saved, response: { status: String(result.status), location: `Communication/${saved.id}/_history/${version}`, etag: `W/"${version}"` } }] },
                p,
              );
            }
          }
        }
        return result;
      }
      if (scoped && !path && req.method === "POST" && json?.resourceType === "Bundle" && json.type === "batch") {
        if (
          Array.isArray(json.entry) &&
          json.entry.some((entry: any) => typeof entry?.request?.url !== "string" || !scopedGet("/fhir/" + entry.request.url.split("?", 1)[0]))
        ) {
          return refuse(400, "not-supported", "Use standalone requests for routes outside the native reader");
        }
        if (!p.practitioner && Array.isArray(json.entry)) {
          let totalCost = 0;
          for (const entry of json.entry) {
            const u = typeof entry?.request?.url === "string" ? entry.request.url : "";
            const [route] = u.split("?", 1);
            const qIdx = u.indexOf("?");
            const qs = qIdx >= 0 ? u.slice(qIdx) : "";
            if (qs || /\/\$/.test(route) || /^[A-Z][A-Za-z]+$/.test(route)) {
              totalCost += /(?:^|[?&])(?:_content|_text|_filter)=/i.test(qs) ? 2 : 1;
            }
          }
          if (totalCost > 0) {
            const verdict = searchRateLimit.check(reqIp, totalCost, { hasForwardingHeaders });
            if (!verdict.allowed) {
              if (verdict.exceedsBurst) {
                return refuse(429, "too-costly", "Batch search cost exceeds rate-limit burst; split into smaller requests.");
              }
              return throttled("Too many search requests; please retry shortly.", verdict.retryAfterSec);
            }
          }
        }
        return scoped.handle(
          new Request(req.url, { method: "POST", headers: req.headers, body: text, signal: req.signal }),
          p.practitioner ? "Practitioner/" + p.practitioner : undefined,
        );
      }
      const pub = req.method === "POST" && /^Composition\/([A-Za-z0-9.-]{1,64})\/\$publish$/.exec(path);
      if (pub) {
        try {
          return await d.wikiOps.inTree(() => d.wikiOps.publish(pub[1], req.headers.get("if-match") ?? undefined, p, req.headers));
        } catch (e) {
          if (e instanceof Denied) return refuse(e.status, e.code, e.message, e.path);
          console.error("publish refused after an error:", (e as Error)?.message);
          if (upstreamDown(e)) {
            const r = refuse(503, "transient", "The FHIR server did not answer while the publish was checked; nothing was saved; try again in a few seconds");
            r.headers.set("retry-after", "2");
            return r;
          }
          return refuse(500, "exception", "The publish could not be checked, so it was refused; nothing was saved");
        }
      }
      const ballotOp = /^Questionnaire\/(ballot-[A-Za-z0-9.-]+)\/\$ballot$/.exec(path);
      if (d.ballotDemo && req.method === "POST" && (ballotOp || path === "Basic/$cycles" || path === "Basic/$ballot-seats")) {
        if (!ballotUser) return refuse(403, "forbidden", "Ballot actions require a demo participant session.");
        try {
          if (path === "Basic/$cycles") return await cycleCommand(ballotUser, json, ballotIO);
          if (path === "Basic/$ballot-seats") {
            return await ballotExclusive(async () => {
              const choice = await designate(ballotUser, json, d.read, Date.now());
              if (!choice.write) return refuse(409, "conflict", choice.error);
              return ballotIO.send([choice.write]);
            }, ballotIO.coordinate);
          }
          return await ballotCommand(ballotOp![1], ballotUser, json, ballotIO);
        } catch (e) {
          if (e instanceof Denied) return refuse(e.status, e.code, e.message, e.path);
          if (e instanceof BallotError) return refuse(e.status, e.status === 409 ? "conflict" : "processing", e.message);
          console.error("ballot command:", (e as Error).message);
          return refuse(503, "exception", "The ballot could not be checked. Reload the current position.");
        }
      }
      const wfOp = /^(?:Task\/([A-Za-z0-9.-]{1,64})\/\$(transition|validate-transition|populate)|Task\/\$(create|populate|request-form)|Basic\/([A-Za-z0-9.-]{1,64})\/\$(update-workflow))(?:\?.*)?$/.exec(path);
      if (req.method === "POST" && wfOp) {
        try {
          if (scoped?.trackerIntake && (wfOp[3] === "populate" || wfOp[3] === "create")) {
            return await participantRequest(new Request(req.url, { method: "POST", headers: req.headers, body: text, signal: req.signal }));
          }
          if (wfOp[3] === "request-form") return await d.pipeline.requestForm(json, p);
          if (d.native && wfOp[2] === "validate-transition") {
            const { res } = await d.native.decide(req, wfOp[1], json, p);
            return fhirResponse(res, 200, new Headers({ "content-type": "application/fhir+json", "cache-control": "private, no-store" }));
          }
          if (scoped && wfOp[2] === "populate") return await d.native!.populate(wfOp[1], json, p.practitioner);
          if (wfOp[2] === "validate-transition") {
            return await d.workflows.transition(wfOp[1], json, p, req.headers.get("if-match") ?? undefined, async (writes, summary) => {
              await d.pipeline.buildTransaction(writes as any, p, true);
              return fhirResponse(
                { resourceType: "OperationOutcome", issue: [{ severity: "information", code: "informational", diagnostics: summary }] },
                200,
              );
            });
          }
          if (wfOp[2] === "transition" && d.native) {
            const { res, change } = await d.native.decide(req, wfOp[1], json, p);
            if (change) {
              const changes = cacheWrites(change.sent, res, [{ type: "Task", id: wfOp[1], current: change.current }]);
              d.cache.wroteResources(changes);
              d.updateViews(changes);
              d.live.committed(change.sent, res, p);
              d.primeCurrent(res.entry[0].resource);
            }
            const { resource, response } = res.entry[0];
            return fhirResponse(
              resource,
              200,
              new Headers({
                "content-type": "application/fhir+json",
                etag: response.etag,
                location: d.store.base + "/" + response.location,
                "last-modified": new Date(response.lastModified).toUTCString(),
              }),
            );
          }
          if (wfOp[2] === "transition") {
            return await d.pipeline.workflowWrites.issue(() => d.workflows.transition(wfOp[1], json, p, req.headers.get("if-match") ?? undefined));
          }
          if (wfOp[2] === "populate" || wfOp[3] === "populate") {
            return await d.workflows.populate(wfOp[1], json ?? Object.fromEntries(url.searchParams), p);
          }
          if (wfOp[3] === "create") return await d.pipeline.workflowWrites.issue(() => d.workflows.create(json, p));
          return await d.pipeline.workflowWrites.definition(() => d.workflows.updateWorkflow(wfOp[4], json, p));
        } catch (e) {
          if (e instanceof Denied) return refuse(e.status, e.code, e.message, e.path);
          if (d.native && e instanceof d.native.SearchError) {
            return refuse(e.status, e.status === 412 ? "conflict" : e.status === 403 ? "forbidden" : "invalid", e.message);
          }
          console.error("workflow operation refused after an error:", (e as Error)?.message);
          if (upstreamDown(e)) {
            const r = refuse(503, "transient", "Could not confirm the save. Check the issue history or retry creation with the same requestId.");
            r.headers.set("retry-after", "2");
            return r;
          }
          return refuse(500, "exception", "The operation could not be checked, so it was refused; nothing was saved");
        }
      }
      if (req.method === "POST" && (pageOp?.[2] === "tick" || pageOp?.[2] === "rename" || pageOp?.[2] === "move" || pageOp?.[2] === "archive" || pageOp?.[2] === "restore")) {
        try {
          if (pageOp[2] === "archive" || pageOp[2] === "restore") {
            return await d.wikiOps.inTree(() => d.wikiOps.archivePage(pageOp[1], pageOp[2] === "restore", json, p, req.headers.get("if-match")));
          }
          if (pageOp[2] === "move") {
            const run = () => d.wikiOps.movePage(pageOp[1], json, p, req.headers.get("if-match"));
            const preview = Array.isArray(json?.parameter) && json.parameter.some((x: any) => x?.name === "preview" && x.valueBoolean === true);
            return await (preview ? run() : d.wikiOps.inTree(run));
          }
          return await (pageOp[2] === "tick" ? d.wikiOps.tickItem(pageOp[1], json, p) : d.wikiOps.renamePages(pageOp[1], json, p));
        } catch (e) {
          if (e instanceof Denied) return refuse(e.status, e.code, e.message, e.path);
          console.error(`$${pageOp[2]} refused after an error:`, (e as Error)?.message);
          return refuse(500, "exception", `The ${pageOp[2]} could not be checked, so it was refused; nothing was saved`);
        }
      }
      if (isValidateOp) {
        if (d.native) {
          const expectedType = path.slice(0, path.indexOf("/"));
          const target =
            json?.resourceType === "Parameters" && Array.isArray(json.parameter)
              ? json.parameter.find((x: any) => x?.name === "resource")?.resource
              : json;
          const issues: Array<{ severity: string; code: string; diagnostics: string; expression?: string[] }> = [];
          if (!target || typeof target !== "object" || target.resourceType !== expectedType) {
            issues.push({
              severity: "error",
              code: "invalid",
              diagnostics: `Expected a ${expectedType} resource to validate`,
            });
          } else {
            try {
              validateResource(target);
            } catch (e: any) {
              issues.push({ severity: "error", code: "invalid", diagnostics: e?.message ?? "Invalid FHIR resource" });
            }
            if (!issues.length && target.resourceType === "QuestionnaireResponse") {
              const canonical = typeof target.questionnaire === "string" ? target.questionnaire.trim() : "";
              if (!canonical) {
                issues.push({
                  severity: "error",
                  code: "required",
                  diagnostics: "QuestionnaireResponse.questionnaire is required",
                  expression: ["QuestionnaireResponse.questionnaire"],
                });
              } else {
                const form = await d.pipeline.resolveForm(canonical);
                if (!form) {
                  issues.push({
                    severity: "error",
                    code: "not-found",
                    diagnostics: `Questionnaire not found: ${canonical}`,
                    expression: ["QuestionnaireResponse.questionnaire"],
                  });
                } else {
                  // Match what a submission sees: the stored profile, or no user.
                  const user = p.practitioner && hasExpressions(form)
                    ? (await d.readCached("Practitioner/" + p.practitioner)) ?? { resourceType: "Practitioner", id: p.practitioner }
                    : [];
                  const saved = /^QuestionnaireResponse\/(?!\$)([A-Za-z0-9.-]{1,64})\//.exec(path)?.[1];
                  const stored = saved && p.practitioner ? await d.readCached("QuestionnaireResponse/" + saved) : undefined;
                  // Only its author may change a response. Say nothing about anyone else's.
                  const mine = stored?.author?.reference === "Practitioner/" + p.practitioner;
                  const problem = lifecycleProblem(form, target, !saved ? null : mine ? stored : "unknown");
                  if (problem) {
                    issues.push({
                      severity: "error",
                      code: "business-rule",
                      diagnostics: problem.message,
                      expression: ["QuestionnaireResponse." + problem.at],
                    });
                  }
                  const rules = answerRules(target);
                  for (const { linkId, message } of rules === "none" ? [] : responseProblems(form, target, { user }, rules === "partial")) {
                    issues.push({
                      severity: "error",
                      code: "invalid",
                      diagnostics: message,
                      ...(linkId
                        ? { expression: [`QuestionnaireResponse.descendants().where(linkId = '${String(linkId).replace(/[\\']/g, "\\$&")}')`] }
                        : {}),
                    });
                  }
                }
              }
            }
          }
          const resultOutcome = issues.length
            ? { resourceType: "OperationOutcome", issue: issues }
            : {
                resourceType: "OperationOutcome",
                issue: [{ severity: "information", code: "informational", diagnostics: "Validation successful" }],
              };
          return fhirResponse(resultOutcome, 200, new Headers({ "content-type": "application/fhir+json" }));
        }
        body = text;
      } else if (req.method === "POST" && path === "Practitioner") {
        if (!d.auth.pickerAllowed) {
          return refuse(403, "forbidden", "Account creation requires GitHub sign-in");
        }
        const verdict = practitionerRateLimit.check(reqIp, 1);
        if (!verdict.allowed) {
          return throttled("Too many account creation requests; please retry shortly.", verdict.retryAfterSec ?? 1);
        }
        const sanitized = sanitizePractitioner(json);
        if (!sanitized) return Response.json(outcome("invalid", "A new account needs a name"), { status: 400 });
        const r = await d.store.post("Practitioner", sanitized, headers);
        d.cache.wrote(["Practitioner"]);
        d.auth.invalidatePractitioner();
        invalidateDirectory();
        return fhirResponse(await r.text(), r.status, new Headers({ "content-type": "application/fhir+json" }));
      } else {
        if (!p.practitioner) {
          const entries = path ? 1 : Array.isArray(json?.entry) ? Math.max(1, json.entry.length) : 1;
          const verdict = submissionRateLimit.check(reqIp, entries, { hasForwardingHeaders });
          if (verdict.exceedsBurst) return refuse(413, "too-costly", "Submit fewer responses at a time, or choose an account");
          if (!verdict.allowed) return throttled("Too many responses from this network; please retry shortly.", verdict.retryAfterSec);
        }
        try {
          if (d.native && p.method !== "import" && !req.headers.has("x-stoke-restore-from")) {
            const singleTaskEdit =
              (req.method === "PATCH" || req.method === "PUT") && /^Task\/([A-Za-z0-9.-]{1,64})$/.exec(path);
            if (singleTaskEdit) {
              const { res, change } = await d.native.editTask(req, singleTaskEdit[1], json, p);
              if (change) {
                const changes = cacheWrites(change.sent, change.res, [{ type: "Task", id: singleTaskEdit[1], current: change.current }]);
                d.cache.wroteResources(changes);
                d.updateViews(changes);
                d.live.committed(change.sent, change.res, p);
                d.primeCurrent(res.entry[0].resource);
              }
              const { resource, response } = res.entry[0];
              return fhirResponse(
                resource,
                200,
                new Headers({
                  "content-type": "application/fhir+json",
                  etag: response.etag,
                  location: d.store.base + "/" + response.location,
                  "last-modified": new Date(response.lastModified).toUTCString(),
                }),
              );
            }
            const isTaskBatch =
              !path &&
              req.method === "POST" &&
              json?.resourceType === "Bundle" &&
              json.type === "transaction" &&
              Array.isArray(json.entry) &&
              json.entry.length > 0 &&
              json.entry.every(
                (e: any) =>
                  (e?.request?.method === "PATCH" || e?.request?.method === "PUT") &&
                  /^Task\/[A-Za-z0-9.-]{1,64}$/.test(String(e?.request?.url ?? "")),
              );
            if (isTaskBatch) {
              const { res, change } = await d.native.editTaskBatch(req, json, p);
              if (change) {
                const checked = [...change.originals.entries()].map(([k, current]) => ({
                  type: "Task",
                  id: k.slice("Task/".length),
                  current,
                }));
                const changes = cacheWrites(change.sent, change.res, checked);
                d.cache.wroteResources(changes);
                d.updateViews(changes);
                d.live.committed(change.sent, change.res, p);
              }
              return fhirResponse(
                res,
                200,
                new Headers({ "content-type": "application/fhir+json" }),
              );
            }
          }
          return await d.pipeline.write(req, path, json, p);
        } catch (e) {
          if (e instanceof Denied) return refuse(e.status, e.code, e.message, e.path);
          if (d.native && e instanceof d.native.SearchError) {
            return refuse(
              e.status,
              e.status === 409 || e.status === 412 ? "conflict" : e.status === 403 ? "forbidden" : e.status === 401 ? "login" : "invalid",
              e.message,
            );
          }
          console.error("write refused after an error:", (e as Error)?.message);
          if (upstreamDown(e)) {
            const r = refuse(503, "transient", "The FHIR server did not answer while the write was checked; nothing was saved; try again in a few seconds");
            r.headers.set("retry-after", "2");
            return r;
          }
          return refuse(500, "exception", "The write could not be checked, so it was refused; nothing was saved");
        }
      }
    }

    const deps = req.method === "GET" && d.cacheOn ? depsOf(path) : undefined;
    if (deps) {
      headers.set("cache-control", "no-cache");
      const scope = `${d.publicBase()}\n${headers.get("accept") ?? ""}\n${headers.get("prefer") ?? ""}\n`;
      const key = scope + path;
      const bypass = /no-store/i.test(req.headers.get("cache-control") ?? "");
      const { value, how } = await d.cache.get(
        key,
        deps,
        async (signal) => {
          const load = (query: string) =>
            taskSearchWithTotal(
              d.cache,
              query,
              scope,
              bypass,
              (qPath) => (query === path ? searchFromHapi(qPath, headers) : fromHapi(qPath, headers)),
              (qPath) => fromHapi(qPath, headers),
              searchStats,
            );
          // R3: On native PG, retire taskSearchWindow and readCacheTotals completely — run direct Engine query.
          const res = await runSearch(
            path,
            () =>
              d.native
                ? fromHapi(path, headers)
                : bypass || headers.has("prefer") || !/json|^\*\/\*$/.test(headers.get("accept") || "*/*")
                  ? load(path)
                  : taskSearchWindow(d.cache, path, scope, load, searchStats),
            signal,
          );
          if (!res) {
            return {
              status: 503,
              headers: [
                ["content-type", "application/fhir+json"],
                ["retry-after", "2"],
              ],
              body: JSON.stringify(outcome("transient", "Search is busy. Try again in a few seconds.")),
            };
          }
          if (res.headers.get("content-type") === "application/octet-stream") {
            return { status: res.status, headers: [...res.headers], body: "", raw: await res.arrayBuffer() };
          }
          const text = await res.text();
          // R3: Use async zlib compression (never main-thread blocking Bun.gzipSync).
          return text.length >= GZIP_MIN
            ? { status: res.status, headers: [...res.headers], gz: await compressGzip(text), transient: hasContinuation(text) }
            : { status: res.status, headers: [...res.headers], body: text };
        },
        bypass,
        queuedSearch(path) ? req.signal : undefined,
      );
      noteCache(how);
      const out = new Headers(value.headers);
      out.set("x-stoke-cache", how);
      const st = serverTiming();
      if (st) out.set("server-timing", st);
      out.set("vary", "accept-encoding");
      if (value.raw) return new Response(value.raw, { status: value.status, headers: value.headers });
      if (value.gz && acceptsGzip(req)) {
        out.set("content-encoding", "gzip");
        return new Response(value.gz as Uint8Array<ArrayBuffer>, { status: value.status, headers: out });
      }
      return new Response(value.body ?? (value.gz ? await decompressGzip(value.gz) : ""), { status: value.status, headers: out });
    }
    return fromHapi(path, headers, req.method, body);
  }

  /** GET /fhir/$stream: SSE channel (guarded decodeURIComponent). */
  async function streamRoute(req: Request, srv: Bun.Server<any>): Promise<Response> {
    if (req.method === "OPTIONS") return proxy(req);
    if (req.method !== "GET") {
      return fhirResponse(outcome("not-supported", "$stream is GET"), 405, new Headers({ "content-type": "application/fhir+json" }));
    }
    const decodedSearch = safeDecodeURIComponent(new URL(req.url).search);
    if (decodedSearch === undefined) {
      return fhirResponse(outcome("invalid", "Malformed URL encoding in query string"), 400, new Headers({ "content-type": "application/fhir+json" }));
    }
    if (/jft_|access_token=/i.test(decodedSearch)) {
      return fhirResponse(
        outcome("security", "Send agent tokens only in the Authorization header, never in the URL"),
        400,
        new Headers({ "content-type": "application/fhir+json" }),
      );
    }
    let p: Principal;
    try {
      p = await d.auth.principal(req);
    } catch (e) {
      return fhirResponse(
        outcome(e instanceof Denied ? e.code : "transient", e instanceof Denied ? e.message : "Could not establish who this request acts as"),
        e instanceof Denied ? e.status : 503,
        new Headers({ "content-type": "application/fhir+json" }),
      );
    }
    if (req.headers.has("authorization")) {
      const refused = await subscriptionGrant(req, p);
      if (refused) return refused;
    }
    if (d.requests.closing) return restarting();
    srv.timeout(req, 0);
    return d.live.stream(req, p, d.clientIp(req));
  }

  /**
   * R1: Serve the SPA index directly when a browser opens /fhir as an HTML document
   * (eliminating loopback `fetch("http://127.0.0.1:PORT/")` to itself!).
   */
  async function fhirBaseRoute(req: Request): Promise<Response> {
    const accept = req.headers.get("accept") ?? "";
    const page =
      req.method === "GET" &&
      (req.headers.get("sec-fetch-dest") === "document" || /text\/html/.test(accept)) &&
      !/fhir/.test(accept);
    if (!page) return proxy(req);
    return d.serveIndex(req);
  }

  return {
    fhirResponse,
    directoryJson,
    directoryUser,
    invalidateDirectory,
    searchStats,
    fromHapi,
    searchFromHapi,
    proxy,
    streamRoute,
    fhirBaseRoute,
  };
}
