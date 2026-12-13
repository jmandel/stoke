// Read-only check against the seven-space rehearsal, including old agendas
// whose live searches can legitimately have no matches today.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const url = process.argv.includes("--demo") ? "http://127.0.0.1:8798" : "http://127.0.0.1:18879";
const pages = new Map([
  [104761933, 1],
  [101362827, 1],
  [220703131, 3],
  [101351919, 1],
  [220707135, 1],
]);
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    for (const width of [390, 1366, 320]) {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        hasTouch: width < 800,
        colorScheme: width === 1366 ? "light" : "dark",
      });
      page.setDefaultTimeout(15000);
      await page.route("**/*", (r) =>
        r.request().method() === "GET" &&
        r
          .request()
          .url()
          .startsWith(url + "/")
          ? r.continue()
          : r.abort(),
      );
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.name));
      for (const [id, n] of pages) {
        await page.goto(url + "/pages/cf-" + id);
        const lists = page
          .locator(".folio-list")
          .filter({ has: page.locator('header a[href*="scheduling" i],header a[href*="requestinperson" i]') });
        await lists.nth(n - 1).waitFor();
        assert.equal(await lists.count(), n);
        for (const list of await lists.all()) {
          await list.locator("header > span").waitFor();
          const overflow = await list.locator("header").evaluate((h) => h.scrollWidth - h.clientWidth);
          assert(overflow <= 1, width + "px " + id + " header overflow by " + overflow);
          if (width < 800) {
            const targets = await list.locator(".folio-list-actions :is(a,button)").evaluateAll((nodes) =>
              nodes.map((node) => {
                const rect = node.getBoundingClientRect();
                return [rect.width, rect.height];
              }),
            );
            assert.equal(targets.length, 3);
            assert(
              targets.every(([w, h]) => w >= 44 && h >= 44),
              JSON.stringify(targets),
            );
          }
          const link = list.getByRole("link", { name: "Open all" });
          const query = async () => new URL(await link.getAttribute("href"), url).searchParams.get("q");
          const original = await query();
          await list.getByRole("button", { name: "Filter", exact: true }).click();
          const filter = list.getByRole("textbox");
          await filter.fill("priority = High");
          await filter.press("Enter");
          await list.locator("header > span").waitFor();
          assert.match(await query(), /priority = High/i);
          await list.getByRole("button", { name: "Clear", exact: true }).click();
          await list.locator("header > span").waitFor();
          assert.equal(await query(), original);
        }
        console.log(width, id, n, "tables passed");
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
