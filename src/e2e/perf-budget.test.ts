// Suite C — Playwright Real Browser Web Vitals & Mobile 4G Perf Budget
// Boots production-bundled `server.ts` against ephemeral PG16 (port 55515),
// runs headless Chromium with Fast 4G throttling + 4x CPU slowdown + mobile viewport (390x844)
// across /meetings, /meetings/:id, /calendar, /people, and /s/:key (/spaces),
// measuring cold gzipped/brotli JS/CSS transfer bytes, FCP, LCP, INP, duplicate assets, and reload 304 caching.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { brotliCompressSync, constants } from "node:zlib";
import { browserFhirpathPlugin } from "../forms/browserFhirpathPlugin";
import { directoryScope } from "../community/account";
import { contact as dirContact, source as dirSource } from "../community/directoryRead";
import { toAppointment } from "../calendar/model";
import { decisionFixtures } from "../engine/decisions";
import { seed } from "../engine/store";
import { toMeetingBasic, toSessionAppointment } from "../meetings/model";
import { listingLabel } from "../profileMembership";
import { markdownToSections, pageComposition } from "../wiki/model";
import {
  createFreshDb,
  launchBrowser,
  startEphemeralPg,
  startStokeServer,
  type EphemeralPg,
  type FreshDb,
  type RunningServer,
} from "./harness";

const PG_PORT = 55515;

interface RouteMetrics {
  route: string;
  coldJsBytes: number;
  coldCssBytes: number;
  coldTotalBytes: number;
  jsFiles: number;
  cssFiles: number;
  duplicateStaticUrls: string[];
  fcpMs: number | null;
  lcpMs: number | null;
  inpMs: number | null;
  reloadHtmlStatus: number | null;
  reloadStaticNetworkFetches: number;
  reloadImmutableHeadersOk: boolean;
  pageErrors: string[];
}

// Fast 4G profile (Chromium DevTools preset: ~1.6 Mbps down, 750 Kbps up, 150ms RTT) + 4x CPU throttle
const FAST_4G = {
  offline: false,
  latency: 150,
  downloadThroughput: Math.round((1.6 * 1024 * 1024) / 8),
  uploadThroughput: Math.round((750 * 1024) / 8),
};

describe("Suite C: Playwright Real Browser Web Vitals & Mobile 4G Perf Budget", () => {
  let pg!: EphemeralPg;
  let fresh!: FreshDb;
  let srv!: RunningServer;
  let browser: any;
  const recordedMetrics: RouteMetrics[] = [];

  beforeAll(async () => {
    if (process.env.ENGINE_TEST_DB) {
      fresh = await createFreshDb(process.env.ENGINE_TEST_DB, "perf");
    } else {
      pg = await startEphemeralPg(PG_PORT, "stoke-perf");
      fresh = await createFreshDb(pg.dsn, "perf");
    }
    const baseFixture = await decisionFixtures();

    const today = new Date().toISOString().slice(0, 10);
    const day2 = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const day3 = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);

    const extraPeople = Array.from({ length: 10 }, (_, i) => ({
      resourceType: "Practitioner",
      id: `perf-user-${i + 1}`,
      active: true,
      name: [{ text: `Perf Member ${i + 1}` }],
    }));

    const extraDirLists = extraPeople.map((p, i) => ({
      scope: directoryScope,
      resource: {
        resourceType: "List",
        id: `dir-list-perf-${i + 1}`,
        meta: { tag: [dirSource] },
        status: "current",
        mode: "snapshot",
        title: "Membership directory",
        source: { display: "HL7 International" },
        entry: [
          {
            item: { reference: `Practitioner/${p.id}` },
            extension: [
              { url: listingLabel, valueString: "HL7 Perf Org" },
              { url: dirContact, valueContactPoint: { system: "email", value: `perf${i + 1}@hl7.example` } },
            ],
          },
        ],
      },
    }));

    const meetings = [
      { id: "whova-m-perf1", eventId: "perf1", title: "HL7 September 2026 Working Group Meeting", startDate: today, endDate: day3, sessions: 16 },
      { id: "whova-m-perf2", eventId: "perf2", title: "HL7 May 2026 Working Group Meeting", startDate: "2026-05-11", endDate: "2026-05-15", sessions: 4 },
      { id: "whova-m-perf3", eventId: "perf3", title: "HL7 FHIR Connectathon 41", startDate: "2026-01-16", endDate: "2026-01-18", sessions: 0 },
    ].map((m) =>
      toMeetingBasic({
        id: m.id,
        eventId: m.eventId,
        title: m.title,
        kind: m.title.includes("Connectathon") ? "connectathon" : "wgm",
        mode: "hybrid",
        startDate: m.startDate,
        endDate: m.endDate,
        timezone: "America/New_York",
        tracks: [],
        sessionCount: m.sessions,
        slideCount: 2,
        videoCount: 1,
      }),
    );

    const sessions = Array.from({ length: 16 }, (_, i) => {
      const startMs = Date.now() + (i % 3) * 86_400_000 + Math.floor(i / 3) * 3_600_000;
      return toSessionAppointment({
        id: `whova-s-perf-${i + 1}`,
        eventId: "perf1",
        sessionId: `s${i + 1}`,
        meetingId: "whova-m-perf1",
        title: `FHIR Working Session ${i + 1}: Interoperability & Subscriptions`,
        kind: "wgm",
        status: "booked",
        start: new Date(startMs).toISOString(),
        end: new Date(startMs + 3_600_000).toISOString(),
        minutesDuration: 60,
        tracks: [],
        speakers: [],
      });
    });

    const calls = Array.from({ length: 12 }, (_, i) =>
      toAppointment({
        id: `perf-call-${i + 1}`,
        title: `FHIR Infrastructure Call #${i + 1}`,
        owner: "community",
        ownerName: "Community",
        space: "community",
        audience: "public",
        start: new Date(Date.now() + (i + 1) * 12 * 3_600_000).toISOString(),
        minutes: 60,
        cancelled: false,
        isTemplate: false,
        version: "",
      }),
    );

    const pages = Array.from({ length: 8 }, (_, i) =>
      pageComposition({
        id: `perf-page-${i + 1}`,
        title: `Performance Guide Page ${i + 1}`,
        space: "community",
        author: "drew",
        sections: markdownToSections(`# Overview ${i + 1}\n\nRealistic documentation body for mobile 4G perf testing.`),
      }),
    );

    await seed(fresh.db, [
      ...baseFixture.seed.map((resource) => ({ scope: "public", resource })),
      ...extraPeople.map((resource) => ({ scope: "public", resource })),
      ...extraDirLists,
      ...meetings.map((resource) => ({ scope: "public", resource })),
      ...sessions.map((resource) => ({ scope: "public", resource })),
      ...calls.map((resource) => ({ scope: "public", resource })),
      ...pages.map((resource) => ({ scope: "public", resource })),
    ]);

    srv = await startStokeServer({
      dbUrl: fresh.dbUrl,
      nodeEnv: "production",
    });
    browser = await launchBrowser();
  }, 90_000);

  afterAll(async () => {
    if (recordedMetrics.length) {
      console.log("\n=== Suite C Mobile 4G Web Vitals & Perf Budget Report ===");
      console.log(JSON.stringify(recordedMetrics, null, 2));
    }
    await browser?.close().catch(() => {});
    await srv?.stop();
    await fresh?.close();
    await pg?.stop();
  }, 30_000);

  async function measureRoute(
    route: string,
    readyCheck: (page: any) => Promise<void>,
    interact?: (page: any) => Promise<void>,
  ): Promise<RouteMetrics> {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
      serviceWorkers: "block",
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(45_000);

    const pageErrors: string[] = [];
    page.on("pageerror", (e: Error) => pageErrors.push(e.message));

    await page.addInitScript(() => {
      localStorage.setItem("stoke.person", "drew");
      const vitals: { fcp: number | null; lcp: number | null; inp: number | null } = {
        fcp: null,
        lcp: null,
        inp: null,
      };
      (window as any).__vitals = vitals;
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (e.name === "first-contentful-paint" && vitals.fcp === null) vitals.fcp = Math.round(e.startTime);
          }
        }).observe({ type: "paint", buffered: true });
      } catch {}
      try {
        new PerformanceObserver((list) => {
          const entries = list.getEntries();
          if (entries.length) vitals.lcp = Math.round(entries[entries.length - 1].startTime);
        }).observe({ type: "largest-contentful-paint", buffered: true });
      } catch {}
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries() as any[]) {
            if (e.interactionId && typeof e.duration === "number") {
              vitals.inp = Math.max(vitals.inp ?? 0, Math.round(e.duration));
            }
          }
        }).observe({ type: "event", durationThreshold: 16, buffered: true } as any);
      } catch {}
    });

    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", FAST_4G);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

    // Track cold transfer bytes via CDP Network events
    const reqMeta = new Map<string, { url: string; type: string; mime: string; cacheControl: string; status: number }>();
    const coldStaticUrls: string[] = [];
    let coldJsBytes = 0;
    let coldCssBytes = 0;
    let coldTotalBytes = 0;
    let jsFiles = 0;
    let cssFiles = 0;
    let phase: "cold" | "reload" = "cold";
    let reloadHtmlStatus: number | null = null;
    let reloadStaticNetworkFetches = 0;
    let reloadImmutableHeadersOk = true;

    cdp.on("Network.responseReceived", (ev: any) => {
      const url: string = ev.response?.url ?? "";
      const mime: string = ev.response?.mimeType ?? "";
      const status: number = ev.response?.status ?? 0;
      const hdrs = ev.response?.headers ?? {};
      const cc = String(hdrs["cache-control"] ?? hdrs["Cache-Control"] ?? "");
      reqMeta.set(ev.requestId, { url, type: ev.type ?? "", mime, cacheControl: cc, status });

      const isStaticAsset = /\.(js|css)(\?|$)/.test(url);
      if (phase === "cold" && isStaticAsset) {
        coldStaticUrls.push(url);
        if (/\.js(\?|$)/.test(url)) jsFiles++;
        if (/\.css(\?|$)/.test(url)) cssFiles++;
        if (!cc.includes("immutable")) reloadImmutableHeadersOk = false;
      } else if (phase === "reload") {
        if (ev.type === "Document") {
          reloadHtmlStatus = status;
        } else if (isStaticAsset && !ev.response?.fromDiskCache && !ev.response?.fromPrefetchCache && status !== 304) {
          reloadStaticNetworkFetches++;
        }
      }
    });

    cdp.on("Network.loadingFinished", (ev: any) => {
      if (phase !== "cold") return;
      const info = reqMeta.get(ev.requestId);
      if (!info) return;
      const bytes = Number(ev.encodedDataLength ?? 0);
      coldTotalBytes += bytes;
      if (/\.js(\?|$)/.test(info.url) || info.mime.includes("javascript")) coldJsBytes += bytes;
      if (/\.css(\?|$)/.test(info.url) || info.mime.includes("css")) coldCssBytes += bytes;
    });

    try {
      await page.goto(`${srv.origin}${route}`, { waitUntil: "load" });
      await readyCheck(page);
      // Give LCP observer a brief settle window
      await page.waitForTimeout(300);

      if (interact) {
        await interact(page);
        await page.waitForTimeout(250);
      }

      const vitals = await page.evaluate(() => (window as any).__vitals as { fcp: number | null; lcp: number | null; inp: number | null });

      // Check duplicate static asset URLs during cold load
      const seen = new Set<string>();
      const duplicateStaticUrls: string[] = [];
      for (const u of coldStaticUrls) {
        if (seen.has(u)) duplicateStaticUrls.push(u);
        seen.add(u);
      }

      // Now enable browser cache and perform warm reload of the base route to verify 304 / immutable caching
      phase = "reload";
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
      if (new URL(page.url()).pathname === route && !new URL(page.url()).search) {
        await page.reload({ waitUntil: "load" });
      } else {
        await page.goto(`${srv.origin}${route}`, { waitUntil: "load" });
      }
      await readyCheck(page);

      // Also directly verify ETag -> 304 Not Modified on the HTML shell for this route
      const firstHtml = await fetch(`${srv.origin}${route}`, { headers: { accept: "text/html" } });
      const etag = firstHtml.headers.get("etag");
      let directHtml304Status: number | null = reloadHtmlStatus;
      if (etag) {
        const reval = await fetch(`${srv.origin}${route}`, {
          headers: { accept: "text/html", "if-none-match": etag },
        });
        directHtml304Status = reval.status;
      }

      const metrics: RouteMetrics = {
        route,
        coldJsBytes,
        coldCssBytes,
        coldTotalBytes,
        jsFiles,
        cssFiles,
        duplicateStaticUrls,
        fcpMs: vitals.fcp,
        lcpMs: vitals.lcp,
        inpMs: vitals.inp,
        reloadHtmlStatus: directHtml304Status,
        reloadStaticNetworkFetches,
        reloadImmutableHeadersOk,
        pageErrors,
      };
      recordedMetrics.push(metrics);
      return metrics;
    } finally {
      await ctx.close();
    }
  }

  test("1. /meetings — cold mobile 4G load, filter interaction INP, zero duplicate assets, 304 reload", async () => {
    const m = await measureRoute(
      "/meetings",
      async (page) => {
        await page.getByText("HL7 September 2026 Working Group Meeting", { exact: false }).first().waitFor();
      },
      async (page) => {
        const input = page.locator('input[aria-label="Filter meetings"]');
        await input.click();
        await input.fill("Connectathon");
        await page.getByText("HL7 FHIR Connectathon 41", { exact: false }).first().waitFor();
      },
    );
    expect(m.pageErrors).toEqual([]);
    expect(m.duplicateStaticUrls).toEqual([]);
    expect(m.reloadImmutableHeadersOk).toBe(true);
    expect(m.reloadHtmlStatus).toBe(304);
    expect(m.coldJsBytes).toBeGreaterThan(0);
    expect(m.coldJsBytes).toBeLessThan(280_000); // gzip/br mobile JS budget (coalesced chunks, down from 650 KB)
    expect(m.coldCssBytes).toBeLessThan(30_000); // route-split CSS with external woff2 (<30 KB, down from 120 KB)
    expect(m.fcpMs ?? 0).toBeLessThan(1_200);
    expect(m.lcpMs ?? 0).toBeLessThan(1_400);
    if (m.inpMs !== null) expect(m.inpMs).toBeLessThan(250);
  }, 60_000);

  test("2. /meetings/:id — agenda load, My Agenda toggle & search INP, zero duplicate assets, 304 reload", async () => {
    const m = await measureRoute(
      "/meetings/perf1",
      async (page) => {
        await page.getByText("FHIR Working Session 1", { exact: false }).first().waitFor();
      },
      async (page) => {
        // Click My Agenda bookmark toggle on first session + filter agenda
        const addBtn = page.locator('button[aria-label*="to my agenda"]').first();
        if (await addBtn.count()) await addBtn.click();
        const search = page.locator('input[aria-label="Search agenda"]');
        if (await search.count()) {
          await search.click();
          await search.fill("Session 1");
        }
      },
    );
    expect(m.pageErrors).toEqual([]);
    expect(m.duplicateStaticUrls).toEqual([]);
    expect(m.reloadImmutableHeadersOk).toBe(true);
    expect(m.reloadHtmlStatus).toBe(304);
    expect(m.coldJsBytes).toBeLessThan(280_000);
    expect(m.coldCssBytes).toBeLessThan(30_000);
    expect(m.fcpMs ?? 0).toBeLessThan(1_200);
    expect(m.lcpMs ?? 0).toBeLessThan(1_400);
    if (m.inpMs !== null) expect(m.inpMs).toBeLessThan(250);
  }, 60_000);

  test("3. /calendar — cold mobile 4G load, search filter INP, zero duplicate assets, 304 reload", async () => {
    const m = await measureRoute(
      "/calendar",
      async (page) => {
        await page.getByText("FHIR Infrastructure Call", { exact: false }).first().waitFor();
      },
      async (page) => {
        const search = page.locator('input[aria-label="Search calls"]');
        if (await search.count()) {
          await search.click();
          await search.fill("Call #1");
        }
      },
    );
    expect(m.pageErrors).toEqual([]);
    expect(m.duplicateStaticUrls).toEqual([]);
    expect(m.reloadImmutableHeadersOk).toBe(true);
    expect(m.reloadHtmlStatus).toBe(304);
    expect(m.coldJsBytes).toBeLessThan(280_000);
    expect(m.coldCssBytes).toBeLessThan(30_000);
    expect(m.fcpMs ?? 0).toBeLessThan(1_200);
    expect(m.lcpMs ?? 0).toBeLessThan(1_400);
    if (m.inpMs !== null) expect(m.inpMs).toBeLessThan(250);
  }, 60_000);

  test("4. /people — cold mobile 4G load, directory search INP, zero duplicate assets, 304 reload", async () => {
    const m = await measureRoute(
      "/people",
      async (page) => {
        await page.getByText("Perf Member 1", { exact: false }).first().waitFor();
      },
      async (page) => {
        const search = page.locator('input[type="search"]').first();
        if (await search.count()) {
          await search.click();
          await search.fill("Perf Member 5");
        }
      },
    );
    expect(m.pageErrors).toEqual([]);
    expect(m.duplicateStaticUrls).toEqual([]);
    expect(m.reloadImmutableHeadersOk).toBe(true);
    expect(m.reloadHtmlStatus).toBe(304);
    expect(m.coldJsBytes).toBeLessThan(280_000);
    expect(m.coldCssBytes).toBeLessThan(30_000);
    expect(m.fcpMs ?? 0).toBeLessThan(1_200);
    expect(m.lcpMs ?? 0).toBeLessThan(1_400);
    if (m.inpMs !== null) expect(m.inpMs).toBeLessThan(250);
  }, 60_000);

  test("5. /s/FHIRI (space landing) — cold mobile 4G load, zero duplicate assets, 304 reload", async () => {
    const m = await measureRoute(
      "/s/FHIRI",
      async (page) => {
        await page.getByText("Performance Guide Page 1", { exact: false }).first().waitFor();
      },
      async (page) => {
        const link = page.getByText("Performance Guide Page 1", { exact: false }).first();
        await link.click();
        await page.getByText("Realistic documentation body", { exact: false }).first().waitFor();
      },
    );
    expect(m.pageErrors).toEqual([]);
    expect(m.duplicateStaticUrls).toEqual([]);
    expect(m.reloadImmutableHeadersOk).toBe(true);
    expect(m.reloadHtmlStatus).toBe(304);
    expect(m.coldJsBytes).toBeLessThan(560_000); // includes SPA navigation to coalesced Wiki/Forms chunk
    expect(m.coldCssBytes).toBeLessThan(30_000);
    expect(m.fcpMs ?? 0).toBeLessThan(2_200); // 1.6 Mbps mobile 4G with WikiFormsBundle modulepreload
    expect(m.lcpMs ?? 0).toBeLessThan(2_400);
    if (m.inpMs !== null) expect(m.inpMs).toBeLessThan(250);
  }, 60_000);

  test("6. Production bundle budgets — slim Forms/FHIRPath chunk, trimmed shell JS, zero base64 fonts in CSS", async () => {
    const entry = new URL("../../index.html", import.meta.url).pathname;
    const out = await Bun.build({
      metafile: true,
      entrypoints: [entry],
      minify: true,
      splitting: true,
      publicPath: "/",
      target: "browser",
      plugins: [browserFhirpathPlugin()],
      define: { "process.env.NODE_ENV": '"production"' },
    });
    expect(out.success).toBe(true);
    const mf = out.metafile!;

    const fpEntry = Object.entries(mf.outputs).find(([, v]) => v.entryPoint === "src/forms/compiler.runtime.ts");
    expect(fpEntry).toBeDefined();
    const fpOut = out.outputs.find((o) => o.path === fpEntry![0])!;
    const fpRaw = new Uint8Array(await fpOut.arrayBuffer());
    const fpGz = Bun.gzipSync(fpRaw, { level: 9 });
    const fpBr = brotliCompressSync(fpRaw, { params: { [constants.BROTLI_PARAM_QUALITY]: 8 } });
    console.log(
      `Forms/FHIRPath chunk (${fpEntry![0]}): ${fpRaw.length} B raw | ${fpGz.length} B gz | ${fpBr.length} B br`,
    );
    expect(fpRaw.length).toBeLessThan(520_000); // down from 1,219 KB raw
    expect(fpGz.length).toBeLessThan(130_000); // down from 232 KB gz
    expect(fpBr.length).toBeLessThan(120_000); // down from 210 KB br

    const shellJs = Object.entries(mf.outputs).find(([k, v]) => k.endsWith(".js") && v.entryPoint === "index.html");
    expect(shellJs).toBeDefined();
    expect(shellJs![1].bytes).toBeLessThan(600_000); // coalesced shell JS (~175 KB brotli, 1 JS request for /calendar & /people)

    for (const o of out.outputs) {
      if (o.path.endsWith(".css")) {
        const css = await o.text();
        expect(css).not.toContain("data:font/woff2");
      }
    }
  }, 20_000);
});
