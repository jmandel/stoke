// Open the picker on imported minutes. Only editor presence may be posted.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const [, , origin, build] = process.argv;
assert(/^https?:\/\/(?:127\.0\.0\.1:\d+|woodear\.angler-snares\.ts\.net:8798|stoke\.exe\.xyz)$/.test(origin));
assert(/^[a-f0-9]{16}$/.test(build));

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    for (const width of [1366, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 850 }, serviceWorkers: "block" });
      page.setDefaultTimeout(15000);
      await page.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
      await page.route("**/*", (route) => {
        const req = route.request(),
          url = new URL(req.url());
        return url.origin === origin && (req.method() === "GET" || url.pathname === "/fhir/$process-message")
          ? route.continue()
          : route.abort();
      });
      const directory = page.waitForResponse(origin + "/fhir/Practitioner/$directory");
      await page.goto(origin + "/pages/cf-513540505/edit");
      await page.locator(".folio-insert").click();
      const loading = page.waitForResponse((r) => {
        const u = new URL(r.url());
        return u.pathname === "/fhir/Questionnaire" && u.searchParams.get("status") === "active";
      });
      await page.getByRole("button", { name: "Add a form", exact: true }).click();
      const response = await loading;
      assert.equal(response.status(), 200);
      assert.equal((await directory).headers()["x-stoke-build"], build);
      assert.equal((await directory).headers()["x-stoke-engine"], "native-postgres");
      const picker = page.getByRole("dialog", { name: "Add a form" });
      for (const name of ["Use a form", "Fill out a collection", "Show an existing collection", "Show a response"])
        await picker.getByRole("button", { name, exact:true }).waitFor();
      await picker.getByText("Most responses first").waitFor();
      for (const title of ["Project scope statement", "Meeting feedback", "Publication request"]) {
        await picker.getByText("Sample · " + title, { exact: true }).first().waitFor();
      }
      await picker.getByLabel("Find a form").fill("publication request");
      await picker.getByText("Sample · Publication request", { exact: true }).first().click();
      await picker.getByRole("button", { name: "Collect responses", exact: true }).waitFor();
      await picker.getByText("Specification title", { exact: false }).first().waitFor();
      await picker.getByRole("button", { name: "Save and insert" }).waitFor();
      await picker.getByText(/Saving shares this form immediately/).waitFor();
      assert(await picker.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await page.close();
      console.log(origin, build, width, "starter forms, popularity, search, publication fields and page access notice passed");
    }
  } finally {
    await browser.close();
  }
})();
