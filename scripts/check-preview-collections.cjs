// Read-only release checks. User edits are exercised in engine-collection-browser.cjs.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = new URL(process.argv[2]).origin;
const build = process.argv[3];
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  try {
    for (const width of [1366, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: "block" });
      await page.route("**/*", (r) =>
        new URL(r.request().url()).origin === origin && r.request().method() === "GET" ? r.continue() : r.abort(),
      );
      const errors = [];
      page.on("response", (r) => {
        if (r.status() >= 400 && r.url().startsWith(origin + "/fhir/"))
          errors.push([r.status(), r.url().slice(0, 155)]);
      });
      page.on("pageerror", (e) => errors.push(e.message));
      page.setDefaultTimeout(25000);
      const link = (name) => page.getByRole("link", { name, exact: true }).first();
      const fits = async () =>
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          "Horizontal overflow",
        );
      try {
        const started = Date.now();
        const directory = page.waitForResponse(origin + "/fhir/Practitioner/$directory");
        await page.goto(origin + "/forms?tab=collections");
        await page.locator(".fc-entry").first().waitFor();
        assert.equal((await directory).headers()["x-stoke-build"], build);
        const order = page.getByRole("combobox", { name: "Sort by" });
        assert.equal(await order.inputValue(), "");
        assert(await page.locator(".fc-entry").first().locator(".fc-open").isVisible());
        await page.locator(".fc-entry .fc-pool").filter({ hasText: "Connectathon 44" }).first().waitFor();
        await order.selectOption("count");
        await page.waitForURL(/sort=count/);
        const total = await page
          .locator(".fm-line .muted")
          .filter({ hasText: /\d+ collections/ })
          .first()
          .innerText();
        console.log(width, total, Date.now() - started, "ms to directory");
        assert(parseInt(total, 10) >= 21 && parseInt(total, 10) < 179);
        await fits();
        if (process.env.FORM_SHOTS)
          await page.screenshot({ path: process.env.FORM_SHOTS + "/" + width + "-forms.png" });
        const search = page.getByRole("searchbox", { name: "Find forms" });
        await search.fill("Tooling Catalog");
        const row = page
          .locator(".fc-entry")
          .filter({ hasText: /Tooling Catalog/i })
          .first();
        await row.waitFor();
        await row.locator(".fc-pool").click();
        await link("Where used").waitFor();
        console.log(width, page.url());
        await link("Summary").click();
        await fits();
        await link("Where used").click();
        await page.locator('a[href*="#form-"]').first().waitFor();
        await fits();
        await page.goto(origin + "/forms?tab=templates");
        await link("New template").waitFor();
        await page.locator(".fc-entry").first().waitFor();
        await fits();
        await page.goto(origin + "/p/qi-core-stu6-publication-request/218825996");
        await link("Pages using this template").click();
        const find = page.getByRole("searchbox", { name: "Find structured pages" });
        await find.fill("QI-Core STU6 Publication Request");
        const pageLink = page.locator(".fc-page").filter({hasText:"QI-Core STU6 Publication Request"}).first();
        await pageLink.waitFor();
        const results = page.url();
        assert.equal(await page.getByText("Clear home page",{exact:true}).count(),0);
        await fits();
        await pageLink.click();
        await link("Pages using this template").waitFor();
        await page.goBack();
        await pageLink.waitFor();
        assert.equal(page.url(),results);
        assert.equal(await find.inputValue(),"QI-Core STU6 Publication Request");
        await page.goto(origin+"/forms?home=cf-218825996");
        await page.locator(".fc-page").first().waitFor();
        assert.match(await page.getByLabel("Page template", {exact:true}).locator("option:checked").innerText(),/publication request/i);
        await page.goto(origin + "/forms/cfm-33f667da338672165e3ac72882446491");
        await link("Browse current pages").waitFor();
        await page.locator(".fc-archive summary").click();
        await page.getByText("573 of 573", { exact: true }).waitFor();
        await fits();
        await page.getByRole("searchbox", { name: "Search responses" }).fill("HSP-Marketplace");
        const request = page.locator('.fc-documents a[href="/responses/cfm-899b9b77c6e1c0fc4b8551472bc16153"]');
        await request.click();
        assert.equal(await link("View original page").getAttribute("href"), "/pages/cf-66917609");
        await fits();
        await page.goBack();
        await page.locator(".fc-archive summary").click();
        await request.waitFor();
        await link("View collection").click();
        await request.waitFor();
        await fits();
        assert.deepEqual(errors, []);
        console.log(width, "directory, search, summary, placements and templates passed");
      } catch (e) {
        console.error(page.url(), errors, (await page.locator("body").innerText()).slice(0, 620));
        throw e;
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
})();
