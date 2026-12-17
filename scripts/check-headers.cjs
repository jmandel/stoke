// Read-only navigation and layout checks for the analytics workbench.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = process.env.STOKE_ORIGIN || "http://127.0.0.1:18931";
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    for (const width of [320, 390, 1366]) {
      const p = await browser.newPage({
        viewport: { width, height: 840 },
        isMobile: width < 500,
        hasTouch: width < 500,
        colorScheme: width === 390 ? "dark" : "light",
      });
      p.setDefaultTimeout(60000);
      const click = (el) => (width < 500 ? el.tap() : el.click());
      const byName = (name) => p.getByRole("button", { name, exact: true });
      await p.goto(origin + "/analytics?report=page_editing#chart=1", { waitUntil: "domcontentloaded" });
      await p.locator(".an-results").waitFor();
      const nav = p.locator(".an-top"),
        heading = p.locator(".an-titlebar");
      const first = (await heading.boundingBox()).y;
      assert((await nav.boundingBox()).height <= 50);
      assert((await heading.boundingBox()).height <= 50);
      assert((await p.locator(".an-builder iframe").boundingBox()).y < 400);
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await click(byName("Chart actions"));
      await byName("Save SQL").waitFor();
      await p.keyboard.press("Escape");
      assert.equal(await p.getByLabel("Visualization", { exact: true }).count(), 0);
      assert.equal(await p.locator(".an-top button").count(), 3);
      await click(byName("Rows"));
      assert.equal(await p.locator(".an-builder iframe:visible").count(), 0);
      await p.locator(".an-results").waitFor();
      await click(byName("Chart"));
      await p.locator(".an-builder iframe:visible").waitFor();
      assert.equal((await heading.boundingBox()).y, first);
      assert.match(await p.locator(".ac-inputs").innerText(),/Precomputed table/);
      await click(p.locator('.ac-inputs a[href="/analytics?report=page_editing&snapshot=1"]'));
      await p.getByRole("columnheader", { name: "repeat_edits" }).waitFor();
      assert.equal(await p.locator(".an-nav-choice[aria-current]").innerText(),"Tables");
      await click(byName("Tables"));
      const picker = p.getByRole("dialog");
      await picker.getByRole("searchbox").fill("page_editing");
      const current = picker.locator('a[aria-current="page"]');
      await current.waitFor();
      assert.equal(await current.getAttribute("href"), "/analytics?report=page_editing&snapshot=1");
      assert.match(await current.innerText(), /Query snapshot/);
      await click(picker.getByRole("button", { name: "Close dialog" }));
      await picker.waitFor({ state: "hidden" });
      await click(byName("Table actions"));
      const download = p.getByRole("link", { name: /^Snapshot Parquet ·/ });
      await download.waitFor();
      const menu = await download.boundingBox();
      assert(menu.x >= 0 && menu.x + menu.width <= width);
      await p.keyboard.press("Escape");
      await download.waitFor({ state: "hidden" });
      await click(p.getByRole("link", { name: "Open built-in query" }));
      await p.getByRole("columnheader", { name: "repeat_edits" }).waitFor();
      await click(p.getByRole("link", { name: /Editing calendar/ }));
      await byName("Save recipe").and(p.locator(":enabled")).waitFor();
      await click(byName("Tables"));
      await click(p.getByRole("dialog").getByRole("link", { name: /Data dictionary/ }));
      await p.locator(".dict-row").first().waitFor();
      await click(byName("Dictionary options"));
      await p.getByRole("link", { name: "Catalog JSON" }).waitFor();
      console.log(width, "charts, rows, precomputed tables, related queries, actions and dictionary passed");
      await p.close();
    }
  } finally {
    await browser.close();
  }
})();
