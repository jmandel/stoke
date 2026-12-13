const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = process.env.STOKE_ORIGIN || "http://127.0.0.1:18931";
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    const p = await browser.newPage({
      viewport: { width: 390, height: 850 },
      isMobile: true,
      hasTouch: true,
      colorScheme: "dark",
    });
    await p.addInitScript(() => {
      window.samples = [];
      new MutationObserver(() => {
        const progress = document.querySelector(".an-loading progress");
        if (progress)
          window.samples.push([progress.value, progress.max, document.querySelector(".an-loading strong").textContent]);
      }).observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
    });
    const client = await p.context().newCDPSession(p);
    await client.send("Network.enable");
    let initial;
    const conditional = new Set();
    client.on("Network.responseReceivedExtraInfo", (ev) => {
      if (ev.statusCode === 304) {
        const tag = ev.headers.etag || ev.headers.ETag;
        if (tag?.includes(".parquet")) conditional.add(tag);
      }
    });
    for (let i = 0; i < 2; i++) {
      const t = Date.now();
      await p.goto(origin + "/analytics?dashboard=agenda", { waitUntil: "domcontentloaded" });
      if (!i && process.env.STOKE_SHOTS) {
        await p.waitForFunction(() => window.samples.some(([n, max]) => n > 0 && n < max));
        await p.screenshot({ path: process.env.STOKE_SHOTS + "/loading.png" });
      }
      await p.waitForSelector(".wg-list a");
      const { samples, bytes, urls } = await p.evaluate(() => {
        const files = performance.getEntriesByType("resource").filter((r) => r.name.endsWith(".parquet"));
        return {
          samples: window.samples,
          bytes: files.reduce((n, f) => n + f.transferSize, 0),
          urls: files.map((f) => f.name).sort(),
        };
      });
      console.log(i ? "repeat" : "first", Date.now() - t, "ms", bytes, "transfer bytes", conditional.size, "304s", [
        ...new Set(samples.map((x) => x[2])),
      ]);
      assert.equal(urls.length, 6);
      assert(samples.length > 0);
      assert(samples.every(([n, max], j) => max > 0 && n <= max && (!j || n >= samples[j - 1][0])));
      assert(samples.some(([n, max]) => n === max));
      if (!i) {
        assert(samples.some(([n, max]) => n > 0 && n < max));
        initial = urls;
      } else if (JSON.stringify(urls) === JSON.stringify(initial)) {
        assert.equal(conditional.size, 6);
        assert(bytes < 10000);
      }
    }
  } finally {
    await browser.close();
  }
})();
