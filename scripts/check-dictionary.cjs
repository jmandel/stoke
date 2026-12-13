const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = process.env.STOKE_ORIGIN || "http://127.0.0.1:18931";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    const { views } = await (await fetch(origin + "/analytics/catalog.json")).json();
    for (const width of [1366, 390]) {
      const p = await b.newPage({
        viewport: { width, height: 950 },
        isMobile: width < 500,
        hasTouch: width < 500,
        colorScheme: width < 500 ? "dark" : "light",
      });
      const errors = [],
        requests = [];
      p.on("pageerror", (e) => errors.push(e.message));
      p.on("request", (r) => requests.push(r.url()));
      const shot = async (name) => {
        assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        if (process.env.STOKE_SHOTS)
          await p.screenshot({ path: process.env.STOKE_SHOTS + "/" + name + width + ".png" });
      };
      p.setDefaultTimeout(25000);
      const url = origin + "/analytics/definitions";
      await p.goto(url);
      await p.locator(".dict-row").first().waitFor();
      assert.deepEqual((await p.locator(".dict-row code").allTextContents()).sort(), views.map((v) => v.name).sort());
      await shot("dictionary");
      await p.getByLabel("Find a view or column").fill("jira_replay");
      assert.equal(await p.locator(".dict-row").count(), 1);
      await p.locator(".dict-row").first().click();
      await p.waitForURL(url + "?view=transitions");
      await p.reload();
      await p.locator(".dict-condition").first().waitFor();
      assert(await p.locator(".dict-map").filter({ hasText: "transitions.issue = 'Task/' || issues.id" }).count());
      assert(!requests.some((u) => u.includes(".parquet") || u.includes("engine-v1")));
      await shot("definition");
      await p.getByRole("button", { name: "Run in browser" }).click();
      await p.locator(".dict-sql tbody tr").first().waitFor();
      assert(!requests.some((u) => u.includes("$sql-run") || u.includes("/analytics/query")));
      assert.equal(requests.filter((u) => u.includes(".parquet")).length, 1);
      await p.locator('.dict-map a[href$="view=issues"]').click();
      await p.locator(".dict h1").filter({ hasText: "Issues" }).waitFor();
      await p.goto(url + "?view=attendance");
      await p.locator(".dict-condition").filter({ hasText: "Repeat for each" }).waitFor();
      assert.deepEqual(errors, []);
      console.log(width, views.length, "views, mappings, local SQL and joins passed");
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
