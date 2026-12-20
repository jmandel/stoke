// Stoke server composition root: wires native PostgreSQL engine (or optional external FHIR upstream),
// unified auth/CSRF, decomposed route modules under src/server/, live events/WebSockets, and calendar.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import index from "./index.html";
import { communityReader } from "./src/engine/service/directory";
import { reference } from "./src/conformance/reference";
import { browserEngine, ensureAnalyticsAssets } from "./src/analytics/browser";
import { requestDrain, onTermination } from "./src/serverDrain";
import { viewEndpoint } from "./src/analytics/counts";
import { analytics, analyticsRoot } from "./src/analytics/server";
import { calendarService } from "./src/calendar/service";
import { agentAuth, pgAgentTokenStore } from "./src/agent/server";
import { basicToToken, isTokenBasic, tokenState } from "./src/agent/model";
import { liveEvents } from "./src/live/server";
import { pgSubscriptionHeaderStore } from "./src/live/server/subscriptions";
import { llmsFull, llmsShort } from "./src/agent/llms";
import { workflowServer } from "./src/workflow/server";
import { adminGroup, administrators } from "./src/workflow/access";
import { depsOf, readCache, type CacheWrite } from "./src/readCache";
import { parseJson, serializeResource } from "./src/engine/wire";
import { binaryProxy, uploadLimits, uploadLimitsFromEnv } from "./src/binary/server";
import { startSweeper } from "./src/binary/sweep";
import { appBundle, accountResponses, fontAssets } from "./src/appBundle";
import { routeKey, serverTiming, track, type ReqClass } from "./src/opsMetrics";
import { accountHandles, pageStamper } from "./src/blocks/stamp";
import { warmWorkspace } from "./src/warmWorkspace";
import { outlineService } from "./src/wiki/outlineServer";
import { PUBLIC_URL } from "./src/serverOrigin";
import { createAuth, Denied, type Principal } from "./src/server/auth";
import { allowedOriginsFor, checkCsrf, clientIp as resolveClientIp } from "./src/server/csrf";
import { atIngress, currentClient } from "./src/server/ingress";
import { createSearchRateLimiter } from "./src/server/rateLimit";
import { gzipped } from "./src/server/compression";
import { httpFhirStore } from "./src/server/fhirStore";
import { createWritePipeline, type Write } from "./src/server/writeRules";
import { createWikiOps } from "./src/server/wikiOps";
import { createFhirRouter, handleRefreshNotification, SCOPED_SEARCH_POST, SEARCH_POST } from "./src/server/fhirRoute";
import { createAdminRoutes } from "./src/server/adminRoutes";
import { createOpsHandler } from "./src/server/ops";
import { createPublicSsr, settled, wrapSsrPage } from "./src/server/ssr";
import { createShellService } from "./src/server/shell";
import { createMeetingsIndexService } from "./src/server/meetingsIndex";
import { createSpaceHomeService } from "./src/server/spaceHome";
import { createGuideService } from "./src/guide";

const PORT = Number(process.env.PORT ?? 8000);
const UPSTREAM = process.env.FHIR_UPSTREAM ?? "http://localhost:8080/fhir";
const PG_DSN = process.env.STOKE_ENGINE_DSN || process.env.STOKE_ENGINE_REHEARSAL;

// R1: Connect directly to PostgreSQL in-process when configured (no loopback HTTP bridge,
// no globalThis.fetch monkey-patch, no journey_*/STOKE_DEMO production guard).
const native = PG_DSN
  ? await import("./src/engine/proxy").then(({ nativeEngine }) => nativeEngine(PG_DSN))
  : undefined;
const store = native ? native.store : httpFhirStore(UPSTREAM);

// Configured public/tailnet origins.
const tailnet = process.env.STOKE_DEMO === "1" ? process.env.STOKE_TAILNET_URL : undefined;
const tailHost = tailnet && new URL(tailnet).host;
const extraOrigins = tailnet ? [tailnet] : [];
const requestBase = (req: Request) =>
  tailnet && req.headers.get("host") === tailHost ? tailnet : PUBLIC_URL;
const origins = new AsyncLocalStorage<string>();
const publicBase = () => origins.getStore() ?? PUBLIC_URL;

const GH_ID = process.env.GITHUB_CLIENT_ID;
const GH_SECRET = process.env.GITHUB_CLIENT_SECRET;
const rawSessionSecret = process.env.SESSION_SECRET;
if (rawSessionSecret !== undefined && rawSessionSecret.trim().length < 32) {
  throw new Error("SESSION_SECRET must be at least 32 non-whitespace characters when set");
}
const SECRET = rawSessionSecret?.trim() || randomBytes(32).toString("hex");
const githubEnabled = Boolean(GH_ID && GH_SECRET);
const demoMode = process.env.STOKE_DEMO === "1";

const cacheOn = process.env.READ_CACHE_MB !== "0";
const cache = readCache({
  maxBytes: Number(process.env.READ_CACHE_MB ?? 32) * 2 ** 20,
  warm: process.env.READ_CACHE_WARM !== "0",
});

// Direct store reads (in-process on native PG; HTTP on external upstream).
const read = (path: string) => store.read(path);

async function readCached(path: string, fresh = false): Promise<any> {
  const deps = cacheOn && !fresh ? depsOf(path) : undefined;
  const load = async () => {
    const r = await store.fetch(path, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
    return { status: r.status, headers: [] as [string, string][], body: await r.text() };
  };
  const value = deps ? (await cache.get(`internal\n${path}`, deps, load)).value : await load();
  return value.status === 200 && value.body ? parseJson(value.body) : undefined;
}

const primed = new Map<string, number>();
function primeCurrent(resource: any) {
  if (!cacheOn || !resource?.resourceType || !resource.id) return;
  const ref = `${resource.resourceType}/${resource.id}`;
  const v = Number(resource.meta?.versionId);
  if (!(v > (primed.get(ref) ?? 0))) return;
  primed.set(ref, v);
  if (primed.size > 20_000) primed.delete(primed.keys().next().value!);
  const deps = depsOf(ref);
  if (deps) cache.put(`internal\n${ref}`, deps, { status: 200, headers: [], body: serializeResource(resource) });
}

// Page outlines (native PG tree projection or external upstream outlineService).
const sharedReads = native?.sharedReads;
const outline = native
  ? await import("./src/wiki/engineTree").then(({ tree }) => ({
      json: (id: string) => tree(native.sharedReads.db, id),
      committed: (_written: any[], _deleted: string[]) => {},
    }))
  : outlineService({ upstream: UPSTREAM });

// Native PG agent token store (R6) & webhook header store (R2).
const pgTokenStore = native ? pgAgentTokenStore(native.db) : undefined;
const pgHeaderStore = native ? pgSubscriptionHeaderStore(native.db) : undefined;

let handleIndex: { source: string; lookup: ReturnType<typeof accountHandles> } | undefined;
const stampPage = pageStamper(
  (path) => readCached(path),
  async () => {
    const source = await router.directoryJson();
    if (handleIndex?.source !== source) handleIndex = { source, lookup: accountHandles(JSON.parse(source)) };
    return handleIndex.lookup;
  },
);

const COMMUNITY_INVALIDATE_TYPES = new Set([
  "Practitioner",
  "PractitionerRole",
  "Organization",
  "OrganizationAffiliation",
  "Group",
  "List",
]);
let invalidateCommunity = () => {};
let invalidateSsr: (types?: Iterable<string>) => void = () => {};
let invalidateShell = () => {};
let invalidateMeetingsIndex = () => {};
let invalidateSpaceHome = () => {};

const SHELL_INVALIDATE_TYPES = new Set(["Group", "Basic"]);
const MEETINGS_INVALIDATE_TYPES = new Set(["Basic", "Location", "Appointment"]);
const SPACE_HOME_INVALIDATE_TYPES = new Set(["Group", "Composition", "Communication", "Task", "DocumentReference", "Basic"]);

function updateViews(changes: CacheWrite[]) {
  const changedTypes = new Set<string>();
  const written: any[] = [];
  const deleted: string[] = [];
  let communityDirty = false;
  let shellDirty = false;
  let meetingsDirty = false;
  let spaceHomeDirty = false;
  for (const { type, id, after } of changes) {
    changedTypes.add(type);
    if (COMMUNITY_INVALIDATE_TYPES.has(type)) communityDirty = true;
    if (SHELL_INVALIDATE_TYPES.has(type)) shellDirty = true;
    if (MEETINGS_INVALIDATE_TYPES.has(type)) meetingsDirty = true;
    if (SPACE_HOME_INVALIDATE_TYPES.has(type)) spaceHomeDirty = true;
    if (type === "Practitioner") {
      router.invalidateDirectory();
      auth.invalidatePractitioner(id);
      void liveRef?.docs.revalidateAuth();
    }
    if (type !== "Composition" || !id) continue;
    if (!after) deleted.push(id);
    else if (after.resourceType === "Composition") written.push({ ...after, id });
    else readCached("Composition/" + id, true).then((r) => { if (r) outline.committed([r], []); }, () => {});
  }
  if (changedTypes.size) invalidateSsr(changedTypes);
  if (shellDirty) {
    invalidateShell();
    void liveRef?.docs.revalidateAuth();
  }
  if (meetingsDirty) invalidateMeetingsIndex();
  if (spaceHomeDirty) invalidateSpaceHome();
  if (communityDirty) invalidateCommunity();
  if (written.length || deleted.length) outline.committed(written, deleted);
}

// Forward references for circular graph wiring between auth, agents, workflows, live, wikiOps, pipeline, router.
let agentsRef!: ReturnType<typeof agentAuth>;
let workflowsRef!: ReturnType<typeof workflowServer>;
let liveRef!: ReturnType<typeof liveEvents>;
let binaryRef!: ReturnType<typeof binaryProxy>;
let pipelineRef!: ReturnType<typeof createWritePipeline>;
let router!: ReturnType<typeof createFhirRouter>;

// Unified auth (R6 + Security #1 + TTL-cached knownPractitioner).
const auth = createAuth({
  secret: SECRET,
  githubEnabled,
  demoMode,
  cookieSecure:
    process.env.STOKE_COOKIE_SECURE !== undefined
      ? process.env.STOKE_COOKIE_SECURE !== "0"
      : PUBLIC_URL.startsWith("https:"),
  importSecret: process.env.STOKE_IMPORT_SECRET,
  fromBearer: (req) => agentsRef.fromBearer(req),
  lookupPractitioner: async (id, historical) => {
    if (native) return native.knownPractitioner(id, historical);
    const r = await store.fetch(`Practitioner/${id}?_elements=id`, { headers: { accept: "application/fhir+json" } });
    if (r.status === 404 || r.status === 410) return false;
    if (!r.ok) throw new Error(`could not look up Practitioner/${id}: ${r.status}`);
    return true;
  },
});

const wikiOps = createWikiOps({
  store,
  native,
  cache,
  cacheOn,
  read,
  readCached,
  outlineJson: (id) => outline.json(id),
  stampPage,
  sign: auth.sign,
  publicBase,
  fhirResponse: (body, status, headers) => router.fhirResponse(body, status, headers),
  getPipeline: () => pipelineRef,
  getAgents: () => agentsRef,
  getLive: () => liveRef,
});

pipelineRef = createWritePipeline({
  store,
  native,
  cache,
  read,
  readCached,
  primeCurrent,
  updateViews,
  fhirResponse: (body, status, headers) => router.fhirResponse(body, status, headers),
  inTree: wikiOps.inTree,
  stampPage,
  getAgents: () => agentsRef,
  getWorkflows: () => workflowsRef,
  getLive: () => liveRef,
  getBinary: () => binaryRef,
});

agentsRef = agentAuth({
  upstream: store.base,
  pepper: process.env.SESSION_SECRET || (process.env.NODE_ENV === "production" ? undefined : SECRET),
  read,
  resolveForm: pipelineRef.resolveForm,
  practitionerName: pipelineRef.practitionerName,
  deny: (status, message, code) => new Denied(status, message, code),
  ...(pgTokenStore ? { store: pgTokenStore } : {}),
});

workflowsRef = workflowServer({
  read,
  readCached,
  practitionerName: pipelineRef.practitionerName,
  deny: (status, message, code, path) => new Denied(status, message, code, path),
  send: (writes, p, single) => pipelineRef.sendChecked(writes as Write[], p as Principal, single),
  isAdmin: async (who) =>
    (native ? await native.isOperator(who) : false) ||
    administrators(await read("Group/" + adminGroup)).includes(who),
});

binaryRef = binaryProxy({
  upstream: store.base,
  read,
  fhirFetch: store.fetch,
  expunge: store.expunge,
  deny: (status, message, code) => new Denied(status, message, code),
});

const uploads = uploadLimits(uploadLimitsFromEnv(process.env));

// Legacy HAPI external-write handler (never runs on native PG where backstop is retired).
const PRECISE_EXTERNAL = new Set(["Task", "Communication", "Composition", "QuestionnaireResponse"]);
const PRECISE_EXTERNAL_MAX = 300;
async function externalWrites(writes: { type: string; id: string; version: string; method: string; resource?: any }[]) {
  const whole = new Set<string>();
  const precise: CacheWrite[] = [];
  const per = new Map<string, number>();
  for (const w of writes) per.set(w.type, (per.get(w.type) ?? 0) + 1);
  await Promise.all(
    writes.map(async (w) => {
      if (!PRECISE_EXTERNAL.has(w.type) || w.method === "DELETE" || !w.resource || (per.get(w.type) ?? 0) > PRECISE_EXTERNAL_MAX) {
        whole.add(w.type);
        return;
      }
      const v = Number(w.version);
      if (w.method === "POST" || v === 1) {
        precise.push({ type: w.type, id: w.id, after: w.resource });
        return;
      }
      const r = await store.fetch(`${w.type}/${w.id}/_history/${v - 1}`, { headers: { accept: "application/fhir+json" } }).catch(() => undefined);
      const before = r?.ok ? await r.json().catch(() => undefined) : undefined;
      if (before) precise.push({ type: w.type, id: w.id, before, after: w.resource });
      else whole.add(w.type);
    }),
  );
  if (whole.size) cache.wrote(whole);
  if (precise.length) cache.wroteResources(precise);
  updateViews(writes.map((w) => ({ type: w.type, id: w.id, after: w.method === "DELETE" ? undefined : w.resource ?? {} })));
}

liveRef = liveEvents({
  observe: native?.observe,
  native: Boolean(native),
  fhirFetch: store.fetch,
  subscriptionFetch: native?.subscriptionFetch,
  headerStore: pgHeaderStore,
  docSeed: wikiOps.docSeed,
  docPersist: wikiOps.docPersist,
  upstream: store.base,
  publicUrl: tailnet || PUBLIC_URL,
  production: process.env.NODE_ENV === "production",
  pepper: SECRET,
  read: (path: string) => readCached(path),
  deny: (status, message, code) => new Denied(status, message, code),
  tokenActive: async (id) => {
    let rec: ReturnType<typeof basicToToken> | undefined;
    if (pgTokenStore) {
      // Let transient PG errors throw so callers distinguish lookup failure from revocation.
      rec = await pgTokenStore.get(id);
    }
    if (!rec) {
      const r = await store.fetch(`Basic/${id}`, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
      if (r.status === 404 || r.status === 410) return false;
      if (!r.ok) throw new Error(`token lookup failed (${r.status})`);
      const b = await r.json();
      if (b && isTokenBasic(b)) rec = basicToToken(b);
    }
    if (!rec || tokenState(rec) !== "active") return false;
    if (rec.owner) {
      try {
        await auth.knownPractitioner(rec.owner);
      } catch (e) {
        if (e instanceof Denied && (e.status === 401 || e.status === 403 || e.status === 404)) return false;
        throw e;
      }
    }
    return true;
  },
  practitionerActive: async (id) => {
    try {
      await auth.knownPractitioner(id);
      return true;
    } catch (e) {
      if (e instanceof Denied && (e.status === 401 || e.status === 403 || e.status === 404)) return false;
      throw e;
    }
  },
  mayWriteDoc: (p, doc, structuredPages) => wikiOps.mayWriteDoc(p as Principal, doc, structuredPages),
  externalWrite: native ? undefined : (writes) => externalWrites(writes),
});

// R3: Drive cache & directory invalidation on native PG directly from PG LISTEN/NOTIFY.
// Private user:<id> / scoped writes do not churn global public caches.
if (native) {
  if (native.service) {
    native.service.onTaskCommitted = () => {
      cache.wrote(["Task", "Provenance"]);
    };
  }
  await native.onRefresh((tag) => {
    handleRefreshNotification(tag, {
      clearCache: () => { cache.clear(); invalidateSsr(); invalidateShell(); invalidateMeetingsIndex(); invalidateSpaceHome(); void liveRef.docs.revalidateAuth(); },
      invalidateDirectory: router.invalidateDirectory,
      invalidatePractitioner: () => { auth.invalidatePractitioner(); void liveRef.docs.revalidateAuth(); },
      invalidateCommunity: () => { invalidateCommunity(); invalidateSsr(); invalidateShell(); invalidateMeetingsIndex(); invalidateSpaceHome(); void liveRef.docs.revalidateAuth(); },
    });
  });
}

// App shell & capability headers.
const ballotDemo = demoMode;
const communityEnabled =
  native &&
  ballotDemo &&
  (await native.sharedReads.db`select exists (select from resource where scope='identity-directory' and not deleted) as installed`)[0].installed;

const capabilityFeatures: Record<string, string> = {
  ...(communityEnabled ? { "x-stoke-profiles": "1" } : {}),
  ...(ballotDemo ? { "x-stoke-ballots": "demo" } : {}),
  ...(githubEnabled ? { "x-stoke-github": "1" } : {}),
  ...(/^[0-9a-f]{16}$/.test(process.env.STOKE_BUILD_ID ?? "") ? { "x-stoke-build": process.env.STOKE_BUILD_ID! } : {}),
  "x-stoke-engine": native ? "native-postgres" : "upstream",
  ...(native?.service?.trackerIntake ? { "x-stoke-tracker-intake": "1" } : {}),
  ...(native?.service && native.issueDiscovery ? { "x-stoke-issue-discovery": "1" } : {}),
  ...(native?.service
    ? {
        "x-stoke-profile-roles": "1",
        "x-stoke-scoped": "1",
        "x-stoke-excerpts": "1",
        "x-stoke-cursor-excerpts": "1",
        "x-stoke-typed-elements": "1",
        "x-stoke-payload-text": "1",
      }
    : {}),
  ...(native ? { "x-stoke-task-facets": "1", "x-stoke-issue-filter": "1", "x-stoke-bounded-search": "3" } : {}),
};
const accounts = accountResponses(capabilityFeatures);

const DEV = !tailnet && process.env.NODE_ENV !== "production";
const [shell] = await Promise.all([
  DEV ? undefined : appBundle(`${import.meta.dir}/index.html`),
  ensureAnalyticsAssets(),
]);
const requests = requestDrain();

// Security #11: gate X-Forwarded-For trust behind STOKE_TRUST_PROXY=1.
const socketAddress = (req: Request): string | undefined => server?.requestIP(req)?.address;
const clientIp = (req: Request) => resolveClientIp(req, socketAddress(req));

// R1: Serve shell.index directly instead of loopback fetch("http://127.0.0.1:PORT/").
const devIndexHtml = DEV ? () => Bun.file(`${import.meta.dir}/index.html`).text() : undefined;
const serveIndex = async (req: Request): Promise<Response> => {
  if (shell) return shell.index(req);
  return new Response(await devIndexHtml!(), { headers: { "content-type": "text/html; charset=utf-8" } });
};

// One bucket per client for searches, whether made directly or by filling a shared page.
const searchRateLimiter = createSearchRateLimiter();
const admitVisitor = (cost: number) => {
  const client = currentClient();
  return searchRateLimiter.check(client?.ip, cost, { hasForwardingHeaders: client?.forwarded ?? false });
};

router = createFhirRouter({
  searchRateLimiter,
  store,
  native,
  auth,
  cache,
  cacheOn,
  publicBase,
  publicUrl: PUBLIC_URL,
  extraOrigins,
  ballotDemo,
  accounts,
  outlineJson: (id) => outline.json(id),
  read,
  readCached,
  primeCurrent,
  updateViews,
  pipeline: pipelineRef,
  wikiOps,
  workflows: workflowsRef,
  live: liveRef,
  binary: binaryRef,
  uploads,
  clientIp,
  requests,
  serveIndex,
});

const adminRoutes = createAdminRoutes({
  auth,
  store,
  cache,
  native,
  githubEnabled,
  githubClientId: GH_ID,
  githubClientSecret: GH_SECRET,
  publicUrl: PUBLIC_URL,
  extraOrigins,
  agentRoute: (req, user) => agentsRef.route(req, user),
  invalidateDirectory: router.invalidateDirectory,
});

const opsStats = createOpsHandler({
  cacheOn,
  cache,
  liveStats: () => liveRef.stats(),
  searchStats: router.searchStats,
  auth,
  isOperator: (who) => (native ? native.isOperator(who) : Promise.resolve(false)),
  socketAddress,
});

const llmsContext = (req: Request) => ({
  publicUrl: requestBase(req),
  native: Boolean(native),
  mixed: Boolean(native?.service),
  trackerIntake: Boolean(native?.service?.trackerIntake),
  demo: demoMode,
  read,
  writable: pipelineRef.writableTypes,
  githubEnabled,
});

function fhirClass(req: Request, path: string): ReqClass {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return "read";
  const route = "/fhir/" + path.split("?", 1)[0];
  if (SEARCH_POST.test(route) || SCOPED_SEARCH_POST.test(route)) return "read";
  return /^(Subscription|\$process-message)/.test(path) ? "live" : "write";
}

const fhirPath = (req: Request) => {
  const u = new URL(req.url);
  return u.pathname.replace(/^\/fhir\/?/, "") + u.search;
};

const counted = (fn: (req: Request) => Promise<Response>) =>
  requests.admit((req: Request) => {
    const path = fhirPath(req);
    return track(fhirClass(req, path), routeKey(req.method, path), async () => {
      const res = await origins.run(requestBase(req), () => fn(req));
      if (!res.headers.has("server-timing")) {
        const st = serverTiming();
        if (st) {
          try { res.headers.set("server-timing", st); } catch { /* immutable headers */ }
        }
      }
      return res;
    });
  });

const countedStatic = (fn: (req: Request) => Response | Promise<Response>, key: string) => (req: Request) =>
  track("static", key, () => fn(req));

const shellRoutes = shell
  ? Object.fromEntries(Object.entries(shell.routes).map(([p, fn]) => [p, countedStatic(fn, `GET ${p.replace(/-[a-z0-9]+\./, "-*.")}`)]))
  : Object.fromEntries(
      fontAssets().map(({ path, filePath }) => [
        path,
        () => new Response(Bun.file(filePath), { headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" } }),
      ]),
    );

const calendar = calendarService({
  scanAgenda: sharedReads
    ? async (req, visit, window) => {
        const { calendarAccess, scanAgenda } = await import("./src/engine/current");
        const actor = await auth.principalClaim(req);
        return scanAgenda(sharedReads.db, (tx) => calendarAccess(tx, actor, demoMode), actor, visit, window);
      }
    : undefined,
  scanAppointments: sharedReads
    ? async (visit, window) => {
        const { scanAppointments } = await import("./src/engine/current");
        await scanAppointments(sharedReads.db, sharedReads.access, visit, window);
      }
    : undefined,
  fhirFetch: store.fetch,
  readScoped: native?.readScoped,
  commitScoped: native?.commitScoped,
  upstream: store.base,
  secret: SECRET,
  stable: Boolean(process.env.SESSION_SECRET),
  demo: demoMode,
  principal: auth.principal,
  base: requestBase,
  provenance: (target, activity, p) => pipelineRef.provenance(target, activity, p as Principal),
  wrote: (types) => { cache.wrote(types); invalidateSsr(); invalidateSpaceHome(); },
  checkCsrf: (req) => checkCsrf(req, allowedOriginsFor(req, [PUBLIC_URL, ...extraOrigins])),
});

const memberDirectory =
  communityEnabled && native
    ? communityReader(native.sharedReads.db, auth.principal, new URL(tailnet || PUBLIC_URL).origin, Boolean(tailHost))
    : Object.assign(async (_req: Request) => new Response(null, { status: 404 }), { invalidate: () => {} });
invalidateCommunity = memberDirectory.invalidate;

const shellService = createShellService({
  publicOrigin: PUBLIC_URL,
  fhirProxy: (req) => router.proxy(req),
  directoryJson: () => router.directoryJson(),
  directoryUser: (id) => router.directoryUser(id),
  viewerAuthority: native?.viewerAuthority,
  decisionUnits: native?.decisionUnits,
  features: capabilityFeatures,
  principal: (req) => auth.principal(req),
});
invalidateShell = shellService.invalidate;

const meetingsIndex = createMeetingsIndexService({
  publicOrigin: PUBLIC_URL,
  admit: admitVisitor,
  fhirProxy: (req) => router.proxy(req),
});
invalidateMeetingsIndex = meetingsIndex.invalidate;

const spaceHome = createSpaceHomeService({
  publicOrigin: PUBLIC_URL,
  fhirProxy: (req) => router.proxy(req),
});
invalidateSpaceHome = spaceHome.invalidate;

const publicSsr = shell
  ? createPublicSsr({
      htmlFor: shell.htmlFor,
      logoPath: shell.logoPath,
      publicOrigin: PUBLIC_URL,
      admit: admitVisitor,
      publicFhirJson: async (path) =>
        settled(
          await router.proxy(new Request(`${PUBLIC_URL}/fhir/${path}`, { headers: { accept: "application/fhir+json" } })),
        )?.json(),
      publicShellData: () => shellService.getPublicData(),
      renderPublicPage: (pageId) => wikiOps.renderPage(pageId, false, {}),
      meetingsIndexData: () => meetingsIndex.getPublicData(),
      spaceHomeData: (key) => spaceHome.getPublicData(key),
      calendarHandle: calendar.handle,
      communityReader: memberDirectory,
    })
  : undefined;
if (publicSsr) invalidateSsr = publicSsr.invalidate;
const serveHtml = shell
  ? (req: Request) =>
      atIngress(req, clientIp, () => (publicSsr ? publicSsr.handle(req, shell.index) : shell.index(req)))
  : undefined;

const views =
  analyticsRoot && process.env.STOKE_COUNT_VIEWS === "1"
    ? viewEndpoint(
        analyticsRoot,
        store.base,
        native
          ? async (batch) => {
              try {
                await native.commitScoped([{ scope: "public", resource: batch, version: undefined }], {});
              } catch (e: any) {
                if (e?.status !== 412) throw e;
              }
            }
          : undefined,
      )
    : undefined;
const guide = createGuideService({ rootDir: import.meta.dir });
const serveGuidePage = shell
  ? countedStatic(
      (req) => guide.serveHtml(req, shell.htmlFor, (mainHtml) => wrapSsrPage(shell.logoPath, "guide", mainHtml)),
      "GET /guide",
    )
  : index;

// R4: Native Bun WebSocket Yjs co-editing endpoint (/ws/doc/*) exposed by src/live/server/docs.ts.
const docWs = liveRef.docs.ws;

async function docWsRoute(req: Request, srv: Bun.Server<any>): Promise<Response | undefined> {
  const origin = req.headers.get("origin");
  if (origin && !allowedOriginsFor(req, [PUBLIC_URL, ...extraOrigins]).has(origin)) {
    return new Response("Cross-origin WebSocket refused", { status: 403 });
  }
  let p: Principal;
  try {
    p = await auth.principal(req);
  } catch (e) {
    return Response.json(
      { error: e instanceof Denied ? e.message : "Could not establish identity" },
      { status: e instanceof Denied ? e.status : 503 },
    );
  }
  return docWs.upgrade(req, srv, p);
}

const server = Bun.serve({
  port: PORT,
  ...(demoMode && { hostname: process.env.STOKE_DEMO_BIND || "127.0.0.1" }),
  maxRequestBodySize: Number(process.env.STOKE_MAX_REQUEST_BYTES ?? 24_000_000),
  development: DEV,
  websocket: docWs.handlers, // with its payload and backpressure limits
  routes: {
    ...shellRoutes,
    "/healthz": () => Response.json({ ok: true }, { headers: { "cache-control": "no-store" } }),
    "/ws/doc/*": (req, srv) => docWsRoute(req, srv),
    "/analytics/definitions": shell ? countedStatic(shell.index, "GET /analytics/definitions") : index,
    "/analytics/engine-v1/*": browserEngine,
    "/analytics/view": views ? requests.admit(views.handle) : () => new Response(null, { status: 204 }),
    "/analytics/*": (req) =>
      analytics(req, requestBase(req), analyticsRoot, undefined, {
        clientIp: clientIp(req),
        principal: async () => (await auth.principal(req).catch(() => ({} as Principal))).practitioner,
      }),
    "/fhir": counted(async (req) => gzipped(req, await router.fhirBaseRoute(req))),
    "/fhir/$stream": (req, srv) => track("live", "GET $stream", () => router.streamRoute(req, srv)),
    "/fhir/Practitioner/$profile": counted(async (req) => gzipped(req, await memberDirectory(req))),
    "/fhir/Practitioner/$community": counted(async (req) => gzipped(req, await memberDirectory(req))),
    "/fhir/*": counted(async (req) => gzipped(req, await router.proxy(req))),
    "/auth/me": (req) => track("read", "GET /auth/me", () => adminRoutes.authMe(req)),
    "/auth/github": adminRoutes.authGithub,
    "/auth/callback": requests.admit(adminRoutes.githubCallback),
    "/auth/logout": requests.admit((req) => Promise.resolve(adminRoutes.authLogout(req))),
    "/auth/agent-tokens": requests.admit(adminRoutes.tokenRoute),
    "/auth/agent-tokens/*": requests.admit(adminRoutes.tokenRoute),
    "/api/shell": requests.admit((req: Request) =>
      atIngress(req, clientIp, () => track("read", "GET /api/shell", async () => gzipped(req, await shellService.handle(req)))),
    ),
    "/api/meetings": requests.admit((req: Request) =>
      atIngress(req, clientIp, () => track("read", "GET /api/meetings", async () => gzipped(req, await meetingsIndex.handle(req)))),
    ),
    "/api/space/:key/home": requests.admit((req: Request) =>
      atIngress(req, clientIp, () => track("read", "GET /api/space/:key/home", async () => gzipped(req, await spaceHome.handle(req)))),
    ),
    "/api/admin/spaces": requests.admit(adminRoutes.adminSpaces),
    "/api/calendar": requests.admit(async (req: Request) => gzipped(req, await calendar.handle(req))),
    "/api/calendar/*": requests.admit(async (req: Request) => gzipped(req, await calendar.handle(req))),
    "/calendar/feed/*": requests.admit(async (req: Request) => gzipped(req, await calendar.handle(req))),
    "/reference": reference,
    "/reference/*": reference,
    "/guide": serveGuidePage,
    "/guide/": serveGuidePage,
    "/help": (req) => guide.serveHelpRedirect(req),
    "/help/": (req) => guide.serveHelpRedirect(req),
    "/api/guide": countedStatic((req) => guide.serveApi(req), "GET /api/guide"),
    "/guide-shots/*": countedStatic((req) => guide.serveShot(req), "GET /guide-shots/*"),
    "/robots.txt": () =>
      new Response(
        [
          "User-agent: *",
          "Disallow: /fhir/",
          "Disallow: /api/",
          "Disallow: /ws/",
          "Disallow: /auth/",
          "Disallow: /find",
          "Disallow: /analytics/engine-v1/",
          "Allow: /",
          "Allow: /meetings",
          "Allow: /calendar",
          "Allow: /community",
          "Allow: /forms",
          "Allow: /spaces",
          "Allow: /s/",
          "Allow: /pages/",
          "Allow: /guide",
          "Allow: /llms.txt",
          "Allow: /llms-full.txt",
          "",
        ].join("\n"),
        {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "public, max-age=3600",
          },
        },
      ),
    "/llms.txt": async (req) =>
      new Response(await llmsShort(llmsContext(req)), { headers: { "content-type": "text/plain; charset=utf-8" } }),
    "/llms-full.txt": async (req) =>
      new Response(await llmsFull(llmsContext(req), new URL(req.url).searchParams.get("section") ?? undefined), {
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    "/ops/stats": opsStats,
    "/*": serveHtml ? requests.admit(countedStatic(serveHtml, "GET / (index.html)")) : index,
  },
});

console.log(`Stoke on :${PORT} -> ${native ? "native-postgres" : UPSTREAM} (GitHub sign-in ${githubEnabled ? "on" : "off"})`);
const started = liveRef.start();

if (sharedReads || (!DEV && process.env.STOKE_WARM_GROUPS !== undefined)) {
  void calendar.warm().catch(() => console.warn("Calendar warmup failed. Will retry on demand."));
}
if (native?.publicOutline) {
  void router.directoryJson().catch(() => console.warn("Directory warmup failed"));
} else if (!DEV && process.env.STOKE_WARM_GROUPS !== undefined) {
  void warmWorkspace(
    process.env.STOKE_WARM_GROUPS,
    router.directoryJson,
    outline.json,
    (kind) => console.warn("Workspace warm-up failed (" + kind + "). The next visit will retry."),
  );
}
if (!native && process.env.STOKE_BINARY_SWEEP !== "off") startSweeper({ upstream: UPSTREAM });

export async function stopApplication() {
  const admitted = requests.close();
  liveRef.streams.closeAll();
  // Flush all dirty Yjs rooms & close doc WebSockets with 1012 before stopping the HTTP server and PG pools.
  await liveRef.docs.stop();
  const stopped = server.stop(false);
  await started;
  liveRef.subs.stop();
  liveRef.backstop.stop();
  await Promise.all([admitted, stopped]);
  liveRef.presence.stop();
  try {
    await views?.stop();
  } catch (e) {
    console.warn("View count shutdown flush failed:", (e as Error)?.message);
  }
  await native?.close();
}

if (import.meta.main) onTermination(stopApplication);
