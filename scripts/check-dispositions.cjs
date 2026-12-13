// Read-only check against the seeded demo. Pick examples by state so local edits are safe.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const base = "http://127.0.0.1:8798";
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true, colorScheme: "dark" });
    await page.route("**/*", (r) =>
      r.request().method() === "GET" &&
      r
        .request()
        .url()
        .startsWith(base + "/")
        ? r.continue()
        : r.abort(),
    );
    page.setDefaultTimeout(8000);
    for (const state of ["triaged", "resolved-change-required", "applied", "published"]) {
      const response = await fetch(
        base +
          "/fhir/Task?business-status=" +
          state +
          "&resolution:missing=false&_count=50&_elements=identifier,businessStatus,statusReason",
        { redirect: "error" },
      );
      assert(response.ok);
      const bundle = await response.json();
      const key = bundle.entry
        .flatMap((e) => e.resource.identifier || [])
        .find((i) => /^FHIR-\d+$/.test(i.value))?.value;
      assert(key, state);
      await page.goto(base + "/browse/" + key);
      const panel = page.locator(".iq-proposal[data-disposition]");
      await panel.waitFor();
      const proposed = state === "triaged";
      assert.equal(await panel.getAttribute("data-disposition"), proposed ? "proposed" : "recorded", state);
      assert((await panel.innerText()).startsWith(proposed ? "Proposed disposition" : "Disposition"), state);
      console.log(key, state, proposed ? "proposed" : "recorded");
    }
  } finally {
    await browser.close();
  }
})();
