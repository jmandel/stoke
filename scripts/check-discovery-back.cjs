// Read-only check against an imported Stoke site with at least 40 minutes pages.
// Inject errors in Chromium only. All search batches still come from the server.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const origin = new URL(process.env.STOKE_DISCOVERY_URL || "http://127.0.0.1:8798").origin;
const url = origin + "/find?q=minutes&in=pages";

async function check(browser) {
  const phone = { width: 390, height: 844 };
  const p = await browser.newPage({ viewport: phone, serviceWorkers: "block" });
  p.setDefaultTimeout(12000);
  await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
  await p.routeWebSocket(/.*/, ws => ws.close());
  const errors = [];
  p.on("pageerror", e => errors.push(e.name));
  let failure = 0;
  const requests = [];
  let promotionOffset = 20;
  p.on("response", r => {
    if (new URL(r.url()).pathname === "/fhir/Practitioner/$directory" &&
        r.headers()["x-stoke-cursor-excerpts"] === "1") promotionOffset = 0;
  });
  await p.route("**/*", route => {
    const req = route.request();
    const u = new URL(req.url());
    if (req.method() !== "GET" || u.origin !== origin) return route.abort();
    if (u.pathname === "/fhir/Composition" && u.searchParams.get("title:contains") === "minutes") {
      requests.push(Number(u.searchParams.get("_offset")));
      if (failure && requests.length === 2) return route.fulfill({ status: failure, json: {} });
    }
    return route.continue();
  });

  const rows = p.locator(".discovery li a");
  const links = () => rows.evaluateAll(as => as.map(a => a.href));
  const target = rows.nth(31);
  async function open() {
    await target.evaluate(a => a.scrollIntoView({ block: "center" }));
    await target.focus();
    const offset = await target.evaluate(a => a.getBoundingClientRect().top);
    await target.press("Enter");
    await p.waitForURL(u => /^\/(p|s)\//.test(u.pathname));
    return offset;
  }
  async function back(status = 0) {
    requests.length = 0;
    failure = status;
    await p.goBack();
    await p.waitForURL(url);
  }

  await p.goto(url);
  await rows.nth(19).scrollIntoViewIfNeeded();
  await rows.nth(39).waitFor();
  const before = (await links()).slice(0, 40);
  const offset = await open();
  await p.setViewportSize({ width: 1024, height: 810 });
  await back();
  await p.waitForFunction(href => document.activeElement?.href === href, before[31]);
  assert(Math.abs(await target.evaluate(a => a.getBoundingClientRect().top) - offset) < 3);
  assert.equal(await p.evaluate(() => JSON.stringify(history.state).includes("/p/")), false);

  await p.setViewportSize(phone);
  await open();
  await back(503);
  const retry = p.locator(".discovery-more").filter({ hasText: "Retry" });
  await retry.waitFor();
  assert.deepEqual(await links(), before.slice(0, 20));
  await retry.click();
  await rows.nth(39).waitFor();
  assert.deepEqual((await links()).slice(0, 40), before);
  assert.deepEqual(requests.slice(0, 3), [0, promotionOffset, promotionOffset]);

  await open();
  await back(403);
  await p.locator(".discovery [role=alert]").waitFor();
  assert.equal(await rows.count(), 0);
  assert.deepEqual(requests, [0, promotionOffset]);
  assert.deepEqual(errors, []);
  console.log("Back restored result focus and position after reflow, retried one batch on 503 and cleared results on 403");
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try { await check(browser); } finally { await browser.close(); }
})().catch(e => {
  console.error(e.name, e.stack?.split("\n").filter(l => l.includes("check-discovery-back.cjs:")));
  process.exitCode = 1;
});
