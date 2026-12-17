const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.argv[2];
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  try {
    if (process.argv.includes("--ballots")) {
      await require("./engine-ballot-journey.cjs").journey(browser, root);
    }
    if (process.argv.includes("--community-intake")) {
      await require("./engine-community-intake.cjs")(browser, root);
      return;
    }
    if (process.argv.includes("--community-journey")) {
      await require("./engine-community-journey.cjs")(browser, root);
      return;
    }
    if (process.argv.includes("--routing-agent")) {
      await require("./engine-routing-agent.cjs")(browser, root);
      return;
    }
    if (process.argv.includes("--community-decision")) {
      await require("./engine-community-decision.cjs")(browser, root);
      return;
    }
    if (process.argv.includes("--routing")) {
      await require("./engine-routing.cjs")(browser,root);
      return;
    }
    if (process.argv.includes("--journeys")) {
      await require("./engine-journeys.cjs")(browser, root);
      if (!process.argv.includes("--browser")) return;
    }
    if (process.argv.includes("--workbench"))
      await require("./engine-workbench.cjs")(browser, root);
    if (process.argv.includes("--wiki")) {
      await require("./engine-stars.cjs")(browser, root);
      await require("./engine-wiki.cjs")(browser, root);
    }
    if (process.argv.includes("--mixed")) await require("./engine-conflict.cjs")(browser, root);
    for (const width of [1366, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 850 } });
      await page.route("**/*", (r) =>
        new URL(r.request().url()).origin === root ? r.continue() : r.abort()
      );
      page.on("pageerror", (e) => console.error(e.message));
      page.on("response", (res) => {
        if (res.status() >= 400)
          console.error(res.status(), new URL(res.url()).pathname);
      });
      await page.addInitScript(() =>
        localStorage.setItem("stoke.person", "drew")
      );
      await page.goto(root + "/browse/FHIR-1");
      try {
        await page
          .getByText("Clarify the example's date precision", { exact: true })
          .first()
          .waitFor({ timeout: 9000 });
        assert(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth
          )
        );
        console.log(width, "issue open");
      } catch (e) {
        console.error((await page.locator("body").innerText()).slice(0, 450));
        throw e;
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
