const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.argv[2];
const mixed = process.argv.includes("--mixed");
const endpoint = root + "/api/admin/spaces";
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);

// Keep a second manager's dialog open across a demotion. The stale browser
// must lose write access while keeping the newly assigned read role.
async function delegateSpace(browser, admin, id) {
  const read = async (who, expected) => {
    const res = await fetch(root + "/fhir/Group/" + id, { headers: { "x-stoke-acting-as": who } });
    assert.equal(res.status, expected, who + " space read");
  };
  const manage = async page => {
    const row = page.locator(".sa-row").filter({ hasText: "Planning council" });
    await row.getByRole("button", { name: "Manage access" }).click();
    return page.getByRole("dialog");
  };
  const save = async (page, status = 200) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === endpoint && r.request().method() === "PUT"),
      page.getByRole("button", { name: "Save access" }).click(),
    ]);
    assert.equal(response.status(), status);
    if (status === 200) await page.getByRole("dialog").waitFor({ state: "hidden" });
  };
  const role = "Role for Sam Park";
  const dialog = await manage(admin);
  assert(await dialog.getByLabel("Role for Demo User").isDisabled(), "Last manager must stay");
  assert.equal(await dialog.getByLabel(role).inputValue(), "reader");
  await dialog.getByLabel(role).selectOption("manager");
  await dialog.getByLabel("Verified HL7 members").uncheck();
  await save(admin);
  await read("sam", 200);
  await read("drew", 404);

  const peer = await browser.newPage({ viewport: { width: 390, height: 844 } });
  peer.setDefaultTimeout(6000);
  const errors = [];
  peer.on("pageerror", e => errors.push(e.message));
  try {
    await peer.route("**/*", r => new URL(r.request().url()).origin === root ? r.continue() : r.abort());
    await peer.addInitScript(() => localStorage.setItem("stoke.person", "sam"));
    await peer.goto(root + "/spaces");
    await peer.getByRole("link", { name: "Manage spaces" }).click();
    const mobile = await manage(peer);
    assert.equal(await peer.locator(".sa-row").count(), 1);
    assert.equal(await peer.getByRole("button", { name: "Tracker rules" }).count(), 0);
    assert.equal((await peer.request.get(root + "/fhir/Basic/$tracker-rules", {
      headers: { "x-stoke-acting-as": "sam" },
    })).status(), 403);
    assert(await mobile.getByRole("button", { name: "Public", exact: true }).isDisabled());
    assert.equal(await mobile.getByLabel(role).inputValue(), "manager");
    await mobile.getByLabel("Find a person").fill("Drew");
    await mobile.getByRole("button", { name: /Drew Vale/ }).click();
    await save(peer);
    await read("drew", 200);
    await peer.reload();
    await manage(peer);
    await mobile.getByRole("button", { name: "Remove Drew Vale" }).click();
    await admin.reload();
    await manage(admin);
    assert.equal(await dialog.getByLabel("Role for Drew Vale").inputValue(), "reader");
    await dialog.getByLabel(role).selectOption("reader");
    await save(admin);
    await save(peer, 403);
    await mobile.getByRole("alert").waitFor();
    await peer.reload();
    await peer.getByText(/Space administration is unavailable/).waitFor();
    assert.equal(await peer.locator(".sa-row").count(), 0);
    await read("sam", 200);
    await read("drew", 200);
    assert.deepEqual(errors, []);
  } finally {
    await peer.close();
  }
  await manage(admin);
  await dialog.getByRole("button", { name: "Remove Drew Vale" }).click();
  await save(admin);
  await read("drew", 404);
  console.log("Promoted a reader, granted access on mobile, denied an open save after demotion and retained reads.");
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox", "--disable-gpu", "--renderer-process-limit=3"],
  });
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  page.setDefaultTimeout(5500);
  const session = await page.context().newCDPSession(page);
  const position = async () => (await session.send("Page.getNavigationHistory")).currentIndex;
  const errors = [];
  const broadcasts = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname === "/fhir/$process-message" || url.pathname === "/analytics/view")
      broadcasts.push(req.postData() ?? "");
  });
  page.on("pageerror", (e) => errors.push(e.message));
  const screenshot = async (name) => {
    if (process.env.STOKE_ADMIN_SHOTS)
      await page.screenshot({
        animations: "disabled",
        path: process.env.STOKE_ADMIN_SHOTS + "/" + name + ".png",
      });
  };
  const actor = async (id, path) => {
    await page.evaluate((id) => localStorage.setItem("stoke.person", id), id);
    if (path) await page.goto(root + path);
    else await page.reload();
  };
  try {
    for (const headers of [
      {},
      { "x-stoke-acting-as": "sam" },
      { "x-stoke-acting-as": "u-you", authorization: "Bearer dummy" },
      { "x-stoke-acting-as": "u-you", "sec-fetch-site": "cross-site" },
    ]) {
      const response = await fetch(endpoint, { headers });
      assert.equal(response.status, 403);
    }
    await page.route("**/*", (r) => (new URL(r.request().url()).origin === root ? r.continue() : r.abort()));
    await page.addInitScript(() => {
      if (!localStorage.getItem("stoke.person")) localStorage.setItem("stoke.person", "u-you");
    });
    await page.goto(root + "/spaces");
    await page.getByPlaceholder("Filter spaces").fill("FHIR");
    await page.waitForURL(root + "/spaces?q=FHIR");
    const directory = page.url();
    await page.getByRole("link", { name: "Manage spaces" }).waitFor();
    await page.locator(".person-trigger").click();
    await page.getByRole("button", { name: "Manage spaces", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await page.getByRole("button", { name: "Create space" }).waitFor();
    await screenshot("home");
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshot("directory");
    await page.getByRole("button", { name: "Create space" }).click();
    await screenshot("new");
    await page.setViewportSize({ width: 1366, height: 900 });
    await dialog.getByLabel("Name", { exact: true }).fill("Planning council");
    await dialog.getByLabel("Space key").fill("test");
    if (mixed) {
      await dialog.getByLabel("Find a person").fill("sam");
      await dialog.getByRole("button", { name: /Sam Park/ }).click();
    } else {
      assert.equal(await dialog.getByRole("button", { name: "Restricted" }).isDisabled(), true);
      await dialog.getByText(/Anyone can read/).waitFor();
    }
    await screenshot("create");
    // The create commits on the server, then Back leaves the admin page
    // before the response arrives. Its completion must not edit this URL.
    let resume, committed;
    const delayed = new Promise(done => { resume = done; });
    const saved = new Promise(done => { committed = done; });
    await page.route(endpoint, async route => {
      if (route.request().method() !== "POST") return route.fallback();
      const response = await route.fetch();
      committed(response.status());
      await delayed;
      await route.fulfill({ response });
    });
    try {
      await dialog.getByRole("button", { name: "Create space" }).click();
      assert.ok((await Promise.race([saved, page.waitForTimeout(5500)])) < 300, "Create did not commit");
      await page.goBack();
      await page.getByRole("heading", { name: "Spaces", exact: true }).waitFor();
      assert.equal(page.url(), directory);
    } finally {
      resume();
    }
    await page.getByText("Created TEST", { exact: true }).waitFor();
    assert.equal(page.url(), directory);
    assert.equal(await page.getByPlaceholder("Filter spaces").inputValue(), "FHIR");
    await page.unroute(endpoint);
    await page.goForward();
    const row = page.locator(".sa-row").filter({ hasText: "Planning council" });
    await row.waitFor();
    await screenshot("list");
    const adminIndex = await position();
    const filter = page.getByLabel("Filter spaces", { exact: true });
    for (const width of [390, 1366]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await filter.fill("");
      await filter.pressSequentially("Planning");
      await page.waitForURL(root + "/admin/spaces?q=Planning");
      const bookmark = page.url();
      assert.equal(new URL(bookmark).searchParams.get("q"), "Planning");
      assert.equal(await position(), adminIndex);
      await page.reload();
      assert.equal(await filter.inputValue(), "Planning");
      assert.equal(await page.locator(".sa-row").count(), 1);
      await row.getByRole("link", { name: "Planning council" }).click();
      await page.getByRole("heading", { name: "Pages", exact: true }).waitFor();
      assert.equal(await position(), adminIndex + 1);
      await page.goBack();
      await row.waitFor();
      assert.equal(page.url(), bookmark);
      assert.equal(await filter.inputValue(), "Planning");
      assert.equal(await page.locator(".sa-row").count(), 1);
      await screenshot("back-" + width);
      await page.goBack();
      await page.getByRole("heading", { name: "Spaces", exact: true }).waitFor();
      assert.equal(page.url(), directory);
      await page.goForward();
      await row.waitFor();
      assert.equal(page.url(), bookmark);
    }
    await row.getByRole("link", { name: "Planning council" }).click();
    await page.getByRole("heading", { name: "Pages", exact: true }).waitFor();
    if (mixed) {
      await page.getByText("Read-only", { exact: true }).waitFor();
      assert.equal(await page.locator('a[href*="/pages/new"]').count(), 0);
      await screenshot("read-only");
    } else {
      await page.getByRole("link", { name: "New page", exact: true }).last().waitFor();
    }
    await page.goto(root + "/pages/new?space=TEST");
    if (mixed) {
      await page.getByRole("heading", { name: /Pages are read-only/ }).waitFor();
      assert.equal(await page.locator("form.folio-new").count(), 0);
      assert.deepEqual(broadcasts, []);
    } else {
      await page.getByRole("heading", { name: "Start a page" }).waitFor();
    }
    await page.goto(root + "/admin/spaces");
    await row.waitFor();
    if (mixed) {
      await page.setViewportSize({ width: 390, height: 844 });
      await row.getByRole("button", { name: "Manage access" }).click();
      await dialog.getByRole("button", { name: "Remove Sam Park" }).waitFor();
      await screenshot("mobile");
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
      // A second editor saves while this dialog is still open. The stale
      // dialog must show the conflict and offer a reload without overwriting.
      const headers = { "x-stoke-acting-as": "u-you", "content-type": "application/json" };
      const { spaces } = await (await fetch(endpoint, { headers })).json();
      const {
        id,
        policy: { version, ...policy },
      } = spaces.find((s) => s.key === "TEST");
      const saved = await fetch(endpoint, {
        method: "PUT",
        headers: { ...headers, "if-match": 'W/"' + version + '"' },
        body: JSON.stringify({ id, policy: { ...policy, members: true } }),
      });
      assert.equal(saved.status, 200);
      await dialog.getByRole("button", { name: "Save access" }).click();
      await dialog
        .getByRole("alert")
        .filter({ hasText: /settings changed/ })
        .waitFor();
      await screenshot("conflict");
      await dialog.getByRole("button", { name: "Reload settings" }).click();
      await row.getByText(/Verified HL7 members/).waitFor();
      await page.setViewportSize({ width: 1366, height: 900 });
      await delegateSpace(browser, page, id);
    }
    if (mixed) {
      const fixed = page.locator(".sa-row").filter({ hasText: "FHIR Infrastructure" });
      await fixed.getByRole("button", { name: "View access" }).click();
      assert.ok(await dialog.getByRole("button", { name: "Restricted" }).isDisabled());
      await screenshot("locked");
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
    }
    await actor("sam");
    await page.getByText(/Space administration is unavailable/).waitFor();
    await page.goto(root + "/spaces");
    await page.getByText("Planning council", { exact: true }).first().waitFor();
    assert.equal(await page.getByRole("link", { name: "Manage spaces" }).count(), 0);
    if (mixed) {
      await actor("steward");
      await page.getByRole("link", { name: "Manage spaces" }).click();
      await page.locator(".sa-row").filter({ hasText: "Working panel" }).waitFor();
      assert.equal(await page.locator(".sa-row").count(), 1);
      assert.equal(await page.getByRole("button", { name: "Create space" }).count(), 0);
      await page.getByRole("button", { name: "Manage access" }).click();
      await dialog.getByRole("button", { name: "Remove group committee" }).waitFor();
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await page.goto(root + "/pages/panel-agenda/edit");
      await page.getByRole("heading", { name: "Panel agenda", exact: true }).waitFor();
      assert.ok(!new URL(page.url()).pathname.endsWith("/edit"));
      assert.equal(await page.locator(".folio-studio").count(), 0);
      await page.getByText("Read-only", { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Edit", exact: true }).count(), 0);
      assert.equal(await page.getByRole("button", { name: "Attach file", exact: true }).count(), 0);
      await page.getByRole("link", { name: "Appendix.txt" }).waitFor();
      // Both viewer heartbeats (60 ms) and analytics (350 ms) are delayed.
      await page.waitForTimeout(425);
      await screenshot("restricted-page");
      assert.deepEqual(broadcasts, []);
      await page.goto(root + "/pages/new?space=FHIRI");
      await page.getByRole("heading", { name: "Start a page" }).waitFor();
      assert.equal(await page.locator('option[value="PANEL"]').count(), 0);
      await actor("u-you", "/spaces");
      await page.getByRole("link", { name: "Manage spaces" }).click();
      await row.getByRole("button", { name: "Manage access" }).click();
      await dialog.getByRole("button", { name: "Remove Sam Park" }).click();
      await dialog.getByLabel("Verified HL7 members").uncheck();
      await dialog.getByRole("button", { name: "Save access" }).click();
      await row.getByText("Managers only").waitFor();
      await actor("sam", "/spaces");
      await page.getByRole("heading", { name: "Spaces" }).waitFor();
      assert.equal(await page.getByText("Planning council", { exact: true }).count(), 0);
      await page.goto(root + "/pages/panel-agenda/edit");
      await page.getByRole("heading", { name: "Could not open draft" }).waitFor();
      assert.equal(await page.getByText("Panel agenda", { exact: true }).count(), 0);
      assert.equal(await page.locator(".folio-studio").count(), 0);
      assert.deepEqual(broadcasts, []);
      await actor("u-you", "/spaces");
      await page.getByRole("link", { name: "Manage spaces" }).waitFor();
      const groups = page.locator(".sa-admin .tabs").getByRole("button", { name: /Groups/ });
      const spaces = page.locator(".sa-admin .tabs").getByRole("button", { name: /Spaces/ });
      const action = (name) => dialog.getByRole("button", { name, exact: true });
      // A rule review and its bookmarks should always reflect the engine's policy.
      const rules = page.locator(".sa-admin .tabs").getByRole("button", { name: "Tracker rules" });
      const tracker = page.getByLabel("Tracker", { exact: true });
      const reviewURL = root + "/fhir/Basic/$tracker-rules";
      const before = await position();
      await page.locator(".person-trigger").click();
      const [response] = await Promise.all([
        page.waitForResponse(reviewURL),
        page.getByRole("dialog").getByRole("button", { name: "Tracker rules" }).click(),
      ]);
      assert.equal(response.status(), 200);
      const names = (await response.json()).parameter.filter(p => p.name === "tracker")
        .map(t => t.part.find(p => p.name === "key").valueString);
      await tracker.waitFor();
      assert.deepEqual(await tracker.locator("option").evaluateAll(all => all.map(o => o.value)), names);
      const choice = names.includes("FHIR") ? "FHIR" : names[0];
      await tracker.selectOption(choice);
      assert.equal(new URL(page.url()).searchParams.get("tracker"), choice);
      const index = await position();
      assert.equal(index, before + 1);
      await screenshot("tracker-rules");
      if (process.argv.includes("--routing")) {
        const routing = page.locator(".tr-action").filter({ hasText: "Change responsible group" });
        await routing.getByRole("button").click();
        await routing.getByText("Sam Park", { exact: true }).waitFor();
        await routing.getByText("Patient Care", { exact: true }).waitFor();
        assert.equal(await routing.locator('time[datetime="2099-12-31"]').count(), 2);
        assert.ok(new URL(page.url()).searchParams.get("action"));
      }
      const savedRules = page.url();
      await page.reload();
      await tracker.waitFor();
      assert.equal(await tracker.inputValue(), choice);
      assert.equal(page.url(), savedRules);
      await page.setViewportSize({ width: 390, height: 844 });
      await screenshot("tracker-rules-mobile");
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
      const [fresh] = await Promise.all([page.waitForResponse(reviewURL), page.getByRole("button", { name: "Refresh", exact: true }).click()]);
      assert.equal(fresh.status(), 200);
      if (process.argv.includes("--routing")) await page.locator(".tr-detail").getByText("Sam Park", { exact: true }).waitFor();
      assert.equal(await position(), index);
      await page.setViewportSize({ width: 1366, height: 900 });
      await screenshot("tracker-rules-detail");
      await spaces.click();
      assert.equal(page.url(), root + "/admin/spaces");
      await rules.click();
      await tracker.waitFor();
      await spaces.click();
      // Both creation choices must work on the same mixed-visibility server.
      await page.getByRole("button", { name: "Create space" }).click();
      await dialog.getByLabel("Name", { exact: true }).fill("Open council");
      await dialog.getByLabel("Space key").fill("OPEN");
      await action("Public").click();
      await action("Create space").click();
      const openRow = page.locator(".sa-row").filter({ hasText: "Open council" });
      await openRow.getByText("Public", { exact: true }).waitFor();
      await page.reload();
      await openRow.getByText("Public", { exact: true }).waitFor();
      const openSpaces = await (await fetch(endpoint, { headers: { "x-stoke-acting-as": "u-you" } })).json();
      const openId = openSpaces.spaces.find(s => s.key === "OPEN").id;
      assert.equal((await fetch(root + "/fhir/Group/" + openId)).status, 200);
      await groups.click();
      await page.getByRole("button", { name: "Create group" }).click();
      await dialog.getByLabel("Group name").fill("Council readers");
      await dialog.getByLabel("Find a person").fill("sam");
      await dialog.getByRole("button", { name: /Sam Park/ }).click();
      await screenshot("group");
      await action("Create group").click();
      const group = page.locator(".sa-row").filter({ hasText: "Council readers" });
      await group.getByText("1 member", { exact: true }).waitFor();
      await screenshot("groups");
      await spaces.click();
      const manage = row.getByRole("button", { name: "Manage access" });
      await manage.click();
      await action("Public").click();
      assert.ok(await action("Make public").isDisabled());
      await dialog.getByLabel("Share this space and its history publicly").check();
      await screenshot("public");
      await action("Make public").click();
      await row.getByText("Public", { exact: true }).waitFor();
      const adminHeaders = { "x-stoke-acting-as": "u-you" };
      const { spaces: items } = await (await fetch(endpoint, { headers: adminHeaders })).json();
      const target = root + "/fhir/Group/" + items.find((s) => s.key === "TEST").id;
      const check = async (who, status) =>
        assert.equal((await fetch(target, { headers: who ? { "x-stoke-acting-as": who } : {} })).status, status);
      await check("", 200);
      await manage.click();
      await action("Restricted").click();
      await dialog.getByRole("button", { name: /Council readers/ }).click();
      await screenshot("restrict");
      await action("Make restricted").click();
      await row.getByText(/1 group/).waitFor();
      await check("", 404);
      await check("sam", 200);
      await groups.click();
      await group.getByRole("button", { name: "Edit members" }).click();
      await action("Remove Sam Park").click();
      await action("Save group").click();
      await group.getByText("0 members", { exact: true }).waitFor();
      await check("sam", 404);
      const searchGroups = page.getByLabel("Filter groups", { exact: true });
      const groupIndex = await position();
      await searchGroups.pressSequentially("Council");
      await page.waitForURL(url => url.searchParams.get("q") === "Council");
      const bookmark = page.url();
      assert.equal(new URL(bookmark).searchParams.get("view"), "groups");
      assert.equal(await position(), groupIndex);
      await group.getByRole("button", { name: "Edit members" }).click();
      await dialog.getByLabel("Find a person").fill("person@example.test");
      assert.equal(page.url(), bookmark);
      await action("Cancel").click();
      await page.reload();
      assert.equal(await searchGroups.inputValue(), "Council");
      await group.getByText("0 members", { exact: true }).waitFor();
      await screenshot("group-bookmark");
      // A manager following a group bookmark can manage a space but cannot
      // see workspace groups. Never apply a group name to their space list.
      await page.locator(".person-trigger").click();
      await dialog.getByRole("button", { name: "Switch account" }).click();
      await dialog.getByRole("combobox").fill("Policy Steward");
      await Promise.all([
        page.waitForEvent("load"),
        dialog.getByRole("option", { name: /Policy Steward/ }).click(),
      ]);
      await page.getByText("Group management is unavailable for this account.").waitFor();
      assert.equal(await rules.count(), 0);
      assert.equal(await page.locator(".sa-row").count(), 0);
      assert.equal(await filter.count(), 0);
      assert.equal(await searchGroups.count(), 0);
      await screenshot("manager-bookmark");
      await page.getByRole("button", { name: "View spaces" }).click();
      await page.locator(".sa-row").filter({ hasText: "Working panel" }).waitFor();
      assert.equal(await page.locator(".sa-row").count(), 1);
      assert.equal(page.url(), root + "/admin/spaces");
      assert.equal(await position(), groupIndex);
      await page.goBack();
      await page.waitForURL(root + "/spaces");
    }
    assert.deepEqual(errors, []);
    console.log("Space administration and identity switch verified", mixed ? "scoped" : "public");
  } catch (e) {
    await screenshot("fail").catch(() => {});
    console.error(
      (
        await page
          .locator("body")
          .innerText()
          .catch(() => "")
      ).slice(-950),
      errors
    );
    throw e;
  } finally {
    await browser.close();
  }
})();
