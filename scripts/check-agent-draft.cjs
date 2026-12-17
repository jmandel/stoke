// Exercise the actual deployed handoff. Only GET requests can leave Chromium.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { sites } = require("../deploy/ingestion.json");
const [site, path] = process.argv.slice(2);
assert(Object.hasOwn(sites, site) && /^\/p\/[a-z0-9-]+\/\d+$/.test(path));
const { origin } = sites[site];
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    const page = await browser.newPage({ viewport: { width:1366, height:850 }, serviceWorkers:"block" });
    page.setDefaultTimeout(12000);
    await page.routeWebSocket(/.*/, socket => socket.close());
    await page.route("**/*", route => {
      const req = route.request();
      return req.method() === "GET" && new URL(req.url()).origin === origin ? route.continue() : route.abort();
    });
    await page.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    await page.goto(origin + path);
    await page.getByRole("button", { name:"Agent", exact:true }).click();
    const dialog = page.getByRole("dialog", { name:"Agent instructions" });
    const access = dialog.getByLabel("Access");
    const id = "cf-" + path.split("/").at(-1);
    assert.deepEqual(await access.locator("option").evaluateAll(options => options.map(o => o.value)), ["", "draft:" + id, "all-issues", "account"]);
    await access.selectOption("draft:" + id);
    await dialog.getByText("Read the instructions").click();
    const prompt = await dialog.locator("pre").innerText();
    for (const text of ["your cursor", "exact, unique passage", "lost reply", "POST " + origin + "/fhir/Composition/" + id + "/$edit-draft"])
      assert(prompt.includes(text), "Missing " + text);
    assert(!prompt.includes("$publish") && !prompt.includes("PUT https:"));
    console.log(site, "shared draft prompt verified without issuing credentials");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error.message.slice(0, 200)); process.exitCode = 1; });
