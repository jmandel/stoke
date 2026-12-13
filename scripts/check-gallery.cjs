const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = process.env.STOKE_ORIGIN || "http://127.0.0.1:18931";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    const { examples } = await (await fetch(origin + "/analytics/charts.json")).json();

    const paths = examples.map((x) => x.path);
    assert(paths.includes("/analytics#dashboard=flow"));
    const failures = [];
    for (const width of process.env.WIDTH ? [+process.env.WIDTH] : [390, 1366]) {
      const p = await b.newPage({
        viewport: { width, height: 1040 },
        colorScheme: width < 500 ? "dark" : "light",
        isMobile: width < 500,
        hasTouch: width < 500,
      });
      p.setDefaultTimeout(30000);
      for (const path of paths) {
        if (process.env.MATCH && !path.match(process.env.MATCH)) continue;
        try {
          await p.goto(origin + path, { waitUntil: "domcontentloaded" });
          await p.locator(".an-builder [role=alert], button:enabled:text-is('Save recipe')").first().waitFor();
          const err = await p.locator(".an-builder [role=alert]").allInnerTexts();
          assert.deepEqual(err, []);
          const iframe = p.locator('iframe[title="Interactive Vega-Lite chart"]');
          const frame = p.frameLocator('iframe[title="Interactive Vega-Lite chart"]');
          const svg = frame.locator("svg").first();
          await svg.waitFor();
          const metrics = await svg.evaluate((s) => {
            const m = [...s.querySelectorAll(".role-mark [aria-label]")].filter((el) => {
              let r = el.getBoundingClientRect();
              return r.width + r.height > 1;
            });
            return {
              marks: m.length,
              overflow: document.body.scrollWidth - innerWidth,
              missing: /NaN|Invalid Date/.test(s.textContent),
              labels: s.textContent.slice(0, 110),
            };
          });
          console.log(width, path, JSON.stringify(metrics));
          if (path.endsWith("dashboard=flow")) {
            const positions = await svg.evaluate((s) => {
              const bars = [...s.querySelectorAll(".mark-rect.role-mark path")].map((el) => ({
                label: el.getAttribute("aria-label"),
                top: el.getBoundingClientRect().top,
                bottom: el.getBoundingClientRect().bottom,
              }));
              const box = s.querySelector("g.mark-group.role-frame path.background").getBoundingClientRect();
              return { bars, center: box.top + box.height / 2 };
            });
            const arrivals = positions.bars.filter((b) => /Opened|Returned/.test(b.label));
            const exits = positions.bars.filter((b) => /Decided|Other exit/.test(b.label));
            assert(arrivals.length && exits.length);
            assert(arrivals.every((b) => b.bottom <= positions.center + 1));
            assert(exits.every((b) => b.top >= positions.center - 1));
          }
          if (path.includes("time_to_resolution"))
            assert(!metrics.labels.includes("2019") && metrics.labels.includes("2020"));
          if (process.env.STOKE_SHOTS)
            await iframe.screenshot({
              path:
                process.env.STOKE_SHOTS +
                "/" +
                width +
                "-" +
                path.split("=").slice(1).join("").replace("#chart", "-") +
                ".png",
            });
          assert(metrics.marks > 0 && !metrics.missing && metrics.overflow <= 1);
        } catch (e) {
          failures.push([width, path, e.message.slice(0, 175)]);
        }
      }
      await p.close();
    }
    assert.deepEqual(failures, []);
  } finally {
    await b.close();
  }
})();
