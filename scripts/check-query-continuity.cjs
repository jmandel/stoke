// Run against the isolated --workspace --mixed --admin --serve fixture.
// STOKE_ORIGIN=http://127.0.0.1:PORT node scripts/check-query-continuity.cjs
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.env.STOKE_ORIGIN;
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox", "--disable-gpu"],
  });
  try {
    const p = await browser.newPage({ viewport: { width: 390, height: 750 }, colorScheme: "dark" });
    p.setDefaultTimeout(8500);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    const sql = "SELECT 42 AS answer",
      title = "Draft 42";
    let writes = 0,
      failure = true,
      saved,
      ballotReads = 0;
    const unavailable = { status: 503, json: { error: "Test outage" } };
    await p.route("**/*", (r) => {
      const req = r.request(),
        url = new URL(req.url());
      if (url.origin !== root) return r.abort();
      if (url.pathname === "/analytics/catalog.json")
        return r.fulfill({
          json: { views: [], reports: [], generation: "fixture", snapshot: "2026-10-10T00:00:00Z" },
        });
      if (url.pathname === "/fhir/Library") {
        if (req.method() === "POST") {
          writes++;
          if (writes === 1) return r.fulfill(unavailable);
          saved = { ...req.postDataJSON(), id: "result" };
          return r.fulfill({ status: 201, json: saved });
        }
        return r.fulfill(failure ? unavailable : { json: { entry: saved ? [{ resource: saved }] : [] } });
      }
      if (url.pathname === "/fhir/Basic/$ballot-roles" && url.searchParams.get("context") === "issue") {
        ballotReads++;
        return r.fulfill(failure ? unavailable : { json: { rows: [], roles: [], eligible: [] } });
      }
      return req.method() === "GET" ? r.continue() : r.abort();
    });
    const btn = (name) => p.getByRole("button", { name, exact: true });
    const editor = p.getByLabel("SQL source", { exact: true });
    const dialog = p.getByRole("dialog", { name: "Save public query" });
    const name = dialog.getByLabel("Query name");
    const start = () => btn("Choose account and keep draft").click();
    const demo = p.getByRole("option", { name: /Demo User/ });
    await p.goto(root + "/analytics?sql=");
    await editor.fill(sql);
    await btn("Queries").click();
    await p.getByText("Couldn’t load saved queries.", { exact: false }).waitFor();
    assert.equal(await p.getByText("No saved queries yet.").count(), 0);
    failure = false;
    await btn("Retry").click();
    await p.getByText("No saved queries yet.").waitFor();
    await p.keyboard.press("Escape");
    assert.equal(await editor.inputValue(), sql);
    await btn("Query actions").click();
    await p.getByText("Save SQL", { exact: true }).click();
    await name.fill(title);
    await start();
    await demo.waitFor();
    await p.keyboard.press("Escape");
    assert.equal(await name.inputValue(), title);
    assert.equal(await editor.inputValue(), sql);

    // A full or unavailable tab store must leave the user in the editor.
    await p.evaluate(() => {
      const write = Storage.prototype.setItem;
      window.restoreStore = () => {
        Storage.prototype.setItem = write;
      };
      Storage.prototype.setItem = function (...args) {
        if (this === sessionStorage) throw new Error("Quota");
        return write.apply(this, args);
      };
    });
    await start();
    await demo.click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await editor.inputValue(), sql);
    await p.evaluate(() => window.restoreStore());
    await start();
    await Promise.all([p.waitForEvent("domcontentloaded"), demo.click()]);
    await btn("Save query").waitFor();
    await editor.waitFor({ state: "attached" });
    assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth));
    assert.equal(await editor.inputValue(), sql);
    assert.equal(await name.inputValue(), title);
    assert.match(await dialog.innerText(), /Saving as Demo User/);
    assert.equal(await p.locator(".an-results").count(), 0);
    assert.equal(writes, 0);
    assert.equal(
      await p.evaluate(() =>
        JSON.stringify([history.state, location.href, localStorage, sessionStorage]).includes("SELECT 42")
      ),
      false
    );
    await btn("Save query").click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await name.inputValue(), title);
    assert.equal(writes, 1);
    await btn("Save query").click();
    await p.waitForURL("**/analytics?report=saved_result");
    await editor.waitFor();
    assert.equal(await editor.inputValue(), sql);
    assert.equal(saved.title, title);
    assert.equal(writes, 2);
    failure = true;
    await p.reload();
    await p.getByRole("alert").filter({ hasText: "Couldn’t load saved queries." }).waitFor();
    assert.equal(await p.getByText(/This query or table is unavailable/).count(), 0);
    failure = false;
    await btn("Retry").click();
    await editor.waitFor();
    assert.equal(await editor.inputValue(), sql);
    await p.goto(root + "/analytics?sql=");
    await editor.fill("SELECT 43");
    // Simulate a different account winning the reload while a handoff for
    // Demo User exists. Ignore and consume that handoff, even on this URL.
    await p.evaluate(() =>
      sessionStorage.setItem(
        "stoke.pendingQuery",
        JSON.stringify({
          demoId: "u-you",
          sql: "SELECT 44",
          title: "A different account",
          url: location.href,
          expires: Date.now() + 60_000,
        })
      )
    );
    await p.locator(".person-trigger").click();
    await btn("Switch account").click();
    await Promise.all([
      p.waitForEvent("domcontentloaded"),
      p
        .getByRole("option")
        .filter({ hasNotText: /Demo User/ })
        .first()
        .click(),
    ]);
    await editor.waitFor();
    assert.equal(await editor.inputValue(), "");
    assert.equal(await dialog.count(), 0);
    assert.equal(await p.evaluate(() => sessionStorage.getItem("stoke.pendingQuery")), null);
    console.log(
      "SQL draft, account selection, publication retry, identity isolation and Library recovery passed"
    );

    for (const suffix of ["", "?round=demo-1"]) {
      failure = true;
      await p.goto(root + "/browse/FHIR-2" + suffix);
      const alert = p.getByRole("alert").filter({ hasText: "Couldn’t check ballot eligibility." });
      await alert.waitFor();
      assert.equal(await alert.getByText("View ballot").count(), suffix ? 1 : 0);
      const before = ballotReads;
      failure = false;
      await alert.getByRole("button", { name: "Retry" }).click();
      await alert.waitFor({ state: "hidden" });
      assert.equal(ballotReads, before + 1);
    }
    assert.deepEqual(errors, []);
    console.log("Issue ballot retries passed with and without a requested round");
  } finally {
    await browser.close();
  }
})();
