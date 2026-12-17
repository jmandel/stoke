// Exercise the private full directory fixture. Never log contact data.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const base = process.argv[2];
assert(/^https:\/\/[\w.-]+\.ts\.net:\d+$/.test(base), "Supply tailnet preview origin");

async function check(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 810 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.name));
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    if (!localStorage.getItem("stoke.person")) localStorage.setItem("stoke.person", "u-you");
  });
  await page.goto(base + "/community");
  const field = page.getByRole("searchbox", { name: "Search community" });
  const filters = page.locator(".community-filters");
  const membership = page.getByLabel("HL7 members", { exact: true });
  const unit = page.getByLabel("All groups", { exact: true });
  const result = page.locator('.community-identity a[href="/people/cf-jmandel"]').first();
  const breadcrumb = page.locator('.person-page nav a[href="/community"]');
  async function roundTrip(link, viaBreadcrumb = false) {
    await link.evaluate((a) => a.scrollIntoView({ block: "center" }));
    const read = (a) => ({ top: a.getBoundingClientRect().top, path: a.pathname });
    const before = await link.evaluate(read);
    const url = page.url();
    const query = await field.inputValue();
    await link.click();
    await breadcrumb.waitFor();
    if (viaBreadcrumb) await breadcrumb.click();
    else await page.goBack();
    await filters.waitFor();
    assert.equal(page.url(), url);
    assert((await field.inputValue()) === query, "search lost on return");
    await page.waitForFunction((path) => document.activeElement.pathname === path, before.path);
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    const after = await link.evaluate(read);
    assert.equal(after.path, before.path);
    assert(Math.abs(after.top - before.top) < 5, "row moved from " + before.top + " to " + after.top);
  }
  await filters.waitFor();
  const depth = () => page.evaluate(() => history.length);
  const start = await depth();
  await field.pressSequentially("Mandel");
  await membership.check();
  await unit.selectOption({ label: "FHIR Infrastructure" });
  assert.equal(await depth(), start);
  const shared = page.url();
  assert.equal(new URL(shared).searchParams.get("q"), "Mandel");
  await page.reload();
  await filters.waitFor();
  assert.equal(await field.inputValue(), "Mandel");
  await roundTrip(result);
  assert(await membership.isChecked());
  assert.equal(await unit.inputValue(), "FHIR Infrastructure");
  assert(
    await page.evaluate(
      () => !JSON.stringify([history.state, localStorage, sessionStorage]).includes("Mandel"),
    ),
  );
  await page.locator(".community-orgs button").first().click();
  assert.equal(new URL(page.url()).searchParams.get("view"), "organizations");
  await page.goBack();
  await page.waitForURL(shared);
  assert.equal(await field.inputValue(), "Mandel");
  await page.getByRole("button", { name: "Organizations", exact: true }).click();
  assert.equal(await field.inputValue(), "Mandel");
  await roundTrip(result, true);
  assert(
    (await page.getByRole("button", { name: "Organizations", exact: true }).getAttribute("aria-pressed")) ===
      "true",
  );
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  assert.equal(await field.inputValue(), "");
  assert.equal(page.url(), base + "/community?view=organizations");
  await page.goto(base + "/community?leadership=1");
  await filters.waitFor();
  await field.fill("chair");
  await roundTrip(page.locator(".community-identity a").nth(55));
  await page.reload();
  await filters.waitFor();
  assert.equal(await field.inputValue(), "chair");
  // Use a private lookup for the next round trip. Neither the address nor
  // the matching contact may be serialized into the navigation state.
  const person = page.locator('.community-person:has(.community-identity a):has(a[href^="mailto:"])').first();
  const address = await person.locator('a[href^="mailto:"]').first().textContent();
  assert(address.includes("@"));
  await field.fill(address.trim());
  assert(await page.evaluate(() => !new URL(location.href).searchParams.has("q")));
  assert(
    await page.evaluate(
      (value) => !JSON.stringify([history.state, localStorage, sessionStorage]).includes(value),
      address.trim(),
    ),
  );
  await roundTrip(person.locator(".community-identity a"));
  await page.locator(".person-trigger").click();
  await page.getByText("Switch account", { exact: true }).click();
  await page.getByRole("combobox", { name: "Choose a demo account" }).fill("u-importer");
  await page.locator(".palette-option").first().click();
  await page.locator(".community-access").waitFor();
  assert.equal(await field.inputValue(), "");
  assert.equal(await page.locator(".md-contact").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Community navigation passed at width", width);
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    for (const width of [1370, 390]) await check(browser, width);
  } finally {
    await browser.close();
  }
})();
