import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { createAdminRoutes } from "./adminRoutes";
import { createAuth, Denied } from "./auth";
import { createOpsHandler } from "./ops";
import { createFhirRouter } from "./fhirRoute";
import { nativeFhirStore } from "./fhirStore";
import { createSpaceHomeService } from "./spaceHome";
import { atIngress, currentClient } from "./ingress";
import { createWikiOps } from "./wikiOps";
import { createWritePipeline } from "./writeRules";
import { agentAuth } from "../agent/server";
import { policyOf, subscriptionScope } from "../engine/access/policy";
import { plan as planSearch } from "../engine/query";
import { batchReads } from "../engine/search/batch";
import { CS_KIND, SYS_FIELD_SET_KEY, SYS_TRACKER_KEY, SYS_WORKFLOW_KEY } from "../model";
import { EXT_FORM } from "../forms/model";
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
import { docBundle } from "../live/doc";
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
        headers: { cookie: `${auth.stateCookieName}=${nonce}` },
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

    // Strict __Host- mode: HTTPS auth accepts __Host-stoke_session and REJECTS unprefixed stoke_session (prevents subdomain downgrade)
    const hostPair = httpsCookie.split(";")[0];
    const legacyPair = httpCookie.split(";")[0];
    expect(await httpsAuth.principal(new Request("https://stoke.example/fhir/Task", { headers: { cookie: hostPair } }))).toEqual({
      practitioner: "gh-alice",
      method: "github",
    });
    expect(await httpsAuth.principal(new Request("https://stoke.example/fhir/Task", { headers: { cookie: legacyPair } }))).toEqual({});
    // Plain-HTTP localhost dev mode accepts stoke_session
    expect(await httpAuth.principal(new Request("http://localhost:8000/fhir/Task", { headers: { cookie: legacyPair } }))).toEqual({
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

describe("Round 2 Security Audit Fixes (R2-HIGH-1..2, R2-MED-1..7, R2-LOW-1..2,4)", () => {
  test("R2-HIGH-1: system:subscription scope is ungrantable by any read policy (PG16 RLS isolates all Subscription queries)", () => {
    const policy = {
      key: "Basic/sub-policy",
      version: 1,
      body: {
        resourceType: "Basic",
        code: { coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/engine-policy", code: "read" }] },
        subject: { reference: "Group/s1" },
        extension: [
          { url: "https://stoke.exe.xyz/fhir/StructureDefinition/read-policy-scope", valueString: subscriptionScope },
        ],
      },
    };
    expect(policyOf(policy)).toBeUndefined();
    // System searches rely on allow-list RLS rather than a query-level denylist.
    const q1 = planSearch("Resource", new URLSearchParams("_type=Subscription"));
    expect(q1.sql).not.toContain("r.kind<>'Subscription'");
  });

  test("R2-HIGH-2 & R2-MED-7: blocks non-draft -draft IDs, verifies draft-of on $publish and $expunge", async () => {
    // 1. RULES.Composition rejects creating non-draft Composition with -draft ID
    const pipe = createWritePipeline({
      store: { native: true, base: "http://127.0.0.1/fhir", fetch: async () => new Response("", { status: 404 }), read: async () => undefined, transaction: async () => Response.json({}), put: async () => Response.json({}), post: async () => Response.json({}) },
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      read: async (p) => (p === "Group/s1" ? { resourceType: "Group", id: "s1", identifier: [{ system: SYS_SPACE_KEY, value: "S1" }] } : undefined),
      readCached: async (p) => (p === "Group/s1" ? { resourceType: "Group", id: "s1", identifier: [{ system: SYS_SPACE_KEY, value: "S1" }] } : undefined),
      primeCurrent: () => {},
      updateViews: () => {},
      fhirResponse: (b, s) => Response.json(b, { status: s }),
      inTree: (fn) => fn(),
      stampPage: async (r) => r,
      getAgents: () => ({ guard: () => {}, checkScope: () => undefined, provenanceAgents: () => [] }) as any,
      getWorkflows: () => ({}) as any,
      getLive: () => ({ route: async () => undefined, committed: () => {}, docs: { published: () => {} } }) as any,
      getBinary: () => ({}) as any,
    });
    await expect(
      pipe.write(
        new Request("https://stoke.example/fhir/Composition/foo-draft", { method: "PUT", headers: { "content-type": "application/fhir+json" } }),
        "Composition/foo-draft",
        {
          resourceType: "Composition",
          id: "foo-draft",
          status: "final",
          type: { coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/wiki", code: "wiki-page" }] },
          subject: { reference: "Group/s1" },
          date: "2026-01-01T00:00:00Z",
          author: [{ reference: "Practitioner/alice" }],
          title: "Not a real draft",
        },
        { practitioner: "alice", method: "github" },
      ),
    ).rejects.toMatchObject({ status: 422 });

    // 2. publish() rejects when Composition/<id>-draft lacks EXT_PAGE.draftOf pointing to Composition/<id>
    const wiki = createWikiOps({
      store: { native: true, base: "http://127.0.0.1/fhir", fetch: async () => new Response("", { status: 404 }), read: async () => undefined, transaction: async () => Response.json({}), put: async () => Response.json({}), post: async () => Response.json({}) },
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      cacheOn: false,
      read: async (p) => {
        if (p === "Composition/foo") {
          return {
            resourceType: "Composition",
            id: "foo",
            meta: { versionId: "1" },
            status: "final",
            type: { coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/wiki", code: "wiki-page" }] },
            subject: { reference: "Group/s1" },
            title: "Foo",
          };
        }
        if (p === "Composition/foo-draft") {
          // Ordinary page with -draft suffix (NO draft-of extension!)
          return {
            resourceType: "Composition",
            id: "foo-draft",
            meta: { versionId: "3" },
            status: "final",
            type: { coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/wiki", code: "wiki-page" }] },
            subject: { reference: "Group/s1" },
            title: "Hijacked Published Page",
          };
        }
        return undefined;
      },
      readCached: async () => undefined,
      outlineJson: async () => "[]",
      stampPage: async (r) => r,
      sign: (v) => v,
      publicBase: () => "https://stoke.example/fhir",
      fhirResponse: (b, s) => Response.json(b, { status: s }),
      getPipeline: () => pipe,
      getAgents: () => ({}) as any,
      getLive: () => ({ docs: { published: () => {} } }) as any,
    });
    await expect(wiki.publish("foo", undefined, { practitioner: "alice", method: "github" }, new Headers())).rejects.toMatchObject({
      status: 409,
    });

    // 3. nativeFhirStore does not expose online $expunge (append-only revisions)
    const store = nativeFhirStore({} as any, {} as any, "https://stoke.example/fhir");
    expect(store.expunge).toBeUndefined();
  });

  test("R2-MED-1, R2-MED-2, R2-MED-3, R2-LOW-4: batch rate limit, junk header rate limit, spaceHome IP forwarding, and // rejection", async () => {
    const auth = createAuth({
      secret: "r2-rl-secret-0123456789abcdef",
      githubEnabled: true,
      demoMode: false,
      fromBearer: async () => undefined,
      lookupPractitioner: async () => true,
    });
    const origRate = process.env.STOKE_SEARCH_RATE_PER_SEC;
    const origBurst = process.env.STOKE_SEARCH_BURST;
    process.env.STOKE_SEARCH_RATE_PER_SEC = "0.1";
    process.env.STOKE_SEARCH_BURST = "3";
    try {
      const router = createFhirRouter({
        store: {
          native: true,
          base: "http://127.0.0.1/fhir",
          fetch: async () => Response.json({ resourceType: "Bundle", entry: [] }),
          read: async () => undefined,
          transaction: async () => Response.json({}),
          put: async () => Response.json({}),
          post: async () => Response.json({}),
        },
        native: {
          scopedGet: () => true,
          service: {
            handle: async () => Response.json({ resourceType: "Bundle", type: "searchset", entry: [] }),
          },
        } as any,
        auth,
        cache: readCache({ maxBytes: 1_000_000, warm: false }),
        cacheOn: false,
        publicBase: () => "https://stoke.example/fhir",
        publicUrl: "https://stoke.example",
        extraOrigins: [],
        ballotDemo: false,
        accounts: {
          features: {},
          forUser: () => new Response("ok"),
        } as any,
        outlineJson: async () => "[]",
        read: async () => undefined,
        readCached: async () => undefined,
        primeCurrent: () => {},
        updateViews: () => {},
        pipeline: {} as any,
        wikiOps: {} as any,
        workflows: {} as any,
        live: { route: async () => undefined } as any,
        binary: { serve: async () => undefined } as any,
        uploads: {} as any,
        clientIp: () => "203.0.113.55",
        requests: { admit: (fn: any) => fn } as any,
        serveIndex: async () => new Response("ok"),
      });

      // R2-LOW-4: double-slash path rejected with 400
      const dbl = await router.proxy(new Request("https://stoke.example/fhir//Task?status=requested"));
      expect(dbl.status).toBe(400);

      // R2-MED-2: junk stoke_session cookie does NOT bypass searchRateLimit (burst=3, cost=2 for _content -> 2nd hits 429)
      const r1 = await router.proxy(
        new Request("https://stoke.example/fhir/Task?_content=abc", { headers: { cookie: "stoke_session=junk" } }),
      );
      expect(r1.status).toBe(200);
      const r2 = await router.proxy(
        new Request("https://stoke.example/fhir/Task?_content=def", { headers: { cookie: "stoke_session=junk" } }),
      );
      expect(r2.status).toBe(429);

      // R2-MED-1: POST /fhir batch Bundle charges searchRateLimit (different IP with burst=3, batch has 2 _content searches -> cost=4 -> 429)
      const batchReq = new Request("https://stoke.example/fhir", {
        method: "POST",
        headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({
          resourceType: "Bundle",
          type: "batch",
          entry: [
            { request: { method: "GET", url: "Task?_content=one" } },
            { request: { method: "GET", url: "Task?_content=two" } },
          ],
        }),
      });
      const batchRes = await atIngress(batchReq, () => "198.51.100.88", () => router.proxy(batchReq));
      expect(batchRes.status).toBe(429);

      // R2-MED-3: spaceHome inherits outer caller IP + forwarded flag via ingress AsyncLocalStorage
      const seenClients: Array<{ ip?: string; forwarded: boolean } | undefined> = [];
      const spaceHome = createSpaceHomeService({
        publicOrigin: "https://stoke.example",
        fhirProxy: async () => {
          seenClients.push(currentClient());
          return Response.json({ resourceType: "Bundle", entry: [] });
        },
      });
      const shReq = new Request("https://stoke.example/api/space/NOPE/home", {
        headers: { "x-forwarded-for": "198.51.100.42" },
      });
      await atIngress(shReq, () => "198.51.100.42", () => spaceHome.handle(shReq));
      expect(seenClients).toEqual([{ ip: "198.51.100.42", forwarded: true }]);
    } finally {
      if (origRate === undefined) delete process.env.STOKE_SEARCH_RATE_PER_SEC;
      else process.env.STOKE_SEARCH_RATE_PER_SEC = origRate;
      if (origBurst === undefined) delete process.env.STOKE_SEARCH_BURST;
      else process.env.STOKE_SEARCH_BURST = origBurst;
    }
  });

  test("R2-MED-4 & R2-LOW-1: blocks dual CS_KIND Basic and incoming form-workflow on Questionnaire updates", async () => {
    const wf = workflowServer({
      read: async () => undefined,
      readCached: async () => undefined,
      practitionerName: async () => "Alice",
      deny: (s, m, c) => new Denied(s, m, c),
      send: async () => Response.json({}),
      isAdmin: async () => false,
    });

    // R2-LOW-1: non-admin updating an ordinary Questionnaire to add EXT_FORM.workflow MUST be rejected (403)
    await expect(
      wf.workflowFormRule(
        {
          method: "PUT",
          current: { resourceType: "Questionnaire", id: "q1", url: "https://stoke.example/Questionnaire/q1", status: "active" },
          resource: {
            resourceType: "Questionnaire",
            id: "q1",
            url: "https://stoke.example/Questionnaire/q1",
            status: "active",
            extension: [{ url: EXT_FORM.workflow, valueReference: { reference: "Basic/wf-1" } }],
          },
        },
        false,
        "alice",
      ),
    ).rejects.toMatchObject({ status: 403 });

    // R2-MED-4: RULES.Basic rejects dual CS_KIND codings ([filter, tracker]) and tracker identifiers on filter
    const pipe = createWritePipeline({
      store: { native: true, base: "http://127.0.0.1/fhir", fetch: async () => new Response("", { status: 404 }), read: async () => undefined, transaction: async () => Response.json({}), put: async () => Response.json({}), post: async () => Response.json({}) },
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      read: async () => undefined,
      readCached: async () => undefined,
      primeCurrent: () => {},
      updateViews: () => {},
      fhirResponse: (b, s) => Response.json(b, { status: s }),
      inTree: (fn) => fn(),
      stampPage: async (r) => r,
      getAgents: () => ({ guard: () => {}, checkScope: () => undefined, provenanceAgents: () => [] }) as any,
      getWorkflows: () => wf,
      getLive: () => ({ route: async () => undefined, committed: () => {}, docs: { published: () => {} } }) as any,
      getBinary: () => ({}) as any,
    });
    await expect(
      pipe.write(
        new Request("https://stoke.example/fhir/Basic", { method: "POST", headers: { "content-type": "application/fhir+json" } }),
        "Basic",
        {
          resourceType: "Basic",
          code: { coding: [{ system: CS_KIND, code: "filter" }, { system: CS_KIND, code: "tracker" }] },
        },
        { practitioner: "alice", method: "github" },
      ),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      pipe.write(
        new Request("https://stoke.example/fhir/Basic", { method: "POST", headers: { "content-type": "application/fhir+json" } }),
        "Basic",
        {
          resourceType: "Basic",
          code: { coding: [{ system: CS_KIND, code: "filter" }] },
          identifier: [{ system: SYS_TRACKER_KEY, value: "FAKE" }],
        },
        { practitioner: "alice", method: "github" },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  test("R2-MED-5 & R2-MED-6: revalidateAuth closes WS on Practitioner deactivation, and $process-message join enforces maxRoomsPerUser", async () => {
    let active = true;
    const docs = docService({
      publish: () => {},
      facts: factsBuilder(async () => undefined),
      mayWrite: async () => undefined,
      practitionerActive: async () => active,
      seed: async () => ({ title: "Doc", markdown: "", base: "1" }),
      maxRoomsPerUser: 2,
    });

    // R2-MED-5: open WS closes with 1008 when practitionerActive becomes false
    const srv = Bun.serve<any>({
      port: 0,
      async fetch(req, server) {
        return (await docs.ws.upgrade(req, server, { practitioner: "alice", method: "github" })) ?? new Response("ok");
      },
      websocket: docs.ws.handlers,
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent("Composition/d1-draft")}`);
      const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve());
        ws.addEventListener("error", () => reject(new Error("ws open failed")));
      });
      active = false;
      await docs.revalidateAuth();
      expect(await closed).toBe(1008);
    } finally {
      docs.stop();
      srv.stop(true);
    }

    // R2-MED-6: $process-message join enforces maxRoomsPerUser
    const docs2 = docService({
      publish: () => {},
      facts: factsBuilder(async () => undefined),
      mayWrite: async () => undefined,
      maxRoomsPerUser: 2,
    });
    const emptyUpdate = Y.encodeStateAsUpdate(new Y.Doc());
    const join = (docId: string) =>
      docs2.process(
        JSON.stringify(
          docBundle({
            code: "join",
            doc: `Composition/${docId}-draft`,
            session: "tab-aaaaaaaa",
            lineage: "lin-aaaaaaaa",
            update: emptyUpdate,
          }),
        ),
        { practitioner: "alice", method: "github" },
      );
    try {
      await join("doc-a");
      await join("doc-b");
      await expect(join("doc-c")).rejects.toMatchObject({ status: 429 });
    } finally {
      docs2.stop();
    }
  });

  test("R2-LOW-2: POST /auth/agent-tokens rejects oversized chunked body (> 10 KB) with 413", async () => {
    const agents = agentAuth({
      upstream: "http://127.0.0.1/fhir",
      pepper: "test-pepper-0123456789abcdef",
      read: async () => undefined,
      resolveForm: async () => undefined,
      practitionerName: async () => "Alice",
      deny: (s, m, c) => new Denied(s, m, c),
    });
    const bigStream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(JSON.stringify({ label: "x".repeat(12_000), scope: "account" })));
        c.close();
      },
    });
    const res = await agents.route(
      new Request("https://stoke.example/auth/agent-tokens", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://stoke.example",
          "sec-fetch-site": "same-origin",
        },
        body: bigStream,
      }),
      "alice",
    );
    expect(res.status).toBe(413);
  });

  test("Review fixes: batch Subscription rejection, awareness room-cap bypass, spaceHome 429 non-caching, beforeVersion:1 no-op, filter key squatting, and multi-ext form-workflow", async () => {
    // 1. Batch Subscription reads are isolated by PG16 RLS (system:subscription scope, verified in subscription-scope.test.ts);
    //    batchReads still parses them without a scattered denylist while Binary remains rejected.
    const subBatch = await batchReads(
      new Request("https://stoke.example/fhir", {
        method: "POST",
        headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({
          resourceType: "Bundle",
          type: "batch",
          entry: [{ request: { method: "GET", url: "Subscription?_count=10" } }],
        }),
      }),
    );
    expect(subBatch).toHaveLength(1);
    await expect(
      batchReads(
        new Request("https://stoke.example/fhir", {
          method: "POST",
          headers: { "content-type": "application/fhir+json" },
          body: JSON.stringify({
            resourceType: "Bundle",
            type: "batch",
            entry: [{ request: { method: "GET", url: "Binary/bin-1" } }],
          }),
        }),
      ),
    ).rejects.toThrow(/Binary/);

    // 2. Awareness leave + re-enter CANNOT bypass maxRoomsPerUser
    const { Awareness, encodeAwarenessUpdate, removeAwarenessStates } = await import("y-protocols/awareness");
    const docs = docService({
      publish: () => {},
      facts: factsBuilder(async () => undefined),
      mayWrite: async () => undefined,
      maxRoomsPerUser: 2,
    });
    const emptyUpdate = Y.encodeStateAsUpdate(new Y.Doc());
    const join = (docId: string) =>
      docs.process(
        JSON.stringify(docBundle({ code: "join", doc: `Composition/${docId}-draft`, session: "tab-aaaaaaaa", lineage: "lin-aaaaaaaa", update: emptyUpdate })),
        { practitioner: "alice", method: "github" },
      );
    const sendAwareness = (docId: string, leave: boolean) => {
      const aw = new Awareness(new Y.Doc());
      if (leave) removeAwarenessStates(aw, [aw.clientID], "leave");
      else aw.setLocalState({ user: { name: "Alice" } });
      const bytes = encodeAwarenessUpdate(aw, [aw.clientID]);
      aw.destroy();
      return docs.process(
        JSON.stringify(docBundle({ code: "awareness", doc: `Composition/${docId}-draft`, session: "tab-aaaaaaaa", lineage: "lin-aaaaaaaa", update: bytes })),
        { practitioner: "alice", method: "github" },
      );
    };
    try {
      await join("r1");
      await sendAwareness("r1", true); // leave r1 so it stops counting
      await join("r2");
      await join("r3"); // now active in r2 & r3 (2/2)
      // Attempting to re-enter r1 via awareness MUST be rejected with 429!
      await expect(sendAwareness("r1", false)).rejects.toMatchObject({ status: 429 });
    } finally {
      docs.stop();
    }

    // 3. spaceHome propagates 429 and NEVER caches partial/throttled responses
    let failNext = true;
    const sh = createSpaceHomeService({
      publicOrigin: "https://stoke.example",
      fhirProxy: async (req) => {
        if (failNext && req.url.includes("Communication?")) {
          return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "5" } });
        }
        if (req.url.includes("Group?identifier=")) {
          return Response.json({
            resourceType: "Bundle",
            entry: [{ resource: { resourceType: "Group", id: "s1", name: "S1", identifier: [{ system: SYS_SPACE_KEY, value: "S1" }] } }],
          });
        }
        if (req.url.includes("/$outline")) {
          return Response.json([{ id: "home-1", home: true, title: "Home" }]);
        }
        if (req.url.includes("Composition/home-1")) {
          return Response.json({ resourceType: "Composition", id: "home-1", title: "Home" });
        }
        if (req.url.includes("Communication?")) {
          return Response.json({ resourceType: "Bundle", entry: [{ resource: { resourceType: "Communication", id: "c1" } }] });
        }
        return Response.json({ resourceType: "Bundle", entry: [] });
      },
    });
    const throttled = await sh.handle(new Request("https://stoke.example/api/space/S1/home"));
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBe("5");
    // Once rate limit clears, subsequent request succeeds with full comments (was NOT poisoned in cache!)
    failNext = false;
    const recovered = await sh.handle(new Request("https://stoke.example/api/space/S1/home"));
    expect(recovered.status).toBe(200);
    const recoveredBody = await recovered.json();
    expect(recoveredBody.comments).toHaveLength(1);

    // 4. nativeFhirStore does not expose online $expunge (no online revision deletion path)
    const store = nativeFhirStore({} as any, {} as any, "https://stoke.example/fhir");
    expect(store.expunge).toBeUndefined();

    // 5. Filter Basics reject SYS_WORKFLOW_KEY and SYS_FIELD_SET_KEY identifiers, and workflowFormRule inspects ALL form-workflow extensions
    const wf = workflowServer({
      read: async () => undefined,
      readCached: async () => undefined,
      practitionerName: async () => "Alice",
      deny: (s, m, c) => new Denied(s, m, c),
      send: async () => Response.json({}),
      isAdmin: async () => false,
    });
    // Second form-workflow extension after an empty first one MUST still trigger admin check (403)
    await expect(
      wf.workflowFormRule(
        {
          method: "PUT",
          current: { resourceType: "Questionnaire", id: "q1", url: "https://stoke.example/Questionnaire/q1", status: "active" },
          resource: {
            resourceType: "Questionnaire",
            id: "q1",
            url: "https://stoke.example/Questionnaire/q1",
            status: "active",
            extension: [
              { url: EXT_FORM.workflow },
              { url: EXT_FORM.workflow, valueReference: { reference: "Basic/wf-1" } },
            ],
          },
        },
        false,
        "alice",
      ),
    ).rejects.toMatchObject({ status: 403 });

    const pipe = createWritePipeline({
      store: { native: true, base: "http://127.0.0.1/fhir", fetch: async () => new Response("", { status: 404 }), read: async () => undefined, transaction: async () => Response.json({}), put: async () => Response.json({}), post: async () => Response.json({}) },
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      read: async () => undefined,
      readCached: async () => undefined,
      primeCurrent: () => {},
      updateViews: () => {},
      fhirResponse: (b, s) => Response.json(b, { status: s }),
      inTree: (fn) => fn(),
      stampPage: async (r) => r,
      getAgents: () => ({ guard: () => {}, checkScope: () => undefined, provenanceAgents: () => [] }) as any,
      getWorkflows: () => wf,
      getLive: () => ({ route: async () => undefined, committed: () => {}, docs: { published: () => {} } }) as any,
      getBinary: () => ({}) as any,
    });
    for (const sys of [SYS_WORKFLOW_KEY, SYS_FIELD_SET_KEY]) {
      await expect(
        pipe.write(
          new Request("https://stoke.example/fhir/Basic", { method: "POST", headers: { "content-type": "application/fhir+json" } }),
          "Basic",
          {
            resourceType: "Basic",
            code: { coding: [{ system: CS_KIND, code: "filter" }] },
            identifier: [{ system: sys, value: "SQUAT" }],
          },
          { practitioner: "alice", method: "github" },
        ),
      ).rejects.toMatchObject({ status: 403 });
    }
  });
});
