const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const origin = process.env.STOKE_ORIGIN || "http://127.0.0.1:18931";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    for (const width of [1366, 390]) {
      const p = await b.newPage({
        viewport: { width, height: 920 },
        hasTouch: width < 500,
        isMobile: width < 500,
        colorScheme: width < 500 ? "dark" : "light",
      });
      const calls = [],
        errors = [];
      p.on("request", (r) => calls.push(r.url()));
      p.on("pageerror", (e) => errors.push(e.message));
      const button = (n) => p.getByRole("button", { name: n, exact: true });
      const frame = p.frameLocator('iframe[title="Interactive Vega-Lite chart"]');
      const shot = async (name) => {
        if (process.env.STOKE_SHOTS)
          await p.screenshot({ path: process.env.STOKE_SHOTS + "/" + name + width + ".png" });
      };
      const wait = async () => {
        await p.locator(".an-results").waitFor();
        await frame.locator("svg").first().waitFor();
        await button("Save recipe").and(p.locator(":enabled")).waitFor();
        assert.equal(await p.locator(".an-builder [role=alert]").count(), 0);
      };
      const download = async (label) => {
        const promise = p.waitForEvent("download");
        await button(label).click();
        const d = await promise;
        const x = JSON.parse(await fs.readFile(await d.path()));
        await d.delete();
        return x;
      };
      await p.goto(origin + "/analytics?report=time_to_resolution");
      await wait();
      await shot("recipe");
      assert.deepEqual(
        calls
          .filter((u) => u.endsWith(".parquet"))
          .map((u) => u.split("/").pop())
          .sort(),
        ["issues.parquet", "transitions.parquet"]
      );
      const report = await download("Spec + data");
      const expected = await p.evaluate(async () => {
        const c = await (await fetch("/analytics/catalog.json")).json(),
          f = c.reports.find((x) => x.name === "time_to_resolution");
        const m = await import("/analytics/engine-v1/engine.js?progress=2"),
          ctrl = new AbortController();
        try {
          const db = await m.openFiles([f], ctrl.signal);
          return JSON.parse(
            JSON.stringify(await db.query("SELECT * FROM time_to_resolution ORDER BY opened DESC"), (_, x) =>
              typeof x === "bigint" ? Number(x) : x
            )
          );
        } finally {
          ctrl.abort();
        }
      });
      assert.deepEqual(report.datasets.stoke, expected);
      await p.locator(".ac-fields summary").click();
      await p.getByLabel("Y", { exact: true }).selectOption("resolved");
      await wait();
      await button("Vega-Lite").click();
      const spec = p.getByLabel("Vega-Lite source");
      assert.equal(JSON.parse(await spec.inputValue()).encoding.y.field, "resolved");
      const layered = {
        data: { name: "stoke" },
        width: "container",
        encoding: { x: { field: "year", type: "ordinal" }, y: { field: "total", type: "quantitative" } },
        layer: [{ mark: "bar" }, { mark: { type: "line", color: "orange" } }],
      };
      await spec.fill(JSON.stringify(layered));
      await button("SQL").click();
      const sql = p.getByLabel("SQL source");
      assert.match(await sql.inputValue(), /FROM transitions/);
      await sql.fill(
        "SELECT left(i.created,4) AS year, count(*) AS total FROM issues i JOIN trackers t ON i.tracker='Basic/'||t.id GROUP BY 1"
      );
      await button("Apply").click();
      await wait();
      await frame.locator(".mark-line.role-mark path").first().waitFor();
      const file = await download("Save recipe");
      assert.deepEqual(file.layer, layered.layer);
      assert.deepEqual(file.usermeta.stoke.inputs.sort(), ["issues", "trackers"]);
      assert(!file.datasets?.stoke);
      assert(!calls.some((u) => u.includes("/analytics/query") || u.includes("$sql-run")));
      assert.deepEqual(errors, []);
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      console.log(width, expected.length, "rows match, field mapping, layered chart and fresh join passed");
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
