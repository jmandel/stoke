// Use /s/KEY for a space home. Its page permalink can change to the home URL while the browser is following the author.
// Read-only release check. Obtain names and expected roles from the build.
// The fixture must have a distinctive display name, a role and a listing.
const { chromium } = require("playwright-core");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const assert = require("node:assert/strict");
const { sites } = require("../deploy/ingestion.json");
const [run, site, minutes, id, recorded = id] = process.argv.slice(2);
assert(Object.hasOwn(sites, site) && /^\/(?:p\/[a-z0-9-]+\/\d+|s\/[a-zA-Z0-9_-]+)$/.test(minutes) && /^[a-zA-Z0-9.-]+$/.test(id));
const { origin, audience } = sites[site];
if (recorded !== id) {
  const index = JSON.parse(readFileSync(join(run, site, "profiles", "_index.json"), "utf8"));
  assert(/^cf-[a-zA-Z0-9.-]{1,61}$/.test(recorded) && index.find(p => p.id === id)?.redirectFrom?.includes(recorded),
    "Expected a reviewed byline navigation in this release");
}
const bundle = JSON.parse(readFileSync(join(run, site, "profiles", id + ".json"), "utf8"));
const resources = bundle.entry.map(e => e.resource);
const name = resources.find(r => r.resourceType === "Practitioner" && r.id === id)?.name[0].text;
const roles = resources.filter(r => r.resourceType === "PractitionerRole");
assert(name && roles.length && resources.some(r => r.resourceType === "List"));
const profile = "/people/" + id;
// Both imported pages credit an unresolved first author. Only the second
// has a named publisher. Check the byline against the original FHIR record.
async function checkImportedBylines(page) {
  async function resource(path) {
    const response = await page.request.get(origin + "/fhir/" + path, { maxRedirects: 0 });
    assert.equal(response.status(), 200);
    return response.json();
  }
  for (const [pageId, named] of [[29753670, false], [29753676, true]]) {
    const source = await resource("Composition/cf-" + pageId);
    assert.equal(source.meta.versionId, "1", "Imported byline fixture was edited. Review the fixture.");
    const publisher = source.attester.find(a => a.mode === "official").party.reference;
    const author = source.author[0].reference;
    for (const ref of [author, publisher]) assert.match(ref, /^Practitioner\/cf-[a-zA-Z0-9.-]+$/);
    const placeholder = await resource(author);
    assert.equal(placeholder.active, false);
    assert.match(placeholder.name[0].text, /^Unknown User \(.+\)$/);
    await page.goto(origin + "/p/page/" + pageId);
    const credit = page.locator(".folio-credit");
    const byline = credit.locator("a.folio-byline");
    if (named) {
      assert.notEqual(publisher, author);
      assert.equal(await byline.getAttribute("href"), publisher.replace("Practitioner/", "/people/"));
    } else {
      assert.equal(publisher, author);
      await credit.getByText("Author unavailable", { exact: true }).waitFor();
      assert.equal(await byline.count(), 0);
    }
    await page.goto(origin + "/people/" + placeholder.id);
    await page.getByRole("heading", { name: "Profile unavailable", exact: true }).waitFor();
    assert.equal(await page.locator(".person-page").count(), 0);
  }
}
async function check(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 810 }, serviceWorkers: "block" });
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on("pageerror", e => errors.push(e.name));
  page.on("response", r => {
    const path = new URL(r.url()).pathname;
    if (r.status() >= 400 && /^\/fhir\/(PractitionerRole|List|OrganizationAffiliation)$/.test(path)) errors.push([path,r.status()]);
  });
  await page.routeWebSocket(/.*/, ws => ws.close());
  await page.route("**/*", route => {
    const req = route.request();
    return req.method() === "GET" && new URL(req.url()).origin === origin ? route.continue() : route.abort();
  });
  await page.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
  async function view() {
    await page.waitForURL(origin + profile);
    const root = page.locator(".person-page");
    await root.getByRole("heading", { name, exact: true }).waitFor();
    for (const r of roles) {
      // The affiliation section labels the relationship once above the rows.
      const rows = root.locator(".pp-role").filter({ hasText: r.organization.display });
      const row = r.code[0].text === "Affiliation"
        ? root.locator("section").filter({ has: page.getByRole("heading", { name: "Affiliations", exact: true }) })
          .locator(".pp-role").filter({ hasText: r.organization.display })
        : rows.filter({ hasText: r.code[0].text });
      await row.first().waitFor();
    }
    await root.getByRole("heading", { name: /^(Membership|Directory listings?)$/ }).first().waitFor();
    for (const [system, label, protocol] of [["email","Email","mailto:"],["phone","Phone","tel:"]]) {
      const values = resources[0].telecom?.filter(t=>t.system===system) ?? [];
      const contacts = root.locator(".pp-contacts");
      const redacted = values.some(t=>t.value==="REDACTED");
      assert.equal(await contacts.getByRole("group",{name:label,exact:true}).count(), redacted ? 1 : 0);
      // Local phone numbers without a reliable country code render as text.
      const plain = system === "phone" ? await contacts.locator("a:not([href])").allTextContents() : [];
      for (const label of plain)
        assert(values.some(t => t.value !== "REDACTED" && t.value.replace(/^[A-Z]{3}\s+(?=\+)/, "").trim() === label.trim()),
          "Unexpected plain phone");
      const linked = await contacts.locator('a[href^="' + protocol + '"]').count();
      assert.equal(linked + plain.length, values.filter(t => t.value !== "REDACTED").length);
    }
    if (audience === "public") assert.equal(await root.locator('a[href^="mailto:"],a[href^="tel:"]').count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }

  await page.goto(origin + minutes);
  const byline = page.locator(".folio-credit a.folio-byline");
  assert.equal(await byline.getAttribute("href"), "/people/" + recorded);
  const before = page.url();
  await byline.click();
  await view();
  await page.goBack();
  await page.waitForURL(before);
  assert.equal(await byline.getAttribute("href"), "/people/" + recorded);

  await checkImportedBylines(page);
  // The original Confluence export includes a nameless inactive account.
  // A bookmark must never turn that reference into a searchable person.
  await page.goto(origin + "/people/cf-unknown");
  await page.getByRole("heading", { name: "Profile unavailable", exact: true }).waitFor();
  assert.equal(await page.locator(".person-page").count(), 0);
  await page.getByRole("link", { name: /Browse Community/ }).click();
  const field = page.getByRole("searchbox", { name: "Search community" });
  await field.fill("Unknown");
  await page.waitForURL(url => url.searchParams.get("q") === "Unknown");
  // Real names and organization labels can also contain this word.
  // Empty organization cells are hidden on narrow screens.
  await page.locator(".community-person .community-orgs, p:text('No matches.')").first().waitFor({ state: "attached" });
  assert.equal(await page.locator(".community-identity strong")
    .filter({ hasText: /^Unknown(?: User \([^()]+\))?$/i }).count(), 0);
  await field.fill(name);
  const link = page.locator('.community-identity a[href="' + profile + '"]');
  // The early workspace-only result can move when membership data arrives.
  await page.locator(".community-person .community-orgs").first().waitFor();
  await link.waitFor();
  assert.equal(await page.locator(".community-person").count(), 1);
  const url = page.url();
  assert.equal(new URL(url).searchParams.get("q"), name);
  await link.evaluate(el => el.addEventListener("click", () => {
    sessionStorage.setItem("test-click-top", String(el.getBoundingClientRect().top));
  }, { once: true, capture: true }));
  await link.click();
  await view();
  await page.goBack();
  await page.waitForURL(url);
  assert.equal(await field.inputValue(), name);
  await page.waitForFunction(path => document.activeElement.pathname === path, profile);
  assert(await link.evaluate(a => {
    const top = sessionStorage.getItem("test-click-top");
    return top !== null && Math.abs(a.getBoundingClientRect().top - Number(top)) < 5;
  }));
  assert.deepEqual(errors, []);
  await page.close();
  console.log(site, width, "minutes, role, directory, search and Back passed");
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    for (const width of [1366, 390]) await check(browser, width);
  } finally {
    await browser.close();
  }
})().catch(e => {
  console.error("Author journey failed", site, e.name, e.stack?.split("\n").filter(l => l.includes("community-author.cjs:")));
  process.exitCode = 1;
});
