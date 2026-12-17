// Disposable --workspace --contacts only. No provider credentials or real PII.
const assert = require("node:assert/strict");
module.exports = async function reviews({ browser, base, open, steward, oldSession, checkPage }) {
  const url = base + "/admin/identity";
  const privateForm = base + "/fhir/Task/$identity-review-form";
  const button = (page, name) => page.getByRole("button", { name, exact: true });
  for (const [cookie, who] of [
    [undefined, "gh-admin"],
    [oldSession, "gh-admin"],
  ]) {
    const page = await open(browser, 390, cookie, who);
    await page.goto(url);
    await page.getByText(/Only identity stewards can access this page/).waitFor();
    assert.equal(await page.getByRole("textbox").count(), 0);
    await page.close();
  }
  for (const width of [1366, 390]) {
    // A saved choice must not override the current signed principal.
    const page = await open(browser, width, steward, width === 390 ? "sam" : "");
    const split = width === 390;
    const errors = [],
      reads = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => {
      if (r.url().includes("$identity") || r.url().includes("$request-identity")) {
        reads.push(r.url());
        assert(!r.headers()["x-stoke-acting-as"]);
      }
    });
    await page.goto(base + "/community");
    await page.locator(".person-trigger").click();
    await page.getByText("Identity reviews", { exact: true }).click();
    await page.waitForURL(url);
    await page.getByText(/No pending cases for you/).waitFor();
    assert(reads.includes(base + "/fhir/Task/$identity-reviews"));
    await button(page, "New review").click();
    await button(page, "Review a merge").waitFor();
    if (split) await button(page, "Review a split").click();
    const choose = async (label, id) => {
      await page.getByLabel(label).fill(id);
      await page
        .locator("button.paper-row")
        .filter({ hasText: "Practitioner/" + id })
        .click();
    };
    await choose(split ? "Current account" : "Keep this account", "drew");
    await choose(split ? "Proposed separate account" : "Possible duplicate", "sam");
    await page.getByLabel("Public evidence").fill("Task/feedback");
    await page.getByLabel("Why investigate?").fill("Check original attribution and public task history.");
    await checkPage(page, "identity-form-" + width);
    await button(page, "Check versions").click();
    await button(page, "Open private case").waitFor();
    await page.getByText("Task/feedback/_history/1", { exact: true }).waitFor();
    const path = base + "/fhir/Task/$request-identity-review";
    const attempts = [];
    if (!split)
      await page.route(path, async (route) => {
        attempts.push([route.request().headers()["idempotency-key"], route.request().postData()]);
        if (attempts.length > 1) return route.continue();
        assert.equal((await route.fetch()).status(), 200);
        return route.abort();
      });
    await button(page, "Open private case").click();
    if (!split) {
      await button(page, "Retry submission").click();
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts[0], attempts[1]);
    }
    const impact = page.getByRole("heading", { name: "Account impact" });
    await impact.waitFor();
    const id = await page.locator(".identity-admin code").innerText();
    const table = page.getByRole("table");
    assert.deepEqual(
      await table.getByRole("row").filter({ hasText: "Work contacts" }).locator("td").allTextContents(),
      ["5", "0"]
    );
    assert(!(await page.locator("main").innerText()).includes("example.invalid"));
    assert(reads.includes(privateForm));
    assert.equal(page.url(), url);
    await checkPage(page, "identity-impact-" + width);
    await page.reload();
    const row = page.locator(".identity-row");
    await row.getByText("Awaiting review", { exact: true }).waitFor();
    const rowText = await row.innerText();
    assert(rowText.includes("Drew Vale") && rowText.includes("Sam Park"));
    assert(!rowText.includes("feedback") && !rowText.includes("original attribution") && !rowText.includes(id));
    await checkPage(page, "identity-queue-" + width);
    await row.click();
    await impact.waitFor();
    assert.equal(await page.locator(".identity-admin code").innerText(), id);
    assert(
      !(await page.evaluate(
        (caseId) => JSON.stringify([localStorage, sessionStorage, location.href, history.state]).includes(caseId),
        id
      ))
    );
    const stale = split ? null : await open(browser, width, steward);
    if (stale) {
      await stale.goto(url);
      await button(stale, "Find a case").click();
      await stale.getByLabel("Case ID").fill(id);
      await button(stale, "Open case").click();
      await stale.getByRole("heading", { name: "Account impact" }).waitFor();
      await stale.getByLabel("Next step").selectOption("request");
      await stale.getByLabel("Reason", { exact: true }).fill("Concurrent request should fail.");
    }
    const next = page.getByLabel("Next step");
    await next.selectOption("request");
    await page.getByLabel("Reason", { exact: true }).fill("Please check another record.");
    await button(page, "Request evidence").click();
    await page.getByText("Evidence requested", { exact: true }).waitFor();
    if (stale) {
      const response = stale.waitForResponse((r) => r.url().endsWith("/$request-evidence"));
      await button(stale, "Request evidence").click();
      assert.equal((await response).status(), 412);
      await stale.getByRole("alert").filter({ hasText: "A reviewed version changed" }).waitFor();
      await button(stale, "Last case").click();
      await stale.getByText("Evidence requested", { exact: true }).waitFor();
      await button(stale, "Pending").click();
      await stale.locator(".identity-row").waitFor();
      await stale.context().clearCookies();
      await button(stale, "Refresh").click();
      await stale.getByText(/Only identity stewards can access this page/).waitFor();
      assert.equal(await stale.locator(".identity-row").count(), 0);
      assert(!(await stale.locator("main").innerText()).includes("Drew Vale"));
      await stale.close();
    }
    await button(page, "Pending").click();
    await row.getByText("Evidence requested", { exact: true }).waitFor();
    await row.click();
    await next.selectOption("supply");
    await page.getByLabel("Public evidence").fill("Task/work-fhir-2");
    await page.getByLabel("What does this add?").fill("A second observation for comparison.");
    await button(page, "Check versions").click();
    await button(page, "Submit evidence").click();
    await page.getByText("Awaiting review", { exact: true }).waitFor();
    await page.getByText("Task/work-fhir-2/_history/1", { exact: true }).waitFor();
    await next.selectOption(split ? "withdrawn" : "rejected");
    await page.getByLabel("Reason", { exact: true }).fill("Insufficient independent evidence.");
    await button(page, "Close case").click();
    await page.getByText(split ? "Withdrawn" : "Rejected", { exact: true }).waitFor();
    assert.equal(await impact.count(), 0);
    await button(page, "Pending").click();
    await page.getByText(/No pending cases for you/).waitFor();
    await button(page, "Find a case").click();
    await page.getByLabel("Case ID").fill(id);
    await button(page, "Open case").click();
    await page.getByText(split ? "Withdrawn" : "Rejected", { exact: true }).waitFor();
    assert.equal(page.url(), url);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(
    "Signed merge/split reviews passed version checks, retry, impact, pending queue, reopening, evidence, closure and access controls at 1366px and 390px."
  );
};
