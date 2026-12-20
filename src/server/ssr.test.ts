import { describe, expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import { createPublicSsr } from "./ssr";
import { toMeetingBasic } from "../meetings/model";
import { CS_WIKI, EXT_PAGE } from "../wiki/model";

const BASE_HTML =
  '<!doctype html><html><head><title>Stoke</title></head><body><div id="root"></div></body></html>';

function makeSsr(overrides: Partial<Parameters<typeof createPublicSsr>[0]> = {}) {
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
  return createPublicSsr({
    htmlFor: () => ({ html: BASE_HTML, linkHeader: "</chunk-a.js>; rel=modulepreload" }),
    logoPath: "/logo-test.svg",
    publicOrigin: "http://127.0.0.1:8000",
    publicFhirJson: async (path) => {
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
    },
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
});
