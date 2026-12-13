const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = process.env.STOKE_ORIGIN || "http://127.0.0.1:18931";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    const { views } = await (
      await fetch(origin + "/analytics/catalog.json")
    ).json();
    for (const width of [1366, 390]) {
      const p = await b.newPage({
        viewport: { width, height: 950 },
        isMobile: width < 500,
        hasTouch: width < 500,
        colorScheme: width < 500 ? "dark" : "light",
      });
      const errors = [],
        requests = [];
      p.on("pageerror", (e) => errors.push(e.message));
      p.on("request", (r) => requests.push(r.url()));
      const shot = async (name) => {
        assert(
          await p.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1
          )
        );
        if (process.env.STOKE_SHOTS)
          await p.screenshot({
            path: process.env.STOKE_SHOTS + "/" + name + width + ".png",
          });
      };
      p.setDefaultTimeout(25000);
      await p.goto(origin + "/analytics#review=imports");
      const rows = p.locator(".quality .wg-list a");
      await rows.first().waitFor({ timeout: 60000 });
      const counts = (
        await p.locator(".quality .wg-slices strong").allTextContents()
      ).map((x) => Number(x.replaceAll(",", "")));
      assert.equal(
        counts.at(-1),
        views.find((v) => v.name === "page_imports").rows
      );
      assert(counts[1] > 0 && counts[3] > 0);
      await shot("imports");
      await p.getByRole("button", { name: "Next", exact: true }).click();
      assert.match(p.url(), /page=2/);
      await p.locator(".quality select").first().selectOption("FHIRI");
      await p.locator(".quality .wg-slices button").nth(1).click();
      await p.locator(".quality select").last().selectOption("edits");
      await p.getByLabel("Filter pages").fill("minutes");
      await rows.first().waitFor();
      assert.equal(await rows.first().locator("code").innerText(), "FHIRI");
      assert.match(await rows.first().innerText(), /minutes/i);
      assert.match(p.url(), /problem=linked_image.*order=edits.*q=minutes/);
      assert.equal(requests.filter((u) => u.includes(".parquet")).length, 5);
      assert(!requests.some((u) => u.includes("/analytics/query")));
      assert.deepEqual(errors, []);
      console.log(width, counts);
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
