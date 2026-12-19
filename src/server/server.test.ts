// Security, auth, CSRF, ops, compression, FhirStore, and bug-fix unit tests for src/server/**.
import { describe, expect, test } from "bun:test";
import { createAuth, Denied } from "./auth";
import { allowedOriginsFor, checkCsrf, checkJsonContentType, clientIp, safeDecodeURIComponent } from "./csrf";
import { compressGzip, decompressGzip, gzipped } from "./compression";
import { createOpsHandler } from "./ops";
import { createAdminRoutes } from "./adminRoutes";
import { createFhirRouter, handleRefreshNotification } from "./fhirRoute";
import { scopeTag } from "../engine/events/refresh";
import { calendarService } from "../calendar/service";
import { readCache } from "../readCache";
import { backstop } from "../live/server/backstop";
import { binaryProxy } from "../binary/server";
import { restrictAgentAccess } from "../engine/service";
import type { FhirStore } from "./fhirStore";

describe("Security #1 & R6: unified auth (createAuth)", () => {
  const makeAuth = (opts: { githubEnabled: boolean; demoMode: boolean; lookup?: (id: string, h: boolean) => Promise<boolean>; ttlMs?: number }) =>
    createAuth({
      secret: "test-secret-0123456789abcdef",
      githubEnabled: opts.githubEnabled,
      demoMode: opts.demoMode,
      importSecret: "import-sec",
      fromBearer: async () => undefined,
      lookupPractitioner: opts.lookup ?? (async () => true),
      practitionerCacheTtlMs: opts.ttlMs ?? 60_000,
    });

  test("ignores X-Stoke-Acting-As when githubEnabled is true (even if demoMode is true)", async () => {
    const auth = makeAuth({ githubEnabled: true, demoMode: true });
    const req = new Request("https://stoke.exe.xyz/fhir/Task", {
      headers: { "x-stoke-acting-as": "admin-1" },
    });
    expect(auth.browserClaim(req)).toBeUndefined();
    expect(auth.stewardClaim(req).actor).toBeUndefined();
    expect(await auth.principal(req)).toEqual({});
    expect(auth.canUseAdminRoute({ practitioner: "admin-1", method: "picked" })).toBe(false);
    expect(auth.canUseAdminRoute({ practitioner: "admin-1", method: "github" })).toBe(true);
  });

  test("ignores X-Stoke-Acting-As when githubEnabled is false and demoMode is false", async () => {
    const auth = makeAuth({ githubEnabled: false, demoMode: false });
    const req = new Request("https://stoke.exe.xyz/fhir/Task", {
      headers: { "x-stoke-acting-as": "admin-1" },
    });
    expect(auth.browserClaim(req)).toBeUndefined();
    expect(auth.stewardClaim(req).actor).toBeUndefined();
    expect(await auth.principal(req)).toEqual({});
    expect(auth.canUseAdminRoute({ practitioner: "admin-1", method: "picked" })).toBe(false);
  });

  test("accepts X-Stoke-Acting-As only when !githubEnabled && demoMode", async () => {
    const auth = makeAuth({ githubEnabled: false, demoMode: true });
    const req = new Request("https://stoke.exe.xyz/fhir/Task", {
      headers: { "x-stoke-acting-as": "alice" },
    });
    expect(auth.browserClaim(req)).toEqual({ id: "alice", method: "picked" });
    expect(auth.stewardClaim(req)).toEqual({ signed: undefined, actor: "Practitioner/alice", method: "picked" });
    expect(await auth.principal(req)).toEqual({ practitioner: "alice", method: "picked" });
    expect(auth.canUseAdminRoute({ practitioner: "alice", method: "picked" })).toBe(true);
  });

  test("accepts signed session cookie when githubEnabled is true and rejects tampered cookies", async () => {
    const auth = makeAuth({ githubEnabled: true, demoMode: false });
    const setCookie = auth.makeCookie({ githubId: 42, login: "alice", practitioner: "gh-alice", name: "Alice" });
    const cookieVal = setCookie.split(";")[0];
    const okReq = new Request("https://stoke.exe.xyz/fhir/Task", { headers: { cookie: cookieVal } });
    expect(auth.browserClaim(okReq)).toEqual({ id: "gh-alice", method: "github" });
    expect(await auth.principal(okReq)).toEqual({ practitioner: "gh-alice", method: "github" });

    const badReq = new Request("https://stoke.exe.xyz/fhir/Task", { headers: { cookie: cookieVal + "tamper" } });
    expect(auth.browserClaim(badReq)).toBeUndefined();

    // Deactivated GitHub practitioner MUST be rejected with 401 by auth.principal()
    let active = true;
    const deactAuth = makeAuth({
      githubEnabled: true,
      demoMode: false,
      lookup: async () => active,
    });
    const ghCookie = deactAuth.makeCookie({ githubId: 43, login: "bob", practitioner: "gh-bob", name: "Bob" }).split(";")[0];
    const ghReq = new Request("https://stoke.exe.xyz/fhir/$stream", { headers: { cookie: ghCookie } });
    expect(await deactAuth.principal(ghReq)).toEqual({ practitioner: "gh-bob", method: "github" });
    active = false;
    deactAuth.invalidatePractitioner("gh-bob");
    await expect(deactAuth.principal(ghReq)).rejects.toMatchObject({ status: 401 });
  });

  test("clearCookie emits full HttpOnly; Secure; SameSite=Lax; Max-Age=0 attributes", () => {
    const auth = makeAuth({ githubEnabled: true, demoMode: false });
    expect(auth.clearCookie("stoke_session")).toBe(
      "stoke_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
    );
  });

  test("caches knownPractitioner with short TTL and supports explicit invalidation", async () => {
    let calls = 0;
    const auth = makeAuth({
      githubEnabled: false,
      demoMode: true,
      ttlMs: 40,
      lookup: async () => { calls++; return true; },
    });
    await auth.knownPractitioner("alice");
    await auth.knownPractitioner("alice");
    expect(calls).toBe(1);
    auth.invalidatePractitioner("alice");
    await auth.knownPractitioner("alice");
    expect(calls).toBe(2);
    await Bun.sleep(50);
    await auth.knownPractitioner("alice");
    expect(calls).toBe(3);
  });
});

describe("Security #3: CSRF, Content-Type, and POST-only /auth/logout", () => {
  const origins = allowedOriginsFor(new Request("https://stoke.exe.xyz/fhir/Task"), ["https://stoke.exe.xyz"]);

  test("blocks cross-site and sibling same-site (*.exe.xyz) Sec-Fetch-Site", () => {
    const crossSite = new Request("https://stoke.exe.xyz/fhir/Task", {
      method: "POST",
      headers: { cookie: "stoke_session=abc", "sec-fetch-site": "cross-site", origin: "https://stoke.exe.xyz" },
    });
    expect(checkCsrf(crossSite, origins)).toBeDefined();

    const siblingSameSite = new Request("https://stoke.exe.xyz/fhir/Task", {
      method: "POST",
      headers: { cookie: "stoke_session=abc", "sec-fetch-site": "same-site", origin: "https://evil.exe.xyz" },
    });
    expect(checkCsrf(siblingSameSite, origins)).toBeDefined();
  });

  test("blocks cookie-authenticated mutations missing Sec-Fetch-Site or Origin", () => {
    const missingBoth = new Request("https://stoke.exe.xyz/fhir/Task", {
      method: "POST",
      headers: { cookie: "stoke_session=abc" },
    });
    expect(checkCsrf(missingBoth, origins)).toBeDefined();

    const missingOrigin = new Request("https://stoke.exe.xyz/fhir/Task", {
      method: "POST",
      headers: { cookie: "stoke_session=abc", "sec-fetch-site": "same-origin" },
    });
    expect(checkCsrf(missingOrigin, origins)).toBeDefined();
  });

  test("allows cookie-authenticated mutation with same-origin Sec-Fetch-Site and exact Origin", () => {
    const ok = new Request("https://stoke.exe.xyz/fhir/Task", {
      method: "POST",
      headers: { cookie: "stoke_session=abc", "sec-fetch-site": "same-origin", origin: "https://stoke.exe.xyz" },
    });
    expect(checkCsrf(ok, origins)).toBeUndefined();
  });

  test("enforces JSON / FHIR JSON Content-Type to block text/plain and form CSRF", () => {
    const formPost = new Request("https://stoke.exe.xyz/auth/agent-tokens", {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: '{"label":"x"}',
    });
    expect(checkJsonContentType(formPost)).toBeDefined();

    const urlencoded = new Request("https://stoke.exe.xyz/fhir/Task", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "a=1",
    });
    expect(checkJsonContentType(urlencoded)).toBeDefined();

    const okJson = new Request("https://stoke.exe.xyz/auth/agent-tokens", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: "{}",
    });
    expect(checkJsonContentType(okJson)).toBeUndefined();

    const okFhir = new Request("https://stoke.exe.xyz/fhir/Task", {
      method: "POST",
      headers: { "content-type": "application/fhir+json" },
      body: "{}",
    });
    expect(checkJsonContentType(okFhir)).toBeUndefined();

    const okRevokeEmpty = new Request("https://stoke.exe.xyz/auth/agent-tokens/t1/revoke", { method: "POST" });
    expect(checkJsonContentType(okRevokeEmpty, { allowEmpty: true, hasBody: false })).toBeUndefined();
  });

  test("/auth/logout requires POST, enforces CSRF, and clears cookie with full attributes", () => {
    const auth = createAuth({
      secret: "s",
      githubEnabled: true,
      demoMode: false,
      fromBearer: async () => undefined,
      lookupPractitioner: async () => true,
    });
    const dummyStore = {} as FhirStore;
    const routes = createAdminRoutes({
      auth,
      store: dummyStore,
      cache: readCache(),
      githubEnabled: true,
      publicUrl: "https://stoke.exe.xyz",
      extraOrigins: [],
      agentRoute: async () => new Response("ok"),
      invalidateDirectory: () => {},
    });

    const getRes = routes.authLogout(new Request("https://stoke.exe.xyz/auth/logout", { method: "GET" }));
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    const csrfRes = routes.authLogout(
      new Request("https://stoke.exe.xyz/auth/logout", {
        method: "POST",
        headers: { cookie: "stoke_session=xyz", "sec-fetch-site": "same-site", origin: "https://evil.exe.xyz" },
      }),
    );
    expect(csrfRes.status).toBe(403);

    const okRes = routes.authLogout(
      new Request("https://stoke.exe.xyz/auth/logout", {
        method: "POST",
        headers: { cookie: "stoke_session=xyz", "sec-fetch-site": "same-origin", origin: "https://stoke.exe.xyz" },
      }),
    );
    expect(okRes.status).toBe(204);
    expect(okRes.headers.getSetCookie()).toEqual([
      "__Host-stoke_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      "stoke_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
    ]);
  });

  test("/auth/agent-tokens returns 400 on malformed % escape and 415 on text/plain", async () => {
    const auth = createAuth({
      secret: "s",
      githubEnabled: false,
      demoMode: true,
      fromBearer: async () => undefined,
      lookupPractitioner: async () => true,
    });
    const routes = createAdminRoutes({
      auth,
      store: {} as FhirStore,
      cache: readCache(),
      githubEnabled: false,
      publicUrl: "https://stoke.exe.xyz",
      extraOrigins: [],
      agentRoute: async () => Response.json({ ok: true }),
      invalidateDirectory: () => {},
    });

    const badPct = await routes.tokenRoute(new Request("https://stoke.exe.xyz/auth/agent-tokens?q=%E0%A4%A"));
    expect(badPct.status).toBe(400);

    const badCt = await routes.tokenRoute(
      new Request("https://stoke.exe.xyz/auth/agent-tokens", {
        method: "POST",
        headers: { "content-type": "text/plain", "x-stoke-acting-as": "alice" },
        body: '{"label":"x"}',
      }),
    );
    expect(badCt.status).toBe(415);
  });
});

describe("Security #9 & #11: /ops/stats restriction and STOKE_TRUST_PROXY", () => {
  test("clientIp ignores X-Forwarded-For unless trustProxy is enabled on loopback", () => {
    const req = new Request("https://stoke.exe.xyz/fhir/Task", {
      headers: { "x-forwarded-for": "198.51.100.7" },
    });
    expect(clientIp(req, "127.0.0.1", false)).toBe("127.0.0.1");
    expect(clientIp(req, "127.0.0.1", true)).toBe("198.51.100.7");
    expect(clientIp(req, "10.0.0.5", true)).toBe("10.0.0.5");
  });

  test("/ops/stats restricts to loopback or workspace admin and disables ?heap in production", async () => {
    const auth = createAuth({
      secret: "s",
      githubEnabled: false,
      demoMode: true,
      fromBearer: async () => undefined,
      lookupPractitioner: async () => true,
    });
    let addr: string | undefined = "203.0.113.10";
    let prod = true;
    const ops = createOpsHandler({
      cacheOn: true,
      cache: readCache(),
      liveStats: () => ({ streams: 0 }),
      searchStats: {},
      auth,
      isOperator: async (who) => who === "admin-1",
      socketAddress: () => addr,
      isProduction: () => prod,
    });

    // External unauthenticated (even with spoofed X-Forwarded-For) -> 403
    const denied = await ops(
      new Request("https://stoke.exe.xyz/ops/stats", { headers: { "x-forwarded-for": "127.0.0.1" } }),
    );
    expect(denied.status).toBe(403);

    // External non-admin -> 403
    const deniedUser = await ops(
      new Request("https://stoke.exe.xyz/ops/stats", { headers: { "x-stoke-acting-as": "regular-user" } }),
    );
    expect(deniedUser.status).toBe(403);

    // External authenticated admin -> 200, but ?heap disabled in prod
    const adminRes = await ops(
      new Request("https://stoke.exe.xyz/ops/stats?heap", { headers: { "x-stoke-acting-as": "admin-1" } }),
    );
    expect(adminRes.status).toBe(200);
    const adminBody = await adminRes.json();
    expect(adminBody.heap).toBeUndefined();

    // Direct loopback -> 200, ?heap disabled in prod, enabled in dev
    addr = "127.0.0.1";
    const loopProd = await (await ops(new Request("http://127.0.0.1/ops/stats?heap"))).json();
    expect(loopProd.heap).toBeUndefined();

    prod = false;
    const loopDev = await (await ops(new Request("http://127.0.0.1/ops/stats?heap"))).json();
    expect(typeof loopDev.heap?.objects).toBe("number");
  });
});

describe("Security #8, R1, R3, & Bugs: fromHapi, fhirBaseRoute, searchFromHapi, compression, backstop, Binary ETag", () => {
  const makeRouter = (storeFetch: FhirStore["fetch"], serveIndex?: (req: Request) => Response) => {
    const store: FhirStore = {
      native: false,
      base: "http://upstream.test/fhir",
      fetch: storeFetch,
      read: async (p) => { const r = await storeFetch(p); return r.ok ? r.json() : undefined; },
      transaction: async () => new Response("{}"),
      put: async () => new Response("{}"),
      post: async () => new Response("{}"),
    };
    const auth = createAuth({
      secret: "s",
      githubEnabled: false,
      demoMode: true,
      fromBearer: async () => undefined,
      lookupPractitioner: async () => true,
    });
    return createFhirRouter({
      store,
      auth,
      cache: readCache(),
      cacheOn: false,
      publicBase: () => "https://stoke.exe.xyz",
      publicUrl: "https://stoke.exe.xyz",
      extraOrigins: [],
      ballotDemo: false,
      accounts: (_req, body) => new Response(body),
      outlineJson: async () => "[]",
      read: store.read,
      readCached: store.read,
      primeCurrent: () => {},
      updateViews: () => {},
      pipeline: {} as any,
      wikiOps: {} as any,
      workflows: {} as any,
      live: { route: async () => undefined } as any,
      binary: { serve: async () => undefined } as any,
      uploads: {} as any,
      clientIp: () => "127.0.0.1",
      requests: { closing: false } as any,
      serveIndex: serveIndex ?? (() => new Response("<html>SPA</html>", { headers: { "content-type": "text/html" } })),
    });
  };

  test("Security #8: fromHapi never passes through text/html (serves sandboxed attachment)", async () => {
    const router = makeRouter(async () => new Response("<script>alert(1)</script>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    }));
    const res = await router.fromHapi("Task/1", new Headers());
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe("attachment");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("R1: fhirBaseRoute serves shell index directly without loopback fetch", async () => {
    let servedDirect = 0;
    const router = makeRouter(
      async () => { throw new Error("should not call upstream"); },
      () => { servedDirect++; return new Response("<!doctype html>direct", { headers: { "content-type": "text/html" } }); },
    );
    const res = await router.fhirBaseRoute(
      new Request("https://stoke.exe.xyz/fhir", { headers: { accept: "text/html" } }),
    );
    expect(servedDirect).toBe(1);
    expect(await res.text()).toBe("<!doctype html>direct");
  });

  test("Bug fix: proxy returns 400 on malformed % escape instead of 500 URIError", async () => {
    const router = makeRouter(async () => new Response("{}"));
    const res = await router.proxy(new Request("https://stoke.exe.xyz/fhir/Task?q=100%"));
    expect(res.status).toBe(400);
    expect(safeDecodeURIComponent("%E0%A4%A")).toBeUndefined();
    expect(safeDecodeURIComponent("ok%20test")).toBe("ok test");
  });

  test("Bug fix: searchFromHapi parses Bundle.total via structured JSON (not 2000-byte regex)", async () => {
    // Bundle with large padding before "total" (> 2500 chars) so the old 2000-byte regex would fail.
    const bigMeta = "x".repeat(2500);
    let calls = 0;
    const router = makeRouter(async () => {
      calls++;
      return new Response(
        JSON.stringify({ resourceType: "Bundle", type: "searchset", id: bigMeta, total: 3, entry: [] }),
        { status: 200, headers: { "content-type": "application/fhir+json" } },
      );
    });
    const res = await router.searchFromHapi("Task?_count=100", new Headers());
    expect(res.status).toBe(200);
    expect(calls).toBe(1); // unstored hit succeeded without retrying
    expect(router.searchStats.unstored).toBe(1);
  });

  test("R3: async gzip compression round-trips cleanly without blocking", async () => {
    const payload = JSON.stringify({ resourceType: "Bundle", text: "a".repeat(2048) });
    const gz = await compressGzip(payload);
    const raw = new TextDecoder().decode(await decompressGzip(gz));
    expect(raw).toBe(payload);

    const res = await gzipped(
      new Request("https://stoke.exe.xyz/fhir/Task", { headers: { "accept-encoding": "gzip" } }),
      new Response(payload, { headers: { "content-type": "application/fhir+json" } }),
    );
    expect(res.headers.get("content-encoding")).toBe("gzip");
    const inflated = new TextDecoder().decode(await decompressGzip(new Uint8Array(await res.arrayBuffer())));
    expect(inflated).toBe(payload);
  });

  test("R3: retired backstop never polls HTTP", async () => {
    let emitted = 0;
    const b = backstop("", async () => { emitted++; });
    b.start();
    await b.poll();
    b.stop();
    expect(emitted).toBe(0);

    const b2 = backstop("http://127.0.0.1:1/fhir", async () => { emitted++; });
    b2.retire();
    b2.start();
    await b2.poll();
    expect(emitted).toBe(0);
  });

  test("Blob Perf: Binary serve checks If-None-Match BEFORE decoding base64", async () => {
    // 1x1 PNG header in first 32 base64 chars, followed by huge invalid/unneeded tail.
    const pngHead = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).toString("base64");
    let fullJsonRead = false;
    const proxy = binaryProxy({
      upstream: "http://upstream.test/fhir",
      deny: (s, m) => new Denied(s, m),
      read: async () => undefined,
      fhirFetch: async () =>
        new Response(
          JSON.stringify({ resourceType: "Binary", id: "b1", contentType: "image/png", meta: { versionId: "7" }, data: pngHead }),
          { status: 200, headers: { "content-type": "application/fhir+json", etag: 'W/"7"' } },
        ),
    });
    // Fast path: upstream ETag header matches If-None-Match without reading JSON or decoding base64!
    const fast304 = await proxy.serve(
      new Request("https://stoke.exe.xyz/fhir/Binary/b1", { headers: { "if-none-match": 'W/"7"' } }),
      "Binary/b1",
    );
    expect(fast304?.status).toBe(304);
    expect(fast304?.headers.get("etag")).toBe('W/"7"');

    // Second path: upstream omits ETag header, JSON has versionId "7" -> still returns 304 without full decode!
    const proxyNoHeader = binaryProxy({
      upstream: "http://upstream.test/fhir",
      deny: (s, m) => new Denied(s, m),
      read: async () => undefined,
      fhirFetch: async () => {
        fullJsonRead = true;
        return new Response(
          JSON.stringify({ resourceType: "Binary", id: "b1", contentType: "image/png", meta: { versionId: "7" }, data: pngHead }),
          { status: 200, headers: { "content-type": "application/fhir+json" } },
        );
      },
    });
    const json304 = await proxyNoHeader.serve(
      new Request("https://stoke.exe.xyz/fhir/Binary/b1", { headers: { "if-none-match": 'W/"7"' } }),
      "Binary/b1",
    );
    expect(fullJsonRead).toBe(true);
    expect(json304?.status).toBe(304);
    expect(json304?.headers.get("content-type")).toBe("image/png");
  });

  test("R3: partitioned readCache invalidates by type/resource without dropping unrelated types", async () => {
    const cache = readCache({ warm: false });
    for (let i = 0; i < 200; i++) {
      cache.put(`Task/${i}`, [{ type: "Task", id: String(i) }], { status: 200, headers: [], body: `{"id":"${i}"}` });
      cache.put(`Composition/${i}`, [{ type: "Composition", id: String(i) }], { status: 200, headers: [], body: `{"id":"${i}"}` });
    }
    cache.put("Task?status=ready", [{ type: "Task" }], { status: 200, headers: [], body: "{}" });
    cache.put("all-wildcard", ["*"], { status: 200, headers: [], body: "{}" });
    expect(cache.stats().entries).toBe(402);

    // Writing Composition/5 drops Composition/5 + wildcard, leaves all 200 Tasks + 199 other Compositions intact.
    cache.wroteResources([{ type: "Composition", id: "5", after: { resourceType: "Composition", id: "5" } }]);
    expect(cache.peek("Composition/5")).toBeUndefined();
    expect(cache.peek("all-wildcard")).toBeUndefined();
    expect(cache.peek("Composition/6")).toBeDefined();
    expect(cache.peek("Task/5")).toBeDefined();
    expect(cache.peek("Task?status=ready")).toBeDefined();
    expect(cache.stats().entries).toBe(400);

    // Type-wide write of Task drops all 200 Task/<id> and Task?status=ready, leaving all 199 Compositions intact.
    cache.wrote(["Task"]);
    expect(cache.peek("Task/0")).toBeUndefined();
    expect(cache.peek("Task/199")).toBeUndefined();
    expect(cache.peek("Task?status=ready")).toBeUndefined();
    expect(cache.peek("Composition/6")).toBeDefined();
    expect(cache.stats().entries).toBe(199);
  });

  test("Security #7: restrictAgentAccess strips workspaceAdmin, user:<id>, and answer-* scopes while preserving RLS restrictions", () => {
    const restricted = restrictAgentAccess({
      actor: "Basic/tok-1",
      epoch: "e1",
      scopes: ["public", "space-priv", "user:alice", "answer-form-1", "answer-form-2"],
      managed: ["space-priv"],
      workspaceAdmin: true,
      responseScopes: ["answer-form-1", "answer-form-2"],
      issuesOnly: true,
      ownerTask: "Task/t-1",
    });
    expect(restricted.actor).toBe("Basic/tok-1");
    expect(restricted.workspaceAdmin).toBeUndefined();
    expect(restricted.responseScopes).toBeUndefined();
    expect(restricted.scopes).toEqual(["public", "space-priv"]);
    expect(restricted.managed).toEqual(["space-priv"]);
    expect(restricted.issuesOnly).toBe(true);
    expect(restricted.ownerTask).toBe("Task/t-1");
  });

  test("private user:<id> refresh notifications preserve public $directory, practitioner, and readCache while public writes invalidate them", async () => {
    const cache = readCache({ warm: false });
    cache.put("Task/t1", [{ type: "Task", id: "t1" }], { status: 200, headers: [], body: '{"id":"t1"}' });

    let dirLoads = 0;
    let practLookups = 0;
    const auth = createAuth({
      secret: "test-secret-0123456789abcdef",
      githubEnabled: false,
      demoMode: true,
      fromBearer: async () => undefined,
      lookupPractitioner: async () => {
        practLookups++;
        return true;
      },
      practitionerCacheTtlMs: 60_000,
    });
    const fakeStore: FhirStore = {
      native: false,
      base: "http://127.0.0.1:8080/fhir",
      fetch: async () => new Response("{}", { status: 200 }),
      read: async (path: string) => {
        if (path.startsWith("Practitioner?")) {
          if (path.includes("_summary=count")) return { resourceType: "Bundle", total: 1 };
          dirLoads++;
          return {
            resourceType: "Bundle",
            total: 1,
            entry: [{ resource: { resourceType: "Practitioner", id: "alice", active: true, name: [{ text: "Alice" }] } }],
          };
        }
        return undefined;
      },
      transaction: async () => new Response("{}", { status: 200 }),
      put: async () => new Response("{}", { status: 200 }),
      post: async () => new Response("{}", { status: 201 }),
    };
    const router = createFhirRouter({
      store: fakeStore,
      auth,
      cache,
      cacheOn: true,
      publicBase: () => "https://stoke.exe.xyz",
      publicUrl: "https://stoke.exe.xyz",
      extraOrigins: [],
      ballotDemo: false,
      accounts: (_req, body) => new Response(body, { status: 200 }),
      outlineJson: async () => "{}",
      read: fakeStore.read,
      readCached: fakeStore.read,
      primeCurrent: () => {},
      updateViews: () => {},
      pipeline: {} as any,
      wikiOps: {} as any,
      workflows: {} as any,
      live: {} as any,
      binary: {} as any,
      uploads: {} as any,
      clientIp: () => "127.0.0.1",
      requests: {} as any,
      serveIndex: () => new Response("<html></html>"),
    });

    // Warm $directory and knownPractitioner caches
    await router.directoryJson();
    await auth.knownPractitioner("alice");
    expect(dirLoads).toBe(1);
    expect(practLookups).toBe(1);

    let communityInvalidations = 0;
    const actions = {
      clearCache: () => cache.clear(),
      invalidateDirectory: router.invalidateDirectory,
      invalidatePractitioner: () => auth.invalidatePractitioner(),
      invalidateCommunity: () => { communityInvalidations++; },
    };

    // Private user:<id> (My Agenda / Calendar prefs) and private scopes must NOT clear global public or community caches
    expect(handleRefreshNotification(scopeTag("user:alice"), actions)).toBe("ignored");
    expect(handleRefreshNotification(scopeTag("calendar:g-fhir-i"), actions)).toBe("ignored");
    expect(handleRefreshNotification(scopeTag("committee"), actions)).toBe("ignored");
    expect(communityInvalidations).toBe(0);
    expect(cache.peek("Task/t1")).toBeDefined();
    await router.directoryJson();
    await auth.knownPractitioner("alice");
    expect(dirLoads).toBe(1);
    expect(practLookups).toBe(1);

    // identity-directory scope invalidates ONLY $community without churning readCache or $directory
    expect(handleRefreshNotification(scopeTag("identity-directory"), actions)).toBe("community");
    expect(communityInvalidations).toBe(1);
    expect(cache.peek("Task/t1")).toBeDefined();
    await router.directoryJson();
    expect(dirLoads).toBe(1);

    // Authority scope clears readCache without blowing away public $directory / knownPractitioner / $community
    expect(handleRefreshNotification(scopeTag("authority"), actions)).toBe("cache");
    expect(communityInvalidations).toBe(1);
    expect(cache.peek("Task/t1")).toBeUndefined();
    await router.directoryJson();
    await auth.knownPractitioner("alice");
    expect(dirLoads).toBe(1);
    expect(practLookups).toBe(1);

    // Public Practitioner write or PG reconnect invalidates all caches including $community
    cache.put("Task/t1", [{ type: "Task", id: "t1" }], { status: 200, headers: [], body: '{"id":"t1"}' });
    expect(handleRefreshNotification(scopeTag("public"), actions)).toBe("all");
    expect(communityInvalidations).toBe(2);
    expect(cache.peek("Task/t1")).toBeUndefined();
    await router.directoryJson();
    await auth.knownPractitioner("alice");
    expect(dirLoads).toBe(2);
    expect(practLookups).toBe(2);

    cache.put("Task/t1", [{ type: "Task", id: "t1" }], { status: 200, headers: [], body: '{"id":"t1"}' });
    expect(handleRefreshNotification("reconnect", actions)).toBe("all");
    expect(communityInvalidations).toBe(3);
    expect(cache.peek("Task/t1")).toBeUndefined();
    await router.directoryJson();
    await auth.knownPractitioner("alice");
    expect(dirLoads).toBe(3);
    expect(practLookups).toBe(3);
  });

  test("Group/:id/$outline returns private, no-cache with ETag and 304 Not Modified on If-None-Match", async () => {
    const auth = createAuth({
      secret: "test-secret-0123456789abcdef",
      githubEnabled: false,
      demoMode: true,
      fromBearer: async () => undefined,
      lookupPractitioner: async () => true,
    });
    const cache = readCache({ maxBytes: 1024 * 1024, warm: false });
    const fakeStore = {
      native: true,
      base: "https://stoke.exe.xyz/fhir",
      fetch: async () => new Response("{}", { status: 200 }),
      read: async () => null,
      transaction: async () => new Response("{}", { status: 200 }),
      put: async () => new Response("{}", { status: 200 }),
      post: async () => new Response("{}", { status: 200 }),
      expunge: async () => new Response(null, { status: 204 }),
    };
    const outlinePayload = JSON.stringify([{ id: "p1", title: "Home" }]);
    const router = createFhirRouter({
      store: fakeStore,
      native: {
        scopedGet: () => false,
        service: {
          outlineJson: async () => outlinePayload,
        },
        SearchError: class extends Error { status = 400; },
      } as any,
      auth,
      cache,
      cacheOn: true,
      publicBase: () => "https://stoke.exe.xyz",
      publicUrl: "https://stoke.exe.xyz",
      extraOrigins: [],
      ballotDemo: true,
      accounts: (_req, body) => new Response(body, { status: 200 }),
      outlineJson: async () => outlinePayload,
      read: async () => null,
      readCached: async () => null,
      primeCurrent: () => {},
      updateViews: () => {},
      pipeline: {} as any,
      wikiOps: {} as any,
      workflows: {} as any,
      live: {} as any,
      binary: {} as any,
      uploads: {} as any,
      clientIp: () => "127.0.0.1",
      requests: { admit: (fn: any) => fn, close: async () => {} } as any,
      serveIndex: () => new Response("<html></html>"),
    });
    const first = await router.proxy(new Request("https://stoke.exe.xyz/fhir/Group/cf-oo/$outline"));
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("public, max-age=30, stale-while-revalidate=120");
    expect(first.headers.get("vary")).toContain("Cookie");
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/"[a-f0-9]{24}"$/);
    expect(await first.text()).toBe(outlinePayload);

    const second = await router.proxy(
      new Request("https://stoke.exe.xyz/fhir/Group/cf-oo/$outline", {
        headers: { "if-none-match": etag! },
      }),
    );
    expect(second.status).toBe(304);
    expect(second.headers.get("cache-control")).toBe("public, max-age=30, stale-while-revalidate=120");
    expect(second.headers.get("etag")).toBe(etag);

    const authed = await router.proxy(
      new Request("https://stoke.exe.xyz/fhir/Group/cf-oo/$outline", {
        headers: { "x-stoke-acting-as": "alice" },
      }),
    );
    expect(authed.status).toBe(200);
    expect(authed.headers.get("cache-control")).toBe("private, no-cache");
  });

  test("calendar preference saves in user:<id> scope do not invalidate global public readCache", async () => {
    const wroteCalls: string[][] = [];
    const committedScopes: string[] = [];
    const svc = calendarService({
      upstream: "http://127.0.0.1:8080/fhir",
      secret: "test-secret-0123456789abcdef",
      stable: true,
      demo: true,
      principal: async () => ({ practitioner: "alice", method: "picked" }),
      base: () => "https://stoke.exe.xyz",
      provenance: () => ({ resourceType: "Provenance" }),
      wrote: (types) => wroteCalls.push(types),
      readScoped: async () => null,
      commitScoped: async (rows) => {
        for (const r of rows) committedScopes.push(r.scope);
        return rows.map(() => ({ version: "1", updated: new Date().toISOString() }));
      },
      fhirFetch: async (path: string) => {
        if (path.startsWith("Group?")) {
          const g = {
            resourceType: "Group",
            id: "g-fhir-i",
            active: true,
            actual: true,
            type: "practitioner",
            name: "FHIR-I",
            identifier: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/space-key", value: "FHIRI" }],
          };
          return new Response(
            JSON.stringify({ resourceType: "Bundle", total: 1, entry: path.includes("_summary=count") ? [] : [{ resource: g }] }),
            { status: 200, headers: { "content-type": "application/fhir+json" } },
          );
        }
        return new Response(JSON.stringify({ resourceType: "Bundle", total: 0, entry: [] }), { status: 200 });
      },
    });
    const res = await svc.handle(
      new Request("https://stoke.exe.xyz/api/calendar/preferences", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "", action: "save", name: "My View", filter: { mine: true } }),
      }),
    );
    expect(res.status).toBe(200);
    expect(committedScopes).toEqual(["user:alice"]);
    expect(wroteCalls).toEqual([]);
  });

  test("Pack 4: gzipped compresses text/calendar (.ics) and /api/calendar/* JSON while preserving 206 Partial Content", async () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      ...Array.from({ length: 40 }, (_, i) => `BEGIN:VEVENT\r\nUID:evt-${i}@hl7.org\r\nSUMMARY:HL7 Work Group Call #${i}\r\nEND:VEVENT`),
      "END:VCALENDAR",
    ].join("\r\n");
    const icsRes = await gzipped(
      new Request("https://stoke.exe.xyz/calendar/feed/public.ics", { headers: { "accept-encoding": "gzip" } }),
      new Response(ics, { headers: { "content-type": "text/calendar; charset=utf-8" } }),
    );
    expect(icsRes.headers.get("content-encoding")).toBe("gzip");
    expect(icsRes.headers.get("vary")?.toLowerCase()).toContain("accept-encoding");
    const inflatedIcs = new TextDecoder().decode(await decompressGzip(new Uint8Array(await icsRes.arrayBuffer())));
    expect(inflatedIcs).toBe(ics);

    const apiJson = JSON.stringify({ meetings: Array.from({ length: 40 }, (_, i) => ({ id: i, title: `Session ${i}` })) });
    const apiRes = await gzipped(
      new Request("https://stoke.exe.xyz/api/calendar/preferences", { headers: { "accept-encoding": "gzip" } }),
      new Response(apiJson, { headers: { "content-type": "application/json" } }),
    );
    expect(apiRes.headers.get("content-encoding")).toBe("gzip");

    // 206 Partial Content must NEVER be altered by gzipped()
    const partial = await gzipped(
      new Request("https://stoke.exe.xyz/fhir/Binary/b1", { headers: { "accept-encoding": "gzip" } }),
      new Response("x".repeat(2048), {
        status: 206,
        headers: { "content-type": "text/plain", "content-range": "bytes 0-2047/4096" },
      }),
    );
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-encoding")).toBeNull();
    expect(partial.headers.get("content-range")).toBe("bytes 0-2047/4096");
  });

  test("Pack 4: cold shell bundle excludes yjs, agent/prompts, Issues.tsx, eliminates duplicate meetings.css, and emits modulepreload for /meetings & /people", async () => {
    const entry = new URL("../../index.html", import.meta.url).pathname;
    const built = await Bun.build({
      metafile: true,
      entrypoints: [entry],
      minify: true,
      splitting: true,
      publicPath: "/",
      target: "browser",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    expect(built.success).toBe(true);
    const mf = built.metafile!;
    const shellJs = Object.entries(mf.outputs).find(([k, v]) => k.endsWith(".js") && v.entryPoint === "index.html");
    expect(shellJs).toBeDefined();
    const shellInputs = Object.keys(shellJs![1].inputs);
    expect(shellInputs.some((i) => /(?:^|\/)yjs(?:\.|\/)/.test(i))).toBe(false);
    expect(shellInputs.some((i) => i.endsWith("src/agent/prompts.ts"))).toBe(false);
    expect(shellInputs.some((i) => i.endsWith("client/issues/Issues.tsx"))).toBe(false);
    // Cold shell JS stays well trimmed (< 600 kB raw vs 832 kB baseline)
    expect(shellJs![1].bytes).toBeLessThan(600_000);

    // meetings.css must appear in at most 1 CSS output (no duplicate CSS chunk)
    const cssWithMeetings = Object.entries(mf.outputs).filter(
      ([k, v]) => k.endsWith(".css") && Object.keys(v.inputs).some((i) => i.endsWith("client/meetings/meetings.css")),
    );
    expect(cssWithMeetings.length).toBe(1);

    // appBundle emits modulepreload Link headers for /meetings, /meetings/:id, /people, /community, /issues
    const { appBundle } = await import("../appBundle");
    const bundle = await appBundle(entry);
    for (const p of ["/meetings", "/meetings/septw-202609", "/people", "/community", "/issues", "/calendar"]) {
      const r = bundle.index(new Request(`https://stoke.exe.xyz${p}`));
      expect(r.headers.get("link")).toContain("rel=modulepreload");
    }
  }, 15000);
});
