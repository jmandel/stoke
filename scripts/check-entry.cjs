// Browser entry points should not fetch every outline to populate navigation.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const origin = "http://127.0.0.1:8798";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    for (const path of ["/", "/spaces"]) {
      const p = await b.newPage({ viewport: { width: 1366, height: 860 } });
      await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
      const outlines = [];
      await p.route("**/*", (r) => {
        const q = r.request();
        if (q.method() !== "GET" || !q.url().startsWith(origin + "/")) return r.abort();
        if (q.url().endsWith("/$outline")) outlines.push(q);
        return r.continue();
      });
      await p.goto(origin + path);
      await p
        .locator(path === "/" ? ".home-space" : ".space-row b")
        .first()
        .waitFor();
      await p.evaluate(() => document.fonts.ready);
      await p.waitForTimeout(900);
      let bytes = 0;
      if (process.argv.includes("--measure")) {
        for (const q of outlines) {
          const response = await q.response();
          if (response) bytes += (await response.body()).length;
        }
      } else assert.equal(outlines.length, 0);
      console.log({ path, outlines: outlines.length, bytes });
      if (path === "/spaces" && !process.argv.includes("--measure")) {
        await p.locator('main a[href="/s/FHIRI/pages"]').click();
        await p.locator(".page-index").waitFor();
        assert.equal(outlines.length, 1);
      }
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
