const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const base = "http://127.0.0.1:8798";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    for (const width of [1366, 390, 320]) {
      const p = await b.newPage({
        viewport: { width, height: 800 },
        hasTouch: width < 800,
        colorScheme: width === 1366 ? "light" : "dark",
      });
      const errors = [];
      p.on("pageerror", (e) => errors.push(e.name));
      await p.route("**/*", (r) =>
        r.request().method() === "GET" &&
        r
          .request()
          .url()
          .startsWith(base + "/")
          ? r.continue()
          : r.abort(),
      );
      p.setDefaultTimeout(18000);
      const input = p.locator("#global-find"),
        results = p.locator(".discovery"),
        items = results.locator("li a");
      const wait = async () => {
        await items.first().waitFor();
        assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        return await items.evaluateAll((a) => a.map((el) => el.getAttribute("href")));
      };
      await p.goto(base + "/s/FHIRI");
      await p.locator(".folio-article").waitFor();
      assert.equal(new URL(p.url()).pathname,"/s/FHIRI");
      await input.focus();
      await input.fill("minutes");
      const local = p.locator(".jump-more a").filter({ hasText: "In FHIRI" });
      if (width < 800) await local.tap();
      else await local.click();
      const first = await wait();
      assert.equal(first.length, 20);
      assert.equal(await results.getByLabel("Space").inputValue(), "FHIRI");
      await results.getByLabel("Next results").click();
      const second = await wait();
      assert.equal(new Set([...first, ...second]).size, 40);
      await p.goBack();
      assert.deepEqual(await wait(), first);
      await results.getByText("Browse pages").click();
      assert.equal(await p.getByLabel("Search pages", { exact: true }).inputValue(), "minutes");
      await p.goBack();
      await wait();
      await results.getByRole("link", { name: "Issues", exact: true }).click();
      await results.getByLabel("Match").selectOption("body");
      const hits = await wait();
      assert(hits.length > 0 && hits.every((h) => h.startsWith("/browse/")));
      await results.getByLabel("Next results").click();
      const last = await wait();
      const allHits = new Set([...hits, ...last]);
      assert.equal(allHits.size, 21);
      assert(await results.getByLabel("Next results").isDisabled());
      const original = await results.getByText("Open in Issues").getAttribute("href");
      assert.match(new URL(original, base).searchParams.get("q"), /FHIRI.*text ~ "minutes"/);
      await results.getByText("Open in Issues").click();
      await p.locator(".iq-table tbody tr").first().waitFor();
      const workbench = await p
        .locator('.iq-table tbody a[href^="/browse/"]')
        .evaluateAll((links) => links.map((a) => a.getAttribute("href")));
      assert.deepEqual(new Set(workbench), allHits);
      await p.goBack();
      await wait();
      await results.getByLabel("Space").selectOption("");
      await wait();
      await results.getByRole("link", { name: "Comments", exact: true }).click();
      const comments = await wait();
      assert(comments.every((c) => c.includes("#") || c.includes("?comment=")));
      await results.getByLabel("Next results").click();
      const next = await wait();
      assert(!next.some((x) => comments.includes(x)));
      if (width === 1366) {
        await input.focus();
        await input.fill("minutes");
        await input.press("Control+Enter");
        await wait();
        assert.equal(await results.getByLabel("Space").inputValue(), "");
        await results.getByLabel("Space").selectOption("FHIRI");
        await results.getByLabel("Match").selectOption("body");
        await wait();
        await p.goto(base + "/find?q=minutes&space=FHIRI&in=pages&body=1&start=1300");
        await wait();
        assert.equal(await items.count(), 20);
        await results.getByLabel("Next results").click();
        assert.equal((await wait()).length, 1);
        assert(await results.getByLabel("Next results").isDisabled());
      }
      assert.deepEqual(errors, []);
      console.log(width, "scoped quick search, URL, browser navigation, issue handoff and comment paging passed");
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
