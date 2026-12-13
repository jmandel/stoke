const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const origin = process.env.STOKE_ORIGIN || "http://127.0.0.1:18931";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    for (const width of [1366, 390]) {
      const p = await b.newPage({
        viewport: { width, height: 960 },
        isMobile: width === 390,
        hasTouch: width === 390,
        colorScheme: width === 390 ? "dark" : "light",
      });
      const calls = [];
      const errors = [];
      p.on("request", (r) => calls.push(r.url()));
      p.on("pageerror", (e) => errors.push(e.message.slice(0, 180)));
      p.setDefaultTimeout(30000);
      const button = (name) => p.getByRole("button", { name, exact: true });
      const frame = p.frameLocator("iframe[title='Interactive Vega-Lite chart']");
      const ready = () => p.locator(".ac-caption:not(:has-text('Rendering'))").waitFor();
      for (const report of ["report=page_editing", "view=issues", "report=page_history"]) {
        calls.length = 0;
        await p.goto(origin + "/analytics?" + report);
        await p.locator(".an-results").waitFor();
        assert(!calls.some((u) => u.includes("engine-v1")));
        const start = Date.now();
        await button("Visualize").click();
        await ready();
        assert.equal(await p.locator(".an-builder [role=alert]").count(), 0);
        await frame.locator("svg").first().waitFor();
        const overflow = await frame.locator("body").evaluate((el) => el.scrollWidth - innerWidth);
        console.log(width, report, "ms", Date.now() - start, "overflow", overflow);
        assert(overflow <= 1);
        assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert(!(await frame.locator("body").innerText()).includes("NaN"));
        if (report !== "report=page_editing") continue;
        const mark = calls.length;
        const cells = frame.locator("g.mark-rect.role-mark path");
        assert((await cells.count()) > 20);
        await cells.first().click();
        await frame.locator("g.mark-rect.role-mark path[opacity='0.24']").first().waitFor();
        const download = async (name) => {
          await button(name).scrollIntoViewIfNeeded();
          await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
          const wait = p.waitForEvent("download", { timeout: 7000 });
          await button(name).click();
          const file = await wait;
          const bytes = await fs.readFile(await file.path());
          await file.delete();
          return bytes;
        };
        const spec = JSON.parse(await download("Spec + data"));
        assert(spec.datasets.stoke.length > 100);
        assert.equal((await download("PNG")).subarray(1, 4).toString(), "PNG");
        await button("SQL").click();
        await p
          .getByLabel("SQL source")
          .fill(
            "SELECT space, month || '-01' AS month, sum(publications) AS edits FROM page_editing WHERE space = 'FHIRI' GROUP BY 1,2"
          );
        await button("Apply").click();
        await ready();
        await button("Vega-Lite").click();
        await p
          .getByLabel("Vega-Lite source")
          .fill(JSON.stringify({ mark: "tick", encoding: { x: { field: "edits", type: "quantitative" } } }));
        await button("Apply").click();
        await ready();
        await frame.locator(".mark-rect.role-mark path").first().waitFor();
        const custom = JSON.parse(await download("Spec + data"));
        assert(custom.datasets.stoke.every((r) => r.space === "FHIRI" && Number.isFinite(r.edits)));
        assert(custom.datasets.stoke.length > 0);
        assert(custom.usermeta.stoke.sql.includes("FHIRI"));
        await p
          .locator(".an-builder input[type=file]")
          .setInputFiles({
            name: "reload.vl.json",
            mimeType: "application/json",
            buffer: Buffer.from(JSON.stringify(spec)),
          });
        await p.getByText(/Unapplied changes/).waitFor();
        await button("Apply").scrollIntoViewIfNeeded();
        await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
        await button("Apply").click();
        await ready();
        assert.equal(await cells.count(), spec.datasets.stoke.length);
        assert.equal(calls.slice(mark).filter((x) => x.includes("/analytics/") || x.includes("/fhir/$sql")).length, 0);
      }
      assert.deepEqual(errors, []);
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
