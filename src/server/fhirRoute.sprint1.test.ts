import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { readCache } from "../readCache";
import { createFhirRouter } from "./fhirRoute";
import { createSearchRateLimiter } from "./rateLimit";

function makeRouter(opts: {
  scopedHandler: (req: Request, actor?: string) => Promise<Response>;
  ip?: string;
  rateLimiter?: ReturnType<typeof createSearchRateLimiter>;
}) {
  const cache = readCache({ maxBytes: 4 * 1024 * 1024, warm: false });
  return createFhirRouter({
    store: { base: "http://127.0.0.1:8000/fhir" } as any,
    native: {
      scopedGet: () => true,
      service: {
        handle: opts.scopedHandler,
      },
    } as any,
    auth: {
      browserClaim: (req: Request) => {
        const acting = req.headers.get("x-stoke-acting-as");
        return acting ? { id: acting, method: "picked" } : undefined;
      },
      principal: async () => ({}),
      invalidatePractitioner: () => {},
    } as any,
    cache,
    cacheOn: true,
    publicBase: () => "http://127.0.0.1:8000",
    publicUrl: "http://127.0.0.1:8000",
    extraOrigins: [],
    ballotDemo: false,
    accounts: (_req, body) => new Response(body),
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
    clientIp: () => opts.ip ?? "127.0.0.1",
    requests: { closing: false } as any,
    serveIndex: async () => new Response("index"),
    searchRateLimiter: opts.rateLimiter,
  });
}

describe("public-scoped pre-gzipped cache & search rate limiter", () => {
  test("stores pre-gzipped bytes, serves gzip on cache hit, honors ETag 304, and bypasses for authenticated callers", async () => {
    let calls = 0;
    const bigPayload = JSON.stringify({
      resourceType: "Bundle",
      type: "searchset",
      entry: Array.from({ length: 40 }, (_, i) => ({
        resource: { resourceType: "Task", id: `t-${i}`, description: "Repeated payload text ".repeat(5) },
      })),
    });
    const router = makeRouter({
      scopedHandler: async (_req, actor) => {
        calls++;
        return new Response(actor ? JSON.stringify({ actor }) : bigPayload, {
          status: 200,
          headers: { "content-type": "application/fhir+json" },
        });
      },
    });

    // 1. Cold anonymous gzip request populates pre-compressed cache.
    const r1 = await router.proxy(
      new Request("http://127.0.0.1:8000/fhir/Task?_count=40", {
        headers: { accept: "application/fhir+json", "accept-encoding": "gzip" },
      }),
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("content-encoding")).toBe("gzip");
    expect(r1.headers.get("vary")).toBe("Cookie, Authorization, X-Stoke-Acting-As, Accept-Encoding, Prefer");
    const etag = r1.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"[0-9a-f]{24}"$/);
    expect(gunzipSync(new Uint8Array(await r1.arrayBuffer())).toString()).toBe(bigPayload);
    expect(calls).toBe(1);

    // 2. Warm cache hit returns pre-gzipped bytes without re-hitting scopedHandler.
    const r2 = await router.proxy(
      new Request("http://127.0.0.1:8000/fhir/Task?_count=40", {
        headers: { accept: "application/fhir+json", "accept-encoding": "gzip" },
      }),
    );
    expect(r2.status).toBe(200);
    expect(r2.headers.get("content-encoding")).toBe("gzip");
    expect(calls).toBe(1);

    // 3. Conditional GET with matching ETag returns 304 Not Modified.
    const r3 = await router.proxy(
      new Request("http://127.0.0.1:8000/fhir/Task?_count=40", {
        headers: { accept: "application/fhir+json", "if-none-match": etag },
      }),
    );
    expect(r3.status).toBe(304);
    expect(calls).toBe(1);

    // 4. Authenticated/acting-as caller strictly bypasses the public-scoped cache.
    const r4 = await router.proxy(
      new Request("http://127.0.0.1:8000/fhir/Task?_count=40", {
        headers: { accept: "application/fhir+json", "x-stoke-acting-as": "alice" },
      }),
    );
    expect(r4.status).toBe(200);
    expect(await r4.json()).toEqual({ actor: "Practitioner/alice" });
    expect(calls).toBe(2);
  });

  test("returns 429 Too Many Requests with Retry-After when unauthenticated search bursts exceed rate limit", async () => {
    const limiter = createSearchRateLimiter({ ratePerSec: 1, burst: 2, bypassLoopback: false });
    const router = makeRouter({
      ip: "203.0.113.99",
      rateLimiter: limiter,
      scopedHandler: async () =>
        new Response(JSON.stringify({ resourceType: "Bundle", entry: [] }), {
          status: 200,
          headers: { "content-type": "application/fhir+json" },
        }),
    });

    // _content query costs 2 tokens -> first succeeds, second is rate-limited with 429.
    const ok = await router.proxy(
      new Request("http://127.0.0.1:8000/fhir/Task?_content=fhir", {
        headers: { accept: "application/fhir+json" },
      }),
    );
    expect(ok.status).toBe(200);

    const limited = await router.proxy(
      new Request("http://127.0.0.1:8000/fhir/Task?_content=hl7", {
        headers: { accept: "application/fhir+json" },
      }),
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    const body = await limited.json();
    expect(body.resourceType).toBe("OperationOutcome");
    expect(body.issue[0].code).toBe("throttled");
  });
});
