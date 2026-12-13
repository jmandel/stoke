const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = process.env.STOKE_ORIGIN || "http://127.0.0.1:18931";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    for (const width of [1366, 390]) {
      const p = await b.newPage({
        viewport: { width, height: 960 },
        hasTouch: width < 500,
        isMobile: width < 500,
        colorScheme: width < 500 ? "dark" : "light",
      });
      const errors = [],
        requests = [];
      p.on("pageerror", (e) => errors.push(e.message));
      p.on("request", (r) => requests.push(r.url()));
      await p.goto(origin + "/analytics");
      await p.locator(".ah-gallery").waitFor();
      assert(!requests.find((u) => /\.wasm|\.parquet/.test(u)));
      if (process.env.STOKE_SHOTS)
        await p.screenshot({ path: process.env.STOKE_SHOTS + "/home" + width + ".png" });
      await p.getByRole("link", { name: /Workgroup activity calendar/ }).click();
      await p.locator(".an-results,.an-builder [role=alert]").first().waitFor({ timeout: 70000 });
      const alerts = await p.locator(".an-builder [role=alert]").allInnerTexts();
      console.log(
        width,
        alerts,
        await p.locator(".ac-caption").innerText(),
        requests.filter((u) => u.endsWith(".parquet")).map((u) => u.split("/").pop())
      );
      assert.deepEqual(alerts, []);
      const f = p.frameLocator('iframe[title="Interactive Vega-Lite chart"]');
      const select = f.locator("select").first();
      await select.waitFor({ timeout: 4000 });
      await p.locator("iframe").first().scrollIntoViewIfNeeded();
      if (process.env.STOKE_SHOTS)
        await p.screenshot({ path: process.env.STOKE_SHOTS + "/calendar" + width + ".png" });
      const cells = f.locator("g.mark-rect.role-mark path");
      console.log("cells", await cells.count(), "groups", await select.locator("option").count());
      assert.equal(await cells.count(), 365 + 7 + 24);
      assert.equal(await select.inputValue(), "FHIR Infrastructure");
      const before = await cells.evaluateAll((a) => a.map((x) => x.getAttribute("fill")));
      await select.selectOption("Patient Care");
      await p.waitForURL(/p.groupPick=/, { timeout: 5000 });
      assert.notDeepEqual(before, await cells.evaluateAll((a) => a.map((x) => x.getAttribute("fill"))));
      assert(!requests.find((u) => /analytics\/query|\$sql-run/.test(u)));
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.deepEqual(errors, []);
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
