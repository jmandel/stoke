// Structural checks only. Open a real imported track without modifying it.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    for (const width of [1366, 390]) {
      const p = await b.newPage({ viewport: { width, height: 844 } });
      await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
      for (const edit of [false, true]) {
        const origin = process.argv.includes("--rehearsal") ? "http://127.0.0.1:18879" : "http://127.0.0.1:8798";
        await p.goto(origin + "/pages/cf-504660034" + (edit ? "/edit" : ""));
        const selector = edit ? ".wr-grid table" : ".folio-article table";
        if (edit) {
          await p.locator(".folio-saved[data-coedit=saved]").waitFor({ timeout: 10000 });
          // CodeMirror mounts widgets near the viewport.
          await p.locator(".cm-scroller").evaluate(async (e) => {
            for (let i = 0; i <= 120; i++) {
              e.scrollTop = (e.scrollHeight * i) / 120;
              await new Promise((r) => requestAnimationFrame(r));
              if ([...document.querySelectorAll(".wr-grid table")].some((t) => t.rows.length === 38)) return;
            }
          });
        }
        await p.waitForFunction(
          (sel) => [...document.querySelectorAll(sel)].some((t) => t.rows.length === 38),
          selector,
          { timeout: 10000 },
        );
        const metrics = await p.evaluate(async (sel) => {
          const t = [...document.querySelectorAll(sel)].find((t) => t.rows.length === 38);
          const parent = t.parentElement;
          const first = t.rows[3].cells[0];
          const before = first.getBoundingClientRect().left;
          parent.scrollLeft = parent.scrollWidth;
          await new Promise((r) => requestAnimationFrame(r));
          return {
            cols: t.rows[0].cells.length,
            checks:
              t.querySelectorAll("input[type=checkbox]:not([hidden])").length +
              (t.textContent.match(/[☐☑]/g) || []).length,
            overflow: document.documentElement.scrollWidth > innerWidth,
            pan: parent.scrollLeft,
            shift: Math.abs(first.getBoundingClientRect().left - before),
          };
        }, selector);
        console.log(width, edit ? "editor" : "reader", metrics);
        assert.equal(metrics.cols, 13);
        assert.equal(metrics.checks, 35);
        assert(!metrics.overflow && metrics.pan > 0 && metrics.shift < 2);
      }
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
