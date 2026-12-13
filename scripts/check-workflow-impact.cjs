// Run against the seeded rehearsal. Chromium may only GET from this instance.
const { chromium } = require("playwright-core"),
  assert = require("node:assert/strict");
const url = process.argv.includes("--demo") ? "http://127.0.0.1:8798" : "http://127.0.0.1:18879";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    for (const width of [390, 1366, 320]) {
      const p = await b.newPage({
        viewport: { width, height: width === 320 ? 640 : 850 },
        colorScheme: width === 1366 ? "light" : "dark",
        hasTouch: width < 800,
        locale: "en-US",
      });
      p.setDefaultTimeout(12000);
      const errors = [];
      p.on("pageerror", (e) => errors.push(e.message));
      let fail = false;
      await p.context().route("**/*", (r) => {
        const req = r.request();
        if (!req.url().startsWith(url + "/") || req.method() !== "GET") return r.abort();
        if (fail && req.url().includes("/fhir/Task?") && req.url().includes("_summary=count")) {
          fail = false;
          return r.fulfill({ status: 200, json: { resourceType: "Bundle", type: "searchset" } });
        }
        return r.continue();
      });
      await p.goto(url + "/browse/FHIR-60118");
      const dialog = p.locator(".iq-workflow");
      await p.locator(".iq-map-button").click();
      const btn = (name) => dialog.getByRole("button", { name, exact: true });
      await btn("Impact").click();
      const table = dialog.locator(".impact-table");
      await table.waitFor();
      const rows = table.locator("tbody tr");
      assert.equal(await rows.count(), 9);
      const summary = dialog.locator(".impact-summary");
      const first = await table.boundingBox();
      const triage = dialog.getByRole("checkbox", { name: "Preview removing Triaged", exact: true });
      await triage.focus();
      await triage.press("Space");
      const issues = table.getByRole("link", { name: /issues in Triaged in a new tab/ });
      const count = (await issues.innerText()).trim();
      assert((await summary.innerText()).includes(count + " issues to move"));
      assert.match(await summary.innerText(), /2,000/);
      assert.deepEqual(await table.boundingBox(), first);
      assert.ok(await table.evaluate((t) => t.scrollWidth <= t.clientWidth + 1));
      if (width === 1366) {
        const [other] = await Promise.all([p.waitForEvent("popup"), issues.click()]);
        const total = other.locator(".iq-tools [role=status] strong").first();
        await total.waitFor();
        assert.equal((await total.innerText()).trim(), count);
        await other.close();
        fail = true;
        await btn("Refresh").click();
        await dialog.getByRole("alert").waitFor();
        assert.equal(await rows.count(), 0);
        await btn("Retry").click();
        await table.waitFor();
        await triage.click();
      }
      await btn("Clear").click();
      assert.equal(await triage.isChecked(), false);
      await btn("Matrix").click();
      await dialog.locator(".iq-matrix").waitFor();
      await btn("Actions").click();
      await dialog.locator(".iq-map-rows").waitFor();
      assert.deepEqual(errors, []);
      await p.close();
      console.log(width, "px workflow impact passed");
    }
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
