import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { createAdminRoutes } from "./adminRoutes";
import { createAuth, Denied } from "./auth";
import { createOpsHandler } from "./ops";
import { createFhirRouter } from "./fhirRoute";
import { createWritePipeline } from "./writeRules";
import { calendarService } from "../calendar/service";
import { toAppointment } from "../calendar/model";
import { checkCsrf, hasSessionCookie } from "./csrf";
import { SYS_SPACE_KEY } from "../model";
import { rosterFor } from "../wiki/membership";
import { calendarAccess } from "../engine/current";
import { executeCommand } from "../engine/commit";
import { generation } from "../engine/metadata";
import { AnalyticsError, createWorkerGuard } from "../analytics/query";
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

describe("MEDIUM-5: Calendar members-only calls require active roster-* membership (never public Group.member)", () => {
  test("calendarAccess() and calendarService.grants() ignore public space Group.member and authorize solely from active roster-* terms", async () => {
    const spaceId = "cf-fhiri";
    const spaceGroup = {
      resourceType: "Group",
      id: spaceId,
      active: true,
      actual: true,
      type: "practitioner",
      name: "FHIR Infrastructure",
      identifier: [{ system: SYS_SPACE_KEY, value: "FHIRI" }],
      member: [
        { entity: { reference: "Practitioner/self-joiner" } },
        { entity: { reference: "Practitioner/roster-member" } },
      ],
    };
    const rosterGroup = rosterFor(spaceId, [
      { person: "roster-member", role: "member", start: "2020-01-01" },
      { person: "roster-chair", role: "cochair", start: "2020-01-01" },
      { person: "expired-member", role: "member", start: "2020-01-01", end: "2020-12-31" },
    ]);

    // 1. Native PG calendarAccess() scope resolution
    const runCalendarAccess = async (who: string) => {
      const person = `Practitioner/${who}`;
      const matched = [spaceGroup, rosterGroup].filter((g) =>
        (g.member || []).some((m: any) => m.entity?.reference === person),
      );
      const tx = (async () =>
        matched.map((g) => ({ key: `Group/${g.id}`, body: JSON.stringify(g) }))) as any;
      return calendarAccess(tx, { practitioner: who, method: "github" }, false);
    };

    const selfJoinAccess = await runCalendarAccess("self-joiner");
    expect(selfJoinAccess.scopes).not.toContain(`calendar:members:${spaceId}`);
    expect(selfJoinAccess.scopes).not.toContain(`calendar:chairs:${spaceId}`);

    const expiredAccess = await runCalendarAccess("expired-member");
    expect(expiredAccess.scopes).not.toContain(`calendar:members:${spaceId}`);

    const memberAccess = await runCalendarAccess("roster-member");
    expect(memberAccess.scopes).toContain(`calendar:members:${spaceId}`);
    expect(memberAccess.scopes).not.toContain(`calendar:chairs:${spaceId}`);

    const chairAccess = await runCalendarAccess("roster-chair");
    expect(chairAccess.scopes).toContain(`calendar:members:${spaceId}`);
    expect(chairAccess.scopes).toContain(`calendar:chairs:${spaceId}`);

    // 2. calendarService HTTP agenda visibility check
    const start = "2026-10-27T15:00:00Z";
    const mkCall = (id: string, audience: "public" | "members" | "chairs") =>
      toAppointment({
        id,
        version: "1",
        owner: spaceId,
        ownerName: "FHIR Infrastructure",
        space: "FHIRI",
        title: `${audience} call`,
        start,
        minutes: 60,
        cancelled: false,
        audience,
      });
    const allCalls = [
      mkCall("c-pub", "public"),
      mkCall("c-mem", "members"),
      mkCall("c-chr", "chairs"),
    ];
    const queryIdsFor = async (who: string) => {
      const person = `Practitioner/${who}`;
      const groups = [spaceGroup, rosterGroup].filter((g) =>
        (g.member || []).some((m: any) => m.entity?.reference === person),
      );
      const cal = calendarService({
        upstream: "http://127.0.0.1/fhir",
        demo: false,
        principal: async () => ({ practitioner: who, method: "github" }),
        base: () => "https://stoke.example",
        provenance: () => ({}),
        wrote: () => {},
        fhirFetch: async (path) => {
          if (path.startsWith("Group?")) {
            const list = path.includes("member=") ? groups : [spaceGroup, rosterGroup];
            return Response.json({
              resourceType: "Bundle",
              total: list.length,
              entry: list.map((resource) => ({ resource })),
            });
          }
          if (path.startsWith("Basic?")) {
            return Response.json({ resourceType: "Bundle", total: 0, entry: [] });
          }
          return Response.json({ resourceType: "Bundle", total: 0, entry: [] });
        },
        scanAgenda: async (_req, visit) => {
          for (const c of allCalls) visit(c);
          return { actor: { practitioner: who, method: "github" }, groups, preferences: null };
        },
      });
      const res = await cal.handle(
        new Request("https://stoke.example/api/calendar?from=2026-10-27T00:00:00Z&to=2026-10-28T00:00:00Z"),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      return body.calls.map((c: any) => c.id);
    };

    // Public Group.member without roster-* term CANNOT see members-only calls
    expect(await queryIdsFor("self-joiner")).toEqual(["c-pub"]);
    // Expired roster-* term CANNOT see members-only calls
    expect(await queryIdsFor("expired-member")).toEqual(["c-pub"]);
    // Active roster-* member CAN see members-only calls (not chairs-only)
    expect(await queryIdsFor("roster-member")).toEqual(["c-pub", "c-mem"]);
    // Active roster-* cochair CAN see all calls
    expect(await queryIdsFor("roster-chair")).toEqual(["c-pub", "c-mem", "c-chr"]);
  });
});

describe("LOW-1: PUT/DELETE with If-Match hides restricted-scope resource existence", () => {
  test("returns uniform 412 for nonexistent vs out-of-scope resources when If-Match is supplied", async () => {
    const dbRows = new Map<string, { key: string; scope: string; current_version: number; deleted: boolean }>([
      ["Task/secret-task", { key: "Task/secret-task", scope: "space-secret", current_version: 1, deleted: false }],
    ]);

    const makeMockDb = () => {
      const tx: any = (strings: TemplateStringsArray | any[], ...vals: any[]) => {
        if (!Array.isArray(strings) || !("raw" in strings)) return strings;
        const sqlText = strings.join("?");
        if (sqlText.includes("select key,scope,current_version,deleted from resource")) {
          const wanted = vals[0] as string[];
          return Promise.resolve(wanted.flatMap((k) => (dbRows.has(k) ? [dbRows.get(k)!] : [])));
        }
        return Promise.resolve([]);
      };
      tx.unsafe = () => ({
        simple: async () => [[], [{ stamp: "1", definition: generation }]],
      });
      return {
        begin: async (_iso: string, fn: (t: any) => Promise<any>) => fn(tx),
      } as any;
    };

    const runMutation = async (method: "PUT" | "DELETE", url: string, ifMatch?: string) => {
      const db = makeMockDb();
      const entry =
        method === "PUT"
          ? {
              request: { method: "PUT", url, ...(ifMatch ? { ifMatch } : {}) },
              resource: { resourceType: "Task", id: url.split("/")[1], status: "requested", intent: "order" },
            }
          : { request: { method: "DELETE", url, ...(ifMatch ? { ifMatch } : {}) } };
      try {
        await executeCommand(
          db,
          { scope: "public", actor: "Practitioner/alice", base: "https://stoke.example/fhir" },
          "test",
          "{}",
          async () => () => ({ resourceType: "Bundle", type: "transaction", entry: [entry] }),
          undefined,
          () => true,
        );
        return { status: 200, message: "" };
      } catch (e: any) {
        return { status: e.status, message: e.message };
      }
    };

    // PUT with If-Match: nonexistent ID vs restricted-scope ID (matching or non-matching version) MUST be identical 412!
    const missingPut = await runMutation("PUT", "Task/does-not-exist", 'W/"1"');
    const secretPutSameVer = await runMutation("PUT", "Task/secret-task", 'W/"1"');
    const secretPutOtherVer = await runMutation("PUT", "Task/secret-task", 'W/"99"');
    expect(missingPut).toEqual({ status: 412, message: "Version precondition failed" });
    expect(secretPutSameVer).toEqual(missingPut);
    expect(secretPutOtherVer).toEqual(missingPut);

    // DELETE with If-Match: nonexistent vs restricted-scope MUST also be identical 412!
    const missingDelIfMatch = await runMutation("DELETE", "Task/does-not-exist", 'W/"1"');
    const secretDelIfMatch = await runMutation("DELETE", "Task/secret-task", 'W/"1"');
    expect(missingDelIfMatch).toEqual({ status: 412, message: "Version precondition failed" });
    expect(secretDelIfMatch).toEqual(missingDelIfMatch);

    // DELETE without If-Match: nonexistent vs restricted-scope MUST be identical 404!
    const missingDel = await runMutation("DELETE", "Task/does-not-exist");
    const secretDel = await runMutation("DELETE", "Task/secret-task");
    expect(missingDel).toEqual({ status: 404, message: "Resource unavailable" });
    expect(secretDel).toEqual(missingDel);

    // PUT without If-Match against out-of-scope resource returns 404 (cannot overwrite another scope's key)
    const secretPutNoIfMatch = await runMutation("PUT", "Task/secret-task");
    expect(secretPutNoIfMatch).toEqual({ status: 404, message: "Resource unavailable" });
  });
});

describe("LOW-2: __Host- session cookies and server-side revocation on logout", () => {
  test("emits __Host-stoke_session with Secure on HTTPS, plain stoke_session on HTTP dev, and enforces CSRF on both", async () => {
    const httpsAuth = createAuth({
      secret: "cookie-secret-0123456789abcdef",
      githubEnabled: true,
      demoMode: false,
      cookieSecure: true,
      fromBearer: async () => undefined,
      lookupPractitioner: async () => true,
    });
    const httpsCookie = httpsAuth.makeCookie({
      githubId: 7,
      login: "alice",
      practitioner: "gh-alice",
      name: "Alice",
    });
    expect(httpsCookie).toMatch(/^__Host-stoke_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/);
    expect(httpsCookie).not.toContain("Domain=");
    expect(httpsAuth.makeStateCookie("abc123")).toBe(
      "__Host-stoke_state=abc123; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
    );

    const httpAuth = createAuth({
      secret: "cookie-secret-0123456789abcdef",
      githubEnabled: true,
      demoMode: false,
      cookieSecure: false,
      fromBearer: async () => undefined,
      lookupPractitioner: async () => true,
    });
    const httpCookie = httpAuth.makeCookie({
      githubId: 7,
      login: "alice",
      practitioner: "gh-alice",
      name: "Alice",
    });
    expect(httpCookie).toMatch(/^stoke_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
    expect(httpCookie).not.toContain("Secure");

    // Transition: HTTPS auth accepts BOTH __Host-stoke_session and legacy stoke_session
    const hostPair = httpsCookie.split(";")[0];
    const legacyPair = httpCookie.split(";")[0];
    expect(await httpsAuth.principal(new Request("https://stoke.example/fhir/Task", { headers: { cookie: hostPair } }))).toEqual({
      practitioner: "gh-alice",
      method: "github",
    });
    expect(await httpsAuth.principal(new Request("https://stoke.example/fhir/Task", { headers: { cookie: legacyPair } }))).toEqual({
      practitioner: "gh-alice",
      method: "github",
    });

    // CSRF detection MUST recognize __Host-stoke_session=
    const hostPostNoOrigin = new Request("https://stoke.example/fhir/Task", {
      method: "POST",
      headers: { cookie: hostPair },
    });
    expect(hasSessionCookie(hostPostNoOrigin)).toBe(true);
    expect(checkCsrf(hostPostNoOrigin, new Set(["https://stoke.example"]))).toBeDefined();
  });

  test("POST /auth/logout immediately revokes the session cookie server-side", async () => {
    const auth = createAuth({
      secret: "logout-secret-0123456789abcdef",
      githubEnabled: true,
      demoMode: false,
      cookieSecure: true,
      fromBearer: async () => undefined,
      lookupPractitioner: async () => true,
    });
    const routes = createAdminRoutes({
      auth,
      store: {} as any,
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      githubEnabled: true,
      publicUrl: "https://stoke.example",
      extraOrigins: [],
      agentRoute: async () => new Response("ok"),
      invalidateDirectory: () => {},
    });

    const cookie1 = auth.makeCookie({ githubId: 10, login: "alice", practitioner: "gh-alice", name: "Alice" }).split(";")[0];
    const cookie2 = auth.makeCookie({ githubId: 10, login: "alice", practitioner: "gh-alice", name: "Alice" }).split(";")[0];

    // Both cookies initially authenticate
    expect(await auth.principal(new Request("https://stoke.example/fhir/Task", { headers: { cookie: cookie1 } }))).toEqual({
      practitioner: "gh-alice",
      method: "github",
    });
    expect(await auth.principal(new Request("https://stoke.example/fhir/Task", { headers: { cookie: cookie2 } }))).toEqual({
      practitioner: "gh-alice",
      method: "github",
    });

    // Log out session 1
    const logoutRes = routes.authLogout(
      new Request("https://stoke.example/auth/logout", {
        method: "POST",
        headers: {
          cookie: cookie1,
          origin: "https://stoke.example",
          "sec-fetch-site": "same-origin",
        },
      }),
    );
    expect(logoutRes.status).toBe(204);
    expect(logoutRes.headers.getSetCookie()).toEqual([
      "__Host-stoke_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      "stoke_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
    ]);

    // Replaying revoked cookie1 is immediately rejected!
    expect(auth.session(new Request("https://stoke.example/fhir/Task", { headers: { cookie: cookie1 } }))).toBeUndefined();
    expect(await auth.principal(new Request("https://stoke.example/fhir/Task", { headers: { cookie: cookie1 } }))).toEqual({});

    // Independent session cookie2 remains valid until revoked
    expect(await auth.principal(new Request("https://stoke.example/fhir/Task", { headers: { cookie: cookie2 } }))).toEqual({
      practitioner: "gh-alice",
      method: "github",
    });

    // Per-user revocation immediately invalidates all remaining sessions for gh-alice
    auth.revokeUserSessions("gh-alice");
    expect(await auth.principal(new Request("https://stoke.example/fhir/Task", { headers: { cookie: cookie2 } }))).toEqual({});
  });
});

describe("LOW-3: DuckDB /analytics/query anonymous concurrency & rate-limit guard", () => {
  test("caps concurrent anonymous workers at 1 while reserving remaining slots for authenticated users", () => {
    let now = 1_000_000;
    const guard = createWorkerGuard({ maxTotal: 3, maxAnon: 1, ratePerSec: 1, burst: 3, now: () => now });

    // Anonymous #1 takes the 1 anonymous slot
    const relAnon1 = guard.acquire({ authenticated: false, clientIp: "203.0.113.1" });
    expect(guard.stats()).toEqual({ active: 1, activeAnon: 1 });

    // Anonymous #2 is immediately rejected with 429 + Retry-After
    try {
      guard.acquire({ authenticated: false, clientIp: "203.0.113.2" });
      expect.unreachable("second concurrent anonymous query should be rejected");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AnalyticsError);
      expect(e.status).toBe(429);
      expect(e.retryAfter).toBeGreaterThanOrEqual(1);
    }

    // Authenticated users #1 and #2 STILL succeed concurrently (2 reserved slots!)
    const relAuth1 = guard.acquire({ authenticated: true, clientIp: "203.0.113.1" });
    const relAuth2 = guard.acquire({ authenticated: true, clientIp: "203.0.113.1" });
    expect(guard.stats()).toEqual({ active: 3, activeAnon: 1 });

    // Authenticated #3 hits global maxTotal=3 cap -> 429 + Retry-After
    try {
      guard.acquire({ authenticated: true });
      expect.unreachable("4th total worker should be rejected");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AnalyticsError);
      expect(e.status).toBe(429);
      expect(e.retryAfter).toBeGreaterThanOrEqual(1);
    }

    relAnon1();
    relAuth1();
    relAuth2();
    expect(guard.stats()).toEqual({ active: 0, activeAnon: 0 });

    // Per-IP anonymous rate limit: burst=3 (1 already used by 203.0.113.1 above -> 2 left)
    guard.acquire({ authenticated: false, clientIp: "203.0.113.1" })();
    guard.acquire({ authenticated: false, clientIp: "203.0.113.1" })();
    try {
      guard.acquire({ authenticated: false, clientIp: "203.0.113.1" });
      expect.unreachable("4th anonymous query in same second from same IP should be rate-limited");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AnalyticsError);
      expect(e.status).toBe(429);
      expect(e.retryAfter).toBeGreaterThanOrEqual(1);
    }

    // Authenticated caller from the SAME rate-limited IP still succeeds
    const relAuthSameIp = guard.acquire({ authenticated: true, clientIp: "203.0.113.1" });
    relAuthSameIp();

    // Anonymous caller from a DIFFERENT IP still succeeds
    const relOtherIp = guard.acquire({ authenticated: false, clientIp: "198.51.100.9" });
    relOtherIp();

    // After token refill, original IP can query again
    now += 2000;
    const relRefilled = guard.acquire({ authenticated: false, clientIp: "203.0.113.1" });
    relRefilled();
  });
});
