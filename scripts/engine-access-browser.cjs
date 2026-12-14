// Driven by the mixed rehearsal. Observe the real page without injecting
// changes into the app. The parent commits a decision and then revokes access.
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
    const page = await browser.newPage({
      viewport: { width: 390, height: 850 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(12000);
    page.on("pageerror", (e) => console.error(e.message));
    await page.route("**/*", (r) =>
      new URL(r.request().url()).origin === root ? r.continue() : r.abort()
    );
    await page.addInitScript(() =>
      localStorage.setItem("stoke.person", "drew")
    );
    const stream = page.waitForResponse(
      (r) => r.url().includes("/$stream?") && r.ok()
    );
    await page.goto(root + "/browse/CDA-1");
    const title = page
      .getByText("Review example CDA-1", { exact: true })
      .first();
    await title.waitFor();
    await stream;
    const result = page.getByText(/Resolved\s*-\s*change required/i).first();
    assert.equal(await result.isVisible(), false);
    console.log("ready");
    await result.waitFor();
    const reload = page.waitForEvent("load");
    console.log("updated");
    await reload;
    await page
      .getByRole("alert")
      .filter({ hasText: "Issue unavailable" })
      .first()
      .waitFor();
    await title.waitFor({ state: "hidden" });
    assert.equal(
      await page.getByText("Review example CDA-1", { exact: true }).count(),
      0
    );
    console.log("revoked");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
