// Exercise the clipboard handoff without sending a prompt to a model.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = process.env.STOKE_ORIGIN || "http://127.0.0.1:18931";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    for (const width of [1366, 390]) {
      const p = await b.newPage({
        viewport: { width, height: 960 },
        isMobile: width === 390,
        hasTouch: width === 390,
        colorScheme: width === 390 ? "dark" : "light",
      });
      await p.addInitScript(() =>
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async (s) => (window.copied = s) } })
      );
      const errors = [];
      p.on("pageerror", (e) => errors.push(e.message));
      p.setDefaultTimeout(25000);
      const button = (name) => p.getByRole("button", { name, exact: true });
      const copy = async (name, task) => {
        await button(name).click();
        await button(task).click();
        await button("Copy prompt").click();
        await p.locator(".handoff").waitFor({ state: "detached" });
        const text = await p.evaluate(() => window.copied);
        assert(text.includes("Read only."));
        assert(!text.includes("Bearer"));
        return text;
      };
      await p.goto(origin + "/analytics?view=issues");
      await p.locator(".an-results").waitFor();
      const prompt = await copy("Chart agent", "Download data");
      const url = prompt.match(/curl -fsS '([^']+)'/)[1];
      const c = await (await p.request.get(prompt.match(/Catalog (\S+)/)[1])).json();
      const v = c.views.find((e) => e.name === "issues");
      assert.equal(origin + v.parquet, url);
      const data = await p.request.get(url);
      assert.equal((await data.body()).length, v.bytes);
      const examples = await (await p.request.get(prompt.match(/Chart examples (\S+)/)[1])).json();
      assert.equal(examples.generation, c.generation);
      const vote = examples.examples.find((e) => e.table === "vote_activity");
      await p.goto(origin + vote.path);
      await p.locator(".ac-caption:not(:has-text('Rendering'))").waitFor();
      assert.equal(await p.locator('.an-builder [role="alert"]').count(), 0);
      const frame = p.frameLocator("iframe[title='Interactive Vega-Lite chart']");
      await frame.locator("svg").first().waitFor();
      assert(await frame.locator("body").evaluate((el) => el.scrollWidth <= innerWidth + 1));
      await button("SQL").click();
      assert.equal(await p.getByLabel("SQL source").inputValue(), vote.sql);
      const draft = vote.sql + " LIMIT 13";
      await p.getByLabel("SQL source").fill(draft);
      const handoff = await copy("Chart agent", "Revise chart");
      assert(handoff.includes("unapplied changes"));
      assert(handoff.includes(origin + vote.parquet));
      const source = JSON.parse(handoff.split("\n").find((s) => s.startsWith('{"sql"')));
      assert.equal(source.sql, draft);
      const { usermeta, ...chart } = vote.spec;
      assert.equal(usermeta.stoke.sql, vote.sql);
      assert.deepEqual(JSON.parse(source.vegaLite), chart);
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
      console.log(width, "verified clipboard, dataset bytes, generation, SQL, chart draft and voting example");
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
