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
      await click(byName("Report actions"));
      const download = p.getByRole("link", { name: /^Parquet ·/ });
      await download.waitFor();
      const menu = await download.boundingBox();
      assert(menu.x >= 0 && menu.x + menu.width <= width);
      await p.keyboard.press("Escape");
      await download.waitFor({ state: "hidden" });
      assert.equal((await heading.boundingBox()).y, first);
      const picker = p.getByLabel("Visualization", { exact: true });
      await picker.selectOption("1");
      await byName("Table").waitFor();
      await p.getByRole("columnheader", { name: "repeat_edits" }).waitFor();
      await picker.selectOption("0");
      await byName("Chart").waitFor();
      await byName("Save recipe").and(p.locator(":enabled")).waitFor();
      assert.equal((await heading.boundingBox()).y, first);
      if (width < 500) {
        await click(byName("Browse analytics"));
        await click(p.getByRole("dialog").getByRole("link", { name: /Data dictionary/ }));
      } else await click(nav.getByRole("link", { name: "Data dictionary" }));
      await p.locator(".dict-row").first().waitFor();
      await click(byName("Dictionary options"));
      await p.getByRole("link", { name: "Catalog JSON" }).waitFor();
      console.log(width, "navigation, title switch, actions and dictionary passed");
      await p.close();
    }
  } finally {
    await browser.close();
  }
})();
