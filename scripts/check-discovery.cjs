// Run against the imported local Stoke workspace. Exercise the actual data path.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const base = process.env.STOKE_DISCOVERY_URL || "http://127.0.0.1:8798";
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    for (const width of [1366, 390, 320]) {
      const p = await browser.newPage({
        viewport: { width, height: width === 320 ? 568 : 800 },
        hasTouch: width < 800,
        colorScheme: width < 800 ? "dark" : "light",
      });
      p.setDefaultTimeout(15000);
      const errors = [];
      p.on("pageerror", (e) => errors.push(e.message));
      await p.route("**/*", (r) =>
        r
          .request()
          .url()
          .startsWith(base + "/")
          ? r.continue()
          : r.abort(),
      );
      const q = p.locator("#global-find"),
        list = p.locator("#matches"),
        results = p.locator(".discovery");
      const shot = async (name) => {
        assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), name);
        if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + "/" + name + width + ".png" });
      };
      const wait = async () => {
        const rows = results.locator("li a");
        await rows.first().waitFor();
        return rows.evaluateAll((ls) => ls.map((l) => l.getAttribute("href")));
      };
      // Exercise the native paging path beyond the first continuation. A
      // failed batch must leave earlier rows usable and retry only that batch.
      async function checkPaging(quick) {
        const rows = quick ? list.locator('[aria-label="Pages"] a') : results.locator("li a");
        const more = quick ? list.locator(".quick-more") : results.locator(".discovery-more");
        const links = () => rows.evaluateAll(ls => ls.map(l => l.href));
        const scroll = () => quick
          ? list.evaluate(el => el.scrollTop = el.scrollHeight)
          : rows.last().scrollIntoViewIfNeeded();
        const offsets = [];
        const tokens = [];
        const intercept = route => {
          const params = new URL(route.request().url()).searchParams;
          const token = cursorPaging && params.get("_cursor");
          if (!token && params.get("_text") !== "epic") return route.fallback();
          // The first expansion refreshes 20 rows and requests 20 more.
          // Each subsequent 40-row cursor page supplies two UI batches.
          if (token && !tokens.includes(token)) tokens.push(token);
          const offset = token ? 40 * (1 + tokens.indexOf(token)) : Number(params.get("_offset"));
          offsets.push(offset);
          const status = offset === 40 && offsets.indexOf(40) === offsets.length - 1 ? 502 : offset === 80 ? 410 : 0;
          return status ? route.fulfill({status, json:{}}) : route.fallback();
        };
        await rows.nth(19).waitFor();
        await p.route("**/fhir/Composition?*", intercept);
        try {
          for (const count of [20, 40, 60, 80]) {
            const previous = await links();
            assert.equal(previous.length, count);
            await scroll();
            if (count === 40) {
              await (quick ? list : results).getByText(/HTTP 502/).waitFor();
              assert.deepEqual(await links(), previous);
              await more.click();
            }
            if (count === 80) {
              await more.filter({hasText:"Refresh results"}).waitFor();
              assert.deepEqual(await links(), previous);
              await more.click();
              await rows.nth(19).waitFor();
              await p.waitForFunction(selector => document.querySelectorAll(selector).length === 20,
                quick ? '#matches [aria-label="Pages"] a' : '.discovery li a');
              assert.deepEqual(offsets, cursorPaging ? [0,40,40,80,0] : [20,40,40,60,80,0]);
              break;
            }
            await rows.nth(count + 19).waitFor();
            const next = await links();
            assert.deepEqual(next.slice(0, count), previous);
            assert.equal(new Set(next).size, next.length);
          }
        } finally {
          await p.unroute("**/fhir/Composition?*", intercept);
        }
      }
      try {
        await p.goto(base + "/s/FHIRI");
        await p.locator(".folio-article").waitFor();
        const workspace = p.locator(".masthead .space-trigger");
        const switcher = p.locator(".facet-space");
        const original = await p.locator(".mast-search").boundingBox();
        const home = p.url();
        // Workspace navigation changes location. The scope facet never does.
        await p.waitForFunction(() => Object.keys(sessionStorage).some((k) => k.startsWith("recent.")));
        await shot("rest");
        await q.click({ position: { x: 15, y: 20 } });
        await shot("initialScope");
        assert.equal(await q.inputValue(), "space:FHIR-I ");
        if (width > 840) assert.equal((await p.locator(".mast-search").boundingBox()).x, original.x);
        assert.equal(await p.locator(".masthead input:visible").count(), 1);
        await p.getByRole("group", { name: "Recently visited" }).waitFor();
        await q.press("Escape");
        await workspace.click();
        const filter = p.getByLabel("Filter spaces");
        await filter.fill("FMG");
        await filter.press("ArrowDown");
        await p.keyboard.press("Enter");
        await p.waitForURL(base + "/s/FMG");
        await p.goBack();
        await p.locator(".folio-article").waitFor();
        await q.click({ position: { x: (await q.boundingBox()).width - 10, y: 20 } });
        await q.pressSequentially("minutes");
        await switcher.click();
        const choices = p.locator("#scope-suggestions");
        await choices.getByText("Orders & Observations", { exact: true }).click();
        await choices.getByText("FHIR", { exact: true }).first().click();
        await p.getByRole("button", { name: "Done", exact: true }).click();
        if (width > 840) await p.locator(".type-filters").getByText("Pages").click();
        else await p.locator(".mobile-types").selectOption("pages");
        await list.getByRole("group", { name: "Pages" }).waitFor();
        assert.equal(await list.getByRole("group").count(), 1);
        await shot("many");
        if (width > 840) await p.locator(".type-filters").getByText("All types").click();
        else await p.locator(".mobile-types").selectOption("all");
        assert.equal(await q.inputValue(), "space:FHIR-I,OO,FHIR minutes");
        assert.match(await switcher.innerText(), /\+2/);
        await switcher.click();
        await p.locator(".scope-choices").getByText("All spaces").click();
        assert.equal(await q.inputValue(), "minutes");
        assert.equal(p.url(), home);
        await p.getByLabel("Close search").click();
        assert.match(await workspace.innerText(), /FHIR/);
        assert.equal(p.url(), home);
        await p.keyboard.press("Control+k");
        assert(await q.evaluate((el) => el === document.activeElement));
        await q.fill("minutes space:FHIR-I");
        await q.press("End");
        for (const [key, value] of [
          ["Backspace", "minutes space:"],
          ["Backspace", "minutes "],
          ["Control+z", "minutes space:"],
          ["Control+z", "minutes space:FHIR-I"],
        ]) {
          await q.press(key);
          assert.equal(await q.inputValue(), value);
          if (value === "minutes space:")
            assert.match(
              await p.locator("#scope-suggestions [role=option]").first().innerText(),
              /FHIR Infrastructure/,
            );
        }
        await q.press("Control+Space");
        await shot("picker");
        await q.press("Escape");
        await list.locator("[role=option]").first().waitFor();
        await p.locator("#matches[aria-busy=false]").waitFor();
        await shot("matches");
        await q.press("ArrowDown");
        const id = await q.getAttribute("aria-activedescendant");
        assert(id);
        const destination = await p.locator("#" + id).getAttribute("href");
        await q.press("Enter");
        await p.waitForURL(new URL(destination, base).href);
        await p.goBack();
        await p.locator(".folio-article").waitFor();
        await p.keyboard.press("Control+k");
        await q.fill("minutes space:FHIR-I");
        await q.press("Control+Enter");
        await wait();
        assert.equal(new URL(p.url()).searchParams.get("in"), "all");
        assert.equal(new URL(p.url()).searchParams.get("q"), "minutes space:FHIR-I");
        assert.equal(await results.locator(".discovery-space").getAttribute("href"), "/s/FHIRI");
        await shot("grouped");
        const link = (name) => results.locator("nav").getByText(name, { exact: true });
        await link("Pages").click();
        const first = await wait();
        assert.equal(first.length, 20);
        await results.locator("li a").nth(19).scrollIntoViewIfNeeded();
        await results.locator("li a").nth(39).waitFor();
        const second = await wait();
        assert.deepEqual(second.slice(0,20), first);
        assert.equal(new Set(second).size, 40);
        assert(await p.evaluate(() => scrollY > 0));
        // Browse pages searches the tree by title. All can also include narrative matches.
        await results.getByRole("link", {name:"Title only", exact:true}).click();
        await wait();
        await results.getByText("Browse pages").click();
        assert.equal(await p.getByLabel("Search pages", { exact: true }).inputValue(), "minutes");
        await p.goBack();
        await wait();
        await link("Issues").click();
        await results.getByRole("link", {name:"Full text", exact:true}).click();
        const issues = await wait();
        assert(issues.length && issues.every((h) => h.startsWith("/browse/")));
        const pivot = results.getByText("Open in Issues");
        assert.match(
          new URL(await pivot.getAttribute("href"), base).searchParams.get("q"),
          /responsible = "?FHIRI"? AND text ~ "minutes"/,
        );
        await pivot.click();
        await p.locator('.iq-table tbody a[href^="/browse/"]').first().waitFor();
        await p.goBack();
        await wait();
        await p.goto(base + "/s/FHIRI/issues");
        await workspace.locator(".space-mark").waitFor({ state: "attached" });
        await workspace.click();
        await filter.fill("OO");
        assert.equal(await p.locator(".space-options a").first().getAttribute("href"), "/s/OO/issues");
        await filter.fill("");
        await p.keyboard.press("Escape");
        await p.keyboard.press("Control+k");
        await q.fill("");
        await q.pressSequentially("minutes space:OO");
        assert.equal(await q.inputValue(), "minutes space:OO");
        await q.press("Tab");
        await p.getByRole("button", { name: "Search all spaces", exact: true }).click();
        assert.equal((await q.inputValue()).trim(), "minutes");
        await q.fill("epic");
        const preview = list.locator('[role="group"][aria-label="Pages"]');
        const morePages = preview.locator(".quick-more");
        await morePages.waitFor();
        const previewLinks = () => preview.locator("a").evaluateAll(ls => ls.map(l => l.href));
        const firstPreview = await previewLinks();
        for (let step = 0; step < 2; step++) {
          const count = (await previewLinks()).length;
          await morePages.click();
          await preview.locator("a").nth(count).waitFor();
          const links = await previewLinks();
          assert.deepEqual(links.slice(0, firstPreview.length), firstPreview);
          assert.equal(new Set(links).size, links.length);
        }
        const { nativePaging, cursorPaging, issueDiscovery } = await p.evaluate(async () => {
          const { headers } = await fetch("/fhir/Practitioner/$directory");
          return {
            cursorPaging: headers.get("x-stoke-cursor-excerpts") === "1",
            nativePaging: headers.get("x-stoke-bounded-search") === "3",
            issueDiscovery: headers.get("x-stoke-issue-discovery") === "1",
          };
        });
        if (process.env.STOKE_REQUIRE_NATIVE_PAGING === "1")
          assert(nativePaging, "This run requires native discovery paging");
        if (nativePaging) {
          if (width > 840) await p.locator(".type-filters").getByText("Pages").click();
          else await p.locator(".mobile-types").selectOption("pages");
          await checkPaging(true);
        }
        if (width > 840) await p.locator(".type-filters").getByText("Comments").click();
        else await p.locator(".mobile-types").selectOption("comments");
        const row = list.locator('[aria-label="Comments"] a');
        await row.nth(19).waitFor();
        const firstBatch = await row.evaluateAll(ls => ls.map(l => l.href));
        await list.evaluate(el => el.scrollTop = el.scrollHeight);
        await row.nth(firstBatch.length).waitFor();
        assert.deepEqual(await row.evaluateAll((ls,n) => ls.slice(0,n).map(l=>l.href), firstBatch.length),firstBatch);
        await p.goto(base + "/find?q=minutes&in=comments");
        const comments = await wait();
        assert(comments.every((c) => c.includes("#") || c.includes("?comment=")));
        await results.locator("li a").last().scrollIntoViewIfNeeded();
        await results.locator("li a").nth(comments.length).waitFor();
        assert.deepEqual((await wait()).slice(0,comments.length), comments);
        await p.goto(base + "/find?q=minutes&space=FHIRI&in=pages&body=1");
        await wait();
        assert.equal(await results.locator(".discovery-space").getAttribute("href"), "/s/FHIRI");
        await p.goto(base + "/find?q=epic&in=all");
        const pages = results.locator("section").filter({ has: p.getByRole("heading", {name:"Pages"}) });
        const expand = pages.getByText("Show more pages");
        await expand.waitFor();
        const pageLinks = () => pages.locator("li a").evaluateAll(ls => ls.map(l => l.href));
        const initial = await pageLinks();
        for (let step = 0; step < 2; step++) {
          const count = (await pageLinks()).length;
          await expand.click();
          await pages.locator("li a").nth(count).waitFor();
          const expanded = await pageLinks();
          assert.deepEqual(expanded.slice(0, initial.length), initial);
          assert.equal(new Set(expanded).size, expanded.length);
        }
        await link("Pages").click();
        await wait();
        assert.equal(new URL(p.url()).searchParams.get("body"), "1");
        if (nativePaging) {
          await checkPaging(false);
          console.log(width, "native paging regression passed in both views (502 retry, 410 refresh)");
        }
        await results.getByText("Title only").click();
        await wait();
        assert.equal(new URL(p.url()).searchParams.has("body"), false);
        await shot("title");
        if (issueDiscovery) {
          await p.goto(base + "/find?in=all&q=exchange+asynchronous");
          const hit = results.locator('li a[href="/browse/FHIR-35142"]');
          await hit.waitFor();
          assert.match(await hit.innerText(), /FHIR-us-exchange-routing/i);
          await link("Issues").click();
          await results.getByText("Search narrative in Issues").waitFor();
          await hit.waitFor();
          assert.equal(new URL(p.url()).searchParams.get("body"), "1");
          await results.getByText("Summary only").click();
          await hit.waitFor({ state: "detached" });
          assert.equal(await hit.count(), 0);
        }
        assert.deepEqual(errors, []);
        console.log(width, "scoped search, editing, navigation, issue and wiki handoff passed");
      } catch (e) {
        console.error(width, p.url(), errors);
        await shot("error");
        throw e;
      } finally {
        await p.close();
      }
    }
  } finally {
    await browser.close();
  }
})();
