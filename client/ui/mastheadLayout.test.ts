import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

describe("Shell masthead & rail layout invariants", () => {
  const shellCss = readFileSync(resolve(root, "client/shell.css"), "utf8");
  const mainTsx = readFileSync(resolve(root, "client/main.tsx"), "utf8");

  test("masthead allows space-trigger to shrink while keeping utilities non-shrinking", () => {
    expect(shellCss).toMatch(/\.space-trigger\{[^}]*flex:\s*0\s+1\s+auto/);
    expect(shellCss).toMatch(/\.utilities\{[^}]*flex:\s*none/);
    expect(shellCss).toMatch(/\.masthead nav\[aria-label="Workspace"\]\{[^}]*flex:\s*none/);
  });

  test("top-level nav uses 5 primary job-oriented items plus a More menu", () => {
    expect(mainTsx).toContain("PRIMARY_NAV");
    expect(mainTsx).toContain("MoreNavMenu");
    expect(mainTsx).toContain('["Calls", "/calendar"');
    expect(mainTsx).toContain('["Events", "/meetings"');
  });

  test("rail collapse button is in normal layout flow rather than absolutely positioned", () => {
    expect(shellCss).toMatch(/\.rail\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/);
    expect(shellCss).toMatch(/\.rail \.collapse\s*\{[^}]*position:\s*static/);
    expect(mainTsx).toContain('className="rail-bar"');
  });

  test("Home route loads trackers so workflow state labels never render raw codes", () => {
    expect(mainTsx).toMatch(/needsTrackers\s*=\s*\n?\s*path === "\/"/);
  });

  const visualUrl = process.env.STOKE_VISUAL_URL;
  const playwrightPath = process.env.PLAYWRIGHT_MODULE || "/home/jmandel/hobby/inky/node_modules/playwright";

  test.if(!!visualUrl)(
    "Playwright: .utilities stays strictly inside clientWidth at 1024, 1280, and 1440px (including /s/FHIRI)",
    async () => {
      const { chromium } = await import(playwrightPath);
      const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true });
      try {
        const page = await browser.newPage();
        for (const route of ["/", "/s/FHIRI"]) {
          for (const width of [1024, 1280, 1440]) {
            await page.setViewportSize({ width, height: 900 });
            await page.goto(visualUrl + route, { waitUntil: "domcontentloaded", timeout: 25000 });
            await page.waitForSelector(".masthead .utilities", { timeout: 15000 });
            const metrics = await page.evaluate(() => {
              const clientWidth = document.documentElement.clientWidth;
              const mast = document.querySelector(".masthead")!;
              const utils = document.querySelector(".masthead .utilities")!.getBoundingClientRect();
              return {
                clientWidth,
                mastOverflow: mast.scrollWidth - mast.clientWidth,
                utilsRight: utils.right,
              };
            });
            expect(metrics.mastOverflow).toBeLessThanOrEqual(0);
            expect(metrics.utilsRight).toBeLessThanOrEqual(metrics.clientWidth);
          }
        }
      } finally {
        await browser.close();
      }
    },
    60000,
  );
});
