// Read-only check against the imported preview trackers. Counts may change.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");

(async () => {
  const host = new URL(process.argv[2] || "https://stoke.exe.xyz").origin;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    page.setDefaultTimeout(15000);
    await page.routeWebSocket(/.*/, socket => socket.close());
    await page.route("**/*", route => {
      const req = route.request();
      return req.method() === "GET" && new URL(req.url()).origin === host ? route.continue() : route.abort();
    });
    const button = name => page.getByRole("button", { name, exact: true }).first();
    const input = page.getByRole("textbox", { name: "Issue query" });
    async function run() {
      const query = (await input.inputValue()).trim();
      await button("Run query").click();
      await page.waitForURL(url => url.searchParams.get("q") === query);
      await page.locator("tr[data-key]").first().waitFor();
      const count = await page.locator(".iq-tools [role=status]").innerText();
      console.log(query, count);
      return count;
    }
    for (const width of [1366, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 815 : 940 });
      await page.goto(host + "/issues?q=tracker%20%3D%20FHIR");
      await page.locator("tr[data-key]").first().waitFor();
      await button("Query guide").click();
      const dialog = page.getByRole("dialog", { name: "Query guide" });
      await button("Status lookup").click();
      const selector = dialog.getByRole("combobox");
      assert.equal(await selector.inputValue(), "FHIR");
      const row = dialog.getByRole("row").filter({ hasText: "Submitted" }).first();
      assert.match(await row.innerText(), /In progress/);
      await selector.selectOption("FMG");
      assert.match(await row.innerText(), /To do/);
      await selector.selectOption("FHIR");
      await dialog.getByRole("button", { name: "waiting-for-input", exact: true }).click();
      assert.equal(await input.inputValue(), "tracker = FHIR AND statusCode = waiting-for-input");
      await run();
      await input.fill("workgroup = OO");
      const expected = await run();
      for (const field of ["responsible", "accelerator"]) {
        await input.fill(field + " = ");
        await page.getByRole("listbox", { name: "Query suggestions" }).waitFor();
        await input.fill(field + " = OO");
        assert.equal(await run(), expected);
      }
      await input.fill("tracker = FHIR AND statusCategory = ");
      await page.getByRole("option", { name: /In progress/ }).first().click();
      await run();
      await button("Filters").click();
      await page.getByRole("button", { name: /Status category is In progress/ }).first().waitFor();
      await button("Add filter").click();
      await page.getByLabel("Filter fields").fill("workgroup");
      await page.getByRole("dialog").getByRole("button", {name: /Responsible group/}).click();
      await page.getByPlaceholder("Find or type a value…").fill("Orders & Observations");
      await page.getByRole("dialog").getByRole("button", {name: /OO Orders & Observations/}).waitFor();
      await page.keyboard.press("Escape");
      console.log(width, "query guide, filters and status lookup passed");
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
