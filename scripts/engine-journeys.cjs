const assert = require("node:assert/strict");

// bash scripts/engine-check.sh --workspace --journeys
module.exports = async function journeys(browser, root) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const pages = [], errors = [];
  async function open(actor) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
    pages.push(page);
    page.setDefaultTimeout(10000);
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route =>
      new URL(route.request().url()).origin === root ? route.continue() : route.abort());
    if (actor) await page.addInitScript(id => localStorage.setItem("stoke.person", id), actor);
    await page.goto(root + "/browse/FHIR-1");
    return page;
  }
  const comment = page => page.getByLabel("Add a comment", { exact: true });
  async function post(page, text) {
    await comment(page).fill(text);
    await page.getByRole("button", { name: "Post comment", exact: true }).click();
    await page.locator('section[id^="comment-"]').getByText(text, { exact: true }).waitFor();
  }
  try {
    const author = await open();
    const choose = author.getByRole("button", { name: "Choose account to comment" });
    await choose.waitFor();
    assert.equal(await comment(author).count(), 0);
    await choose.click();
    await author.getByRole("dialog").getByText("Drew Vale", { exact: true }).click();
    // Drop the first committed reply. A live refresh can already show the
    // comment while the composer still has an unacknowledged submission.
    const replies = [];
    await author.route("**/fhir/Communication", async route => {
      if (route.request().method() !== "POST") return route.fallback();
      const saved = await route.fetch();
      const key = route.request().headers()["idempotency-key"];
      replies.push({key, status:saved.status(), id:(await saved.json()).id});
      if (replies.length === 1) return route.abort("failed");
      await route.fulfill({response:saved});
    });
    const message = "Review the example.";
    await comment(author).fill(message);
    await author.getByRole("navigation", {name:"Workspace"}).getByRole("link", {name:"Issues",exact:true}).click();
    await author.waitForURL("**/issues");
    await author.goBack();
    assert.equal(await comment(author).inputValue(), message);
    const send = author.getByRole("button", { name: "Post comment", exact: true });
    await send.click();
    await author.locator('.iq-composer [role="alert"]').waitFor();
    assert.equal(await comment(author).inputValue(), message);
    await send.click();
    await author.waitForFunction(()=>document.querySelector('[aria-label="Add a comment"]')?.value==="");
    const posted = author.locator('section[id^="comment-"]').getByText(message, { exact:true });
    await posted.first().waitFor();
    assert.equal(await posted.count(), 1);
    assert.equal(replies.length,2);
    assert.ok(replies[0].key && replies[0].id && replies[0].status === 201);
    assert.deepEqual(replies[1],replies[0]);
    console.log("Anonymous reader chose an account before composing and recovered a lost comment reply once");

    // Reopen against the issue version advanced by the first comment.
    const subscribed = author.waitForResponse(r =>
      r.url() === root + "/fhir/Subscription" && r.request().method() === "POST" && r.ok());
    await author.reload();
    await subscribed;
    const other = await open("sam");
    await comment(other).waitFor();
    for (const reader of [author, other]) {
      const row = reader.locator("#comment-imported");
      const credit = row.locator("b a");
      await credit.waitFor();
      assert.equal(await credit.getAttribute("href"), "/people/sam");
      assert.equal(await row.locator("small a").getAttribute("href"), "/people/drew");
      assert.equal(await row.getByRole("button", {name:"Edit", exact:true}).count(), reader === author ? 1 : 0);
    }
    console.log("Both readers see the reviewed credit and only the original sender sees Edit");
    await author.getByRole("button", { name: "Propose disposition", exact: true }).click();
    const field = author.getByLabel("Resolution Description", { exact: true });
    const text = "Preserve the time zone.";
    await field.fill(text);
    const detail = url => url.pathname === "/fhir/Task" && url.searchParams.get("identifier") === "FHIR-1";
    await author.route(detail, route => route.abort("failed"));
    await post(other, "Review in progress.");
    const warning = author.getByRole("alert").filter({ hasText: "Showing the last loaded version" });
    await warning.waitFor();
    assert.equal(await field.inputValue(), text);
    await author.unroute(detail);
    await warning.getByRole("button", { name: "Retry" }).click();
    await warning.waitFor({ state: "detached" });
    assert.equal(await field.inputValue(), text);
    // A subsequent access denial must remove the old detail and form.
    await author.route(detail, route => route.fulfill({
      status: 403, json: { resourceType: "OperationOutcome", issue: [{ diagnostics: "Access withdrawn" }] },
    }));
    await post(other, "Review complete.");
    await author.getByRole("alert").filter({ hasText: "Access withdrawn" }).waitFor();
    assert.equal(await field.count(), 0);
    assert.equal(await author.locator(".iq-detail").count(), 0);
    await author.unroute(detail);
    console.log("A live refresh preserved unsaved answers through a dropped read and cleared them on denial");

    const list = root + "/issues?rows=25";
    await author.goto(list);
    const rows = author.locator("tr[data-key]");
    await rows.nth(24).click();
    await author.getByTitle("Next result", { exact: true }).click();
    await author.locator(".iq-preview-bar").getByText(/^26 of /).waitFor();
    await author.getByRole("button", { name: "Back to results", exact: true }).click();
    await author.waitForURL(list);
    await rows.nth(24).waitFor();
    assert.equal(await rows.count(), 25);
    assert.deepEqual(errors, []);
    console.log("Crossing the page boundary and returning restored the original issue list");

    const find = root + "/find?q=example&in=all";
    const projected = ["Composition", "Task"].map(async kind => {
      const response = await author.waitForResponse(r => {
        const url = new URL(r.url());
        return url.pathname === "/fhir/" + kind && url.searchParams.get("_text") === "diagram";
      });
      const params = new URL(response.url()).searchParams;
      assert.equal(response.status(), 200);
      assert.equal(params.get("_stoke-excerpt"), "true");
      assert(!params.get("_elements").split(",").includes(kind === "Task" ? "note" : "text"));
    });
    await Promise.all([...projected, author.goto(root + "/find?q=diagram&in=all")]);
    console.log("Native discovery requested compact page and issue excerpts");
    await author.goto(find);
    const hits = author.locator('.discovery li a[href^="/browse/"]');
    await author.getByRole("button", { name: "Show more issues" }).click();
    await hits.nth(19).waitFor();
    const before = await hits.evaluateAll(links => links.map(a => a.pathname));
    await hits.nth(19).evaluate(a => a.scrollIntoView({ block: "center" }));
    const position = await author.evaluate(() => scrollY);
    await hits.nth(19).click();
    await author.waitForURL(root + before[19]);
    await author.locator(".iq-detail h1").first().waitFor();
    await author.goBack();
    await hits.nth(19).waitFor();
    assert.deepEqual(await hits.evaluateAll(links => links.map(a => a.pathname)), before);
    assert.ok(Math.abs((await author.evaluate(() => scrollY)) - position) <= 2);
    assert.deepEqual(errors, []);
    console.log("Back restored expanded search results, order and scroll position");

    const panel = await open("drew");
    await panel.clock.install();
    const outline = root + "/fhir/Group/panel/$outline";
    const firstTree = panel.waitForResponse(outline);
    await panel.goto(root + "/s/PANEL/pages");
    const initial = await firstTree;
    assert.equal(initial.status(), 200);
    const tag = initial.headers()["etag"];
    assert(tag);
    const searchPages = panel.getByRole("searchbox", {name:"Search pages"});
    await searchPages.waitFor();
    async function revisit() {
      await panel.getByRole("navigation", {name:"Workspace"}).getByRole("link", {name:"Home",exact:true}).click();
      await panel.waitForURL(root + "/");
      await panel.clock.fastForward(16000);
      const response = panel.waitForResponse(outline);
      await panel.goBack();
      return response;
    }
    const unchanged = await revisit();
    assert.equal(unchanged.request().headers()["if-none-match"], tag);
    assert.equal(unchanged.status(), 304);
    await searchPages.waitFor();
    // The HTTP grant test covers real revocation. Here isolate the UI's
    // eviction behavior even if a live reload has not arrived yet.
    await panel.route(outline, route => route.fulfill({status:404, json:{}}));
    await revisit();
    await panel.getByText(/Couldn’t load the pages in PANEL/).waitFor();
    assert.equal(await searchPages.count(), 0);
    assert.equal(await panel.getByText("Panel agenda",{exact:true}).count(), 0);
    assert.deepEqual(errors, []);
    console.log("Unchanged outline reused in memory and evicted after denial");
  } finally {
    await Promise.all(pages.map(page => page.close()));
  }
};
