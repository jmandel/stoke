// Synthetic tracker with restricted issues, public homes and separately
// provisioned chair authority. The listing is never an authorization grant.
const assert = require("node:assert/strict");
module.exports = async function (browser, root) {
  const pages = [], errors = [];
  async function open(actor, width) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    pages.push(page);
    page.setDefaultTimeout(8000);
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", r => new URL(r.request().url()).origin === root ? r.continue() : r.abort());
    await page.addInitScript(id => localStorage.setItem("stoke.person", id), actor);
    return page;
  }
  async function read(actor, path, status = 200) {
    const res = await fetch(root + "/fhir/" + path, { headers: { "x-stoke-acting-as": actor } });
    assert.equal(res.status, status, actor + " " + path + " " + res.status);
    return res.json();
  }
  const issue = "Task/work-fhir-2";
  const query = id => "Task?responsible-unit=Organization/" + id;
  const matches = bundle => (bundle.entry || []).map(e => e.resource.id);
  const queue = page => page.getByRole("region", { name: "Assigned issues" });
  const link = page => queue(page).locator('a[href="/browse/FHIR-2"]');
  const change = page => page.getByRole("button", { name: "Change responsible group", exact: true });
  const responsible = page => page.locator(".iq-detail .iq-responsible");
  const homeLink = (page, name) => responsible(page).getByRole("link", { name, exact: true });
  async function capture(page, label) {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label + " overflows");
    if (process.env.ROUTING_SCREEN)
      await page.screenshot({ path: process.env.ROUTING_SCREEN + "-" + label + ".png" });
  }
  async function viaRole(page, actor, name, key) {
    if (actor === "drew") {
      await page.goto(root + "/s/PC");
      await page.getByRole("tree").getByRole("link", { name: /Patient Care meeting minutes/ }).click();
      await page.getByRole("heading", { name: "Patient Care meeting minutes" }).waitFor();
      await page.locator('a.folio-byline[href="/people/drew"]').press("Enter");
      await page.waitForURL(root + "/people/drew");
    } else await page.goto(root + "/people/" + actor);
    const roles = page.getByRole("region", { name: "Recorded roles" });
    const home = roles.getByRole("link", { name, exact: true });
    await home.waitFor();
    assert.match(await roles.innerText(), /Co-chair/i);
    assert.equal(await home.getAttribute("href"), "/s/" + key);
    await capture(page, actor);
    await home.click();
    await queue(page).waitFor();
  }
  async function hidden() {
    for (const path of [issue, "PractitionerRole/reported-pc", "Basic/tracker-fhir"]) await read("guest", path, 404);
    for (const path of [query("pc"), query("oo"), "PractitionerRole?practitioner=Practitioner/drew"])
      assert.deepEqual(matches(await read("guest", path)), []);
  }
  async function privateHome() {
    const home = "Group?home-unit=Organization/quality";
    assert.deepEqual(matches(await read("sam", home)), []);
    assert.deepEqual(matches(await read("guest", home)), ["panel"]);
    await read("sam", "Group/panel", 404);
    const visible = Array.from({ length: 7 }, (_, i) => "general-" + (i + 1));
    for (const who of ["sam", "guest", "drew"]) {
      const issues = await read(who, query("quality"));
      const keys = who === "drew" ? [...visible, "work-cda-1", "work-cda-2"] : visible;
      assert.deepEqual(matches(issues).sort(), keys.sort());
      assert.doesNotMatch(JSON.stringify(issues), /Group\/panel|Working panel/);
    }
    const task = await read("sam", "Task/general-1");
    assert.equal(task.extension.find(e => e.url.endsWith("/responsible-unit")).valueReference.reference,
      "Organization/quality");
    assert.doesNotMatch(JSON.stringify(task), /Group\/panel|Working panel/);
    const visitor = await open("sam", 390);
    await visitor.goto(root + "/browse/GEN-1");
    await responsible(visitor).getByText("Quality Council", { exact: true }).waitFor();
    assert.equal(await responsible(visitor).getByRole("link").count(), 0);
    assert.equal(await visitor.locator('a[href^="/s/PANEL"]').count(), 0);
    assert.doesNotMatch(await responsible(visitor).innerHTML(), /Working panel|Group\/panel|PANEL/);
    assert.doesNotMatch(await visitor.locator("body").innerText(), /Working panel/);
    await capture(visitor, "public-unit");
    const member = await open("guest", 390);
    await member.goto(root + "/browse/GEN-1");
    const history = member.getByRole("button", { name: "History", exact: true });
    await history.click();
    const historyUrl = root + "/browse/GEN-1?tab=history";
    await member.waitForURL(historyUrl);
    const quality = homeLink(member, "Quality Council");
    assert.equal(await quality.getAttribute("href"), "/s/PANEL");
    await capture(member, "visible-unit");
    await quality.press("Enter");
    const listing = queue(member);
    await listing.waitFor();
    const homeUrl = member.url();
    assert.equal(homeUrl, root + "/s/PANEL");
    await member.goBack();
    await member.waitForURL(historyUrl);
    await quality.waitFor();
    assert.equal(await history.getAttribute("aria-pressed"), "true");
    await member.goForward();
    await member.waitForURL(homeUrl);

    const links = listing.getByRole("list").getByRole("link");
    await links.nth(4).waitFor();
    const first = await links.allTextContents();
    assert.equal(first.length, 5);
    await listing.getByRole("button", { name: "Next issues" }).click();
    await listing.getByText("Page 2").waitFor();
    await links.nth(1).waitFor();
    const more = await links.allTextContents();
    assert.equal(more.length, 2);
    assert.equal(new Set([...first, ...more]).size, 7);
    for (const text of [...first, ...more]) assert.match(text, /^GEN-/);
    // Returning from an issue must keep the reader's page in this home.
    const detail = await links.first().getAttribute("href");
    await links.first().press("Enter");
    await member.waitForURL(root + detail);
    await quality.waitFor();
    await member.goBack();
    await member.waitForURL(homeUrl);
    await links.nth(1).waitFor();
    assert.deepEqual(await links.allTextContents(), more);
    await listing.getByRole("button", { name: "Previous issues" }).click();
    await links.nth(4).waitFor();
    assert.deepEqual(await links.allTextContents(), first);
    await capture(member, "private-home");
    await listing.getByRole("link", { name: "View all assigned issues" }).click();
    await member.waitForURL(root + "/s/PANEL/issues");
    const rows = member.locator("tr[data-key]");
    await rows.nth(6).waitFor();
    const shown = await rows.evaluateAll(nodes => nodes.map(n => n.dataset.key));
    assert.deepEqual(shown.sort(), visible.map((_, i) => "GEN-" + (i + 1)));
    await capture(member, "assigned-navigator");
    await member.getByRole("link", { name: "Workbench" }).click();
    await member.waitForURL(root + "/issues?*");
    const shared = new URL(member.url());
    assert.match(shared.searchParams.get("q"), /responsible = "?PANEL"?/);
    await member.reload();
    await rows.nth(6).waitFor();
    assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(n => n.dataset.key).sort()), shown);
    await member.goBack();
    await member.waitForURL(root + "/s/PANEL/issues");
    await member.goBack();
    await member.waitForURL(homeUrl);
    await links.nth(4).waitFor();

    // A history entry can outlive its search. Recheck the grant on return
    // and surface an expired cursor without displaying cached issue rows.
    await listing.getByRole("button", { name: "Next issues" }).click();
    await listing.getByText("Page 2").waitFor();
    await links.nth(1).waitFor();
    assert.doesNotMatch(await member.evaluate(() => JSON.stringify(window.history.state)), /_cursor|GEN-/);
    await links.first().press("Enter");
    await quality.waitFor();
    await member.route("**/fhir/Task?_cursor=*", r => r.fulfill({ status: 410 }));
    await member.goBack();
    await listing.getByRole("alert").waitFor();
    assert.equal(await links.count(), 0);
    await listing.getByRole("button", { name: "Reload issues" }).click();
    await links.nth(4).waitFor();
    assert.deepEqual(await links.allTextContents(), first);
  }
  try {
    await privateHome();
    await hidden();
    for (const actor of ["sam", "drew"]) {
      await read(actor, "PractitionerRole/chair-pc", 404);
      assert.deepEqual(matches(await read(actor, query("pc"))), ["work-fhir-2"]);
      assert.deepEqual(matches(await read(actor, query("oo"))), []);
    }
    const oldChair = await open("drew", 1366);
    const nextChair = await open("sam", 390);
    const outsider = await open("guest", 390);
    await viaRole(oldChair, "drew", "Patient Care", "PC");
    await link(oldChair).waitFor();
    await queue(oldChair).getByRole("link", { name: /FHIR-2, Review example FHIR-2, Triaged/ }).waitFor();
    await capture(oldChair, "assigned");
    await viaRole(nextChair, "sam", "Orders & Observations", "OO");
    await queue(nextChair).getByText(/No visible issues/).waitFor();
    await capture(nextChair, "empty");
    const rolesRead = outsider.waitForResponse(r => r.url().includes("/fhir/PractitionerRole?"));
    await outsider.goto(root + "/people/drew");
    assert.equal((await rolesRead).status(), 200);
    assert.equal(await outsider.getByRole("region", { name: "Recorded roles" }).count(), 0);
    // A transport error must not look like an unsupported catalog or an
    // empty queue. Retrying must stay within the guest's original access.
    await outsider.route("**/fhir/metadata", route => route.fulfill({ status: 503 }), { times: 1 });
    await outsider.goto(root + "/s/PC");
    const failedCheck = outsider.getByRole("alert").filter({ hasText: "Couldn’t check for assigned issues" });
    await failedCheck.getByRole("button", { name: "Try again" }).click();
    await queue(outsider).getByText(/No visible issues/).waitFor();
    assert.equal(await link(outsider).count(), 0);
    await link(oldChair).click();
    await change(oldChair).click();
    await oldChair.getByRole("combobox", { name: "New responsible group" }).selectOption("Organization/oo");
    await oldChair.getByRole("button", { name: "Save group", exact: true }).click();
    const destination = homeLink(oldChair, "Orders & Observations");
    await destination.waitFor();
    assert.equal(await destination.getAttribute("href"), "/s/OO");
    await capture(oldChair, "destination");
    await destination.press("Enter");
    await oldChair.waitForURL(root + "/s/OO");
    await oldChair.getByText("Working documents for Orders & Observations.").first().waitFor();
    await link(oldChair).waitFor();
    await oldChair.goBack();
    await oldChair.waitForURL(root + "/browse/FHIR-2");
    await destination.waitFor();
    await link(nextChair).waitFor();
    await capture(nextChair, "transferred");
    await link(nextChair).click();
    await change(nextChair).waitFor();
    await oldChair.goBack();
    await oldChair.waitForURL(root + "/s/PC");
    await queue(oldChair).getByText(/No visible issues/).waitFor();
    await hidden();
    await outsider.goto(root + "/s/OO");
    await queue(outsider).getByText(/No visible issues/).waitFor();
    assert.equal(await link(outsider).count(), 0);
    const task = await read("sam", issue);
    assert.equal(task.meta.versionId, "2");
    assert.equal(task.owner.reference, "Practitioner/drew");
    assert.equal(task.identifier[0].value, "FHIR-2");
    assert.deepEqual(matches(await read("drew", query("pc"))), []);
    assert.deepEqual(matches(await read("sam", query("oo"))), ["work-fhir-2"]);
    await read("drew", issue + "/_history/1");
    await read("guest", issue + "/_history/1", 404);
    // With both the listing and the queue open, revoke Sam's grant. A fresh
    // request alone cannot prove stale content was removed from open tabs.
    const profile = await open("sam", 1366);
    await profile.goto(root + "/people/sam");
    const roles = profile.getByRole("region", { name: "Recorded roles" });
    await roles.waitFor();
    await nextChair.goBack();
    await link(nextChair).waitFor();
    const refreshed = profile.waitForResponse(r => r.url().includes("/fhir/PractitionerRole?"));
    const cleared = nextChair.waitForResponse(r => r.url().includes("/fhir/Task?responsible-unit="));
    const reply = new Promise(resolve => process.stdin.once("data", b => resolve(b.toString().trim())));
    process.stdout.write("revoke\n");
    assert.equal(await reply, "revoked");
    assert.equal((await refreshed).status(), 200);
    assert.equal((await cleared).status(), 200);
    await queue(nextChair).getByText(/No visible issues/).waitFor();
    await roles.waitFor({ state: "detached" });
    assert.equal(await link(nextChair).count(), 0);
    await read("sam", issue, 404);
    await read("sam", issue + "/_history/1", 404);
    assert.deepEqual(matches(await read("sam", query("oo"))), []);
    assert.deepEqual(matches(await read("drew", query("oo"))), ["work-fhir-2"]);
    assert.deepEqual(errors, []);
    console.error("Verified profile, role, visible and hidden homes, queue Back and recovery, transfer, history and live grant revocation across three identities.");
  } catch (error) {
    for (const page of pages) console.error(new URL(page.url()).pathname, (await page.locator("body").innerText()).slice(-620));
    throw error;
  } finally {
    await Promise.all(pages.map(page => page.close()));
  }
};
