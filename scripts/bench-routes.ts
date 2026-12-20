#!/usr/bin/env bun
/**
 * Permanent all-route Playwright network waterfall & regression benchmark for Stoke.
 *
 * Measures cold & warm document TTFB, DOMContentLoaded, first meaningful rendered content,
 * non-SSE network completion, API request counts, payload sizes, slowest API call, and
 * HTTP/console errors across every top-level Stoke route.
 *
 * Usage:
 *   bun scripts/bench-routes.ts [--url https://stoke.fhir.me] [--warm] [--strict] [--json out.json] [--screenshots dir]
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

interface RouteSpec {
  name: string;
  path: string;
  ready: string;
  actingAs?: string;
  allowStatusPrefix?: Array<{ status: number; prefix: string }>;
  maxApiReqs?: number;
  maxApiRawKB?: number;
  maxReadyMs?: number;
  extractLink?: string;
  screenshotName?: string;
}

export interface RouteMeasurement {
  mode: "cold" | "warm";
  name: string;
  path: string;
  ttfbMs: number;
  dclMs: number;
  readyMs: number;
  doneMs: number;
  totalReqs: number;
  jsCssReqs: number;
  apiReqs: number;
  totalRawKB: number;
  apiRawKB: number;
  apiWireKB: number;
  slowestDurMs: number;
  slowestRawKB: number;
  slowestUrl: string;
  httpErrors: string[];
  consoleErrors: string[];
  spinners: number;
  extractedLink?: string | null;
}

export interface SpaNavMeasurement {
  label: string;
  clickToReadyMs: number;
  doneMs: number;
  apiReqs: number;
  jsCssReqs: number;
  apiRawKB: number;
  error?: string;
}

function parseArg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return fallback;
}

const BASE = (parseArg("--url", "https://stoke.fhir.me") || "https://stoke.fhir.me").replace(/\/$/, "");
const RUN_WARM = process.argv.includes("--warm");
const STRICT = process.argv.includes("--strict");
const JSON_OUT = parseArg("--json");
const SHOTS_DIR = parseArg("--screenshots");

function loadPlaywright(): any {
  const req = createRequire(import.meta.url);
  const candidates = [
    "playwright",
    process.env.PLAYWRIGHT_PATH,
    "/home/jmandel/hobby/inky/node_modules/playwright",
    "/home/jmandel/hobby/shamrock2/node_modules/playwright",
  ].filter((c): c is string => Boolean(c));
  for (const mod of candidates) {
    try {
      return req(mod);
    } catch {
      // try next candidate
    }
  }
  throw new Error("Playwright package not found. Install playwright or set PLAYWRIGHT_PATH.");
}

function findChromiumExecutable(): string | undefined {
  if (process.env.CHROMIUM_PATH && existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"]) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

async function discoverDemoUser(base: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${base}/fhir/Practitioner/$directory`, { headers: { accept: "application/json" } });
    if (!res.ok) return undefined;
    const data: any = await res.json();
    if (Array.isArray(data) && data[0]?.id) return String(data[0].id);
    const entry = data?.entry?.find((e: any) => e?.resource?.id);
    return entry?.resource?.id ? String(entry.resource.id) : undefined;
  } catch {
    return undefined;
  }
}

async function measureRoute(
  browser: any,
  base: string,
  route: RouteSpec,
  mode: "cold" | "warm",
  sharedContext?: any,
): Promise<RouteMeasurement> {
  const ctx = sharedContext || (await browser.newContext({ viewport: { width: 1440, height: 900 } }));
  const page = await ctx.newPage();
  if (route.actingAs) {
    await page.addInitScript((id: string) => {
      try {
        localStorage.setItem("stoke.person", id);
      } catch {
        // ignore
      }
    }, route.actingAs);
  }

  const reqs = new Map<any, any>();
  const finished: any[] = [];
  const consoleErrors: string[] = [];
  const httpErrors: string[] = [];
  let inFlightNonSse = 0;
  const t0 = Date.now();

  page.on("console", (msg: any) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err: Error) => consoleErrors.push(err.message));
  page.on("request", (req: any) => {
    const url: string = req.url();
    const isSse = url.includes("/$stream") || url.includes("/ws/");
    if (!isSse) inFlightNonSse++;
    reqs.set(req, { url, method: req.method(), start: Date.now() - t0, type: req.resourceType(), isSse });
  });
  page.on("requestfailed", (req: any) => {
    const rec = reqs.get(req);
    if (rec && !rec.isSse) inFlightNonSse = Math.max(0, inFlightNonSse - 1);
  });
  page.on("response", async (res: any) => {
    const rec = reqs.get(res.request());
    if (!rec) return;
    rec.status = res.status();
    const shortPath = rec.url.replace(base, "");
    const allowedErr = (route.allowStatusPrefix ?? []).some(
      (rule) => rec.status === rule.status && shortPath.startsWith(rule.prefix),
    );
    if (rec.status >= 400 && !allowedErr) {
      httpErrors.push(`${rec.status} ${shortPath}`);
    }
    const cl = Number(res.headers()["content-length"] || 0);
    if (!rec.isSse) {
      try {
        const buf = await res.body();
        rec.rawBytes = buf.length;
      } catch {
        rec.rawBytes = 0;
      }
      inFlightNonSse = Math.max(0, inFlightNonSse - 1);
    } else {
      rec.rawBytes = 0;
    }
    rec.wireBytes = cl || rec.rawBytes;
    rec.end = Date.now() - t0;
    rec.dur = rec.end - rec.start;
    finished.push(rec);
  });

  let dclMs = -1;
  let readyMs = -1;
  let readyTimedOut = false;
  try {
    await page.goto(base + route.path, { waitUntil: "domcontentloaded", timeout: 30_000 });
    dclMs = Date.now() - t0;
    await page.waitForSelector(route.ready, { timeout: 20_000 }).catch(() => {
      readyTimedOut = true;
    });
    readyMs = Date.now() - t0;
    if (readyTimedOut) consoleErrors.push(`READY_TIMEOUT: selector "${route.ready}" did not appear within 20s`);
    let quietStart = Date.now();
    while (Date.now() - t0 < 15_000) {
      if (inFlightNonSse === 0) {
        if (Date.now() - quietStart >= 350) break;
      } else {
        quietStart = Date.now();
      }
      await page.waitForTimeout(40);
    }
  } catch (e: any) {
    consoleErrors.push(`NAV_ERR: ${e?.message || e}`);
  }
  const doneMs = Math.max(readyMs, Date.now() - t0 - 350);

  if (SHOTS_DIR && route.screenshotName && mode === "cold") {
    mkdirSync(SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: join(SHOTS_DIR, `${route.screenshotName}.png`), fullPage: false });
  }

  const extractedLink = route.extractLink
    ? await page.locator(route.extractLink).first().getAttribute("href").catch(() => null)
    : null;
  const spinners = await page.locator('[aria-busy="true"], .wait, .spinner').count().catch(() => 0);

  await page.close();
  if (!sharedContext) await ctx.close();

  const doc = finished.find((r) => r.type === "document");
  const jsCssReqs = finished.filter((r) => r.type === "script" || r.type === "stylesheet");
  const apiReqs = finished.filter((r) => !r.isSse && (r.url.includes("/fhir/") || r.url.includes("/api/")));
  apiReqs.sort((a, b) => b.dur - a.dur);
  const slowest = apiReqs[0];
  const totalRaw = finished.reduce((s, r) => s + (r.rawBytes || 0), 0);
  const apiRaw = apiReqs.reduce((s, r) => s + (r.rawBytes || 0), 0);
  const apiWire = apiReqs.reduce((s, r) => s + (r.wireBytes || 0), 0);

  const allowedStatuses = new Set((route.allowStatusPrefix ?? []).map((r) => r.status));
  const filteredConsoleErrors =
    allowedStatuses.size > 0
      ? consoleErrors.filter((m) => ![...allowedStatuses].some((st) => m.includes(`status of ${st}`)))
      : consoleErrors;

  return {
    mode,
    name: route.name,
    path: route.path,
    ttfbMs: doc?.dur ?? -1,
    dclMs,
    readyMs,
    doneMs,
    totalReqs: finished.length,
    jsCssReqs: jsCssReqs.length,
    apiReqs: apiReqs.length,
    totalRawKB: Math.round(totalRaw / 1024),
    apiRawKB: Math.round(apiRaw / 1024),
    apiWireKB: Math.round(apiWire / 1024),
    slowestDurMs: slowest?.dur ?? 0,
    slowestRawKB: slowest ? Math.round(slowest.rawBytes / 1024) : 0,
    slowestUrl: slowest ? slowest.url.replace(base, "").slice(0, 95) : "-",
    httpErrors,
    consoleErrors: filteredConsoleErrors,
    spinners,
    extractedLink,
  };
}

function formatLine(r: RouteMeasurement): string {
  const tag = r.mode === "cold" ? "COLD" : "WARM";
  return `[${tag}] ${r.name.padEnd(40)} TTFB=${String(r.ttfbMs).padStart(4)}ms DCL=${String(r.dclMs).padStart(4)}ms Ready=${String(r.readyMs).padStart(5)}ms Done=${String(r.doneMs).padStart(5)}ms Reqs=${String(r.totalReqs).padStart(2)}(js:${String(r.jsCssReqs).padStart(2)},api:${String(r.apiReqs).padStart(2)}) ApiKB=${String(r.apiRawKB).padStart(5)}KB(wire:${String(r.apiWireKB).padStart(4)}KB) Slow=${String(r.slowestDurMs).padStart(4)}ms(${r.slowestRawKB}KB) err=${r.httpErrors.length}/${r.consoleErrors.length} | ${r.slowestUrl}`;
}

async function measureSpaClicks(browser: any, base: string): Promise<SpaNavMeasurement[]> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const out: SpaNavMeasurement[] = [];
  await page.goto(base + "/", { waitUntil: "networkidle", timeout: 25_000 }).catch(() => {});
  await page.waitForSelector("header.masthead nav a", { timeout: 15_000 }).catch(() => {});

  const clicks: Array<{ label: string; selector: string; viaMore?: boolean; ready: string }> = [
    { label: "Nav -> Events", selector: 'header.masthead nav a[href="/meetings"]', ready: ".mtg-event-row, .mtg-er, .mtg-featured" },
    { label: "Nav -> Forms", selector: 'a[href="/forms"]', viaMore: true, ready: ".fc-page, .fc-entry" },
    { label: "Nav -> Calendar", selector: 'header.masthead nav a[href="/calendar"]', ready: ".cal-item, .cal-day, .cal-grid, main h1" },
    { label: "Nav -> Issues", selector: 'header.masthead nav a[href="/issues"]', ready: 'table tbody tr, .issue-row, .iq-row, main a[href^="/browse/"]' },
    { label: "Nav -> Spaces", selector: "header.masthead .space-trigger", ready: '.space-menu a[href^="/s/"], [role="dialog"] a[href^="/s/"]' },
  ];

  for (const step of clicks) {
    let apiReqs = 0;
    let jsCssReqs = 0;
    let apiRawBytes = 0;
    let inFlight = 0;
    const onReq = (req: any) => {
      const url: string = req.url();
      if (url.includes("/$stream") || url.includes("/ws/")) return;
      inFlight++;
    };
    const onFail = (req: any) => {
      const url: string = req.url();
      if (url.includes("/$stream") || url.includes("/ws/")) return;
      inFlight = Math.max(0, inFlight - 1);
    };
    const onRes = async (res: any) => {
      const url: string = res.request().url();
      const type: string = res.request().resourceType();
      if (url.includes("/$stream") || url.includes("/ws/")) return;
      if (type === "script" || type === "stylesheet") jsCssReqs++;
      if (url.includes("/fhir/") || url.includes("/api/")) {
        apiReqs++;
        try {
          apiRawBytes += (await res.body()).length;
        } catch {
          // ignore
        }
      }
      inFlight = Math.max(0, inFlight - 1);
    };
    page.on("request", onReq);
    page.on("requestfailed", onFail);
    page.on("response", onRes);

    const t0 = Date.now();
    let navError: string | undefined;
    if (step.viaMore) {
      await page.locator('header.masthead nav button:has-text("More")').first().click({ timeout: 5_000 }).catch((e: any) => {
        navError = `More button click failed: ${e?.message || e}`;
      });
    }
    if (!navError) {
      await page.locator(step.selector).first().click({ timeout: 10_000 }).catch((e: any) => {
        navError = `Click "${step.selector}" failed: ${e?.message || e}`;
      });
    }
    if (!navError) {
      await page.waitForSelector(step.ready, { timeout: 15_000 }).catch(() => {
        navError = `Ready selector "${step.ready}" timed out`;
      });
    }
    const clickToReadyMs = Date.now() - t0;
    let quietStart = Date.now();
    while (Date.now() - t0 < 10_000) {
      if (inFlight === 0) {
        if (Date.now() - quietStart >= 250) break;
      } else {
        quietStart = Date.now();
      }
      await page.waitForTimeout(30);
    }
    const doneMs = Math.max(clickToReadyMs, Date.now() - t0 - 250);
    page.off("request", onReq);
    page.off("requestfailed", onFail);
    page.off("response", onRes);

    if (step.label === "Nav -> Spaces") {
      await page.keyboard.press("Escape").catch(() => {});
    }
    out.push({ label: step.label, clickToReadyMs, doneMs, apiReqs, jsCssReqs, apiRawKB: Math.round(apiRawBytes / 1024), ...(navError ? { error: navError } : {}) });
  }
  await ctx.close();
  return out;
}

async function main() {
  const { chromium } = loadPlaywright();
  const executablePath = findChromiumExecutable();
  const demoUser = await discoverDemoUser(BASE);

  const routes: RouteSpec[] = [
    { name: "Home (/)", path: "/", ready: "main h1, .home-hero, article", maxApiReqs: 12 },
    { name: "Issues (/issues)", path: "/issues", ready: 'table tbody tr, .issue-row, .iq-row, main a[href^="/browse/"]', maxApiReqs: 12 },
    { name: "Tracker (/t/FHIR)", path: "/t/FHIR", ready: 'table tbody tr, .issue-row, .iq-row, main a[href^="/browse/"]', maxApiReqs: 12 },
    { name: "Calendar (/calendar)", path: "/calendar", ready: ".cal-item, .cal-day, .cal-grid, main h1", maxApiReqs: 10 },
    { name: "Meetings (/meetings)", path: "/meetings", ready: ".mtg-event-row, .mtg-er, .mtg-featured", maxApiReqs: 10, screenshotName: "meetings" },
    { name: "Meeting Detail (/meetings/septw_202609)", path: "/meetings/septw_202609", ready: ".mtg-session-row, .mtg-event h1", maxApiReqs: 14 },
    { name: "Ballots (/ballots)", path: "/ballots", ready: "main h1", maxApiReqs: 10 },
    {
      name: "Community (/community)",
      path: "/community",
      ready: ".md-row, .member-dir, main h1",
      allowStatusPrefix: [{ status: 403, prefix: "/fhir/Practitioner/$community" }],
      maxApiReqs: 10,
    },
    {
      name: "People (/people)",
      path: "/people",
      ready: ".md-row, .member-dir, main h1",
      allowStatusPrefix: [{ status: 403, prefix: "/fhir/Practitioner/$community" }],
      maxApiReqs: 10,
    },
    ...(demoUser
      ? [
          {
            name: `Community signed-in (${demoUser})`,
            path: "/community",
            ready: ".md-row",
            actingAs: demoUser,
            allowStatusPrefix: [{ status: 404, prefix: "/fhir/Basic/pref-" }],
            maxApiReqs: 10,
          },
        ]
      : []),
    { name: "Forms (/forms)", path: "/forms", ready: ".fc-page", maxApiReqs: 8, maxApiRawKB: 1000, screenshotName: "forms" },
    { name: "Forms Collections (/forms?tab=collections)", path: "/forms?tab=collections", ready: ".fc-entry", maxApiReqs: 8, maxApiRawKB: 1000, screenshotName: "forms-collections" },
    { name: "Forms Templates (/forms?tab=templates)", path: "/forms?tab=templates", ready: ".fc-entry", maxApiReqs: 8, maxApiRawKB: 1200, extractLink: ".fc-entry", screenshotName: "forms-templates" },
    { name: "Inbox anon (/inbox)", path: "/inbox", ready: "main", maxApiReqs: 8 },
    ...(demoUser
      ? [
          {
            name: `Inbox signed-in (${demoUser})`,
            path: "/inbox",
            ready: "main h1, .inbox-head",
            actingAs: demoUser,
            allowStatusPrefix: [{ status: 404, prefix: "/fhir/Basic/pref-" }],
            maxApiReqs: 12,
          },
        ]
      : []),
    { name: "Analytics (/analytics)", path: "/analytics", ready: "main h1", maxApiReqs: 10 },
    { name: "Space (/s/FHIRI)", path: "/s/FHIRI", ready: "main h1, .space-hub, article", maxApiReqs: 15, maxApiRawKB: 1200, extractLink: 'a[href^="/p/"], a[href^="/pages/"]' },
    { name: "Guide (/guide)", path: "/guide", ready: "main h1", maxApiReqs: 8 },
  ];

  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  const results: RouteMeasurement[] = [];
  const failures: string[] = [];

  try {
    console.log(`=== COLD ROUTE WATERFALL AUDIT: ${BASE} ===`);
    let formHref: string | null = null;
    let wikiHref: string | null = null;

    for (const r of routes) {
      const m = await measureRoute(browser, BASE, r, "cold");
      results.push(m);
      console.log(formatLine(m));
      if (r.path === "/forms?tab=templates" && m.extractedLink) formHref = m.extractedLink;
      if (r.path === "/s/FHIRI" && m.extractedLink) wikiHref = m.extractedLink;
      if (m.httpErrors.length) failures.push(`${m.name}: HTTP errors: ${m.httpErrors.join(", ")}`);
      if (m.consoleErrors.length) failures.push(`${m.name}: console errors: ${m.consoleErrors.join(", ")}`);
      if (r.maxApiReqs && m.apiReqs > r.maxApiReqs) {
        failures.push(`${m.name}: API reqs ${m.apiReqs} > budget ${r.maxApiReqs}`);
      }
      if (r.maxApiRawKB && m.apiRawKB > r.maxApiRawKB) {
        failures.push(`${m.name}: API raw ${m.apiRawKB}KB > budget ${r.maxApiRawKB}KB`);
      }
    }

    const extras: RouteSpec[] = [];
    if (formHref) extras.push({ name: `Form Detail (${formHref})`, path: formHref, ready: "main h1", maxApiReqs: 12 });
    if (wikiHref) {
      extras.push({ name: `Wiki Page (${wikiHref})`, path: wikiHref, ready: "main h1", maxApiReqs: 15, maxApiRawKB: 1200 });
    }
    for (const extra of extras) {
      const m = await measureRoute(browser, BASE, extra, "cold");
      results.push(m);
      console.log(formatLine(m));
      if (m.httpErrors.length) failures.push(`${m.name}: HTTP errors: ${m.httpErrors.join(", ")}`);
      if (m.consoleErrors.length) failures.push(`${m.name}: console errors: ${m.consoleErrors.join(", ")}`);
    }

    if (RUN_WARM) {
      console.log(`\n=== WARM ROUTE WATERFALL AUDIT: ${BASE} ===`);
      const warmCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await measureRoute(browser, BASE, routes[0], "warm", warmCtx);
      for (const r of routes.filter((x) => !x.actingAs)) {
        const m = await measureRoute(browser, BASE, r, "warm", warmCtx);
        results.push(m);
        console.log(formatLine(m));
        if (m.httpErrors.length) failures.push(`[WARM] ${m.name}: HTTP errors: ${m.httpErrors.join(", ")}`);
        if (m.consoleErrors.length) failures.push(`[WARM] ${m.name}: console errors: ${m.consoleErrors.join(", ")}`);
      }
      await warmCtx.close();

      console.log(`\n=== SPA CLICK NAVIGATION AUDIT: ${BASE} ===`);
      const spaNav = await measureSpaClicks(browser, BASE);
      for (const s of spaNav) {
        console.log(
          `[SPA ] ${s.label.padEnd(40)} Ready=${String(s.clickToReadyMs).padStart(4)}ms Done=${String(s.doneMs).padStart(4)}ms JS/CSS=${String(s.jsCssReqs).padStart(2)} API=${String(s.apiReqs).padStart(2)} (${String(s.apiRawKB).padStart(4)}KB)${s.error ? " ERR=" + s.error : ""}`,
        );
        if (s.error) failures.push(`[SPA] ${s.label}: ${s.error}`);
      }
    }
  } finally {
    await browser.close();
  }

  if (JSON_OUT) {
    writeFileSync(JSON_OUT, JSON.stringify({ base: BASE, timestamp: new Date().toISOString(), results, failures }, null, 2));
  }

  if (failures.length) {
    console.log("\n=== BUDGET / ERROR FINDINGS ===");
    for (const f of failures) console.log("  !", f);
    if (STRICT) process.exit(1);
  } else {
    console.log("\nAll routes passed with 0 HTTP/console errors and within API/payload budgets.");
  }
}

await main();
