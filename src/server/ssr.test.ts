import { describe, expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import { asInternal, atIngress, currentClient } from "./ingress";
import { createSearchRateLimiter } from "./rateLimit";
import { createPublicSsr, settled, TransientReadError } from "./ssr";
import { toMeetingBasic } from "../meetings/model";
import { CS_WIKI, EXT_PAGE } from "../wiki/model";

const BASE_HTML =
  '<!doctype html><html><head><title>Stoke</title></head><body><div id="root"></div></body></html>';

const meeting = toMeetingBasic({
  id: "whova-m-s1",
  eventId: "s1",
  title: 'HL7 <script>alert(1)</script> WGM',
  kind: "wgm",
  mode: "hybrid",
  startDate: "2026-09-14",
  endDate: "2026-09-18",
  timezone: "America/New_York",
  tracks: [],
  sessionCount: 4,
  slideCount: 1,
  videoCount: 0,
});
const readFixture = async (path: string): Promise<any> => {
  if (path.includes("Basic?code=") && !path.includes("identifier=")) {
    return { resourceType: "Bundle", entry: [{ resource: meeting }] };
  }
  if (path.includes("identifier=") && path.includes("whova.com")) {
    return { resourceType: "Bundle", entry: [{ resource: meeting }] };
  }
  if (path.startsWith("Group?identifier=")) {
    return {
      resourceType: "Bundle",
      entry: [
        {
          resource: {
            resourceType: "Group",
            id: "space-1",
            name: "FHIR-I",
            identifier: [{ system: "https://stoke.exe.xyz/fhir/sid/project-key", value: "FHIRI" }],
          },
        },
      ],
    };
  }
  if (path === "Group/space-1/$outline") {
    return [{ id: "p1", title: "Guide <b>One</b>" }];
  }
  if (path === "Composition/$structured-pages") {
    return {
      pages: [
        { id: "cf-101", title: "PSS <img src=x> Alpha", space: "space-1", template: "q-pss", date: "2026-05-01" },
      ],
      forms: [{ resourceType: "Questionnaire", id: "q-pss", title: "Project Scope Statement" }],
      wikiTemplates: {},
    };
  }
  return { resourceType: "Bundle", entry: [] };
};

function makeSsr(overrides: Partial<Parameters<typeof createPublicSsr>[0]> = {}) {
  return createPublicSsr({
    htmlFor: () => ({ html: BASE_HTML, linkHeader: "</chunk-a.js>; rel=modulepreload" }),
    logoPath: "/logo-test.svg",
    publicOrigin: "http://127.0.0.1:8000",
    publicFhirJson: readFixture,
    calendarHandle: async () =>
      Response.json({ calls: [{ id: "c1", title: "Infra Call", ownerName: "FHIR-I" }] }),
    communityReader: async () =>
      Response.json({
        resourceType: "Bundle",
        entry: [{ resource: { resourceType: "Practitioner", id: "p1", name: [{ text: "Ada Lovelace" }] } }],
      }),
    ...overrides,
  });
}

describe("createPublicSsr", () => {
  const fallback = () => new Response("SPA_FALLBACK", { status: 200, headers: { "x-fallback": "1" } });

  test("renders escaped SSR HTML with Brotli, ETag, 304 Not Modified, and modulepreload Link header", async () => {
    const ssr = makeSsr();
    const req = new Request("http://127.0.0.1:8000/meetings", {
      headers: { accept: "text/html", "accept-encoding": "br, gzip" },
    });
    const res = await ssr.handle(req, fallback);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("br");
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=30, stale-while-revalidate=300");
    expect(res.headers.get("vary")).toContain("Cookie");
    expect(res.headers.get("vary")).toContain("Authorization");
    expect(res.headers.get("vary")).toContain("X-Stoke-Acting-As");
    expect(res.headers.get("vary")).toContain("Accept-Encoding");
    expect(res.headers.get("link")).toContain("rel=modulepreload");
    const html = new TextDecoder().decode(brotliDecompressSync(new Uint8Array(await res.arrayBuffer())));
    expect(html).toContain('data-ssr="1"');
    expect(html).toContain("HL7 &lt;script&gt;alert(1)&lt;/script&gt; WGM");
    expect(html).not.toContain("<script>alert(1)</script>");

    const etag = res.headers.get("etag")!;
    expect(etag).toBeTruthy();
    const res304 = await ssr.handle(
      new Request("http://127.0.0.1:8000/meetings", {
        headers: { accept: "text/html", "if-none-match": etag },
      }),
      fallback,
    );
    expect(res304.status).toBe(304);
  });

  test("bypasses SSR for authenticated cookie/bearer requests, query strings, and non-HTML accepts", async () => {
    const ssr = makeSsr();
    for (const req of [
      new Request("http://127.0.0.1:8000/meetings", {
        headers: { accept: "text/html", cookie: "stoke_session=abc" },
      }),
      new Request("http://127.0.0.1:8000/meetings", {
        headers: { accept: "text/html", authorization: "Bearer tok" },
      }),
      new Request("http://127.0.0.1:8000/meetings", {
        headers: { accept: "text/html", "x-stoke-acting-as": "Practitioner/alice" },
      }),
      new Request("http://127.0.0.1:8000/meetings?q=foo", { headers: { accept: "text/html" } }),
      new Request("http://127.0.0.1:8000/meetings", { headers: { accept: "application/json" } }),
    ]) {
      const r = await ssr.handle(req, fallback);
      expect(r.headers.get("x-fallback")).toBe("1");
    }
  });

  test("renders /meetings/:id, /calendar, /people, and /s/:key with prefetch meta and cache invalidation", async () => {
    let calls = 0;
    const ssr = makeSsr({
      calendarHandle: async () => {
        calls++;
        return Response.json({ calls: [{ id: "c1", title: `Call v${calls}`, ownerName: "FHIR-I" }] });
      },
    });

    const mtgRes = await ssr.handle(new Request("http://127.0.0.1:8000/meetings/s1", { headers: { accept: "text/html" } }), fallback);
    const mtgHtml = await mtgRes.text();
    expect(mtgHtml).toContain('name="stoke-prefetch"');
    expect(mtgHtml).toContain("Basic%2Fwhova-m-s1");

    const spaceRes = await ssr.handle(new Request("http://127.0.0.1:8000/s/FHIRI", { headers: { accept: "text/html" } }), fallback);
    const spaceHtml = await spaceRes.text();
    expect(spaceHtml).toContain("directory-tree");
    expect(spaceHtml).toContain("Guide &lt;b&gt;One&lt;/b&gt;");
    expect(spaceHtml).toContain("/fhir/Group/space-1/$outline");

    const pplRes = await ssr.handle(new Request("http://127.0.0.1:8000/people", { headers: { accept: "text/html" } }), fallback);
    expect(await pplRes.text()).toContain("Ada Lovelace");

    const cal1 = await (await ssr.handle(new Request("http://127.0.0.1:8000/calendar", { headers: { accept: "text/html" } }), fallback)).text();
    expect(cal1).toContain("Call v1");
    ssr.invalidate();
    const cal2 = await (await ssr.handle(new Request("http://127.0.0.1:8000/calendar", { headers: { accept: "text/html" } }), fallback)).text();
    expect(cal2).toContain("Call v2");

    const formsRes = await ssr.handle(new Request("http://127.0.0.1:8000/forms", { headers: { accept: "text/html" } }), fallback);
    const formsHtml = await formsRes.text();
    expect(formsHtml).toContain('data-ssr="1"');
    expect(formsHtml).toContain("PSS &lt;img src=x&gt; Alpha");
    expect(formsHtml).toContain("window.__stokeSsr=");
    expect(formsHtml).toContain("Project Scope Statement");
  });

  test("normalizes underscored Whova meeting event slugs in /meetings/:id SSR lookup", async () => {
    const seenPaths: string[] = [];
    const ssr = makeSsr({
      publicFhirJson: async (path) => {
        seenPaths.push(path);
        return { resourceType: "Bundle", entry: [] };
      },
    });
    await ssr.handle(new Request("http://127.0.0.1:8000/meetings/septw_202609", { headers: { accept: "text/html" } }), fallback);
    expect(seenPaths.some((p) => p.includes("_id=whova-ev-septw-202609"))).toBe(true);
    expect(seenPaths.some((p) => p.includes("_id=whova-ev-septw_202609"))).toBe(false);
  });

  test("does not expand String.replace $-patterns in untrusted SSR content", async () => {
    const ssr = makeSsr({
      calendarHandle: async () =>
        Response.json({ calls: [{ id: "c1", title: "Budget $& $` $' $$ Review", ownerName: "FHIR-I" }] }),
    });
    const res = await ssr.handle(new Request("http://127.0.0.1:8000/calendar", { headers: { accept: "text/html" } }), fallback);
    const html = await res.text();
    expect(html).toContain("Budget $&amp; $` $&#39; $$ Review");
    expect(html.match(/<head>/g)?.length).toBe(1);
    expect(html.match(/<!doctype html>/gi)?.length).toBe(1);
  });

  test("embeds anonymous public shell in window.__stokeSsr.shell and supports /pages/:id with restricted-space RLS skip", async () => {
    const publicComp = {
      resourceType: "Composition",
      id: "pg-public-1",
      status: "final",
      type: { coding: [{ system: CS_WIKI, code: "wiki-page" }] },
      title: "Public <b>Wiki</b> Page",
      subject: { reference: "Group/space-1" },
      section: [
        {
          extension: [{ url: EXT_PAGE.markdown, valueMarkdown: "Hello from public wiki." }],
        },
      ],
    };
    const ssr = makeSsr({
      publicShellData: async () => ({
        spaces: [{ id: "space-1", key: "FHIRI", name: "FHIR-I" }],
        trackers: [],
        features: { "x-stoke-engine": "native-postgres" },
      }),
      publicFhirJson: async (path) => {
        if (path === "Composition/pg-public-1") return publicComp;
        return undefined; // restricted or missing page
      },
      renderPublicPage: async (pageId) => {
        if (pageId === "pg-public-1") return Response.json({ resourceType: "Parameters", parameter: [] });
        return new Response("Not Found", { status: 404 });
      },
    });

    // Public /pages/:id renders SSR + embedded shell
    const pubRes = await ssr.handle(
      new Request("http://127.0.0.1:8000/pages/pg-public-1", { headers: { accept: "text/html" } }),
      fallback,
    );
    const pubHtml = await pubRes.text();
    expect(pubHtml).toContain('data-ssr="1"');
    expect(pubHtml).toContain("Public &lt;b&gt;Wiki&lt;/b&gt; Page");
    expect(pubHtml).toContain("Hello from public wiki.");
    expect(pubHtml).toContain('"shell":{"spaces":[{"id":"space-1"');

    // Restricted /pages/:id skips SSR and returns SPA fallback
    const privRes = await ssr.handle(
      new Request("http://127.0.0.1:8000/pages/pg-restricted-1", { headers: { accept: "text/html" } }),
      fallback,
    );
    expect(privRes.headers.get("x-fallback")).toBe("1");

    // Authenticated request on public page bypasses SSR (never leaks/caches)
    const authRes = await ssr.handle(
      new Request("http://127.0.0.1:8000/pages/pg-public-1", {
        headers: { accept: "text/html", cookie: "stoke_session=secret" },
      }),
      fallback,
    );
    expect(authRes.headers.get("x-fallback")).toBe("1");
  });

  test("scopes SSR cache invalidation by resource type instead of wiping unrelated slots", async () => {
    let calCalls = 0;
    let pplCalls = 0;
    const ssr = makeSsr({
      calendarHandle: async () => {
        calCalls++;
        return Response.json({ calls: [{ id: "c1", title: `Cal v${calCalls}` }] });
      },
      communityReader: async () => {
        pplCalls++;
        return Response.json({
          resourceType: "Bundle",
          entry: [{ resource: { resourceType: "Practitioner", id: "p1", name: [{ text: `Person v${pplCalls}` }] } }],
        });
      },
    });

    await ssr.handle(new Request("http://127.0.0.1:8000/calendar", { headers: { accept: "text/html" } }), fallback);
    await ssr.handle(new Request("http://127.0.0.1:8000/people", { headers: { accept: "text/html" } }), fallback);
    expect(calCalls).toBe(1);
    expect(pplCalls).toBe(1);

    // Practitioner write invalidates /people ONLY, NOT /calendar.
    ssr.invalidate(["Practitioner"]);
    await ssr.handle(new Request("http://127.0.0.1:8000/calendar", { headers: { accept: "text/html" } }), fallback);
    await ssr.handle(new Request("http://127.0.0.1:8000/people", { headers: { accept: "text/html" } }), fallback);
    expect(calCalls).toBe(1);
    expect(pplCalls).toBe(2);

    // Task write leaves both /calendar and /people intact.
    ssr.invalidate(["Task"]);
    await ssr.handle(new Request("http://127.0.0.1:8000/calendar", { headers: { accept: "text/html" } }), fallback);
    await ssr.handle(new Request("http://127.0.0.1:8000/people", { headers: { accept: "text/html" } }), fallback);
    expect(calCalls).toBe(1);
    expect(pplCalls).toBe(2);
  });

  test("R3-HIGH-1: negatively caches SSR misses and clears negative cache on invalidate()", async () => {
    let lookups = 0;
    const ssr = makeSsr({
      publicFhirJson: async () => undefined,
      spaceHomeData: async () => {
        lookups++;
        return undefined;
      },
    });
    const req = () => new Request("http://127.0.0.1:8000/s/nonexistent-rand-1", { headers: { accept: "text/html" } });
    expect((await ssr.handle(req(), fallback)).headers.get("x-fallback")).toBe("1");
    expect((await ssr.handle(req(), fallback)).headers.get("x-fallback")).toBe("1");
    expect(lookups).toBe(1);

    ssr.invalidate(["Group"]);
    expect((await ssr.handle(req(), fallback)).headers.get("x-fallback")).toBe("1");
    expect(lookups).toBe(2);
  });

  const page = (path: string) => new Request("http://127.0.0.1:8000" + path, { headers: { accept: "text/html" } });
  const visit = (ssr: ReturnType<typeof createPublicSsr>, path: string, ip: string) =>
    atIngress(new Request("http://127.0.0.1:8000" + path, { headers: { "x-forwarded-for": ip } }), () => ip, () =>
      ssr.handle(page(path), fallback),
    );
  function limited(now: () => number = () => 0) {
    const limiter = createSearchRateLimiter({ ratePerSec: 10, burst: 40, now });
    return (cost: number) => {
      const c = currentClient();
      return limiter.check(c?.ip, cost, { hasForwardingHeaders: c?.forwarded ?? false });
    };
  }

  test("a failed read is never cached as a page or as a miss", async () => {
    const failures: [string, Partial<Parameters<typeof createPublicSsr>[0]>][] = [];
    for (const status of [429, 500, 503]) {
      const refused = async () => new Response("", { status });
      const json = async () => settled(await refused())?.json();
      failures.push(
        ["/meetings", { publicFhirJson: json }],
        ["/meetings/whova-m-s1", { publicFhirJson: json }],
        ["/calendar", { calendarHandle: refused }],
        ["/people", { communityReader: refused }],
        ["/forms", { publicFhirJson: json }],
        ["/s/FHIRI", { publicFhirJson: json }],
        ["/s/FHIRI", { spaceHomeData: () => Promise.reject(Object.assign(Error("upstream"), { status })) }],
        ["/pages/cf-101", { publicFhirJson: json, renderPublicPage: refused }],
      );
    }
    for (const [path, broken] of failures) {
      // Each dependency recovers after its first use.
      let failing = true;
      const working: any = {
        publicFhirJson: async (p: string) =>
          p.startsWith("Composition/cf-101")
            ? { resourceType: "Composition", id: "cf-101", title: "Alpha", status: "final", type: { coding: [{ system: CS_WIKI, code: "wiki-page" }] } }
            : readFixture(p),
        calendarHandle: async () => Response.json({ calls: [{ id: "c1", title: "Infra Call", ownerName: "FHIR-I" }] }),
        communityReader: async () =>
          Response.json({ resourceType: "Bundle", entry: [{ resource: { resourceType: "Practitioner", id: "p1", name: [{ text: "Ada" }] } }] }),
        renderPublicPage: async () => new Response("<p>Alpha</p>"),
        spaceHomeData: async () => undefined,
      };
      const overrides: any = {};
      for (const name of Object.keys(broken))
        overrides[name] = (...args: any[]) => (failing ? (broken as any)[name](...args) : working[name](...args));
      const ssr = makeSsr(overrides);
      const first = await ssr.handle(page(path), fallback);
      expect([path, first.headers.get("x-fallback")]).toEqual([path, "1"]);
      failing = false;
      const second = await ssr.handle(page(path), fallback);
      expect([path, second.headers.get("x-fallback")]).toEqual([path, null]);
      expect(await second.text()).toContain('data-ssr="1"');
    }
  });

  test("settled separates absent content from a failure", async () => {
    expect(settled(new Response("x"))?.ok).toBeTrue();
    for (const status of [401, 403, 404, 410]) expect(settled(new Response("", { status }))).toBeUndefined();
    for (const status of [429, 500, 502, 503]) expect(() => settled(new Response("", { status }))).toThrow(TransientReadError);
  });

  test("a page without its shell is served but not cached", async () => {
    let shell: any;
    const ssr = makeSsr({ publicShellData: async () => shell });
    const first = await ssr.handle(page("/calendar"), fallback);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(await first.text()).not.toContain('"shell"');
    shell = { spaces: [], trackers: [], features: {} };
    const second = await ssr.handle(page("/calendar"), fallback);
    expect(second.headers.get("cache-control")).toContain("public");
    expect(await second.text()).toContain('"shell"');
  });

  test("a burst from one visitor is limited alone and cannot decide what others see", async () => {
    const limiter = limited();
    const seen: (string | undefined)[] = [];
    const ssr = makeSsr({
      admit: limiter,
      calendarHandle: async () => {
        seen.push(currentClient()?.ip);
        return Response.json({ calls: [{ id: "c1", title: "Infra Call" }] });
      },
      spaceHomeData: async () => undefined,
      publicFhirJson: async () => undefined,
    });
    let last = new Response();
    for (let i = 0; i < 12; i++) last = await visit(ssr, "/s/NONEXISTENT-" + i, "198.51.100.1");
    expect(last.status).toBe(429);
    expect(last.headers.get("retry-after")).toBe("1");
    expect(last.headers.get("cache-control")).toBe("private, no-store");
    expect((await visit(ssr, "/calendar", "198.51.100.1")).status).toBe(429);
    expect(seen).toEqual([]);
    const other = await visit(ssr, "/calendar", "198.51.100.2");
    expect(await other.text()).toContain("Infra Call");
    // The shared fill ran as the server, so no visitor's limit applied to it.
    expect(seen).toEqual(["127.0.0.1"]);
    // Cached pages cost nothing, even for the visitor who is over the limit.
    expect((await visit(ssr, "/calendar", "198.51.100.1")).status).toBe(200);
    expect((await asInternal(() => ssr.handle(page("/s/NONEXISTENT-x"), fallback))).status).toBe(200);
  });

  test("floods of one known-missing path and of new missing paths both end in 429", async () => {
    for (const path of [() => "/meetings/nonexistent-1", (i: number) => "/meetings/nonexistent-" + i, (i: number) => "/s/NONEXISTENT" + i]) {
      let lookups = 0;
      const ssr = makeSsr({
        admit: limited(),
        publicFhirJson: async () => {
          lookups++;
          return undefined;
        },
      });
      const statuses: number[] = [];
      for (let i = 0; i < 60; i++) statuses.push((await visit(ssr, path(i), "198.51.100.9")).status);
      expect(statuses[0]).toBe(200);
      expect(statuses.at(-1)).toBe(429);
      const before = lookups;
      expect((await visit(ssr, path(99), "198.51.100.9")).status).toBe(429);
      expect(lookups).toBe(before);
    }
  });

  test("concurrent visitors share one fill, and a write during it prevents caching", async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const ssr = makeSsr({
      calendarHandle: async () => {
        const title = "Call " + ++reads;
        await gate;
        return Response.json({ calls: [{ id: "c1", title }] });
      },
    });
    const pending = [1, 2, 3].map(() => ssr.handle(page("/calendar"), fallback));
    await Bun.sleep(0);
    expect(reads).toBe(1);
    ssr.invalidate(["Appointment"]);
    const later = ssr.handle(page("/calendar"), fallback);
    await Bun.sleep(0);
    expect(reads).toBe(2);
    release();
    for (const res of await Promise.all(pending)) expect(await res.text()).toContain("Call 1");
    expect(await (await later).text()).toContain("Call 2");
    expect(await (await ssr.handle(page("/calendar"), fallback)).text()).toContain("Call 2");
  });
});
