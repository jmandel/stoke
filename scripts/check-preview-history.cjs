// Read-only restore and deployment check against the imported SMART Imaging minutes.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const [, , origin, build] = process.argv;
assert(/^https?:\/\/(?:127\.0\.0\.1:\d+|woodear\.angler-snares\.ts\.net:8798|stoke\.exe\.xyz)$/.test(origin));
assert(/^[a-f0-9]{16}$/.test(build));

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    for (const [actor, width] of [["cf-jmandel", 1366], ["u-you", 390], ["preview-admin", 1366]]) {
      const page = await browser.newPage({ viewport: { width, height: 850 }, serviceWorkers: "block" });
      page.setDefaultTimeout(15000);
      await page.addInitScript(id => localStorage.setItem("stoke.person", id), actor);
      await page.routeWebSocket(/.*/, socket => socket.close());
      await page.route("**/*", route => {
        const req = route.request();
        return req.method() === "GET" && new URL(req.url()).origin === origin ? route.continue() : route.abort();
      });
      const account = page.waitForResponse(origin + "/fhir/Practitioner/$directory");
      const list = page.waitForResponse(r => {
        const u = new URL(r.url());
        return u.pathname === "/fhir/DocumentReference" &&
          u.searchParams.get("_elements")?.split(",").includes("author") && u.searchParams.get("related") === "Composition/cf-513540505";
      });
      await page.goto(origin + "/pages/cf-513540505?activity=history");
      const response = await list;
      assert.equal(response.status(), 200);
      assert.equal((await account).headers()["x-stoke-build"], build);
      assert.equal((await account).headers()["x-stoke-engine"], "native-postgres");
      const docs = (await response.json()).entry.map(e => e.resource);
      const credit = docs.find(d => d.id === "cf-rev-513540505-10")?.author?.[0];
      assert.equal(credit?.reference, "Practitioner/cf-jmandel");
      const link = page.locator('.source-options > div').filter({ has: page.getByText("v10", {exact: true}) })
        .locator('a[href="/people/cf-jmandel"]');
      await link.waitFor();
      assert.equal((await link.innerText()).trim(), credit.display);
      await link.click();
      await page.locator(".person-page").waitFor();
      assert.equal(new URL(page.url()).pathname, "/people/cf-jmandel");
      console.log("Historical byline and profile verified", actor, width);
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error.message.slice(0,450)); process.exitCode = 1; });
