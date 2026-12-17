const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.env.STOKE_ORIGIN;
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox", "--disable-gpu", "--renderer-process-limit=3"],
  });
  try {
    for (const width of [390, 1366, 320]) {
      const p = await browser.newPage({
        viewport: { width, height: 850 },
        isMobile: width < 500,
        hasTouch: width < 500,
        colorScheme: width === 390 ? "dark" : "light",
      });
      const errors = [];
      p.setDefaultTimeout(13000);
      p.on("pageerror", (e) => errors.push(e.message));
      await p.route("**/*", (r) =>
        r.request().method() === "GET" && new URL(r.request().url()).origin === root ? r.continue() : r.abort()
      );
      const check = async (name) => {
        assert.equal(
          await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
          name + " overflows"
        );
        if (process.env.STOKE_SHOTS)
          await p.screenshot({ path: process.env.STOKE_SHOTS + "/" + width + "-" + name + ".png" });
      };
      const show = async (name) => {
        await p.getByRole("button", { name: "Charts", exact: true }).click();
        const dialog = p.getByRole("dialog");
        await dialog.getByRole("searchbox").fill(name);
        await dialog.getByRole("link", { name }).click();
      };
      const waitChart = async () => {
        await p
          .frameLocator('iframe[title="Interactive Vega-Lite chart"]')
          .locator("svg .role-mark [aria-label]")
          .first()
          .waitFor();
        assert.equal(await p.locator(".an-builder [role=alert]").count(), 0);
      };
      try {
        await p.goto(root + "/analytics/definitions?view=ballot_links");
        await p.locator(".dict-map").first().waitFor();
        await check("definition");
        await p.getByRole("link", { name: "Explore rows", exact: true }).click();
        await p.locator(".an-results").waitFor();
        await check("rows");
        await show("Ballot feedback by month");
        await waitChart();
        // A chart shares a URL query string with its source. Only the
        // chart should be highlighted as the current page.
        for (const menu of ["Tables", "Charts"]) {
          await p.locator(".an-top").getByRole("button", { name: menu, exact: true }).click();
          const dialog = p.getByRole("dialog");
          await dialog.getByRole("searchbox").waitFor();
          const current = dialog.locator('a[aria-current="page"]');
          assert.equal(await current.count(), menu === "Charts" ? 1 : 0);
          if (menu === "Charts") assert.equal(await current.innerText(), "Ballot feedback by month");
          await p.keyboard.press("Escape");
          await dialog.waitFor({ state: "hidden" });
        }
        const month = p.getByLabel("Recorded month", { exact: true });
        await month.selectOption("2024-09");
        await p.getByText(/1,179 issues/).waitFor();
        assert.match(await p.locator(".an-selection").innerText(), /4,134 added.*26 removed/s);
        await check("month");
        await p.reload();
        await waitChart();
        assert.equal(await month.inputValue(), "2024-09");
        await show("Age of open FHIR feedback");
        await waitChart();
        const work = p.getByLabel("Work group", { exact: true });
        await work.selectOption("Public Health");
        await p.locator(".an-oldest a").first().waitFor();
        assert.match(await p.locator(".an-selection").innerText(), /256 of 343/);
        assert.equal(await p.locator(".an-oldest a").count(), 5);
        await check("group");
        await p.goBack();
        await waitChart();
        assert.equal(await month.inputValue(), "2024-09");
        await p.goBack();
        await p.locator(".an-results").waitFor();
        await p.getByRole("button", { name: "SQL", exact: true }).click();
        assert.match(
          await p.getByLabel("SQL source", { exact: true }).inputValue(),
          /SELECT \* FROM "ballot_links"/i
        );
        await p.getByRole("link", { name: "Definition and joins", exact: true }).click();
        await p.locator(".dict-map").first().waitFor();
        await p.getByRole("button", { name: "Queries", exact: true }).click();
        await p
          .getByRole("dialog")
          .getByRole("link", { name: /Time to first resolution/ })
          .click();
        await p.locator(".an-results").waitFor();
        assert.match(p.url(), /report=time_to_resolution&query=1/);
        assert.equal(await p.locator(".an-nav-choice[aria-current]").innerText(), "Queries");
        await p
          .locator(".an-context")
          .getByRole("link", { name: /Time to first resolution/ })
          .click();
        await waitChart();
        assert.equal(await p.locator(".an-nav-choice[aria-current]").innerText(), "Charts");
        await p.locator(".an-top").getByRole("link", { name: "New query" }).click();
        const query = "SELECT count(*) AS changes FROM ballot_links";
        const editor = p.getByLabel("SQL source", { exact: true });
        await editor.fill(query);
        await p.getByRole("button", { name: "Run query", exact: true }).click();
        await p.locator(".ac-inputs a").first().click();
        await p.locator(".an-results").waitFor();
        assert.match(p.url(), /view=ballot_links/);
        await p.goBack();
        await editor.waitFor();
        assert.equal(await editor.inputValue(), query);
        assert.equal(await p.locator(".an-results").count(), 0);
        assert(!JSON.stringify(await p.evaluate(() => history.state)).includes("SELECT"));
        await check("editor");
        assert.deepEqual(errors, []);
        console.log(width, "definition, rows, chart selection, share state, Back and SQL passed");
      } catch (e) {
        console.error("width", width, p.url(), (await p.locator("body").innerText()).slice(-810), errors);
        throw e;
      } finally {
        await p.close();
      }
    }
  } finally {
    await browser.close();
  }
})();
