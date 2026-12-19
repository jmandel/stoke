import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { createAdminRoutes } from "./adminRoutes";
import { createAuth, Denied } from "./auth";
import { createOpsHandler } from "./ops";
import { createFhirRouter } from "./fhirRoute";
import { createWritePipeline } from "./writeRules";
import { calendarService } from "../calendar/service";
import { checkCsrf } from "./csrf";
import { readStructuredDoc } from "../wiki/structuredDoc";
import { docService } from "../live/server/docs";
import { factsBuilder } from "../live/server/facts";
import { Bus } from "../live/server/bus";
import { subscriptions } from "../live/server/subscriptions";
import { streams } from "../live/server/stream";
import { BP, CS_CHANNEL_TYPE, topicUrl } from "../live/topics";
import { ballotCommand } from "../ballot/operation";
import { readCache } from "../readCache";
import { workflowServer } from "../workflow/server";

describe("HIGH-1: Recycled GitHub username account takeover prevention", () => {
  test("persists immutable gh.id on create and rejects mismatched or missing gh.id on existing Practitioner", async () => {
    const stored = new Map<string, any>();
    const auth = createAuth({
      secret: "test-secret-0123456789abcdef",
      githubEnabled: true,
      demoMode: false,
      lookupPractitioner: async (id) => stored.get(`Practitioner/${id}`)?.active !== false && stored.has(`Practitioner/${id}`),
      fromBearer: async () => undefined,
    });
    const admin = createAdminRoutes({
      store: {
        native: true,
        base: "http://127.0.0.1/fhir",
        fetch: async (path) => {
          const r = stored.get(path);
          return r ? Response.json(r, { status: 200 }) : new Response("Not Found", { status: 404 });
        },
        read: async (p) => stored.get(p),
        transaction: async () => Response.json({}),
        put: async (path, resource) => {
          stored.set(path, resource);
          return Response.json(resource, { status: 201 });
        },
        post: async () => Response.json({}),
      },
      auth,
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      githubEnabled: true,
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      publicUrl: "https://stoke.example",
      extraOrigins: [],
      agentRoute: async () => new Response("ok"),
      invalidateDirectory: () => {},
    });

    const origFetch = globalThis.fetch;
    let mockGhUser: { id: number; login: string; name?: string } = { id: 1001, login: "alice", name: "Alice" };
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.includes("github.com/login/oauth/access_token")) {
        return Response.json({ access_token: "gho_test" });
      }
      if (url.includes("api.github.com/user")) {
        return Response.json(mockGhUser);
      }
      return origFetch(input);
    }) as any;

    const runCallback = async () => {
      const nonce = "st-1";
      const req = new Request(`https://stoke.example/auth/callback?code=abc&state=${encodeURIComponent(`${nonce}|/`)}`, {
        headers: { cookie: `stoke_state=${nonce}` },
      });
      return admin.githubCallback(req);
    };

    try {
      // 1. First login creates Practitioner/gh-alice with immutable https://github.com/id|1001
      const res1 = await runCallback();
      expect(res1.status).toBe(302);
      const created = stored.get("Practitioner/gh-alice");
      expect(created?.identifier).toContainEqual({ system: "https://github.com/id", value: "1001" });

      // 2. Same user (id 1001) logging in again succeeds
      const res2 = await runCallback();
      expect(res2.status).toBe(302);

      // 3. Different GitHub user (id 9999) who recycled username "alice" is rejected with 403!
      mockGhUser = { id: 9999, login: "alice", name: "Attacker" };
      const res3 = await runCallback();
      expect(res3.status).toBe(403);

      // 4. Legacy Practitioner/gh-legacy without stored https://github.com/id is routed to admin review (403)
      stored.set("Practitioner/gh-legacy", {
        resourceType: "Practitioner",
        id: "gh-legacy",
        active: true,
        identifier: [{ system: "https://github.com", value: "legacy" }],
      });
      mockGhUser = { id: 5555, login: "legacy", name: "Legacy" };
      const res4 = await runCallback();
      expect(res4.status).toBe(403);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("HIGH-2: /ops/stats loopback bypass behind reverse proxies", () => {
  test("refuses loopback shortcut when proxy headers or trustProxy are active, unless operator authenticated", async () => {
    const auth = createAuth({
      secret: "test-secret-0123456789abcdef",
      githubEnabled: false,
      demoMode: true,
      lookupPractitioner: async (id) => id === "op-1",
      fromBearer: async () => undefined,
    });
    const handler = createOpsHandler({
      cacheOn: false,
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      liveStats: () => ({}),
      searchStats: {},
      auth,
      isOperator: async (who) => who === "op-1",
      socketAddress: () => "127.0.0.1",
      isProduction: () => false,
      trustProxy: () => false,
    });

    // Direct loopback without proxy headers -> 200
    expect((await handler(new Request("http://127.0.0.1/ops/stats"))).status).toBe(200);

    // Loopback WITH proxy headers -> 403 (even for ?heap!)
    const proxyHeaders: Record<string, string>[] = [
      { "x-forwarded-for": "203.0.113.5" },
      { forwarded: "for=203.0.113.5" },
      { "x-real-ip": "203.0.113.5" },
    ];
    for (const hdr of proxyHeaders) {
      const r = await handler(new Request("http://127.0.0.1/ops/stats?heap", { headers: hdr }));
      expect(r.status).toBe(403);
    }

    // With trustProxy=true -> 403 even without proxy headers
    const behindProxy = createOpsHandler({
      cacheOn: false,
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      liveStats: () => ({}),
      searchStats: {},
      auth,
      isOperator: async (who) => who === "op-1",
      socketAddress: () => "127.0.0.1",
      trustProxy: () => true,
    });
    expect((await behindProxy(new Request("http://127.0.0.1/ops/stats"))).status).toBe(403);

    // Authenticated operator behind proxy -> 200
    const opRes = await behindProxy(
      new Request("http://127.0.0.1/ops/stats", {
        headers: { "x-forwarded-for": "203.0.113.5", "x-stoke-acting-as": "op-1" },
      }),
    );
    expect(opRes.status).toBe(200);
  });
});

describe("HIGH-3 & MEDIUM-8 & MEDIUM-11: Streaming body caps, calendar CSRF, and Prefer cache key", () => {
  test("POST /fhir/Task/_search rejects oversized chunked stream without Content-Length (413) & caches Prefer separately", async () => {
    const seenPrefer: string[] = [];
    const router = createFhirRouter({
      store: {
        native: true,
        base: "http://127.0.0.1/fhir",
        fetch: async () => Response.json({ resourceType: "Bundle", total: 0 }),
        read: async () => undefined,
        transaction: async () => Response.json({}),
        put: async () => Response.json({}),
        post: async () => Response.json({}),
      },
      native: {
        scopedGet: () => true,
        service: {
          handle: async (req: Request) => {
            const pref = req.headers.get("prefer") ?? "";
            seenPrefer.push(pref);
            return Response.json({ resourceType: "Bundle", type: "searchset", total: pref.includes("lenient") ? 9 : 1 });
          },
        },
      } as any,
      auth: {
        pickerAllowed: false,
        browserClaim: () => undefined,
        principal: async () => ({}),
        invalidatePractitioner: () => {},
      } as any,
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      cacheOn: true,
      publicBase: () => "http://127.0.0.1",
      publicUrl: "http://127.0.0.1",
      extraOrigins: [],
      ballotDemo: false,
      accounts: () => new Response("{}"),
      outlineJson: async () => "[]",
      read: async () => undefined,
      readCached: async () => undefined,
      primeCurrent: () => {},
      updateViews: () => {},
      pipeline: {} as any,
      wikiOps: {} as any,
      workflows: {} as any,
      live: { route: async () => undefined, stream: async () => new Response("ok") } as any,
      binary: { serve: async () => undefined } as any,
      uploads: { admit: () => ({ release: () => {} }) } as any,
      clientIp: () => "127.0.0.1",
      requests: { admit: () => () => {} } as any,
      serveIndex: () => new Response("index"),
    });

    // HIGH-3: Chunked ReadableStream > MAX_SEARCH_BODY (1 MB) with NO Content-Length header -> 413
    const bigStream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("q=" + "a".repeat(1_100_000)));
        c.close();
      },
    });
    const chunkedRes = await router.proxy(
      new Request("http://127.0.0.1/fhir/Task/_search", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: bigStream,
      }),
    );
    expect(chunkedRes.status).toBe(413);

    // MEDIUM-11: Public FHIR cache separates Prefer: handling=lenient vs handling=strict & emits Vary: ..., Prefer
    const rLenient = await router.proxy(
      new Request("http://127.0.0.1/fhir/Task?status=requested", {
        headers: { accept: "application/fhir+json", prefer: "handling=lenient" },
      }),
    );
    expect(rLenient.status).toBe(200);
    expect(rLenient.headers.get("vary")).toContain("Prefer");
    expect((await rLenient.json()).total).toBe(9);

    const rStrict = await router.proxy(
      new Request("http://127.0.0.1/fhir/Task?status=requested", {
        headers: { accept: "application/fhir+json", prefer: "handling=strict" },
      }),
    );
    expect(rStrict.status).toBe(200);
    expect((await rStrict.json()).total).toBe(1);
    expect(seenPrefer).toEqual(["handling=lenient", "handling=strict"]);
  });

  test("Calendar POST enforces checkCsrf (403) and streaming 128 KB body limit (413)", async () => {
    const cal = calendarService({
      upstream: "http://127.0.0.1/fhir",
      demo: true,
      principal: async () => ({ practitioner: "alice", method: "github" }),
      base: () => "https://stoke.example",
      provenance: () => ({}),
      wrote: () => {},
      checkCsrf: (req) => checkCsrf(req, new Set(["https://stoke.example"])),
    });

    // MEDIUM-8: Cross-origin cookie-authenticated POST -> 403
    const csrfRes = await cal.handle(
      new Request("https://stoke.example/api/calendar/preferences", {
        method: "POST",
        headers: {
          cookie: "stoke_session=abc",
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );
    expect(csrfRes.status).toBe(403);

    // HIGH-3: Same-origin oversized chunked stream (> 128 KB) -> 413
    const bigStream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(JSON.stringify({ pad: "x".repeat(140_000) })));
        c.close();
      },
    });
    const bigRes = await cal.handle(
      new Request("https://stoke.example/api/calendar/preferences", {
        method: "POST",
        headers: {
          cookie: "stoke_session=abc",
          origin: "https://stoke.example",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: bigStream,
      }),
    );
    expect(bigRes.status).toBe(413);
  });
});

describe("HIGH-4 & MEDIUM-10: Malformed Yjs safety and per-user room cap", () => {
  test("readStructuredDoc ignores malformed fieldSpecs entries instead of throwing", () => {
    const ydoc = new Y.Doc();
    const s = ydoc.getMap("structured");
    s.set("form", "test");
    s.set("canonical", "https://stoke.example/Questionnaire/q1");
    s.set("fieldSpecs", [null, 42, { linkId: 99 }, { linkId: "ok", text: "OK", type: "string", prose: false }]);
    const res = readStructuredDoc(ydoc);
    expect(res).toBeDefined();
    expect(res!.data.qr.item).toHaveLength(1);
    expect(res!.data.qr.item![0].linkId).toBe("ok");
  });

  test("MEDIUM-10: single user is capped at maxRoomsPerUser concurrent rooms (429)", async () => {
    const docs = docService({
      publish: () => {},
      facts: factsBuilder(async () => undefined),
      mayWrite: async () => undefined,
      maxRoomsPerUser: 2,
    });
    const srv = Bun.serve<any>({
      port: 0,
      async fetch(req, server) {
        return (await docs.ws.upgrade(req, server, { practitioner: "alice" })) ?? new Response("ok");
      },
      websocket: docs.ws.handlers,
    });
    const sockets: WebSocket[] = [];
    try {
      for (const id of ["r1", "r2"]) {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(`Composition/${id}-draft`)}`);
        await new Promise<void>((resolve) => { ws.onopen = () => resolve(); });
        sockets.push(ws);
      }
      // 3rd distinct room for alice -> 429
      const denied = await fetch(`http://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent("Composition/r3-draft")}`);
      expect(denied.status).toBe(429);
    } finally {
      sockets.forEach((s) => s.close());
      await docs.stop();
      srv.stop(true);
    }
  });
});

describe("HIGH-5 & HIGH-6: Unified ballot lock scope & reserved ballot ID squatting", () => {
  test("HIGH-5: ballotCommand serializes votes under shared 'ballot-commands' scope", async () => {
    const scopes: string[] = [];
    await ballotCommand(
      "ballot-a",
      "alice",
      { resourceType: "Parameters", parameter: [{ name: "action", valueCode: "vote" }] },
      {
        read: async () => undefined,
        send: async () => new Response("{}"),
        coordinate: async (job, scope) => {
          scopes.push(scope ?? "");
          return job();
        },
      },
    ).catch(() => {});
    expect(scopes).toEqual(["ballot-commands"]);
  });

  test("HIGH-6: blocks non-ballot writes squatting *-close, Questionnaire/ballot-*, and Basic/ballot-*", async () => {
    const read = async () => undefined;
    let wfRef!: ReturnType<typeof workflowServer>;
    const pipeline = createWritePipeline({
      store: {
        native: true,
        base: "http://127.0.0.1/fhir",
        fetch: async () => new Response("{}", { status: 200 }),
        read,
        transaction: async () => Response.json({}),
        put: async () => Response.json({}),
        post: async () => Response.json({}),
      },
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      read,
      readCached: read,
      primeCurrent: () => {},
      updateViews: () => {},
      fhirResponse: (b, s) => Response.json(b, { status: s }),
      inTree: (fn) => fn(),
      stampPage: async (r) => r,
      getAgents: () => ({ guard: () => {}, checkScope: () => {}, checkToken: async () => {}, provenanceAgents: () => [] } as any),
      getWorkflows: () => wfRef,
      getLive: () => ({ committed: () => {}, docs: { revalidateAuth: async () => {} } } as any),
      getBinary: () => ({ check: async () => {} } as any),
    });
    wfRef = workflowServer({
      read,
      readCached: read,
      practitionerName: async (id) => id,
      deny: (s, m, c, p) => new Denied(s, m, c, p),
      send: (w, p, single) => pipeline.sendChecked(w as any, p as any, single),
    });

    for (const [path, body] of [
      ["QuestionnaireResponse/reg-123-close", { resourceType: "QuestionnaireResponse", id: "reg-123-close", status: "completed" }],
      ["Questionnaire/ballot-2026may", { resourceType: "Questionnaire", id: "ballot-2026may", status: "active" }],
      ["Basic/ballot-2026may", { resourceType: "Basic", id: "ballot-2026may", code: { text: "x" } }],
    ] as const) {
      await expect(
        pipeline.write(new Request(`http://127.0.0.1/fhir/${path}`, { method: "PUT" }), path, body, { practitioner: "user-1" }),
      ).rejects.toMatchObject({ status: 403 });
    }
  });
});

describe("MEDIUM-7 & MEDIUM-9: Deactivated agent token owner & SSE anonymous per-IP cap", () => {
  test("MEDIUM-7: auth.principal rejects bearer agent token when owner Practitioner is inactive", async () => {
    const auth = createAuth({
      secret: "test-secret-0123456789abcdef",
      githubEnabled: true,
      demoMode: false,
      lookupPractitioner: async () => false,
      fromBearer: async () => ({
        token: "tok-1",
        owner: "deactivated-1",
        scope: { kind: "account" },
        device: "dev-1",
        label: "bot",
      }) as any,
    });
    await expect(
      auth.principal(new Request("http://127.0.0.1/fhir/Task", { headers: { authorization: "Bearer stoke_x" } })),
    ).rejects.toMatchObject({ status: 401 });
  });

  test("MEDIUM-9: streams() enforces maxStreamsPerAnonIp (429)", async () => {
    const bus = new Bus();
    const subs = subscriptions({
      upstream: "http://127.0.0.1/fhir",
      publicUrl: "http://127.0.0.1",
      production: false,
      pepper: "test-pepper",
      facts: factsBuilder(async () => undefined),
      deny: (s, m, c) => new Denied(s, m, c),
      tokenActive: async () => true,
      bus,
      fhirFetch: async () => Response.json({ resourceType: "Bundle", entry: [] }),
    });
    const sse = streams(bus, subs, "http://127.0.0.1/fhir", undefined, undefined, {
      maxStreamsPerAnonIp: 2,
    });
    const refuse = (status: number, code: string, text: string) => Response.json({ code, text }, { status });
    try {
      const anon = { ip: "198.51.100.77" };
      const created = await subs.write(
        "POST",
        undefined,
        {
          resourceType: "Subscription",
          status: "requested",
          criteria: topicUrl("space-activity"),
          _criteria: { extension: [{ url: BP.filterCriteria, valueString: "space=SIA" }] },
          channel: { type: "rest-hook", _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] } },
        },
        anon,
      );
      const subId = created.body.id;
      const openOne = () => sse.handle(new Request(`http://127.0.0.1/fhir/$stream?subscription=${subId}`), anon, refuse);
      expect(openOne().status).toBe(200);
      expect(openOne().status).toBe(200);
      // 3rd concurrent anonymous stream from same IP -> 429
      expect(openOne().status).toBe(429);
    } finally {
      sse.closeAll();
      subs.stop();
    }
  });
});
