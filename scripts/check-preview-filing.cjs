// Read-only journey on the isolated HL7 import after explicit fixture grants.
// Expect the six standalone workflows. Never submit any questionnaire here.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const [, , origin, build, scope] = process.argv;
assert(scope === undefined || scope === "--imported-issues" || scope === "--reviewed-issues");
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && /^[0-9a-f]{16}$/.test(build));
const standalone = ["CDA", "FHIR", "HTA", "PSS", "REQUEST", "UP"];
const special = ["BALDEF", "BALLOT", "FMG"];

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    const errors = [];
    page.on("pageerror", e => errors.push(e.name));
    await page.routeWebSocket(/.*/, socket => socket.close());
    await page.route("**/*", route => {
      const req = route.request();
      return req.method() === "GET" && new URL(req.url()).origin === origin ? route.continue() : route.abort();
    });
    page.setDefaultTimeout(15000);
    await page.addInitScript(() => {
      if (!localStorage.getItem("stoke.person")) localStorage.setItem("stoke.person", "u-you");
    });
    const accounts = page.waitForResponse(origin + "/fhir/Practitioner/$directory");
    await page.goto(origin + "/issues/new");
    const headers = (await accounts).headers();
    assert.equal(headers["x-stoke-build"], build);
    assert.equal(headers["x-stoke-tracker-intake"], "1");
    const picker = page.locator(".iq-create select").first();
    await picker.waitFor();
    const available = await picker.evaluate(s => Array.from(s.options, o => o.value).filter(Boolean).sort());
    assert.deepEqual(available, standalone);
    for (const key of standalone) {
      const response = page.waitForResponse(r => {
        const u = new URL(r.url());
        return u.pathname === "/fhir/Task/$populate" && u.searchParams.get("tracker") === key;
      });
      await picker.selectOption(key);
      const loaded = await response;
      assert.equal(loaded.status(), 200, key + " must load its own form");
      const form = (await loaded.json()).parameter.find(p => p.name === "questionnaire").resource;
      assert.ok(form.version && form.url.endsWith("/tracker/tracker-" + key.toLowerCase() + "/community-create"), key);
      assert.doesNotMatch(JSON.stringify(form), /"workgroup"|"space"|"responsibleUnit"/i);
      await page.locator("form.iq-form").waitFor();
      assert.equal(new URL(page.url()).searchParams.get("tracker"), key);
      console.log(key, "standalone filing form opened");
    }
    for (const key of special) {
      await page.goto(origin + "/t/" + key);
      await page.locator(".iq-queues").waitFor();
      assert.equal(await page.getByRole("link", { name: "New issue", exact: true }).count(), 0, key);
    }
    console.log("Special trackers have no standalone filing link");
    await page.goto(origin + "/spaces");
    await page.getByRole("link", { name: "Manage spaces" }).waitFor();
    await page.locator(".person-trigger").click();
    await page.getByRole("button", { name: "Manage spaces", exact: true }).click();
    await page.getByRole("button", { name: "Create space" }).click();
    const dialog = page.getByRole("dialog");
    for (const name of ["Public", "Restricted"]) {
      assert(await dialog.getByRole("button", { name, exact: true }).isEnabled(), name);
    }
    await dialog.getByLabel("Find a person").waitFor();
    console.log("Space admin opens from the account menu with both visibility choices and a participant picker");
    if (scope) {
      await page.goto(origin + "/browse/FHIR-60148");
      await page.getByText("An attachment from the original issue is unavailable in this import.", { exact: true }).waitFor();
      if (scope === "--reviewed-issues") {
        // FHIR-60148 is assigned to Financial Management. Inspect a second
        // imported issue as a reviewed chair of its actual responsible group.
        await page.evaluate(() => localStorage.setItem("stoke.person", "cf-jmandel"));
        await page.goto(origin + "/browse/FHIR-53950");
        assert.equal(await page.evaluate(() => localStorage.getItem("stoke.person")), "cf-jmandel");
        await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
      }
      const summary = await page.locator("h1").first().innerText();
      assert.ok(summary.trim());
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      assert.equal(await page.getByLabel("Summary", { exact: true }).inputValue(), summary);
      console.log("Verified missing attachment notice and saved summary on imported issues");
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}
run().catch(e => {
  console.error(e.name, e.message.split("\n")[0], e.stack.split("\n").find(s => s.includes("check-preview-filing.cjs")));
  process.exitCode = 1;
});
