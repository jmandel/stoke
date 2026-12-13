const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = process.env.STOKE_ORIGIN || "http://127.0.0.1:18931";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    for (const width of [1280, 390]) {
      const p = await b.newPage({
        viewport: { width, height: 950 },
        isMobile: width < 500,
        hasTouch: width < 500,
        colorScheme: width < 500 ? "dark" : "light",
      });
      const requests = [],
        errors = [];
      p.on("request", (r) => requests.push(r.url()));
      p.on("pageerror", (e) => errors.push(e.message.slice(0, 140)));
      p.setDefaultTimeout(20000);
      const start = Date.now();
      await p.goto(origin + "/analytics?dashboard=agenda");
      const ready = async (selector) => {
        await p
          .locator(selector + ",.wg [role=alert]")
          .first()
          .waitFor();
        assert.equal(
          await p
            .locator(".wg [role=alert]")
            .allTextContents()
            .then((a) => a.join("")),
          ""
        );
        assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      };
      const shot = async (name) => {
        if (process.env.STOKE_SHOTS)
          await p.screenshot({ path: process.env.STOKE_SHOTS + "/" + name + width + ".png" });
      };
      await ready(".wg-list a");
      console.log(width, Date.now() - start, "ms", await p.locator(".wg-slices").innerText());
      await shot("agenda");
      await p.getByRole("button", { name: "Save recipe" }).and(p.locator(":enabled")).waitFor();
      await p.locator(".wg-matrix button").first().scrollIntoViewIfNeeded();
      await p.locator(".wg-matrix button").first().click();
      await p.locator(".wg h3").filter({ hasText: "Submitted" }).waitFor();
      await p.locator(".wg input[type=search]").fill("impossible-match-173123");
      assert.equal(await p.locator(".wg-list a").count(), 0);
      await p.evaluate(() => window.scrollTo(0,0));
      await p.waitForFunction(() => window.scrollY===0);
      await p.locator(".wg nav a").nth(1).click();
      await ready(".wg-weeks");
      assert(
        await p
          .locator(".wg-weeks button")
          .evaluateAll(
            (nodes) =>
              nodes.length === 12 && nodes.every((n) => n.offsetHeight >= 40 && n.scrollWidth <= n.clientWidth + 2)
          )
      );
      console.log(await p.locator(".wg-slices").innerText());
      await shot("flow");
      await p.getByRole("button", { name: "Save recipe" }).and(p.locator(":enabled")).waitFor();
      await p.locator(".wg-weeks button").last().scrollIntoViewIfNeeded();
      await p.locator(".wg-weeks button").last().click();
      await p
        .locator(".wg h3")
        .filter({ hasText: /20\d\d-/ })
        .waitFor();
      await p.evaluate(() => window.scrollTo(0,0));
      await p.waitForFunction(() => window.scrollY===0);
      await p.locator(".wg nav a").last().click();
      await ready(".wg-matrix");
      console.log(await p.locator(".wg-slices").innerText());
      await p.locator(".wg-filters select").first().selectOption("All work groups");
      await p.waitForURL(/All\+work/);
      await ready(".wg-matrix");
      console.log(await p.locator(".wg-slices").innerText());
      await p.locator(".wg-filters select").last().selectOption("FHIR-core");
      await p.waitForURL(/spec=FHIR-core/);
      await ready(".wg-matrix");
      await shot("delivery");
      await p.frameLocator("iframe[title='Interactive Vega-Lite chart']").locator("svg").first().waitFor();
      await p.getByRole("button", { name: "SQL", exact: true }).click();
      assert.match(await p.locator(".ac-edit textarea").inputValue(), /spec='FHIR-core'/);
      assert.equal(requests.filter((u) => u.endsWith(".parquet")).length, 6);
      assert(!requests.some((u) => u.includes("/analytics/query") || u.includes("$sql-run")));
      assert.deepEqual(errors, []);
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
