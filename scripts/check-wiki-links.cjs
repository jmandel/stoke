// Read-only check against a seeded FHIR-I workspace.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const base = process.env.STOKE_ORIGIN || "http://127.0.0.1:8798";
async function check(browser, width) {
  const mobile = width < 500;
  const p = await browser.newPage({
    viewport: { width, height: 830 }, isMobile: mobile, hasTouch: mobile,
    colorScheme: mobile ? "dark" : "light", serviceWorkers: "block",
  });
  const errors = [];
  p.on("pageerror", e => errors.push(e.message));
  await p.route("**/*", r => {
    const req = r.request();
    if (req.method() !== "GET" || !req.url().startsWith(base + "/")) return r.abort();
    return r.continue();
  });
  const home = base + "/pages/cf-40743450";
  await p.goto(home, {waitUntil:"domcontentloaded"});
  const article = p.locator(".folio-article");
  const people = article.locator('aside a[href^="/people/"]');
  await people.first().waitFor();
  await p.waitForURL(base+"/s/FHIRI");
  const ids = await people.evaluateAll(all => all.map(a => a.pathname.split("/").pop()));
  for (const id of ["cf-grahamegrieve","cat-gino-canessa","cf-jmandel","cat-lloyd-mckenzie","cat-corey-spears","cf-bvdh","cat-richard-ettema"])
    assert.ok(ids.includes(id), id);
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const follow = locator => mobile ? locator.tap() : locator.click();
  if (base === "https://stoke.exe.xyz") {
    const close = p.getByRole("button", {name:"Dismiss simulation notice"});
    if (mobile) {
      const box = await close.boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44);
    }
    await follow(close);
    await close.waitFor({state:"detached"});
    await p.reload({waitUntil:"domcontentloaded"});
    await people.first().waitFor();
    assert.equal(await p.locator(".simulation-notice").count(), 0);
    assert.ok(await p.evaluate(() => Math.abs(parseFloat(document.documentElement.style.getPropertyValue("--topbar")) - document.querySelector(".masthead").offsetHeight) < 1));
  }
  await follow(people.filter({hasText:"Josh Mandel"}).first());
  await p.locator("h1", {hasText:"Josh Mandel"}).waitFor();
  await p.goBack({waitUntil:"domcontentloaded"});
  const minutes = article.locator('td a[href="/p/fhir-structured-data-capture-minutes/40743678"]');
  await follow(minutes.first());
  await p.locator("h1", {hasText:"FHIR Structured Data Capture Minutes"}).waitFor();
  const current = base + "/p/fhir-structured-data-capture-minutes/40743678";
  await p.waitForURL(current);
  await p.goBack({waitUntil:"domcontentloaded"});
  await people.first().waitFor();
  await p.waitForURL(base+"/s/FHIRI");
  await p.goto(base+"/p/previous-title/40743678?activity=history#section", {waitUntil:"domcontentloaded"});
  await p.waitForURL(current+"?activity=history#section");
  assert.deepEqual(errors, []);
  console.log(width, "co-chairs, participant and minutes passed");
  await p.close();
}
(async () => {
  const browser = await chromium.launch({executablePath: "/usr/bin/chromium"});
  try { await Promise.all([390,1366].map(w => check(browser,w))); }
  finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
