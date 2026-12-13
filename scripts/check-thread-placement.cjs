// Measure placement in the actual reader. Never log selected text or comment bodies.
const { chromium } = require("playwright-core");
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const origin = "http://127.0.0.1:8798";
const report = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
assert.equal(report.base, "http://127.0.0.1:8196/fhir");
assert(!report.dryRun);
(async () => {
  const jobs = [];
  for (const p of report.perPage.filter((p) => p.comments)) {
    const list = JSON.parse(fs.readFileSync(process.argv[3] + "/comments/" + p.id + ".json", "utf8"));
    const quotes = list.filter((c) => c.extensions?.inlineProperties?.originalSelection);
    if (quotes.length) jobs.push({ id: p.id, count: quotes.length });
  }
  const totals = { pages: jobs.length, quotes: 0, matched: 0, failed: 0 };
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    await Promise.all(
      [0, 1, 2].map(async () => {
        const p = await browser.newPage();
        await p.route("**/*", (route) =>
          route
            .request()
            .url()
            .startsWith(origin + "/")
            ? route.continue()
            : route.abort(),
        );
        p.setDefaultTimeout(10000);
        while (jobs.length) {
          const { id, count } = jobs.pop();
          try {
            await p.goto(origin + "/pages/cf-" + id);
            await p.getByRole("button", { name: "Comments", exact: true }).click();
            await p.waitForFunction(
              (n) =>
                document.querySelectorAll(".thread-quote").length === n &&
                !document.querySelector(".folio-article .spinner:not([hidden])"),
              count,
            );
            await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
            totals.quotes += count;
            totals.matched += await p.locator(".thread-quote button").count();
          } catch {
            totals.failed++;
            console.log("Check page", id);
          }
        }
      }),
    );
  } finally {
    await browser.close();
  }
  console.log(totals);
  assert.equal(totals.failed, 0);
})();
