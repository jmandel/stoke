// Playwright Modal Layout Regression & Analytics E2E Suite:
// Verifies the universal modal layout contract across desktop, short desktop (580px), and mobile (390×844)
// viewports AND verifies end-to-end browser-side DuckDB/Vega Analytics dashboards (`/analytics` -> Decision flow).
//
// Run against a disposable PG16:
//   ENGINE_TEST_DB=postgres://... bun test src/e2e/modal-layout.test.ts
import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionFixtures } from "../engine/decisions";
import { initialize, seed } from "../engine/store";
import { installEvents } from "../engine/events";
import { EXT, spaceToGroup } from "../model";
import { toAppointment } from "../calendar/model";
import { pageComposition, markdownToSections } from "../wiki/model";

const dsn = process.env.ENGINE_TEST_DB || process.env.STOKE_E2E_DSN;
const shotsDir = process.env.STOKE_MODAL_SHOTS_DIR || "";

const WORKGROUPS: [string, string][] = [
  ["CIMI", "Clinical Information Modeling Initiative"],
  ["CDS", "Clinical Decision Support"],
  ["HCD", "Health Care Devices"],
  ["OO", "Orders and Observations"],
  ["PA", "Patient Administration"],
  ["TI", "Terminology Infrastructure"],
  ["FM", "Financial Management"],
  ["BRR", "Biomedical Research and Regulation"],
  ["CBCP", "Community-Based Care and Privacy"],
  ["CG", "Clinical Genomics"],
  ["CQI", "Clinical Quality Information"],
  ["DEV", "Devices Work Group"],
  ["EHR", "Electronic Health Records"],
  ["FHIR-I", "FHIR Infrastructure"],
  ["HSI", "Healthcare Standards Integration"],
  ["INM", "Infrastructure and Messaging"],
  ["MNM", "Modeling and Methodology"],
  ["PE", "Patient Empowerment"],
  ["PH", "Public Health"],
  ["PHARM", "Pharmacy"],
  ["PIE", "Payer/Provider Information Exchange"],
  ["SD", "Structured Documents"],
  ["SEC", "Security"],
  ["SOA", "Service Oriented Architecture"],
  ["US", "US Realm Steering Committee"],
];

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on("error", reject);
  });
}

function findChromium(): string {
  if (process.env.CHROMIUM && existsSync(process.env.CHROMIUM)) return process.env.CHROMIUM;
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"]) {
    if (existsSync(p)) return p;
  }
  throw new Error("Chromium binary not found; set CHROMIUM=/path/to/chromium");
}

function loadPlaywright(): { chromium: any } {
  const req = createRequire(import.meta.url);
  return req("playwright-core");
}

async function waitForServer(origin: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(origin + "/auth/me");
      if (r.ok) return;
    } catch {}
    await Bun.sleep(150);
  }
  throw new Error(`Stoke server at ${origin} did not become ready within ${timeoutMs}ms`);
}

async function saveShot(page: any, filename: string): Promise<void> {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, filename) });
}

interface ModalMetrics {
  dialogClass: string;
  dialogRect: { top: number; bottom: number; left: number; right: number; width: number; height: number };
  dialogOverflowY: boolean;
  dialogOverflowX: boolean;
  bodyOverflowY: boolean;
  bodyOverflowX: boolean;
  innerHeight: number;
  scrollers: string[];
  footerRect: { top: number; bottom: number; height: number } | null;
  buttonRect: { top: number; bottom: number; height: number } | null;
  closedDialogsHidden: boolean;
}

async function inspectOpenModal(page: any, buttonText?: string): Promise<ModalMetrics> {
  return page.evaluate((btnLabel: string | undefined) => {
    const allDialogs = [...document.querySelectorAll<HTMLDialogElement>("dialog")];
    const openDialogs = allDialogs.filter((d) => d.open);
    const closedDialogsHidden = allDialogs
      .filter((d) => !d.open)
      .every((d) => getComputedStyle(d).display === "none");
    const d = openDialogs.at(-1);
    if (!d) throw new Error("No open <dialog> found");
    const r = d.getBoundingClientRect();
    const body = d.querySelector<HTMLElement>(".iq-sheet-body, .dialog-body, .cal-body");
    const scrollers = [d, ...d.querySelectorAll<HTMLElement>("*")]
      .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1)
      .map((el) => el.className || el.tagName.toLowerCase());
    const footer = [...d.querySelectorAll<HTMLElement>("footer, .iq-actions")].at(-1);
    const fr = footer?.getBoundingClientRect();
    let br: DOMRect | undefined;
    if (btnLabel) {
      const btn = [...d.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.textContent?.trim().includes(btnLabel),
      );
      br = btn?.getBoundingClientRect();
    }
    return {
      dialogClass: d.className,
      dialogRect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height },
      dialogOverflowY: d.scrollHeight > d.clientHeight + 1,
      dialogOverflowX: d.scrollWidth > d.clientWidth + 1,
      bodyOverflowY: body ? body.scrollHeight > body.clientHeight + 1 : false,
      bodyOverflowX: body ? body.scrollWidth > body.clientWidth + 1 : false,
      innerHeight: window.innerHeight,
      scrollers,
      footerRect: fr ? { top: fr.top, bottom: fr.bottom, height: fr.height } : null,
      buttonRect: br ? { top: br.top, bottom: br.bottom, height: br.height } : null,
      closedDialogsHidden,
    };
  }, buttonText);
}

describe.skipIf(!dsn)("Stoke Modal Layout Regression & Analytics E2E", () => {
  const dbName = "modal_e2e_" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const rootDir = join(import.meta.dir, "../..");
  let adminDb!: SQL;
  let db!: SQL;
  let dbUrl!: string;
  let analyticsDir!: string;
  let port!: number;
  let origin!: string;
  let proc!: Bun.Subprocess;
  let browser: any;
  const serverStderr: string[] = [];

  beforeAll(async () => {
    const parsed = new URL(dsn!);
    adminDb = new SQL(parsed.href);
    await adminDb.unsafe("create database " + dbName);
    parsed.pathname = "/" + dbName;
    dbUrl = parsed.href;
    db = new SQL(dbUrl, { max: 10 });
    await initialize(db);
    await installEvents(db);

    const baseFixture = await decisionFixtures();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();

    const records: { scope: string; resource: any }[] = [
      ...baseFixture.seed.map((resource) => ({ scope: "public", resource })),
    ];

    for (const [key, name] of WORKGROUPS) {
      const id = "wg-" + key.toLowerCase();
      const orgId = "org-" + key.toLowerCase();
      records.push({
        scope: "public",
        resource: { resourceType: "Organization", id: orgId, active: true, name },
      });
      records.push({
        scope: "public",
        resource: spaceToGroup({
          id,
          key,
          name,
          homeUnit: orgId,
          description: `${name} workgroup`,
          color: "#414ec2",
          trackers: ["tracker-fhir"],
          members: ["drew"],
        }),
      });
      records.push({
        scope: "public",
        resource: toAppointment({
          id: "call-" + key.toLowerCase(),
          title: `${key} Weekly Call`,
          owner: id,
          ownerName: name,
          space: id,
          audience: "public",
          start: tomorrow,
          minutes: 60,
          cancelled: false,
          isTemplate: false,
          version: "",
        }),
      });
    }

    const seededTask = baseFixture.seed.find((r: any) => r.resourceType === "Task");
    const seededWorkflow = baseFixture.seed.find((r: any) => r.resourceType === "Basic" && r.id?.includes("workflow")) ??
      baseFixture.seed.find((r: any) => r.resourceType === "Basic");
    if (seededTask) {
      records.push({
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "modal-tr-1",
          status: "completed",
          subject: { reference: `Task/${seededTask.id}` },
          author: { reference: "Practitioner/drew" },
          authored: new Date(Date.now() - 86_400_000 * 3).toISOString(),
          extension: [
            {
              url: EXT.transitionRecord,
              extension: [
                { url: "workflow", valueReference: { reference: `Basic/${seededWorkflow?.id ?? "wf-fhir"}` } },
                { url: "code", valueCode: "resolve-change" },
                { url: "from", valueCode: "triaged" },
                { url: "to", valueCode: "resolved-change-required" },
              ],
            },
          ],
          item: [{ linkId: "note", answer: [{ valueString: "Resolved in modal-layout E2E fixture." }] }],
        },
      });
    }

    records.push({
      scope: "public",
      resource: pageComposition({
        id: "modal-test-page",
        title: "Modal Test Page",
        space: "wg-cimi",
        author: "drew",
        sections: markdownToSections("## Overview\n\nSection one.\n\n## Details\n\nSection two."),
      }),
    });

    await seed(db, records);

    // Build a real analytics snapshot from the seeded PG16 DB so `/analytics` renders Decision flow.
    analyticsDir = mkdtempSync(join(tmpdir(), "stoke-modal-analytics-"));
    const buildSnap = Bun.spawnSync(["bun", "scripts/analytics.ts", "--engine"], {
      cwd: rootDir,
      env: {
        ...process.env,
        STOKE_ENGINE_DSN: dbUrl,
        STOKE_ANALYTICS_DIR: analyticsDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (buildSnap.exitCode !== 0) {
      throw new Error(
        `scripts/analytics.ts failed (${buildSnap.exitCode}): ${buildSnap.stderr.toString()} ${buildSnap.stdout.toString()}`,
      );
    }

    port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    proc = Bun.spawn(["bun", "server.ts"], {
      cwd: rootDir,
      env: {
        ...process.env,
        PORT: String(port),
        PUBLIC_URL: origin,
        NODE_ENV: "production",
        STOKE_DEMO: "1",
        STOKE_DEMO_BIND: "127.0.0.1",
        STOKE_ENGINE_DSN: dbUrl,
        STOKE_ENGINE_MIXED: "1",
        STOKE_PUBLIC_PROJECTIONS: "1",
        STOKE_ANALYTICS_DIR: analyticsDir,
        SESSION_SECRET: "modal-e2e-session-secret-0123456789abcdef",
        GITHUB_CLIENT_ID: "",
        GITHUB_CLIENT_SECRET: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    (async () => {
      const stderr = proc.stderr;
      if (!stderr || typeof stderr === "number") return;
      const reader = stderr.getReader();
      const dec = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        serverStderr.push(dec.decode(value));
      }
    })();

    await waitForServer(origin, 30_000);

    const { chromium } = loadPlaywright();
    browser = await chromium.launch({ executablePath: findChromium() });
  }, 90_000);

  afterAll(async () => {
    try { await browser?.close(); } catch {}
    try {
      proc?.kill("SIGTERM");
      await proc?.exited;
    } catch {}
    try { await db?.close(); } catch {}
    try {
      await adminDb?.unsafe("drop database if exists " + dbName + " with (force)");
      await adminDb?.close();
    } catch {}
    if (analyticsDir) {
      try { rmSync(analyticsDir, { recursive: true, force: true }); } catch {}
    }
  }, 30_000);

  test("1. Responsible group filter modal keeps Apply filter pinned with zero double scrollbars across 1280×720, 1024×580, and 390×844", async () => {
    const viewports = [
      { name: "1280x720", width: 1280, height: 720 },
      { name: "1024x580", width: 1024, height: 580 },
      { name: "390x844", width: 390, height: 844 },
    ];

    for (const vp of viewports) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: "block" });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      try {
        await page.goto(origin + "/issues", { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: "Add filter" }).waitFor({ state: "visible" });

        // Open Responsible group filter (click quick shortcut if visible, else via Add filter -> Responsible group)
        const shortcut = page.getByRole("button", { name: "Responsible group" });
        if (await shortcut.isVisible()) {
          await shortcut.click();
        } else {
          await page.getByRole("button", { name: "Add filter" }).click();
          await page.locator("dialog[open] .iq-option", { hasText: "Responsible group" }).click();
        }

        const dlg = page.locator("dialog[open].iq-filter-sheet");
        await dlg.waitFor({ state: "visible" });

        // Switch operator to IN so we can select multiple chips (CIMI, CDS, HCD)
        await dlg.locator('select[aria-label="Operator"]').selectOption("in");

        // 0 chips check
        const m0 = await inspectOpenModal(page, "Apply filter");
        expect(m0.closedDialogsHidden, `${vp.name} 0 chips closed hidden`).toBe(true);
        expect(m0.dialogOverflowY, `${vp.name} 0 chips dialog overflowY`).toBe(false);
        expect(m0.bodyOverflowY, `${vp.name} 0 chips body overflowY`).toBe(false);
        expect(m0.bodyOverflowX, `${vp.name} 0 chips body overflowX`).toBe(false);
        expect(m0.buttonRect, `${vp.name} 0 chips Apply filter rect`).not.toBeNull();
        expect(m0.buttonRect!.bottom, `${vp.name} 0 chips btn inside dialog`).toBeLessThanOrEqual(m0.dialogRect.bottom + 1);
        expect(m0.buttonRect!.bottom, `${vp.name} 0 chips btn inside viewport`).toBeLessThanOrEqual(m0.innerHeight + 1);
        expect(m0.scrollers, `${vp.name} 0 chips only iq-list scrolls`).toEqual(["iq-list"]);

        // Select 3 chips: CIMI, CDS, HCD (each button renders `${key}<small>${name}</small>`)
        for (const [code, name] of WORKGROUPS.slice(0, 3)) {
          await dlg.locator(".iq-list .iq-option", { hasText: name }).first().click();
        }
        await page.waitForTimeout(50);

        const m3 = await inspectOpenModal(page, "Apply filter");
        expect(m3.dialogOverflowY, `${vp.name} 3 chips dialog overflowY`).toBe(false);
        expect(m3.dialogOverflowX, `${vp.name} 3 chips dialog overflowX`).toBe(false);
        expect(m3.bodyOverflowY, `${vp.name} 3 chips body overflowY`).toBe(false);
        expect(m3.bodyOverflowX, `${vp.name} 3 chips body overflowX`).toBe(false);
        expect(m3.buttonRect!.top, `${vp.name} 3 chips btn top >= dlg top`).toBeGreaterThanOrEqual(m3.dialogRect.top);
        expect(m3.buttonRect!.bottom, `${vp.name} 3 chips btn bottom <= dlg bottom`).toBeLessThanOrEqual(m3.dialogRect.bottom + 1);
        expect(m3.buttonRect!.bottom, `${vp.name} 3 chips btn bottom <= innerHeight`).toBeLessThanOrEqual(m3.innerHeight + 1);
        expect(m3.scrollers, `${vp.name} 3 chips scrollers`).toEqual(["iq-list"]);

        await saveShot(page, `filter-responsible-${vp.name}.png`);

        // Stress test with 12 chips at short desktop 1024×580
        if (vp.name === "1024x580") {
          for (const [, name] of WORKGROUPS.slice(3, 12)) {
            await dlg.locator(".iq-list .iq-option", { hasText: name }).first().click();
          }
          await page.waitForTimeout(50);
          const m12 = await inspectOpenModal(page, "Apply filter");
          expect(m12.dialogOverflowY, "12 chips dialog overflowY").toBe(false);
          expect(m12.bodyOverflowY, "12 chips body overflowY").toBe(false);
          expect(m12.buttonRect!.bottom, "12 chips btn inside dialog").toBeLessThanOrEqual(m12.dialogRect.bottom + 1);
          expect(m12.buttonRect!.bottom, "12 chips btn inside viewport").toBeLessThanOrEqual(m12.innerHeight + 1);
          expect(m12.scrollers.every((c) => c === "iq-list" || c === "iq-chips"), `12 chips scrollers: ${m12.scrollers}`).toBe(true);
          await saveShot(page, "filter-responsible-12chips-1024x580.png");
        }
      } finally {
        await ctx.close();
      }
    }
  }, 60_000);

  test("2. Choose columns, Calendar Filter calls (open Groups dropdown), AgentHandoff, and Palette keep footers pinned with zero outer scrollbars", async () => {
    // 2a. Choose columns + AgentHandoff at 1024×580
    {
      const ctx = await browser.newContext({ viewport: { width: 1024, height: 580 }, serviceWorkers: "block" });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      try {
        await page.goto(origin + "/issues", { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: "Columns" }).click();
        await page.locator("dialog[open].iq-columns-sheet").waitFor({ state: "visible" });
        const cols = await inspectOpenModal(page, "Apply columns");
        expect(cols.dialogOverflowY, "columns dialog overflowY").toBe(false);
        expect(cols.bodyOverflowY, "columns body overflowY").toBe(false);
        expect(cols.buttonRect!.bottom, "columns Apply button visible").toBeLessThanOrEqual(Math.min(cols.dialogRect.bottom, cols.innerHeight) + 1);
        await saveShot(page, "columns-1024x580.png");
        await page.keyboard.press("Escape");

        // Open AgentHandoff (`.dialog.handoff`)
        await page.locator(".agent-launch").first().click();
        await page.locator("dialog[open].dialog.handoff").waitFor({ state: "visible" });
        const handoff = await inspectOpenModal(page, "Copy prompt");
        expect(handoff.dialogOverflowY, "handoff dialog overflowY").toBe(false);
        expect(handoff.buttonRect!.bottom, "handoff Copy prompt visible").toBeLessThanOrEqual(Math.min(handoff.dialogRect.bottom, handoff.innerHeight) + 1);
        await saveShot(page, "handoff-1024x580.png");
        await page.keyboard.press("Escape");

        // Open Palette (`.palette`) via Account button
        await page.getByRole("button", { name: /Sign in|Account/i }).first().click();
        await page.locator("dialog[open].palette").waitFor({ state: "visible" });
        const pal = await inspectOpenModal(page);
        expect(pal.dialogOverflowY, "palette dialog overflowY").toBe(false);
        expect(pal.dialogRect.bottom, "palette fits in viewport").toBeLessThanOrEqual(pal.innerHeight + 1);
        await page.keyboard.press("Escape");
      } finally {
        await ctx.close();
      }
    }

    // 2b. Calendar Filter calls modal at 1024×580 and 390×844
    for (const vp of [
      { name: "1024x580", width: 1024, height: 580 },
      { name: "390x844", width: 390, height: 844 },
    ]) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: "block" });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      try {
        await page.goto(origin + "/calendar", { waitUntil: "domcontentloaded" });
        const filterBtn = page.getByRole("button", { name: /^Filters/ });
        await filterBtn.waitFor({ state: "visible" });
        await filterBtn.click();
        const calDlg = page.locator("dialog[open].cal-filter-panel");
        await calDlg.waitFor({ state: "visible" });
        // Open Groups dropdown inside Filter calls panel
        await calDlg.getByRole("button", { name: "Groups" }).click();
        await calDlg.locator(".cal-options-list").waitFor({ state: "visible" });
        await page.waitForTimeout(50);

        const cal = await inspectOpenModal(page, "Apply filters");
        expect(cal.dialogOverflowY, `calendar ${vp.name} dialog overflowY`).toBe(false);
        expect(cal.buttonRect!.bottom, `calendar ${vp.name} Apply filters inside dialog`).toBeLessThanOrEqual(cal.dialogRect.bottom + 1);
        expect(cal.buttonRect!.bottom, `calendar ${vp.name} Apply filters inside viewport`).toBeLessThanOrEqual(cal.innerHeight + 1);
        await saveShot(page, `calendar-filter-${vp.name}.png`);
      } finally {
        await ctx.close();
      }
    }
  }, 60_000);

  test("3. Analytics (/analytics -> Work group dashboards -> Decision flow) loads all engine assets 200 OK and renders dashboard", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(30_000);

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const engineResponses: { url: string; status: number }[] = [];

    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));
    page.on("response", (res: any) => {
      if (res.url().includes("/analytics/engine-v1/")) {
        engineResponses.push({ url: res.url(), status: res.status() });
      }
    });

    try {
      // Direct check on all required analytics engine assets (including DuckDB versioned extension paths)
      for (const path of [
        "/analytics/engine-v1/engine.js?progress=2",
        "/analytics/engine-v1/plot.js?params=2",
        "/analytics/engine-v1/duckdb.wasm",
        "/analytics/engine-v1/worker.js",
        "/analytics/engine-v1/parquet.duckdb_extension.wasm",
        "/analytics/engine-v1/icu.duckdb_extension.wasm",
        "/analytics/engine-v1/v1.4.3/wasm_mvp/parquet.duckdb_extension.wasm",
        "/analytics/engine-v1/v1.4.3/wasm_mvp/icu.duckdb_extension.wasm",
      ]) {
        const res = await page.request.get(origin + path);
        expect(res.status(), `GET ${path}`).toBe(200);
      }

      await page.goto(origin + "/analytics#dashboard=flow", { waitUntil: "domcontentloaded" });

      // Wait for DuckDB engine + Vega plot iframe / dashboard output to render
      await page.waitForFunction(
        () => {
          const text = document.body.innerText || "";
          const hasPlotFrame = !!document.querySelector('iframe[src*="plot.html"]');
          const hasTable = !!document.querySelector("table tbody tr");
          const stillLoading = /Starting DuckDB|Starting the Parquet reader|Loading time-zone support|Reading the snapshot|Opening query inputs|Running SQL/i.test(text);
          const hasFail = /Failed to fetch dynamically imported module|is not prebuilt\/vendored/i.test(text);
          return hasFail || (!stillLoading && (hasPlotFrame || hasTable));
        },
        undefined,
        { timeout: 30_000 },
      );
      await page.waitForTimeout(1000);

      // Verify zero dynamic import errors and all engine-v1 requests returned 200
      const bodyText = await page.evaluate(() => document.body.innerText || "");
      expect(bodyText, "Body text must not show 503 or dynamic import error").not.toMatch(
        /Failed to fetch dynamically imported module|not prebuilt\/vendored/i,
      );
      const allErrors = [...consoleErrors, ...pageErrors];
      expect(
        allErrors.filter((e) => /Failed to fetch dynamically imported module|503|404/i.test(e)),
        `Analytics errors: ${allErrors.join(" | ")}`,
      ).toEqual([]);
      expect(engineResponses.length, "Expected browser to fetch /analytics/engine-v1/* assets").toBeGreaterThan(0);
      for (const r of engineResponses) {
        expect(r.status, `Engine asset response ${r.url}`).toBe(200);
      }
      expect(
        engineResponses.some((r) => r.url.includes("engine.js")),
        `Expected engine.js fetch in: ${JSON.stringify(engineResponses)}`,
      ).toBe(true);
      expect(
        engineResponses.some((r) => r.url.includes("duckdb.wasm")),
        `Expected duckdb.wasm fetch in: ${JSON.stringify(engineResponses)}`,
      ).toBe(true);
      expect(
        engineResponses.some((r) => r.url.includes("parquet.duckdb_extension.wasm")),
        `Expected parquet extension fetch in: ${JSON.stringify(engineResponses)}`,
      ).toBe(true);

      await saveShot(page, "analytics-decision-flow.png");
    } finally {
      await ctx.close();
    }
  }, 60_000);
});
