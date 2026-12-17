// Run from the repository root with node scripts/check-issue-search-retry.cjs.
// Chromium runs the workspace bundle. All requests are intercepted.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { chromium } = require("playwright-core");
const origin = "http://127.0.0.1:19006";
const assets = JSON.parse(execFileSync("bun", ["-e", `
  const compiled = await Bun.build({ entrypoints: ["index.html"], minify: true, splitting: true,
    publicPath: "/", target: "browser", define: { "process.env.NODE_ENV": '"production"' } });
  if (!compiled.success) throw Error(JSON.stringify(compiled.logs));
  const assets = {};
  for (const out of compiled.outputs)
    assets["/" + out.path.split("/").pop()] = { contentType: out.type, body: Buffer.from(await out.arrayBuffer()).toString("base64") };
  console.log(JSON.stringify(assets));
`], { maxBuffer: 24 * 1024 * 1024 }));
const empty = { resourceType: "Bundle", type: "searchset", total: 0, entry: [] };
const success = { ...empty, total: 1, entry: [{ resource: {
  resourceType: "Task", id: "issue-1", description: "New results", status: "requested",
  meta: { lastUpdated: "2026-01-01T00:00:00Z" },
} }] };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    page.setDefaultTimeout(11000);
    const errors = [], requests = [];
    let outcomes = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", ws => ws.close());
    await page.route("**/*", route => {
      const req = route.request(), url = new URL(req.url());
      if (req.method() !== "GET" || url.origin !== origin) return route.abort();
      const asset = assets[req.resourceType() === "document" ? "/index.html" : url.pathname];
      if (asset) return route.fulfill({ ...asset, body: Buffer.from(asset.body, "base64") });
      if (url.pathname === "/fhir/Practitioner/$directory") return route.fulfill({ json: [] });
      if (url.pathname === "/fhir/Task" && url.searchParams.has("_offset")) {
        requests.push(url.search);
        const next = outcomes.shift();
        if (!next) throw Error("Unexpected request " + url.search);
        if (next === "stall") return;
        if (next === "busy") return route.fulfill({ status: 503, headers: { "Retry-After": "1" }, json: {} });
        return route.fulfill({ json: next });
      }
      return route.fulfill({ json: empty });
    });
    const row = page.locator(".iq-table tbody [data-key]").first();
    const retrying = page.getByText(/Search busy.*Retrying/);
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    const sort = page.locator(".iq-table th button").filter({ hasText: /Summary/ });
    const refresh = page.getByTitle("Refresh", { exact: true });
    const failed = page.getByText("Issue search is temporarily unavailable.", { exact: false });
    const started = performance.now();
    outcomes = ["busy", success];
    await page.goto(origin + "/issues");
    await retrying.waitFor();
    await row.waitFor();
    assert.equal(requests.length, 2);
    assert.equal(requests[0], requests[1]);
    assert.equal(await retrying.count(), 0);
    console.log("Busy, then success", Math.round(performance.now() - started), "ms");

    outcomes = ["busy", "busy", success];
    const clicked = performance.now();
    await sort.click();
    await retrying.waitFor();
    await failed.waitFor();
    assert.equal(requests.length, 4);
    assert.equal(await row.count(), 0);
    assert.equal(await page.getByText(/No results|No issues match/).count(), 0);
    console.log("Click to error after retry", Math.round(performance.now() - clicked), "ms");
    await retry.click();
    await row.waitFor();
    assert.equal(requests[4], requests[3]);
    assert.equal(await failed.count(), 0);

    outcomes = ["busy", "busy"];
    await refresh.click();
    await page.getByText(/Showing your last successful search/).waitFor();
    assert.equal(await row.count(), 1);

    outcomes = ["busy", empty];
    await retry.click();
    await retrying.waitFor();
    await sort.click();
    await page.getByText("No issues match", { exact: true }).waitFor();
    // Let the entire old backoff (one second plus jitter) elapse.
    await page.waitForTimeout(1300);
    assert.equal(requests.length, 9);
    assert.notEqual(requests[7], requests[8]);
    assert.equal(await retry.count(), 0);

    outcomes = ["busy", "stall"];
    const blocked = performance.now();
    await sort.click();
    await page.getByText(/Issue search timed out/).waitFor();
    const elapsed = performance.now() - blocked;
    console.log("Click to timeout including retry", Math.round(elapsed), "ms");
    assert(elapsed < 9000);
    assert.equal(requests.length, 11);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
