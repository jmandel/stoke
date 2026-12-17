// Read-only navigation checks against a populated demo.
// Run with node scripts/check-filter-navigation.cjs <demo-origin>.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const base = new URL(process.argv[2] || "http://127.0.0.1:8798").origin;

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    const p = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    const errors = [];
    let build;
    p.on("response", (response) => {
      if (response.url() !== base + "/fhir/Practitioner/$directory") return;
      const id = response.headers()["x-stoke-build"];
      if (!/^[0-9a-f]{16}$/.test(id)) return;
      if (!build) console.log("Server build", id);
      else if (build !== id) errors.push("Server build changed during check");
      build = id;
    });
    // Block automatic session writes and outside requests as well as form submissions.
    await p.routeWebSocket(/.*/, (socket) => socket.close());
    await p.route("**/*", (route) => {
      const request = route.request();
      return request.method() === "GET" && new URL(request.url()).origin === base ? route.continue() : route.abort();
    });
    p.setDefaultTimeout(13000);
    const session = await p.context().newCDPSession(p);
    const position = async () => (await session.send("Page.getNavigationHistory")).currentIndex;
    p.on("pageerror", (e) => errors.push(e.name));
    await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    const params = () => new URL(p.url()).searchParams;
    const label = (name) => p.getByLabel(name, { exact: true });
    const button = (name) => p.getByRole("button", { name, exact: true });
    async function start(path, locator) {
      await p.goto(base + path);
      await locator.waitFor();
      return position();
    }
    const spaces = p.getByPlaceholder("Filter spaces", { exact: true });
    let index = await start("/spaces", spaces);
    await spaces.pressSequentially("FHIR");
    await button("Pinned").click();
    assert.equal(params().get("q"), "FHIR");
    assert.equal(params().get("pinned"), "1");
    assert.equal(await position(), index);
    await p.reload();
    assert.equal(await spaces.inputValue(), "FHIR");
    assert.equal(await button("Pinned").getAttribute("aria-pressed"), "true");
    console.log("Spaces filter and pin view passed");

    const search = label("Search pages");
    const pageView = label("Page view");
    index = await start("/s/FHIRI/pages", search);
    await pageView.selectOption("date");
    const next = p.getByRole("navigation", { name: "Page directory results" }).getByText("Next");
    await next.click();
    assert.equal(params().get("page"), "2");
    await p.reload();
    await search.waitFor();
    assert.match(await p.locator(".page-jump [role=status]").innerText(), /^51/);
    await search.fill("minutes");
    await pageView.selectOption("title");
    await p.waitForURL((url) => url.searchParams.get("q") === "minutes");
    assert.equal(params().get("order"), "title");
    assert(!params().has("page"));
    const labels = label("Filter by label");
    await labels.selectOption({ index: 1 });
    assert.equal(params().get("label"), await labels.inputValue());
    await labels.selectOption({ index: 0 });
    assert.equal(await position(), index);
    const url = p.url();
    await p.locator(".index-entry a").first().click();
    await p.locator(".folio-article").waitFor();
    assert.equal(await position(), index + 1);
    await p.goBack();
    await p.waitForURL(url);
    assert.equal(await search.inputValue(), "minutes");
    assert.equal(await pageView.inputValue(), "title");
    await p.goForward();
    await p.locator(".folio-article").waitFor();
    console.log("Page directory text, labels, ordering, paging, Back and Forward passed");

    const find = p.getByRole("navigation", { name: "Search in" });
    index = await start("/find?q=minutes&in=all", find);
    await find.getByText("Pages", { exact: true }).click();
    await p.locator(".discovery-match").getByText("Title only").click();
    await p.locator(".discovery-match").getByText("Full text").click();
    assert.equal(params().get("body"), "1");
    assert.equal(params().get("in"), "pages");
    assert.equal(await position(), index);
    await p.reload();
    await find.waitFor();
    assert.equal(await find.getByText("Pages", { exact: true }).getAttribute("aria-current"), "page");
    console.log("Full results facets passed");

    const calls = label("Search calls");
    index = await start("/calendar", calls);
    await calls.fill("FHIR");
    await calls.press("Enter");
    await p.locator(".cal-view").getByText("Week").click();
    await p.locator(".cal-view").getByText("Month").click();
    assert.equal(params().get("q"), "FHIR");
    assert.equal(params().get("view"), "month");
    assert.equal(await position(), index);
    await p.reload();
    assert.equal(await calls.inputValue(), "FHIR");
    console.log("Calendar date, view and search passed");

    const row = p.locator(".iq-table tbody [data-key]").first();
    index = await start("/t/FHIR", row);
    const header = p.locator(".iq-table th button").filter({ hasText: /Summary/ });
    await header.click();
    await p.waitForURL(/\/issues\?q=/);
    assert.equal(await position(), index + 1);
    await header.click();
    await p.getByTitle("Next page", { exact: true }).click();
    assert(Number(params().get("offset")) > 0);
    assert.equal(await position(), index + 1);
    const list = p.url();
    await row.locator('a[href^="/browse/"]').first().click();
    await p.locator(".iq-preview").waitFor();
    assert.equal(await position(), index + 2);
    await p.goBack();
    await p.waitForURL(list);
    await row.waitFor();
    await p.goBack();
    await p.waitForURL(base + "/t/FHIR");
    console.log("Tracker to custom issue search, sort, paging, issue preview and Back passed");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})();
