const assert = require("node:assert/strict");
module.exports = async function (browser, root) {
  const pages = [];
  async function open(width, text, actor) {
    const vote = actor === "drew";
    const page = await browser.newPage({ viewport: { width, height: 820 } });
    pages.push(page);
    page.setDefaultTimeout(5000);
    await page.route("**/*", (r) => (new URL(r.request().url()).origin === root ? r.continue() : r.abort()));
    await page.addInitScript((id) => localStorage.setItem("stoke.person", id), actor);
    await page.goto(root + "/browse/FHIR-2");
    await page
      .locator(".iq-move-anchor, button")
      .filter({ hasText: /Propose disposition|More actions/ })
      .first()
      .waitFor();
    const action = page
      .locator("button")
      .filter({ hasText: vote ? /Resolve: change required/ : /Propose disposition/ })
      .first();
    if (!(await action.isVisible())) await page.getByText("More actions", { exact: true }).click();
    await action.click();
    const form = page.locator(".iq-form");
    await form.getByLabel(vote ? "Resolution" : "Proposed disposition", { exact: true }).selectOption({ label: "Persuasive" });
    await form.getByLabel(vote ? "Resolution Description" : "Rationale", { exact: true }).fill(text);
    if (vote) {
      for (const [label, value] of Object.entries({
        "Vote mover": "Sam Park",
        "Vote seconder": "Drew Vale",
        For: "7",
        Against: "1",
        Abstain: "0",
        "Vote Date": "2026-11-02",
      }))
        await form.getByLabel(label, { exact: true }).fill(value);
    }
    return page;
  }
  async function save(page, status, version) {
    const response = page.waitForResponse((r) => r.url().endsWith("/$transition"));
    await page.getByText(/^Save (proposal|resolution)$/, { exact: true }).click();
    const result = await response;
    assert.equal(result.request().headers()["if-match"], 'W/"' + version + '"');
    assert.equal(result.status(), status, await result.text());
  }
  try {
    const [scribe, other] = await Promise.all([
      open(390, "Keep this answer", "drew"),
      open(1366, "Updated wording", "sam"),
    ]);
    await save(other, 200, 1);
    await save(scribe, 412, 1);
    const panel = scribe.locator(".iq-revision");
    await panel.getByText("Updated wording", { exact: true }).waitFor();
    assert(await scribe.getByText("Save resolution", { exact: true }).isDisabled());
    assert(await panel.evaluate((e) => e.scrollWidth <= e.clientWidth));
    await panel.getByRole("button").click();
    assert.equal(
      await scribe.getByLabel("Resolution Description", { exact: true }).inputValue(),
      "Keep this answer"
    );
    assert.equal(await scribe.getByLabel("For", { exact: true }).inputValue(), "7");
    // Commit once, then lose only the response at the network boundary.
    let original;
    await scribe.route(
      "**/Task/work-fhir-2/$transition",
      async (route) => {
        const result = await route.fetch();
        original = {
          status: result.status(),
          key: route.request().headers()["idempotency-key"],
          body: route.request().postData(),
        };
        await route.abort("failed");
      },
      { times: 1 }
    );
    await scribe.getByText("Save resolution", { exact: true }).click();
    await scribe.getByText(/Could not confirm the save/).waitFor();
    assert.equal(original.status, 200);
    assert(original.key);
    const retry = scribe.waitForRequest((r) => r.url().endsWith("/$transition"));
    await save(scribe, 200, 2);
    assert.equal((await retry).headers()["idempotency-key"], original.key);
    assert.equal((await retry).postData(), original.body);
    await scribe.getByText("Keep this answer", { exact: true }).first().waitFor();
    console.log("Resolution raced a proposal: HTTP 412, review and explicit resubmission on v2");
  } catch (e) {
    for (const p of pages) console.error((await p.locator("body").innerText()).slice(0, 1200));
    throw e;
  } finally {
    await Promise.all(pages.map((p) => p.close()));
  }
};
