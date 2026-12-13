// Fresh Chromium contexts. External assets, writes and live streams are excluded.
const { hostname } = require("node:os");
const local = process.argv[3] === "--rehearsal";
const { chromium } = require(local ? "playwright-core" : "playwright");
const { performance } = require("node:perf_hooks");
const assert = require("node:assert/strict");
const origin = local ? "http://127.0.0.1:18880" : "http://127.0.0.1:18799";
async function visit(browser, width) {
  const touch = width < 600;
  const context = await browser.newContext({
    viewport: { width, height: 840 },
    hasTouch: touch,
    isMobile: touch,
    serviceWorkers: "block",
  });
  const p = await context.newPage();
  if (local) {
    const cdp = await context.newCDPSession(p);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency: 60, downloadThroughput: -1, uploadThroughput: -1,
    });
  }
  const errors = [];
  p.on("pageerror", () => errors.push("uncaught"));
  p.on("response", (r) => {
    if (r.status() >= 400 && r.url().startsWith(origin + "/fhir/") && r.status() !== 404) errors.push(r.status());
  });
  await p.route("**/*", (r) => {
    const q = r.request();
    if (q.method() === "GET" && q.url().startsWith(origin + "/") && !q.url().includes("/$stream")) return r.continue();
    return r.abort();
  });
  p.setDefaultTimeout(12000);
  await p.addInitScript(() => {
    window.tasks = [];
    new PerformanceObserver((list) => window.tasks.push(...list.getEntries().map((e) => e.duration))).observe({
      type: "longtask",
    });
  });
  async function paint() {
    await p.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  }
  async function time(action, ready) {
    const t = performance.now();
    await action();
    await p.locator(ready).first().waitFor();
    await paint();
    return Math.round(performance.now() - t);
  }
  const at = new Date().toISOString();
  const tree = await time(() => p.goto(origin + "/s/FHIRI/pages", { waitUntil: "commit" }), ".directory-tree ul ul a");
  const toggle = await time(
    () => p.locator(".directory-tree ul ul button").first().click(),
    ".directory-tree ul ul ul a",
  );
  const page = await time(() => p.locator(".directory-tree a").first().click(), ".folio-sheet h1");
  const back = await time(() => p.locator('.folio-ribbon a[href="/s/FHIRI/pages"]').click(), ".directory-tree ul ul a");
  const { keys, dispatch } = await p.evaluate(async () => {
    const input = document.querySelector('[aria-label="Search pages"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    const keys = [], dispatch = [];
    input.focus();
    for (const c of "minutes") {
      const start = performance.now();
      setter.call(input, input.value + c);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      dispatch.push(Math.round((performance.now() - start) * 10) / 10);
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      keys.push(Math.round(performance.now() - start));
    }
    return { keys, dispatch };
  });
  await p.locator(".index-entry").first().waitFor();
  const search = p.getByRole("searchbox", { name: "Search pages" });
  assert.equal(await search.inputValue(), "minutes");
  await search.fill("no-match-" + crypto.randomUUID());
  await search.press("Enter");
  await p.getByText("No matches in this space.", { exact: true }).waitFor();
  await search.fill("");
  await p.locator(".directory-tree ul ul a").first().waitFor();
  const stats = await p.evaluate(() => ({
    longTasks: window.tasks.length,
    longest: Math.round(Math.max(0, ...window.tasks)),
    bytes: performance.getEntriesByType("resource").reduce((n, r) => n + r.transferSize, 0),
    overflow: document.documentElement.scrollWidth > innerWidth,
  }));
  assert.equal(stats.overflow, false);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ at, width, tree, toggle, page, back, keys, dispatch, ...stats }));
  await context.close();
}
(async () => {
  if (!local) assert.equal(hostname(), "stoke-loadgen");
  const count = Number(process.argv[2] ?? 1);
  assert(Number.isInteger(count) && count >= 1 && count <= 6);
  const b = await chromium.launch({ executablePath: local ? "/usr/bin/chromium" : undefined, args: ["--no-sandbox"] });
  try {
    for (let i = 0; i < count; i++) for (const width of [1366, 390]) await visit(b, width);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e.name, e.message.split("\n")[0]);
  process.exitCode = 1;
});
