import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { createWritePipeline } from "./writeRules";
import { createFhirRouter } from "./fhirRoute";
import { createSearchRateLimiter, isLoopbackIp } from "./rateLimit";
import { createShellService } from "./shell";
import { createSpaceHomeService } from "./spaceHome";
import { createPublicSsr } from "./ssr";
import { createWikiOps } from "./wikiOps";
import { Denied } from "./auth";
import { workflowServer } from "../workflow/server";
import { adminGroup } from "../workflow/access";
import { liveEvents } from "../live/server";
import {
  docService,
  DEFAULT_SAVE_MAX_MS,
  MAX_TOTAL_STATE,
  SESSION_IDLE_MS,
} from "../live/server/docs";
import { MAX_QUEUED, MAX_QUEUED_ALL } from "../live/server/stream";
import { factsBuilder } from "../live/server/facts";
import { decodeWsFrame, encodeWsSync, WS_SYNC_STEP1, WS_SYNC_STEP2, WS_SYNC_UPDATE } from "../live/doc";
import { nativeNotModified, nativeResponse } from "../engine/blobs/delivery";
import { restrictedResult } from "../spaceAdmin";
import { CAT_EXT_GROUP } from "../connectathon/model";
import { EXT_FORM } from "../forms/model";
import { FHIR_FEEDBACK } from "../workflow/hl7";
import {
  EXT,
  SYS_SPACE_KEY,
  fieldSetToBasic,
  spaceToGroup,
  trackerToBasic,
  workflowToBasic,
} from "../model";
import { readCache } from "../readCache";
import { bodyBudget } from "../binary/server";
import { pageComposition, draftComposition } from "../wiki/model";
import { BP, CS_CHANNEL_TYPE, topicUrl } from "../live/topics";

const ADMIN_GROUP_RESOURCE = {
  resourceType: "Group",
  id: adminGroup,
  active: true,
  type: "practitioner",
  actual: true,
  member: [{ entity: { reference: "Practitioner/admin-1" } }],
};

function makeWriteHarness(resources: Record<string, any>, opts: { operatorIds?: string[] } = {}) {
  const storeMap = new Map<string, any>(Object.entries(resources));
  const read = async (path: string) => {
    const clean = path.split("?")[0];
    if (clean === "Basic" || clean === "Task" || clean === "Questionnaire") return { resourceType: "Bundle", total: 0, entry: [] };
    return storeMap.get(clean);
  };
  let wfRef!: ReturnType<typeof workflowServer>;
  const pipeline = createWritePipeline({
    store: {
      native: true,
      base: "http://127.0.0.1/fhir",
      fetch: async () => new Response("{}", { status: 200 }),
      read,
      transaction: async (tx: any) =>
        Response.json({
          resourceType: "Bundle",
          type: "transaction-response",
          entry: (tx.entry || []).map((e: any) => ({
            resource: e.resource,
            response: { status: "200 OK", location: `${e.request.url}/_history/2`, etag: 'W/"2"' },
          })),
        }),
      put: async () => new Response("{}", { status: 200 }),
      post: async () => new Response("{}", { status: 201 }),
    },
    native: opts.operatorIds
      ? ({ isOperator: async (who: string) => opts.operatorIds!.includes(who) } as any)
      : undefined,
    cache: readCache({ maxBytes: 1_000_000, warm: false }),
    read,
    readCached: read,
    primeCurrent: () => {},
    updateViews: () => {},
    fhirResponse: (body, status) => Response.json(body, { status }),
    inTree: (fn) => fn(),
    stampPage: async (r) => r,
    getAgents: () => ({ guard: () => {}, checkScope: () => {}, checkToken: async () => {}, provenanceAgents: () => [] } as any),
    getWorkflows: () => wfRef,
    getLive: () => ({ committed: () => {}, docs: { revalidateAuth: async () => {} } } as any),
    getBinary: () => ({ check: async () => {}, serve: async () => undefined } as any),
  });
  wfRef = workflowServer({
    read,
    readCached: read,
    practitionerName: async (id) => id,
    deny: (status, message, code, path) => new Denied(status, message, code, path),
    send: (writes, p, single) => pipeline.sendChecked(writes as any, p as any, single),
    isAdmin: async (who) =>
      Boolean(opts.operatorIds?.includes(who)) || who === "admin-1",
  });
  return { pipeline, wf: wfRef };
}

describe("SEC-1: Space lead self-promotion & space-tracker authorization", () => {
  const baseSpace = spaceToGroup({
    id: "space-pub",
    key: "PUB",
    name: "Public Space",
    description: "",
    color: "#0C66E4",
    lead: "lead-1",
    trackers: [],
    members: ["lead-1", "member-1"],
  });
  baseSpace.meta = { versionId: "1" };
  baseSpace.member = [
    { entity: { reference: "Practitioner/lead-1" } },
    {
      entity: { reference: "Practitioner/colead-1" },
      extension: [{ url: CAT_EXT_GROUP.memberRole, valueCode: "lead" }],
    },
    { entity: { reference: "Practitioner/member-1" } },
  ];

  const promoteSelf = () => ({
    ...structuredClone(baseSpace),
    member: [
      ...structuredClone(baseSpace.member),
      {
        entity: { reference: "Practitioner/attacker-1" },
        extension: [{ url: CAT_EXT_GROUP.memberRole, valueCode: "lead" }],
      },
    ],
  });

  test("blocks non-lead user from self-promoting to lead or editing space members", async () => {
    const { pipeline } = makeWriteHarness({
      "Group/space-pub": baseSpace,
      [`Group/${adminGroup}`]: ADMIN_GROUP_RESOURCE,
    });
    const req = new Request("http://127.0.0.1/fhir/Group/space-pub", { method: "PUT" });
    await expect(
      pipeline.write(req, "Group/space-pub", promoteSelf(), { practitioner: "attacker-1" }),
    ).rejects.toMatchObject({ status: 403 });
  });

  test("allows existing space lead, member-role lead, and workspace admin", async () => {
    const { pipeline } = makeWriteHarness(
      {
        "Group/space-pub": baseSpace,
        [`Group/${adminGroup}`]: ADMIN_GROUP_RESOURCE,
      },
      { operatorIds: ["op-1"] },
    );
    for (const actor of ["lead-1", "colead-1", "admin-1", "op-1"]) {
      const req = new Request("http://127.0.0.1/fhir/Group/space-pub", { method: "PUT" });
      const res = await pipeline.write(req, "Group/space-pub", promoteSelf(), { practitioner: actor });
      expect(res.status).toBe(200);
    }
  });
});

describe("SEC-2 & SEC-4: POST /fhir/Practitioner gating + rate limit & POST _search rate limit", () => {
  function makeRouter(opts: {
    pickerAllowed: boolean;
    searchRateLimiter?: ReturnType<typeof createSearchRateLimiter>;
    practitionerRateLimiter?: ReturnType<typeof createSearchRateLimiter>;
    scopedHandle?: (req: Request) => Promise<Response>;
  }) {
    const ips = new WeakMap<Request, string>();
    const router = createFhirRouter({
      store: {
        native: true,
        base: "http://127.0.0.1/fhir",
        fetch: async () => Response.json({ resourceType: "Bundle", type: "searchset", total: 0, entry: [] }),
        read: async () => undefined,
        transaction: async () => Response.json({}),
        put: async () => Response.json({}),
        post: async (_p, r) => Response.json({ ...r, id: "p-new" }, { status: 201 }),
      },
      native: opts.scopedHandle
        ? ({ service: { handle: opts.scopedHandle }, scopedGet: () => true } as any)
        : undefined,
      auth: {
        pickerAllowed: opts.pickerAllowed,
        browserClaim: () => undefined,
        principal: async () => ({}),
        invalidatePractitioner: () => {},
      } as any,
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      cacheOn: false,
      publicBase: () => "http://127.0.0.1",
      publicUrl: "http://127.0.0.1",
      extraOrigins: [],
      ballotDemo: false,
      accounts: () => new Response("{}", { status: 200 }),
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
      clientIp: (req) => ips.get(req),
      requests: { admit: () => () => {} } as any,
      serveIndex: () => new Response("index"),
      searchRateLimiter: opts.searchRateLimiter,
      practitionerRateLimiter: opts.practitionerRateLimiter,
    });
    return { router, ips };
  }

  test("SEC-2: POST /fhir/Practitioner returns 403 when pickerAllowed=false", async () => {
    const { router, ips } = makeRouter({ pickerAllowed: false });
    const req = new Request("http://127.0.0.1/fhir/Practitioner", {
      method: "POST",
      headers: { "content-type": "application/fhir+json" },
      body: JSON.stringify({ resourceType: "Practitioner", name: [{ text: "Spammer" }] }),
    });
    ips.set(req, "203.0.113.10");
    const res = await router.proxy(req);
    expect(res.status).toBe(403);
  });

  test("SEC-2: POST /fhir/Practitioner enforces per-IP rate limit when pickerAllowed=true", async () => {
    const { router, ips } = makeRouter({
      pickerAllowed: true,
      practitionerRateLimiter: createSearchRateLimiter({ ratePerSec: 0.1, burst: 2, bypassLoopback: false }),
    });
    const postOne = async () => {
      const req = new Request("http://127.0.0.1/fhir/Practitioner", {
        method: "POST",
        headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({ resourceType: "Practitioner", name: [{ text: "Demo User" }] }),
      });
      ips.set(req, "203.0.113.11");
      return router.proxy(req);
    };
    expect((await postOne()).status).toBe(201);
    expect((await postOne()).status).toBe(201);
    const blocked = await postOne();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
  });

  test("SEC-4: POST /fhir/Task/_search propagates original clientIp and is rate-limited", async () => {
    expect(isLoopbackIp(undefined)).toBe(false);
    const limiter = createSearchRateLimiter({ ratePerSec: 0.1, burst: 2, bypassLoopback: true });
    // Even with undefined IP, fails closed into "unknown" bucket.
    expect(limiter.check(undefined, 1).allowed).toBe(true);
    expect(limiter.check(undefined, 1).allowed).toBe(true);
    expect(limiter.check(undefined, 1).allowed).toBe(false);

    const searchLimiter = createSearchRateLimiter({ ratePerSec: 0.1, burst: 2, bypassLoopback: true });
    const { router, ips } = makeRouter({
      pickerAllowed: false,
      searchRateLimiter: searchLimiter,
      scopedHandle: async () => Response.json({ resourceType: "Bundle", type: "searchset", total: 0 }),
    });
    const searchPost = async () => {
      const req = new Request("http://127.0.0.1/fhir/Task/_search", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "_content=ballot",
      });
      // Only the original Request has a socket IP; synthetic Request inside searchByPost does NOT!
      ips.set(req, "198.51.100.42");
      return router.proxy(req);
    };
    // _content costs 2 tokens; burst is 2 -> 1st succeeds, 2nd is 429!
    const first = await searchPost();
    if (first.status !== 200) throw new Error(`unexpected ${first.status}: ${await first.text()}`);
    expect(first.status).toBe(200);
    const limited = await searchPost();
    expect(limited.status).toBe(429);
  });
});

describe("SEC-3: Workflow, field-set, tracker, and $update-workflow authority", () => {
  const wf = { ...FHIR_FEEDBACK.workflow, id: "wf-custom", key: "custom", source: undefined };
  const wfBasic = workflowToBasic(wf);
  wfBasic.meta = { versionId: "1" };
  const fsBasic = fieldSetToBasic({ ...FHIR_FEEDBACK.fieldSet, id: "fs-custom", key: "custom-fs", source: undefined });
  fsBasic.meta = { versionId: "1" };
  const mirroredTracker = trackerToBasic({
    id: "tr-mirrored",
    key: "FHIR",
    name: "FHIR",
    counter: 5,
    source: "https://jira.hl7.org",
    workflow: wfBasic.id,
    fieldSet: fsBasic.id,
  });
  mirroredTracker.meta = { versionId: "1" };

  test("rejects non-admin workflow, field-set, tracker, workflowForm, and $update-workflow mutations", async () => {
    const { pipeline, wf: wfApi } = makeWriteHarness({
      [`Basic/${wfBasic.id}`]: wfBasic,
      [`Basic/${fsBasic.id}`]: fsBasic,
      [`Basic/${mirroredTracker.id}`]: mirroredTracker,
      [`Group/${adminGroup}`]: ADMIN_GROUP_RESOURCE,
    });
    const nonAdmin = { practitioner: "user-normal" };

    await expect(
      pipeline.write(new Request("http://127.0.0.1/fhir/Basic/wf-custom", { method: "PUT" }), "Basic/wf-custom", wfBasic, nonAdmin),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      pipeline.write(new Request("http://127.0.0.1/fhir/Basic/fs-custom", { method: "PUT" }), "Basic/fs-custom", fsBasic, nonAdmin),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      pipeline.write(new Request("http://127.0.0.1/fhir/Basic/tr-mirrored", { method: "PUT" }), "Basic/tr-mirrored", mirroredTracker, nonAdmin),
    ).rejects.toMatchObject({ status: 403 });

    const wfForm = {
      resourceType: "Questionnaire",
      id: "q-wf",
      status: "active",
      url: "https://stoke.exe.xyz/fhir/Questionnaire/q-wf",
      extension: [{ url: EXT_FORM.workflow, valueReference: { reference: `Basic/${wfBasic.id}` } }],
    };
    await expect(
      pipeline.write(new Request("http://127.0.0.1/fhir/Questionnaire/q-wf", { method: "PUT" }), "Questionnaire/q-wf", wfForm, nonAdmin),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      wfApi.updateWorkflow(wfBasic.id, { workflow: wfBasic, map: [] }, nonAdmin),
    ).rejects.toMatchObject({ status: 403 });
  });

  test("forbids swapping tracker-workflow or tracker-field-set on mirrored trackers even for admins", async () => {
    const wfAlt = workflowToBasic({ ...wf, id: "wf-alt", key: "alt" });
    const { pipeline } = makeWriteHarness({
      [`Basic/${wfBasic.id}`]: wfBasic,
      [`Basic/${wfAlt.id}`]: wfAlt,
      [`Basic/${fsBasic.id}`]: fsBasic,
      [`Basic/${mirroredTracker.id}`]: mirroredTracker,
      [`Group/${adminGroup}`]: ADMIN_GROUP_RESOURCE,
    });
    const swapped = trackerToBasic({
      id: "tr-mirrored",
      key: "FHIR",
      name: "FHIR",
      counter: 5,
      source: "https://jira.hl7.org",
      workflow: wfAlt.id,
      fieldSet: fsBasic.id,
    });
    await expect(
      pipeline.write(
        new Request("http://127.0.0.1/fhir/Basic/tr-mirrored", { method: "PUT" }),
        "Basic/tr-mirrored",
        swapped,
        { practitioner: "admin-1" },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe("SEC-5: GET /fhir/Subscription ownership enforcement", () => {
  test("blocks unauthenticated and cross-user GET Subscription/:id and filters GET Subscription search", async () => {
    const live = liveEvents({
      upstream: "http://127.0.0.1/fhir",
      publicUrl: "http://127.0.0.1",
      production: false,
      pepper: "test-pepper",
      native: true,
      fhirFetch: async () => Response.json({ resourceType: "Bundle", type: "searchset", total: 0, entry: [] }),
      read: async () => undefined,
      deny: (status, message, code) => new Denied(status, message, code),
      tokenActive: async () => true,
      mayWriteDoc: async () => undefined,
    });
    const lease = bodyBudget(1_000_000).lease();
    try {
      const subBody = {
        resourceType: "Subscription",
        status: "requested",
        criteria: topicUrl("space-activity"),
        _criteria: {
          extension: [{ url: BP.filterCriteria, valueString: "space=SECRET" }],
        },
        channel: {
          type: "rest-hook",
          _type: {
            extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }],
          },
        },
      };
      const createRes = await live.route(
        new Request("http://127.0.0.1/fhir/Subscription", {
          method: "POST",
          headers: { "content-type": "application/fhir+json" },
          body: JSON.stringify(subBody),
        }),
        "Subscription",
        { practitioner: "alice" },
        "198.51.100.1",
        lease,
      );
      expect(createRes!.status).toBe(201);
      const created = await createRes!.json();

      // Unauthenticated GET by id -> 403
      const anonGet = await live.route(
        new Request(`http://127.0.0.1/fhir/Subscription/${created.id}`),
        `Subscription/${created.id}`,
        {},
        "198.51.100.99",
        lease,
      );
      expect(anonGet!.status).toBe(403);

      // Other user GET by id -> 403
      const bobGet = await live.route(
        new Request(`http://127.0.0.1/fhir/Subscription/${created.id}`),
        `Subscription/${created.id}`,
        { practitioner: "bob" },
        "198.51.100.2",
        lease,
      );
      expect(bobGet!.status).toBe(403);

      // Unauthenticated & other-user search -> 0 results
      const anonSearch = await (await live.route(
        new Request("http://127.0.0.1/fhir/Subscription"),
        "Subscription",
        {},
        "198.51.100.99",
        lease,
      ))!.json();
      expect(anonSearch.total).toBe(0);

      // Owner sees their own Subscription
      const aliceGet = await live.route(
        new Request(`http://127.0.0.1/fhir/Subscription/${created.id}`),
        `Subscription/${created.id}`,
        { practitioner: "alice" },
        "198.51.100.1",
        lease,
      );
      expect(aliceGet!.status).toBe(200);
      const aliceSearch = await (await live.route(
        new Request("http://127.0.0.1/fhir/Subscription"),
        "Subscription",
        { practitioner: "alice" },
        "198.51.100.1",
        lease,
      ))!.json();
      expect(aliceSearch.total).toBe(1);
      expect(aliceSearch.entry[0].resource.id).toBe(created.id);
    } finally {
      lease.release();
      live.subs.stop();
      live.backstop.stop();
      live.presence.stop();
      await live.docs.stop();
    }
  });
});

describe("SEC-6: TOCTOU stale-cache pinning prevented across shell, spaceHome, and ssr", () => {
  test("shell.ts never pins an in-flight build that started before invalidate()", async () => {
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    const shell = createShellService({
      publicOrigin: "http://127.0.0.1",
      features: {},
      principal: async () => ({}),
      directoryJson: async () => "[]",
      fhirProxy: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/fhir/Group") {
          calls += 1;
          const n = calls;
          if (n === 1) await firstGate;
          const spaces =
            n === 1
              ? [
                  {
                    resource: spaceToGroup({ id: "sec", key: "SEC", name: "Secret Soon", description: "", color: "#000", trackers: [], members: [] }),
                  },
                ]
              : [];
          return Response.json({ resourceType: "Bundle", entry: spaces });
        }
        return Response.json({ resourceType: "Bundle", entry: [] });
      },
    });

    const p1 = shell.getPublicData();
    await Bun.sleep(10);
    // Space becomes restricted while p1 is in-flight!
    shell.invalidate();
    releaseFirst();
    await p1;

    // Next read MUST NOT see the stale pre-invalidation space!
    const fresh = await shell.getPublicData();
    expect(fresh!.spaces).toHaveLength(0);
  });

  test("spaceHome.ts preserves restrictedResult extension AND never pins stale in-flight cache", async () => {
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const draftFetches: string[] = [];

    const svc = createSpaceHomeService({
      publicOrigin: "http://127.0.0.1",
      fhirProxy: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/fhir/Group") {
          calls += 1;
          const n = calls;
          if (n === 1) await firstGate;
          const g = spaceToGroup({ id: "s1", key: "S1", name: n === 1 ? "Public V1" : "Restricted V2", description: "", color: "#000", trackers: [], members: [] });
          return Response.json({
            resourceType: "Bundle",
            entry: [
              {
                resource: g,
                search: {
                  mode: "match",
                  ...(n >= 2 ? { extension: [{ url: restrictedResult, valueBoolean: true }] } : {}),
                },
              },
            ],
          });
        }
        if (u.pathname.endsWith("/$outline")) {
          return Response.json([{ id: "home-1", home: true, title: "Home" }]);
        }
        if (u.pathname === "/fhir/Composition" && u.searchParams.get("_id")?.endsWith("-draft")) {
          draftFetches.push(u.search);
          return Response.json({ resourceType: "Bundle", entry: [] });
        }
        return Response.json({ resourceType: "Bundle", entry: [] });
      },
    });

    // 1. TOCTOU race: invalidate() while build #1 is in-flight
    const p1 = svc.getPublicData("S1");
    await Bun.sleep(10);
    svc.invalidate();
    releaseFirst();
    await p1;

    // 2. Subsequent read must NOT get pinned "Public V1", and must populate restricted=true
    const p2 = await svc.getPublicData("S1");
    expect(p2?.spaceName).toBe("Restricted V2");
    expect(p2?.restricted).toBe(true);

    // 3. Authenticated request to restricted space must skip draft fetch
    const authRes = await svc.handle(
      new Request("http://127.0.0.1/api/space/S1/home", { headers: { cookie: "stoke_session=abc" } }),
    );
    expect(authRes.status).toBe(200);
    const authJson = await authRes.json();
    expect(authJson.restricted).toBe(true);
    expect(draftFetches).toHaveLength(0);
  });

  test("ssr.ts never pins stale in-flight render after invalidate() AND guards malformed percent-encoding", async () => {
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    const ssr = createPublicSsr({
      htmlFor: () => ({ html: "<html><head></head><body><div id=\"root\"></div></body></html>" }),
      logoPath: "/logo.svg",
      publicOrigin: "http://127.0.0.1",
      publicFhirJson: async () => ({ resourceType: "Bundle", entry: [] }),
      calendarHandle: async () => new Response("{}", { status: 200 }),
      communityReader: async () => new Response("{}", { status: 200 }),
      spaceHomeData: async () => {
        calls += 1;
        const n = calls;
        if (n === 1) await firstGate;
        return {
          spaceId: "s1",
          spaceKey: "S1",
          spaceName: n === 1 ? "STALE-PUBLIC" : "FRESH-V2",
          outline: [],
        };
      },
    });

    const fallback = () => new Response("fallback", { status: 200 });

    // SEC-7: Malformed percent-encoding must NOT throw URIError (500)
    for (const badPath of ["/pages/%E0%A4%A", "/s/%E0%A4%A", "/meetings/%E0%A4%A"]) {
      const r = await ssr.handle(
        new Request(`http://127.0.0.1${badPath}`, { headers: { accept: "text/html" } }),
        fallback,
      );
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("fallback");
    }

    // SEC-6: TOCTOU race on /s/S1
    const p1 = ssr.handle(new Request("http://127.0.0.1/s/S1", { headers: { accept: "text/html" } }), fallback);
    await Bun.sleep(10);
    ssr.invalidate(["Group"]);
    releaseFirst();
    await p1;

    const r2 = await ssr.handle(new Request("http://127.0.0.1/s/S1", { headers: { accept: "text/html" } }), fallback);
    const html2 = await r2.text();
    expect(html2).toContain("FRESH-V2");
    expect(html2).not.toContain("STALE-PUBLIC");
  });
});

describe("SEC-7 & Wave 4 SRE: Binary Vary/Cache-Control, Yjs WS revocation/retries/reconnect, PG draft prune, caps", () => {
  test("Binary delivery sets Cache-Control: private, no-store and Vary: Accept, Cookie, Authorization on restricted scope", () => {
    const bin = { resourceType: "Binary", id: "b1", contentType: "application/pdf", meta: { versionId: "1" } };
    const pdf = Buffer.from("%PDF-1.7 test");
    const req = new Request("http://127.0.0.1/fhir/Binary/b1", { headers: { accept: "*/*" } });

    const restrictedRes = nativeResponse(req, bin, pdf, { scope: "space:secret" })!;
    expect(restrictedRes.headers.get("cache-control")).toBe("private, no-store");
    expect(restrictedRes.headers.get("vary")).toBe("Accept, Cookie, Authorization");

    const condReq = new Request("http://127.0.0.1/fhir/Binary/b1", {
      headers: { accept: "*/*", "if-none-match": 'W/"1"' },
    });
    const restricted304 = nativeNotModified(condReq, bin, { scope: "space:secret" })!;
    expect(restricted304.status).toBe(304);
    expect(restricted304.headers.get("cache-control")).toBe("private, no-store");
    expect(restricted304.headers.get("vary")).toBe("Accept, Cookie, Authorization");

    const publicRes = nativeResponse(req, bin, pdf, { scope: "public" })!;
    expect(publicRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(publicRes.headers.get("vary")).toBe("Accept");
  });

  test("Yjs WS: revalidateAuth closes revoked sockets, reconnect skips full WS_SYNC_STEP2, and failed persist is bounded & evictable", async () => {
    let clock = 100_000;
    let canWrite = true;
    let persistCalls = 0;
    const docs = docService({
      publish: () => {},
      facts: factsBuilder(async () => undefined),
      mayWrite: async () => (canWrite ? undefined : "Space is now restricted"),
      tokenActive: async () => canWrite,
      seed: async () => ({ title: "Notes", markdown: "Hello WGM", base: "Composition/p1-draft/_history/1" }),
      persist: async () => {
        persistCalls += 1;
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      },
      saveIdleMs: 5,
      saveMaxMs: 10,
      retryBaseMs: 5,
      retryMaxMs: 10,
      now: () => clock,
    });

    const srv = Bun.serve<any>({
      port: 0,
      async fetch(req, server) {
        return (await docs.ws.upgrade(req, server, { practitioner: "alice", tokenId: "tok-1" })) ?? new Response("ok");
      },
      websocket: docs.ws.handlers,
    });

    try {
      const url = `ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent("Composition/p1-draft")}?session=sess-reconnect-1`;

      // 1. Fresh connection receives WS_SYNC_STEP2 + WS_SYNC_STEP1
      const firstFrames: number[] = [];
      let lineage = "";
      const ws1 = new WebSocket(url);
      ws1.binaryType = "arraybuffer";
      await new Promise<void>((resolve) => {
        ws1.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (f?.kind === "meta" && f.meta.type === "welcome") {
            lineage = f.meta.lineage;
          }
          if (f?.kind === "sync") {
            firstFrames.push(f.subtag);
            if (f.subtag === WS_SYNC_STEP1) resolve();
          }
        };
      });
      expect(lineage).toBeTruthy();
      expect(firstFrames).toContain(WS_SYNC_STEP2);
      expect(firstFrames).toContain(WS_SYNC_STEP1);
      ws1.close();
      await Bun.sleep(20);

      // 2. Reconnect with SAME session on SAME lineage skips full WS_SYNC_STEP2 (sends only WS_SYNC_STEP1)!
      const reconnectFrames: number[] = [];
      const ws2 = new WebSocket(`${url}&lineage=${encodeURIComponent(lineage)}`);
      ws2.binaryType = "arraybuffer";
      await new Promise<void>((resolve) => {
        ws2.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (f?.kind === "sync") {
            reconnectFrames.push(f.subtag);
            if (f.subtag === WS_SYNC_STEP1) resolve();
          }
        };
      });
      expect(reconnectFrames).not.toContain(WS_SYNC_STEP2);
      expect(reconnectFrames).toContain(WS_SYNC_STEP1);

      // 3. Push an edit -> triggers persist 403 -> must NOT loop infinitely (1 attempt, then persistExhausted=true)
      const local = new Y.Doc();
      local.getText("markdown").insert(0, "edit");
      ws2.send(encodeWsSync(WS_SYNC_UPDATE, Y.encodeStateAsUpdate(local)));
      await Bun.sleep(50);
      expect(persistCalls).toBe(1);
      expect(docs.session("Composition/p1-draft")?.persistExhausted).toBe(true);

      // 4. Policy invalidation revokes access -> revalidateAuth closes open socket with 1008
      const closed = new Promise<number>((resolve) => {
        ws2.onclose = (ev) => resolve(ev.code);
      });
      canWrite = false;
      await docs.revalidateAuth();
      expect(await closed).toBe(1008);

      // 5. After SESSION_IDLE_MS, sweep() evicts the persistExhausted room instead of pinning it in RAM forever!
      await Bun.sleep(20);
      clock += SESSION_IDLE_MS + 1000;
      docs.sweep();
      expect(docs.count()).toBe(0);
    } finally {
      await docs.stop();
      srv.stop(true);
    }
  });

  test("Wave 4 SRE: wikiOps.publish never expunges draft history on native PG (even with STOKE_PRUNE_DRAFT_HISTORY=1)", async () => {
    const expungeCalls: string[] = [];
    const page = pageComposition({
      id: "pg-1",
      title: "Page",
      space: "s1",
      author: "alice",
      sections: [],
    });
    page.meta = { versionId: "1", lastUpdated: "2026-01-01T00:00:00Z" };
    const draft = draftComposition(page, { title: "Page", sections: [] });
    draft.id = "pg-1-draft";
    draft.meta = { versionId: "10" };
    const ops = createWikiOps({
      store: {
        native: true,
        base: "http://127.0.0.1/fhir",
        fetch: async () => Response.json({}),
        read: async () => undefined,
        transaction: async () => Response.json({}),
        put: async () => Response.json({}),
        post: async () => Response.json({}),
        expunge: async (path) => {
          expungeCalls.push(path);
          return Response.json({ resourceType: "Parameters", parameter: [{ name: "count", valueInteger: 9 }] });
        },
      },
      native: {} as any,
      cache: readCache({ maxBytes: 1_000_000, warm: false }),
      cacheOn: false,
      read: async (p) => (p === "Composition/pg-1" ? page : p === "Composition/pg-1-draft" ? draft : undefined),
      readCached: async () => undefined,
      outlineJson: async () => "[]",
      stampPage: async (r) => r,
      sign: () => "sig",
      publicBase: () => "http://127.0.0.1",
      fhirResponse: (b, s) => Response.json(b, { status: s }),
      getPipeline: () => ({ send: async () => Response.json({ ok: true }, { status: 200 }) } as any),
      getAgents: () => ({} as any),
      getLive: () => ({ docs: { published: () => {} } } as any),
    });

    const origPrune = process.env.STOKE_PRUNE_DRAFT_HISTORY;
    process.env.STOKE_PRUNE_DRAFT_HISTORY = "1";
    try {
      const res = await ops.publish("pg-1", undefined, { practitioner: "alice" }, new Headers());
      expect(res.status).toBe(200);
      await Bun.sleep(10);
      expect(expungeCalls).toEqual([]);
    } finally {
      if (origPrune === undefined) delete process.env.STOKE_PRUNE_DRAFT_HISTORY;
      else process.env.STOKE_PRUNE_DRAFT_HISTORY = origPrune;
    }
  });

  test("Wave 4 SRE: tightened in-memory caps stay safely below MemoryMax", () => {
    expect(MAX_TOTAL_STATE).toBe(12_000_000);
    expect(DEFAULT_SAVE_MAX_MS).toBe(4_000);
    expect(MAX_QUEUED).toBe(512_000);
    expect(MAX_QUEUED_ALL).toBe(16_000_000);
  });
});
