// Public fixtures in docs/ballot-evidence.md. Read only, on the local proxy.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const rehearsal = process.argv.includes("--rehearsal");
const origin = rehearsal ? "http://127.0.0.1:18879" : "http://127.0.0.1:8798";
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) =>
      route.request().method() === "GET" && route.request().url().startsWith(origin + "/")
        ? route.continue()
        : route.abort(),
    );
    for (const width of [1366, 390]) {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(origin + "/browse/FHIR-35153");
      await page.getByRole("button", { name: "History", exact: true }).click();
      const steps = page.locator(".iq-replay summary");
      await steps.first().waitFor();
      assert.equal(await steps.count(), 5);
      await steps.first().click();
      await page.locator(".iq-replay details[open] small").last().waitFor();
      const log = page.locator(".iq-ballot-log");
      await log.locator("summary").click();
      const keys = await log.locator("a").allTextContents();
      assert.equal(keys.length, 40);
      assert.equal(new Set(keys).size, 28);
      assert(await log.getByText("Removed", { exact: true }).count());
      await page.locator(".iq-notes input[type=search]").fill(keys[0]);
      assert.deepEqual(
        await log.locator("a").allTextContents(),
        keys.filter((key) => key === keys[0]),
      );
      assert(await log.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      if (rehearsal || process.argv.includes("--demo")) {
        await page.locator(".iq-notes input[type=search]").fill("Scheduling");
        const edits = page.locator(".iq-source-change").filter({hasText:"Scheduling"});
        assert.equal(await edits.count(), 2);
        await page.goto(origin + "/browse/FHIR-59719");
        await page.getByRole("button", { name: "History", exact: true }).click();
        const request = page.locator(".iq-source-change").filter({hasText:"Request in-person"});
        await request.waitFor();
        assert(await request.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        await page.locator(".iq-notes summary").filter({hasText:"HL7 Jira mirror"}).first().waitFor();
        console.log(width, "meeting edits, history search and field import attribution passed");
      }
      console.log(width, "5 steps, 40 link events, 28 keys, history filter passed");
    }
    await page.goto(origin + "/browse/FHIR-26198");
    await page.getByRole("button", { name: "History", exact: true }).click();
    await page.locator(".iq-replay summary").first().waitFor();
    assert.equal(await page.locator(".iq-replay summary strong").count(), 2);
    assert.match(await page.locator(".iq-source-change").innerText(), /Triaged → Applied/);
    await page.goto(origin + "/browse/FHIR-25281");
    await page.getByRole("button", { name: "History", exact: true }).click();
    assert.match(await page.locator(".iq-source-change").innerText(), /To Do → Submitted/);
    console.log("Original Jira changes preserved, including a retired state and a reconstructed path");
  } finally {
    await browser.close();
  }
})();
