// Read-only browser journey. Use a public fixture with a long reported issues list.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const origin = new URL(process.env.STOKE_PROFILE_URL || "http://localhost:8798").origin;

async function check(browser, width) {
  const p = await browser.newPage({ viewport: { width, height: 820 }, colorScheme: "dark", serviceWorkers: "block" });
  p.setDefaultTimeout(12000);
  await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
  await p.routeWebSocket(/.*/, ws => ws.close());
  await p.route("**/*", route => {
    const req = route.request(), url = new URL(req.url());
    if (req.method() !== "GET" || url.origin !== origin) return route.abort();
    return route.continue();
  });
  const failures = [];
  p.on("pageerror", e => failures.push(e.name));
  await p.goto(origin + "/community?q=mandel");
  const link = p.locator('.community-identity a[href="/people/cf-jmandel"]').first();
  await link.click();
  const reported = p.getByRole("button", { name: "Reported issues" });
  await reported.waitFor();
  const depth = () => p.evaluate(() => history.length);
  const before = await depth();
  await reported.click();
  const rows = p.locator(".person-page a.iq-compact");
  await rows.nth(15).waitFor();
  const url = new URL(p.url());
  assert.equal(url.searchParams.get("issues"), "reported");
  assert.equal(await depth(), before);
  await rows.nth(15).evaluate(a => a.scrollIntoView({block: "center"}));
  const { href, top } = await rows.nth(15).evaluate(a => ({ href: a.href, top: a.getBoundingClientRect().top }));
  await rows.nth(15).press("Enter");
  await p.waitForURL(href);
  await p.goBack();
  await p.waitForURL(url.href);
  await p.waitForFunction(h => document.activeElement.href === h, href);
  assert.equal(await reported.getAttribute("aria-pressed"), "true");
  const offset = () => p.evaluate(() => document.activeElement.getBoundingClientRect().top);
  assert.ok(Math.abs(await offset() - top) < 4, "Back restores the selected issue");
  await p.goForward();
  await p.waitForURL(href);
  await p.goBack();
  await p.waitForFunction(h => document.activeElement.href === h, href);
  await p.locator('.person-page nav a[href="/community"]').click();
  await p.waitForURL(origin + "/community?q=mandel");
  await link.waitFor();
  await p.goto(url.href);
  await rows.nth(15).waitFor();
  assert.equal(await reported.getAttribute("aria-pressed"), "true");
  await p.getByRole("button", { name: "Assigned issues" }).click();
  assert.equal(new URL(p.url()).search, "");
  assert.deepEqual(failures, []);
  console.log(width, "profile bookmark, issue, Back, Forward, Community and reset passed");
  await p.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try { for (const width of [390, 1366]) await check(browser, width); }
  finally { await browser.close(); }
})().catch(e => { console.error(e.message.slice(0, 350)); process.exitCode = 1; });
