// Read-only smoke check against the local demo's FHIR-I homepage.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  try {
    const origin = "http://127.0.0.1:8798";
    for (const width of [390, 1366]) {
      const page = await browser.newPage({
        viewport: { width, height: 800 },
        isMobile: width < 500,
        hasTouch: width < 500,
        colorScheme: width < 500 ? "dark" : "light",
      });
      page.setDefaultTimeout(12000);
      await page.route("**/*", (route) =>
        route
          .request()
          .url()
          .startsWith(origin + "/")
          ? route.continue()
          : route.abort()
      );
      await page.goto(origin + "/pages/cf-40743450?activity=history");
      await page.getByRole("button", { name: "Read and compare" }).click();
      const body = page.locator(".revision-reading");
      await body.locator("h2").first().waitFor();
      await page
        .locator(".folio-pop[open]")
        .evaluate((el) =>
          Promise.all(el.getAnimations().map((a) => a.finished))
        );
      const box = await body.boundingBox();
      assert.ok(
        box.height > 200 && box.x >= 0 && box.x + box.width <= width + 1
      );
      const selects = page.locator(".revision-controls select");
      await selects.first().selectOption("1");
      await body.locator("h2").first().waitFor();
      await selects.last().selectOption("2");
      await body.locator("h2").first().waitFor();
      const after = await body.boundingBox();
      assert.ok(Math.abs(box.y - after.y) < 1);
      assert.ok(await body.evaluate((el) => el.textContent.length > 50));
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1
        )
      );
      console.log({
        width,
        versions: await page.locator(".source-options button").count(),
        box,
      });
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
