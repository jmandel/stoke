const assert = require("node:assert/strict");

module.exports = async function workbench(browser, root) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const query = "tracker = CDA OR assignee = currentUser() ORDER BY key";
  const expected = [
    ...Array.from({ length: 28 }, (_, i) => "CDA-" + (i + 1)),
    "FHIR-2",
  ];
  for (const width of [1366, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 850 },
      isMobile: width < 500,
      hasTouch: width < 500,
      serviceWorkers: "block",
    });
    const errors = [];
    page.setDefaultTimeout(10000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (r) =>
      new URL(r.request().url()).origin === root ? r.continue() : r.abort()
    );
    // Chromium Event Timing measures the next paint, even when it is
    // just a pending indicator. Separately time verified results on screen.
    await page.addInitScript(() => {
      if (localStorage.getItem("stoke.person") === null)
        localStorage.setItem("stoke.person", "drew");
      window.samples = [];
      window.clickStart = null;
      const record = (entries) => {
        for (const e of entries)
          if (e.name === "click")
            window.samples.push({ start: e.startTime, duration: e.duration });
      };
      window.clickObserver = new PerformanceObserver((list) =>
        record(list.getEntries())
      );
      window.clickObserver.observe({ type: "event", durationThreshold: 16 });
      window.flushClicks = () => record(window.clickObserver.takeRecords());
      addEventListener(
        "click",
        (e) => {
          window.clickStart = e.timeStamp;
        },
        true
      );
    });
    const measurements = [];
    async function measure(action) {
      const sample = await page.evaluate(async () => {
        // The row assertion just ran in a frame. Allow another paint opportunity.
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r))
        );
        window.flushClicks();
        const start = window.clickStart;
        const event = window.samples.find(
          (e) => Math.abs(e.start - start) < 0.1
        );
        return {
          resultFrameMs: Math.round(performance.now() - start),
          clickPaintMs: event?.duration ?? null,
          start,
        };
      });
      assert(Number.isFinite(sample.start));
      measurements.push({
        action,
        resultFrameMs: sample.resultFrameMs,
        clickPaintMs: sample.clickPaintMs,
      });
    }
    const button = (name) => page.getByRole("button", { name, exact: true });
    async function statusCounts(endpoint, field, expected) {
      const paths = [];
      const observe = (request) => {
        const url = new URL(request.url());
        if (["/fhir/Task", "/fhir/Task/$or"].includes(url.pathname)) paths.push(url);
      };
      page.on("request", observe);
      await button("By status").click();
      const sheet = page.getByRole("dialog", { name: "By status" });
      const options = sheet.locator(".iq-option");
      await options.first().locator("small").filter({hasText:/[0-9]/}).waitFor();
      page.off("request", observe);
      assert.equal(paths.length, 1);
      assert.equal(paths[0].pathname, endpoint);
      assert.equal(paths[0].searchParams.get("_facet"), field);
      assert.equal(paths[0].searchParams.get("_summary"), "count");
      const rows = await options.evaluateAll((buttons) =>
        buttons.map((b) => [b.firstChild.textContent.trim(), b.querySelector("small").textContent])
      );
      for (const [name, n] of Object.entries(expected)) assert.equal(Object.fromEntries(rows)[name], n);
      for (const [name, n] of rows) assert.equal(n, expected[name] ?? "0");
      await sheet.getByRole("button", { name: "Close" }).click();
    }
    async function rows(count, keys) {
      await page.waitForFunction(
        ({ count, keys }) => {
          const total = document.querySelector(
            ".iq-tools [role=status] strong"
          )?.textContent;
          const visible = Array.from(
            document.querySelectorAll(".iq-table tr[data-key]"),
            (r) => r.dataset.key
          );
          return (
            total === String(count) &&
            JSON.stringify(visible) === JSON.stringify(keys) &&
            !!document.querySelector(".iq-scroll[aria-busy=false]")
          );
        },
        { count, keys }
      );
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth
        )
      );
    }
    try {
      await page.goto(root + "/issues?rows=25");
      await button("Columns").click();
      const columns = page.getByRole("dialog", {name:"Choose columns"});
      const icons = columns.locator(".iq-option > svg");
      await icons.first().waitFor();
      const positions = await icons.evaluateAll(nodes => nodes.map(el => el.getBoundingClientRect().left));
      assert(positions.length > 2 && Math.max(...positions)-Math.min(...positions) < 1);
      await columns.getByRole("button", {name:"Close"}).click();
      await button("Query").click();
      await page.getByLabel("Issue query", { exact: true }).fill(query);
      const pending = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/fhir/Task/$or"
      );
      await button("Run query").click();
      const response = await pending;
      assert.equal(response.status(), 200);
      const first = await response.json();
      assert.equal(first.total, 29);
      await rows(29, expected.slice(0, 25));
      await measure("union");
      // Hold the count response until the filter controls are usable.
      const facet = url => url.searchParams.has("_facet");
      let holdFacet;
      const held = new Promise(resolve => { holdFacet = resolve; });
      await page.route(facet, route => holdFacet(route), { times: 1 });
      await button("By status").click();
      const dialog = page.getByRole("dialog", { name: "By status" });
      const open = dialog.getByRole("button", {name:/^Open/});
      await open.click({trial:true});
      await (await held).fulfill({status:503, json:{error:"Unavailable"}});
      await dialog.getByRole("button", {name:"Retry"}).click();
      await open.locator("small").filter({hasText:"29"}).waitFor();
      await dialog.getByRole("button", {name:"Close"}).click();
      await statusCounts("/fhir/Task/$or", "status", { Open: "29", Done: "0" });
      await page.getByTitle("Next page", { exact: true }).click();
      await rows(29, expected.slice(25));
      await measure("next");
      const bookmark = page.url();
      await page.reload();
      await rows(29, expected.slice(25));
      assert.equal(page.url(), bookmark);
      await page.getByTitle("Previous page", { exact: true }).click();
      await rows(29, expected.slice(0, 25));
      await measure("previous");
      await button("Filters").click();
      await button("Add filter").click();
      await page.getByLabel("Filter fields").fill("Tracker");
      await page
        .locator(".iq-filter-sheet")
        .getByRole("button", { name: "Tracker", exact: true })
        .click();
      await page.getByPlaceholder("Find or type a value…").fill("FHIR");
      await button("Apply filter").click();
      await rows(1, ["FHIR-2"]);
      await measure("filter");
      await statusCounts("/fhir/Task/$or", "business-status", {
        Triaged: "1", Submitted: "0"
      });
      // The stock UI pages by offset. Independently follow the engine's
      // opaque next link and inspect facets on the exact URL the UI built.
      const link = new URL(
        first.link.find((l) => l.relation === "next").url,
        root + "/fhir/"
      );
      assert.equal(link.origin, root);
      assert.equal(link.pathname, "/fhir/Task/$or");
      assert(link.searchParams.has("_cursor"));
      const next = await page.evaluate(
        async (url) =>
          (
            await fetch(url, {
              redirect: "error",
              headers: {
                "x-stoke-acting-as": localStorage.getItem("stoke.person"),
              },
            })
          ).json(),
        link.href
      );
      assert.equal(next.total, 29);
      assert.deepEqual(
        next.entry.map((e) => e.resource.identifier[0].value),
        expected.slice(25)
      );
      const counts = new URL(response.url());
      // Native lists project Task fields. A count uses _summary in place
      // of that projection, retaining the exact same search predicates.
      counts.searchParams.delete("_elements");
      counts.searchParams.set("_facet", "tracker");
      counts.searchParams.set("_summary", "count");
      const summary = await page.evaluate(
        async (url) =>
          (
            await fetch(url, {
              redirect: "error",
              headers: {
                "x-stoke-acting-as": localStorage.getItem("stoke.person"),
              },
            })
          ).json(),
        counts.href
      );
      assert.equal(summary.total, 29, summary.issue?.[0]?.diagnostics);
      assert.equal(summary.entry?.length ?? 0, 0);
      assert.deepEqual(
        summary.meta.extension.map((e) => {
          const [field, value, count] = e.extension;
          return [
            field.valueCode,
            value.valueReference.reference,
            count.valueInteger,
          ];
        }),
        [
          ["tracker", "Basic/tracker-cda", 28],
          ["tracker", "Basic/tracker-fhir", 1],
        ]
      );
      // A bare results link uses this browser's page size. A shared preview
      // must carry that size even when its recipient has a different default.
      const list = root + "/issues?" + new URLSearchParams({ q: query });
      await page.evaluate(() => localStorage.setItem("stoke.issuePageSize", "25"));
      await page.goto(list);
      await rows(29, expected.slice(0, 25));
      const last = page.locator('tr[data-key="CDA-25"]');
      await last.focus();
      await page.keyboard.press("Enter");
      await button("Next result").waitFor();
      const preview = page.url();
      const recipient = await browser.newPage({
        viewport: page.viewportSize(), isMobile: width < 500, hasTouch: width < 500, serviceWorkers: "block",
      });
      try {
        recipient.setDefaultTimeout(10000);
        recipient.on("pageerror", e => errors.push(e.message));
        await recipient.route("**/*", r => new URL(r.request().url()).origin === root ? r.continue() : r.abort());
        await recipient.addInitScript(() => localStorage.setItem("stoke.person", "drew"));
        await recipient.goto(preview);
        await recipient.locator(".iq-preview-bar").getByText("25 of 29", { exact: true }).waitFor();
        assert.equal(await recipient.getByLabel("Issues per page").inputValue(), "25");
        await recipient.getByRole("button", { name: "Back to results" }).click();
        await recipient.waitForSelector('tr[data-key="CDA-25"]:focus');
        assert.equal(new URL(recipient.url()).searchParams.has("selectedIssue"), false);
      } finally {
        await recipient.close();
      }
      await button("Next result").click();
      await rows(29, expected.slice(25));
      const adjacent = page.url();
      assert.equal(new URL(adjacent).searchParams.get("selectedIssue"), "CDA-26");
      async function returned() {
        await page.waitForURL(list);
        await rows(29, expected.slice(0, 25));
        await page.waitForSelector('tr[data-key="CDA-25"]:focus');
        assert(await last.evaluate(row => {
          const rect = row.getBoundingClientRect();
          return rect.top >= 0 && rect.bottom <= innerHeight + 1;
        }));
      }
      await page.goBack();
      await returned();
      await page.goForward();
      await page.waitForURL(adjacent);
      await rows(29, expected.slice(25));
      await page.locator(".iq-preview-bar").getByText("26 of 29", { exact: true }).waitFor();
      await page.reload();
      await page.locator(".iq-preview-bar").getByText("26 of 29", { exact: true }).waitFor();
      await button("Back to results").click();
      await returned();
      // When the latest result is on the original page, keep its focus.
      await page.keyboard.press("Enter");
      await button("Previous result").click();
      await page.locator(".iq-preview-bar").getByText("24 of 29", { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await page.waitForURL(list);
      await page.waitForSelector('tr[data-key="CDA-24"]:focus');
      console.log(width, "issue preview retained page size, adjacent result, Back, Forward, reload and row focus");
      if (process.argv.includes("--mixed")) {
        await page.goto(root + "/pages/panel-agenda");
        await page
          .getByText("Review example CDA-1", { exact: true })
          .first()
          .waitFor();
        await page.waitForFunction(()=>document.querySelector('img[alt="Panel diagram"]')?.naturalWidth===1);
        const download=page.waitForEvent("download");
        await page.getByRole("link",{name:"Appendix.txt"}).click();
        const file=await download;
        assert.equal(require("node:fs").readFileSync(await file.path(),"utf8"),"Private appendix");
        await file.delete();
        console.log(width, "restricted agenda rendered a live list, image and file download");
        await page.goto(root + "/browse/CDA-1");
        const privateTitle = page
          .getByText("Review example CDA-1", { exact: true })
          .first();
        await privateTitle.waitFor();
        await page.locator(".person-trigger").click();
        await page.getByText("Switch account", { exact: true }).click();
        const nextDocument = page.waitForEvent("domcontentloaded");
        await page
          .getByRole("dialog")
          .getByText("Sam Park", { exact: true })
          .click();
        await nextDocument;
        await page.locator(".person-trigger[aria-label*='Sam Park']").waitFor();
        await page.waitForFunction(() =>
          document.body.innerText.match(
            /not found|unavailable|no issue|couldn.t find|unknown issue/i
          )
        );
        assert.equal(await privateTitle.count(), 0);
        await page.goto(root + "/issues");
        await page.waitForFunction(
          () =>
            document.querySelector(".iq-tools [role=status] strong")
              ?.textContent === "2"
        );
        assert(
          !(await page.locator("body").innerText()).includes(
            "Review example CDA-"
          )
        );
        await statusCounts("/fhir/Task", "status", { Open: "2", Done: "0" });
        console.log(width, "account switch dropped private results and facet counts");
      }
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ width, measurements }));
      console.log(
        width,
        "workbench verified 29 distinct issues, paging, bookmark, filter, cursor and tracker counts"
      );
    } catch (e) {
      console.error(
        width,
        page.url(),
        (await page.locator("body").innerText()).slice(0, 950),
        errors
      );
      throw e;
    } finally {
      await page.close();
    }
  }
};
