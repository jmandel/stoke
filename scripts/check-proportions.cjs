// Measure rendered geometry without logging names or issue text.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:8798";
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ colorScheme: "dark", hasTouch: true, viewport: { width: 390, height: 840 } });
    await page.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    await page.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    page.setDefaultTimeout(16000);
    const failures = [];
    const scenarios = [
      ["/browse/FHIR-3002", ".iq-notes section .avatar"],
      ["/issues?q=tracker%20%3D%20FHIR&cols=key,summary,reporter,status", ".iq-table .avatar"],
      ["/pages/cf-144967060", ".thread-who .avatar"],
    ];
    for (const [path, selector] of scenarios) {
      await page.goto(origin + path);
      if (path.startsWith("/pages/")) await page.getByRole("button", { name: "Comments", exact: true }).click();
      await page.locator(selector).first().waitFor({ state: "attached" });
      for (const width of [320, 390, 575, 768, 1366]) {
        await page.setViewportSize({ width, height: 840 });
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        });
        const stats = await page.evaluate(() => {
          const result = { avatars: 0, icons: 0, distorted: 0, overflows: 0, maxRatio: 1 };
          for (const node of document.querySelectorAll(".avatar,.avatar img,svg.lucide")) {
            const { width: w, height: h } = node.getBoundingClientRect();
            if (!w || !h) continue;
            if (node.matches(".avatar")) result.avatars++;
            if (node.matches("svg")) result.icons++;
            if (Math.abs(w - h) > 0.5) result.distorted++;
            result.maxRatio = Math.max(result.maxRatio, w / h, h / w);
          }
          for (const el of [
            document.documentElement,
            ...document.querySelectorAll(".iq-notes section,.iq-notes .iq-line,.thread-who,.folio-notes"),
          ])
            if (el.clientWidth && el.scrollWidth > el.clientWidth + 1) result.overflows++;
          return result;
        });
        console.log(selector, width, JSON.stringify(stats));
        if (stats.distorted || stats.overflows) failures.push([selector, width]);
      }
    }
    assert.deepEqual(failures, []);
  } finally {
    await browser.close();
  }
})();
