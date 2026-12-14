const { chromium } = require("playwright-core"),
  assert = require("node:assert/strict");
const origin = "http://127.0.0.1:" + (process.argv.includes("--demo") ? "8798" : "18879");
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const p = await browser.newPage({ colorScheme: "dark", hasTouch: true });
    p.setDefaultTimeout(15000);
    await p.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    for (const width of [390, 320, 841, 1366]) {
      await p.setViewportSize({ width, height: 800 });
      await p.goto(origin + "/s/FHIRI");
      await p.waitForURL("**/s/FHIRI");
      await p.locator('[aria-label="Move, copy or archive page"]').click();
      const modal = p.locator(".organize");
      for (const action of ["Move branch", "Copy page", "Archive"]) {
        await modal.getByRole("button", { name: action, exact: true }).first().click();
        const overflow = await p.evaluate(() =>
          [".masthead", ".organize-body", ".folio-fields", ".folio-choices"].filter((s) => {
            const el = document.querySelector(s);
            return el && el.scrollWidth > el.clientWidth + 1;
          }),
        );
        assert.deepEqual(overflow, [], String(width) + " overflow " + overflow);
        if (action !== "Archive") {
          const box = await modal.getByLabel("Destination space").boundingBox();
          assert(box.width >= 190 && box.height >= 30, JSON.stringify(box));
        }
      }
      await modal.getByRole("button", { name: "Cancel", exact: true }).click();
      if (width < 841) {
        const nav = p.locator(".nav-trigger"),
          box = await nav.boundingBox();
        assert(box.x >= 0 && box.width >= 44 && box.height >= 44, JSON.stringify(box));
        await p.touchscreen.tap(box.x + 3, box.y + 10);
        await p.locator(".palette").first().waitFor();
        await p.keyboard.press("Escape");
      }
      const pages = p.locator(".folio-ribbon nav").getByText("Pages", { exact: true });
      await pages.click();
      await p.waitForURL("**/s/FHIRI/pages");
      const hierarchy = p.getByRole("navigation", { name: "Page hierarchy" });
      const home = hierarchy.locator("button").first();
      await home.waitFor();
      assert.equal(await home.getAttribute("aria-expanded"), "true");
      const folders = hierarchy.locator("ul ul button");
      const folder = folders.first();
      await folder.click();
      await hierarchy.locator("ul ul ul a").first().waitFor();
      await folder.click();
      await home.click();
      assert.equal(await folders.count(), 0);
      await home.click();
      await p.getByLabel("Page view", { exact: true }).selectOption("date");
      await p.locator(".index-entry").first().waitFor();
      assert.equal(await p.locator(".index-entry").count(), 50);
      assert(
        await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        "Directory overflow at " + width,
      );
      await p.getByLabel("Search pages", { exact: true }).fill("minutes");
      await p.locator(".index-entry").first().waitFor();
      await p.getByLabel("Page view", { exact: true }).selectOption("tree");
      await p.getByLabel("Search pages", { exact: true }).clear();
      await hierarchy.waitFor();
      await p.locator(".page-index").getByText("Templates", { exact: true }).click();
      await p.waitForURL("**/s/FHIRI/templates");
      await p.goBack();
      await p.waitForURL("**/s/FHIRI/pages");
      await p.goBack();
      await p.waitForURL("**/s/FHIRI");
      await p.getByTitle("Switch space").click();
      const menu = p.getByRole("dialog", {name:"Spaces"});
      await menu.getByLabel("Filter spaces").fill("FMG");
      await menu.locator(".space-options button").first().click();
      await menu.getByLabel("Issues in FMG",{exact:true}).waitFor();
      await menu.getByLabel("Filter spaces").fill("FHIRI");
      await menu.getByLabel("Filter spaces").press("Enter");
      assert.equal(new URL(p.url()).pathname, "/s/FHIRI");
      assert.deepEqual(await menu.locator(".space-nav a").evaluateAll(links=>links.map(l=>l.pathname)),
        ["pages", "issues", "calendar"].map(name=>"/s/FHIRI/"+name));
      await menu.getByLabel("Issues in FHIRI", {exact:true}).click();
      await p.waitForURL("**/s/FHIRI/issues");
      await p.locator("tr[data-key]").first().waitFor();
      const search=p.getByPlaceholder("Search text or paste issue keys");
      await search.fill("Patient");
      await search.press("Enter");
      await p.waitForURL(/\/s\/FHIRI\/issues\?.*Patient/i);
      const target = new URL(await p.getByTitle("Open in Issues").getAttribute("href"),origin);
      assert.match(target.searchParams.get("q"), /space = "?FHIRI"? AND .*Patient/i);
      await p.getByTitle("Switch space").click();
      await menu.getByLabel("Calendar in FHIRI", {exact:true}).click();
      await p.waitForURL("**/s/FHIRI/calendar");
      console.log(width, "root, move/copy/archive, navigation, directory, templates, Back passed");
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
