// Private, anonymous browser check. Never print imported fields, URLs or screenshots.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.argv[2];
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
const { unit, name, homeKey, total, rows, otherKey, profile, restrictedExamples } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const home = "/s/" + encodeURIComponent(homeKey);
const route = row => "/browse/" + encodeURIComponent(row.key);
let stage = "Chromium startup";

async function journey(browser, width, offset) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, locale: "en-US", serviceWorkers: "block" });
  page.setDefaultTimeout(10000);
  await page.route("**/*", r => new URL(r.request().url()).origin === root ? r.continue() : r.abort());
  let failed = false;
  page.on("pageerror", () => { failed = true; });
  const issue = rows[offset];
  const group = page.locator(".iq-detail .iq-responsible a");
  const listing = page.getByRole("region", { name: "Assigned issues" });
  const links = listing.locator('a[href^="/browse/"]');
  async function scoped(action) {
    const [response] = await Promise.all([
      page.waitForResponse(r => {
        const url = new URL(r.url());
        return url.pathname === "/fhir/Task" && url.searchParams.get("responsible-unit") === unit;
      }), action(),
    ]);
    assert(response.ok());
  }
  async function detail() {
    stage = "issue detail";
    await page.waitForURL(root + route(issue));
    await page.waitForFunction(label => document.querySelector(".iq-detail .iq-responsible a")?.textContent.trim() === label, name);
    assert.equal(await group.getAttribute("href"), home);
    assert.equal(await page.locator(".iq-detail h1").first().textContent(), issue.summary);
    assert.equal(await page.locator(".iq-placement .iq-state").textContent(), issue.state);
    assert.equal(await page.getByRole("button", { name: "Change responsible group" }).count(), 0);
  }
  async function queue(start) {
    stage = "assigned queue";
    const expected = rows.slice(start, start + 5);
    await links.nth(expected.length - 1).waitFor();
    assert.deepEqual(await links.evaluateAll(nodes => nodes.map(a => [
      a.getAttribute("href"), a.querySelector(".assigned-summary").textContent, a.querySelector(".assigned-state").textContent,
    ])), expected.map(row => [route(row), row.summary, row.status]));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  for (const example of restrictedExamples) {
    stage = "public issue with a restricted official home";
    await page.goto(root + route(example));
    const responsibility = page.locator(".iq-detail .iq-responsible");
    await responsibility.getByText(example.name, {exact:true}).waitFor();
    assert.equal(await responsibility.getByRole("link").count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  stage = "scoped discovery";
  const find = q => scoped(() => page.goto(root + "/find?" + new URLSearchParams({ q, in: "issues", space: homeKey })));
  if (otherKey && !offset) {
    await find(otherKey);
    await page.getByText("No visible results", { exact: true }).waitFor();
  }
  await find(issue.key);
  const hit = page.locator('.discovery a[href^="/browse/"]');
  assert.equal(await hit.getAttribute("href"), route(issue));
  await hit.press("Enter");
  await detail();
  stage = "official home";
  await scoped(() => group.press("Enter"));
  await queue(0);
  // A space with no published homepage redirects to its Pages directory.
  const url = page.url();
  assert(url === root + home || url === root + home + "/pages");
  if (offset) {
    await listing.getByRole("button", { name: "Next issues" }).press("Enter");
    await listing.getByText("Page 2").waitFor();
    await queue(offset);
  }
  await links.first().press("Enter");
  await detail();
  await page.goBack();
  await page.waitForURL(url);
  await queue(offset);

  stage = "assigned issues navigator";
  await scoped(() => listing.getByRole("link", { name: /View all assigned issues/ }).press("Enter"));
  await page.waitForURL(root + home + "/issues");
  const table = page.locator(".iq-table tr[data-key]");
  await table.nth(rows.length - 1).waitFor();
  assert.equal(await page.locator(".iq-tools [role=status] strong").textContent(), total.toLocaleString("en-US"));
  assert.deepEqual(await table.evaluateAll((nodes, n) => nodes.slice(0, n).map(tr =>
    [tr.dataset.key, tr.querySelector(".iq-state").textContent]), rows.length), rows.map(r => [r.key, r.status]));
  await page.goBack();
  await page.waitForURL(url);
  await queue(offset);
  await page.goBack();
  await detail();
  assert(!failed);
  await page.close();
}

// Only the isolated profile context simulates the directory proxy. Chromium
// maps its reserved test name to the same disposable loopback server.
const profileHost = "snapshot.test.ts.net";
const profileRoot = root.replace("127.0.0.1", profileHost);
async function profileJourney(browser, width) {
  stage = "minutes byline";
  const { actor, minutesPath, person, name, office, affiliation, chair, homeKey, unit, issueKey, listingOnly } = profile;
  const origin = profileRoot;
  assert(/^\/(pages|p)\//.test(minutesPath) && new URL(minutesPath, origin).origin === origin);
  const personPath = "/people/" + encodeURIComponent(person);
  const homePath = "/s/" + encodeURIComponent(homeKey);
  const page = await browser.newPage({
    viewport: { width, height: 900 }, locale: "en-US", serviceWorkers: "block",
    extraHTTPHeaders: { "tailscale-user-login": "reader@example.invalid" },
  });
  page.setDefaultTimeout(10000);
  await page.route("**/*", r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
  await page.addInitScript(id => localStorage.setItem("stoke.person", id), actor);
  let failed = false;
  page.on("pageerror", () => { failed = true; });
  const byline = page.locator(".folio-credit a.folio-byline");
  const roles = page.getByRole("region", { name: "Recorded roles" });
  const chairRow = roles.locator(".pp-role").filter({ has: page.locator('strong a[href="' + homePath + '"]') });
  const homeLink = chairRow.locator("strong a");
  const assignment = page.getByRole("region", { name: "Assigned issues" })
    .locator('a[href="/browse/' + encodeURIComponent(issueKey) + '"]');
  async function checkWidth() {
    stage += " layout at " + width + "px";
    assert(await page.evaluate(async () => {
      await document.fonts.ready;
      return Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) <= innerWidth;
    }));
  }
  async function checkProfile() {
    stage = "office, affiliation and co-chair";
    await page.waitForURL(origin + personPath);
    await roles.getByText(office, { exact: true }).waitFor();
    assert.equal(await page.locator(".pp-identity h1").textContent(), name);
    await chairRow.getByText(chair, { exact: true }).waitFor();
    assert.equal(await roles.getByText(chair, { exact: true }).count(), 1);
    stage = "profile portrait";
    const portrait = page.locator(".pp-identity img[src^='data:image/png']");
    await portrait.waitFor();
    await portrait.evaluate(img => img.decode());
    const personPage = page.locator(".person-page");
    const heading = page.getByRole("heading", { name: "Membership", exact: true });
    if (listingOnly) {
      stage = "directory listing without a membership claim";
      // The office card also names a directory source. Match the listing
      // label and the organization together in their own section.
      const listing = personPage.locator("section").filter({
        has: page.getByRole("heading", { name: "Directory listing", exact: true }),
      });
      await listing.getByText(affiliation, { exact: true }).waitFor();
      assert.equal(await heading.count(), 0);
      assert.equal(await personPage.locator("[aria-labelledby=profile-memberships]").count(), 0);
    } else {
      stage = "membership affiliation";
      const membership = personPage.locator("section").filter({ has: heading });
      const designation = membership.locator(".pp-role").filter({ has: page.getByText(affiliation, { exact: true }) });
      await designation.getByText(/^Member · /).waitFor();
      assert.equal(await designation.count(), 1);
    }
    stage = "profile";
    await checkWidth();
  }
  await page.goto(origin + minutesPath);
  assert.equal(await byline.getAttribute("href"), personPath);
  const minutes = page.url();
  await checkWidth();
  stage = "profile reads";
  const [preview, records, listings] = await Promise.all([
    page.waitForResponse(r => {
      const url = new URL(r.url());
      return url.pathname === "/fhir/Practitioner/$profile" && url.searchParams.get("id") === person && !url.searchParams.has("_elements");
    }),
    page.waitForResponse(r => {
      const url = new URL(r.url());
      return url.pathname === "/fhir/PractitionerRole" && url.searchParams.get("practitioner") === "Practitioner/" + person;
    }),
    listingOnly && page.waitForResponse(r => {
      const url = new URL(r.url());
      return url.pathname === "/fhir/List" && url.searchParams.get("item") === "Practitioner/" + person;
    }),
    byline.press("Enter"),
  ]);
  assert(preview.ok() && records.ok());
  if (listingOnly) {
    stage = "authorized directory listing";
    assert(listings.ok() && (await listings.json()).entry.some(({ resource: r }) =>
      r.resourceType === "List" && r.status === "current" && r.mode === "snapshot" &&
      r.entry?.some(e => !e.deleted && e.item?.reference === "Practitioner/" + person)));
  }
  assert((await records.json()).entry.some(({ resource: r }) =>
    r.practitioner?.reference === "Practitioner/" + person && r.organization?.reference === unit && r.code?.[0]?.text === chair));
  await checkProfile();
  stage = "co-chair home";
  await homeLink.press("Enter");
  await assignment.waitFor();
  const homeUrl = page.url();
  assert(homeUrl === origin + homePath || homeUrl === origin + homePath + "/pages");
  await checkWidth();
  stage = "co-chair assigned issue";
  await assignment.press("Enter");
  await page.waitForURL(origin + "/browse/" + encodeURIComponent(issueKey));
  assert.equal(await page.locator(".iq-detail .iq-responsible a").getAttribute("href"), homePath);
  stage = "return to home";
  await page.goBack();
  await page.waitForURL(homeUrl);
  await assignment.waitFor();
  await page.goBack();
  await checkProfile();
  stage = "return to minutes";
  await page.goBack();
  await page.waitForURL(minutes);
  assert.equal(await byline.getAttribute("href"), personPath);
  assert(!failed);
  await page.close();
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: profile ? ["--no-proxy-server", "--disable-background-networking",
      // The wiki uses Web Crypto. Limit the secure-context exception to this local port.
      "--unsafely-treat-insecure-origin-as-secure=" + profileRoot,
      "--host-resolver-rules=MAP " + profileHost + " 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] : [],
  });
  try {
    await journey(browser, 1366, 0);
    await journey(browser, 390, 5);
    if (restrictedExamples.length)
      console.log("Confirmed visible responsibility without private home links for", restrictedExamples.length, "units at both widths.");
    console.log("Verified imported issue discovery, responsible home, queue, navigator and Back on desktop and mobile.");
    if (profile) {
      await profileJourney(browser, 1366);
      await profileJourney(browser, 390);
      console.log("Verified minutes byline, office, affiliation, co-chair, assigned issue and Back on desktop and mobile.");
    }
  } finally {
    await browser.close();
  }
})().catch(() => {
  console.error("Browser check failed during " + stage);
  process.exitCode = 1;
});
