// Local --workspace --contacts only. Synthetic employment data. Cookies arrive
// on stdin, never on the command line or in a saved browser profile.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const base = process.argv[2];
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
const [steward, oldSession] = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const target = base + "/fhir/Practitioner/drew/$work-contacts";
const admin = base + "/admin/work-contacts";
const correct = id => base + "/fhir/PractitionerRole/" + id + "/$correct-contact";
const lake = { name: "Lakeview Health", id: "job-17", employer: "lakeview", dates: "Since May 1, 2019" };
const clinic = { name: "Northstar Clinic", id: "job-24", employer: "northstar", dates: "Jul 1, 2024 – Jun 30, 2035" };
const otherRoles = [
  { id: "job-05", employer: "Northstar Clinic", status: "Past", dates: "Apr 1, 2012 – Dec 31, 2017" },
  { id: "job-12", employer: "Cedar Labs", status: "Inactive", dates: "Jan 1, 2018" },
  { id: "job-35", employer: "Cedar Labs", status: "Upcoming", dates: "Jul 1, 2035" },
];
const oldEmail = job => "drew@" + job.employer + ".example.invalid";
const updated = job => "drew.vale@" + job.employer + ".example.invalid";

async function open(browser, width, cookie, picked = "gh-admin") {
  const page = await browser.newPage({ viewport: { width, height: 920 } });
  page.setDefaultTimeout(8000);
  await page.route("**/*", r => new URL(r.request().url()).origin === base ? r.continue() : r.abort());
  await page.addInitScript(person => {
    if (!sessionStorage.getItem("testBoot")) {
      sessionStorage.setItem("testBoot", "1");
      if (person) localStorage.setItem("stoke.person", person);
    }
  }, picked);
  if (cookie) await page.context().addCookies([{ name: "stoke_session", value: cookie, url: base, httpOnly: true }]);
  return page;
}

async function checkPage(page, label) {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert(await page.evaluate(() =>
    !JSON.stringify([localStorage, sessionStorage, history.state, location.href]).includes("example.invalid")));
  if (process.env.CONTACTS_SCREEN)
    await page.screenshot({ fullPage: true, path: process.env.CONTACTS_SCREEN + "-" + label + ".png" });
}

const choose = (page, job) => page.getByRole("button", { name: new RegExp(job.name) });
const email = page => page.getByLabel("New work email");
const reason = page => page.getByLabel("Reason for correction");
const save = page => page.getByText("Save correction", { exact: true });
const visible = (page, text) => page.getByText(text, { exact: true }).waitFor();

async function review(page, id) {
  await page.getByLabel("Find a person by name or account ID").fill("Practitioner/" + id);
  await page.getByRole("button", { name: new RegExp("View employments for .*\\(" + id + "\\)") }).click();
}

async function select(page, job, expected = oldEmail(job)) {
  await choose(page, job).click();
  await visible(page, expected);
  await visible(page, "Drew Vale");
  await visible(page, "Practitioner/drew");
  assert.equal(await email(page).inputValue(), "");
  assert.equal(await reason(page).inputValue(), "");
  const summary = await page.locator(".contact-assignment").innerText();
  for (const part of [job.name, job.dates, "Organization/" + job.employer, "PractitionerRole/" + job.id])
    assert(summary.includes(part));
}

async function edit(browser, width) {
  const page = await open(browser, width, steward);
  const requests = [];
  page.on("request", req => requests.push(req.url()));
  await page.goto(base + "/people/drew");
  const menu = page.locator(".person-trigger");
  await menu.waitFor();
  assert(!requests.includes(base + "/auth/me"));
  await menu.click();
  await page.getByText("Private work contacts", { exact: true }).click();
  await page.waitForURL(admin);
  await page.getByLabel("Find a person by name or account ID").waitFor();
  assert(!requests.includes(target));
  await review(page, "drew");
  await choose(page, lake).waitFor();
  await choose(page, clinic).waitFor();
  // Older terms may sort before current roles in the source. Never merge
  // two roles because they share an employer, or offer an old address.
  const jobs = page.locator(".contact-job");
  assert.equal(await jobs.count(), 2 + otherRoles.length);
  assert.equal(await page.locator(".contact-choice").count(), 2);
  for (const index of [0, 1]) assert((await jobs.nth(index).innerText()).includes("Current"));
  const other = page.getByRole("region", { name: "Other employment records" });
  assert.equal(await other.locator("button, a, input, [role=button]").count(), 0);
  for (const role of otherRoles) {
    const text = await other.locator(".contact-job").filter({ hasText: "PractitionerRole/" + role.id }).innerText();
    for (const part of [role.employer, role.dates, role.status]) assert(text.includes(part));
  }
  assert.equal(await email(page).count(), 0);
  assert(!(await page.locator("main").innerText()).includes("example.invalid"));
  await checkPage(page, "choose-" + width);
  await select(page, clinic);
  await email(page).fill(updated(clinic));
  assert(await save(page).isDisabled());
  await reason(page).fill("Correct spelling in the clinic address");
  assert(await save(page).isEnabled());
  await checkPage(page, "edit-" + width);
  if (width === 390) {
    await page.getByText("Change employment").click();
    await select(page, lake);
    assert(!(await page.locator("main").innerText()).includes(oldEmail(clinic)));
    await page.getByText("Change person").click();
    await review(page, "sam");
    await visible(page, "No employment records are available for this person.");
    assert(!(await page.locator("main").innerText()).includes("example.invalid"));
    await page.getByText("Change person").click();
    await review(page, "drew");
    await select(page, clinic);
    await reason(page).fill("Competing correction");
  }
  return page;
}

async function versions(page, lakeChanged) {
  const reply = await page.request.get(target);
  assert.equal(reply.status(), 200);
  const rows = (await reply.json()).entry.map(item => item.resource);
  assert.equal(rows.length, 2 + otherRoles.length);
  for (const job of otherRoles) {
    const role = rows.find(row => row.id === job.id);
    assert.equal(role.meta.versionId, "1");
    assert(!("telecom" in role));
  }
  for (const job of [lake, clinic]) {
    const role = rows.find(row => row.id === job.id);
    const changed = job === clinic || lakeChanged;
    assert.equal(role.meta.versionId, changed ? "2" : "1");
    assert.equal(role.telecom[0].value, changed ? updated(job) : oldEmail(job));
    assert.equal(role.organization.reference, "Organization/" + job.employer);
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    for (const cookie of [undefined, oldSession]) {
      const denied = await open(browser, 390, cookie);
      const reads = [];
      denied.on("request", req => reads.push(req.url()));
      await denied.goto(admin);
      await denied.getByText(/Only identity stewards can access this page/).waitFor();
      assert(!reads.includes(target));
      const res = await denied.request.get(target, { headers: { "x-stoke-acting-as": "gh-admin" } });
      assert.equal(res.status(), 403);
      await denied.close();
    }
    // Identity stewardship alone does not grant workspace administration.
    const switched = await open(browser, 390, steward, "sam");
    for (const path of ["/api/admin/spaces", "/fhir/Basic/$tracker-rules"]) {
      const response = await switched.request.get(base + path);
      assert.equal(response.status(), 403, path);
    }
    await switched.goto(admin);
    await switched.getByLabel("Find a person by name or account ID").waitFor();
    await switched.getByRole("button", { name: /Test steward · Account/ }).click();
    await switched.getByText("Signed in with GitHub", {exact:true}).waitFor();
    assert.equal(await switched.getByText("Switch account", {exact:true}).count(), 0);
    assert.equal(await switched.evaluate(() => localStorage.getItem("stoke.person")), null);
    const [logout] = await Promise.all([
      switched.waitForResponse(base + "/auth/logout"),
      switched.getByRole("button", {name:"Sign out", exact:true}).click(),
    ]);
    assert.equal(logout.status(), 302);
    assert.equal(new URL(logout.headers().location, base).origin, base);
    await switched.waitForURL(url => url.origin === base && url.pathname === "/", {waitUntil:"domcontentloaded"});
    await switched.locator(".person-trigger").click();
    await switched.getByText("Sign in with GitHub", {exact:true}).waitFor();
    assert.equal((await (await switched.request.get(base + "/auth/me")).json()).user, null);
    assert.equal((await switched.request.get(target)).status(), 403);
    console.log("Signed identity replaced saved demo selection, menu offered sign out and access ended at logout.");
    await switched.close();

    await require("./engine-representation.cjs")({ browser, base, open, steward, checkPage });
    await require("./engine-identity-browser.cjs")({ browser, base, open, steward, oldSession, checkPage });
    const first = await edit(browser, 1366);
    const second = await edit(browser, 390);
    // Keep a third tab on the other employer's original version throughout.
    const independent = await open(browser, 1366, steward);
    await independent.goto(admin);
    await review(independent, "drew");
    await select(independent, lake);
    await email(independent).fill(updated(lake));
    await reason(independent).fill("Correct spelling in the hospital address");

    // Drop the first acknowledgement after commit. Retrying must send the
    // identical packet and return the existing result.
    const attempts = [];
    await first.route(correct(clinic.id), async route => {
      const request = route.request();
      assert.equal(request.headers()["if-match"], 'W/"1"');
      assert(request.headers()["idempotency-key"]);
      assert(!request.headers()["x-stoke-acting-as"]);
      attempts.push([request.headers()["idempotency-key"], request.postData()]);
      if (attempts.length > 1) return route.continue();
      const saved = await route.fetch();
      assert.equal(saved.status(), 200);
      return route.abort();
    });
    await save(first).click();
    await first.getByText("Retry correction", { exact: true }).click();
    await visible(first, "Work email correction saved.");
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    await versions(first, false);
    await save(independent).click();
    await visible(independent, "Work email correction saved.");
    await versions(independent, true);

    await email(second).fill("other@example.invalid");
    const stale = second.waitForResponse(r => r.url() === correct(clinic.id));
    await save(second).click();
    assert.equal((await stale).status(), 412);
    await second.getByText(/This version can no longer be saved/).waitFor();
    await second.getByText("Reload employments", { exact: true }).click();
    await select(second, clinic, updated(clinic));
    await second.context().clearCookies();
    await email(second).fill("other@example.invalid");
    await reason(second).fill("Session expired");
    await save(second).click();
    await visible(second, "Private work contacts are unavailable.");
    assert(!(await second.locator("main").innerText()).includes("example.invalid"));
    await versions(first, true);
    console.log("Two current and three read-only employment roles passed private projection, independent edits, retry, stale edit, reload, picker denial and session loss.");
  } finally {
    await browser.close();
  }
})();
