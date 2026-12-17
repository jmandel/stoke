// Read-only browser check against a built snapshot. Block all writes and server queries.
// STOKE_ORIGIN=http://127.0.0.1:8798 node scripts/check-analytics.cjs
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const origin = new URL(process.env.STOKE_ORIGIN || "http://127.0.0.1:8798").origin;
const sql = "SELECT count(*) AS issue_count FROM issues";

async function check(browser, width) {
  const mobile = width < 500;
  const page = await browser.newPage({
    viewport: { width, height: 840 },
    hasTouch: mobile,
    isMobile: mobile,
    colorScheme: mobile ? "dark" : "light",
    serviceWorkers: "block",
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(20000);
  const at = (path) => page.goto(origin + path, { waitUntil: "domcontentloaded" });
  const click = (el) => (mobile ? el.tap() : el.click());
  const button = (name) => page.getByRole("button", { name, exact: true });
  const link = (name) => page.getByRole("link", { name });
  const checkWidth = async () =>
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      "Analytics overflows viewport"
    );
  await page.route("**/*", (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.method() === "GET") return route.continue();
    return route.abort();
  });
  try {
    await at("/analytics?report=workload");
    await page.locator(".an-results").waitFor();
    await click(button("Query actions"));
    await button("Copy embed").waitFor();
    await page.keyboard.press("Escape");
    await checkWidth();

    await click(button("Tables"));
    const finder = page.getByRole("searchbox", { name: "Find a table or column" });
    await finder.fill("issues");
    await click(page.locator('.an-picker a[href="/analytics?view=issues"]:visible'));
    await page.locator(".an-results").waitFor();
    await click(button("Table actions"));
    await click(page.getByRole("button", { name: /^Columns/ }));
    await page.locator(".an-schema td").filter({ hasText: "businessStatus" }).first().waitFor();
    await checkWidth();
    if (!mobile) {
      await click(button("Table actions"));
      const [download] = await Promise.all([page.waitForEvent("download"), click(link(/^Parquet ·/))]);
      const path = await download.path();
      assert.ok(path, "Parquet download failed");
      const file = await fs.readFile(path);
      assert.equal(file.subarray(0, 4).toString(), "PAR1");
      assert.equal(file.subarray(-4).toString(), "PAR1");
      await download.delete();
    }
    assert.equal(await page.locator("iframe[title*=Vega-Lite]:visible").count(),0);
    await click(button("SQL"));
    const editor = page.getByRole("textbox", { name: "SQL source", exact: true });
    await editor.fill(sql);
    await click(button("Run query"));
    await page.getByRole("columnheader", { name: "issue_count" }).waitFor();
    const count = Number(await page.locator(".an-scroll:not(.an-schema) td").first().innerText());
    assert.ok(count > 0);
    await checkWidth();
    await at("/analytics?sql=" + encodeURIComponent(sql));
    await editor.waitFor();
    assert.equal(await editor.inputValue(), sql);
    assert.equal(await page.locator(".an-results").count(), 0, "Shared SQL must wait for an explicit run");
    await at("/analytics?report=activity_history");
    await page.locator(".an-results").waitFor();
    await page.getByRole("columnheader", { name: "evidence" }).waitFor();
    await checkWidth();
    assert.equal(await page.getByRole("columnheader", { name: "scenario" }).count(), 0);
    await at("/analytics?view=activity#chart=1");
    await page.getByText("How activity is counted").waitFor();
    await page.locator("iframe[title*=Vega-Lite]:visible").waitFor();
    await checkWidth();
    for (const [report, column] of [["activity","evidence"],["page_history","confirmed"],["page_editing","repeat_edits"]]) {
      await at("/analytics?report="+report);
      await page.getByRole("columnheader", {name:column, exact:true}).waitFor();
      await checkWidth();
    }
    assert.deepEqual(errors, []);
    console.log(width, "analytics passed,", count, "issues");
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    for (const width of [1366, 390]) await check(browser, width);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
