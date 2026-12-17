const assert = require("node:assert/strict");

module.exports = async function (browser, root) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const errors = [];
  async function open(person, width) {
    const p = await browser.newPage({ viewport: { width, height: 740 }, hasTouch: width < 840 });
    p.setDefaultTimeout(8000);
    p.on("pageerror", e => errors.push(e.message));
    await p.route("**/*", r => new URL(r.request().url()).origin === root ? r.continue() : r.abort());
    await p.addInitScript(id => localStorage.setItem("stoke.person", id), person);
    await p.goto(root + "/spaces");
    await p.locator("main").getByText("FHIR Infrastructure", { exact: true }).waitFor();
    return p;
  }
  const preferences = response => response.url().startsWith(root + "/fhir/Basic/pref-");
  const p = await open("drew", 1366);
  const menu = p.getByRole("dialog", { name: "Spaces" });
  const filter = menu.getByLabel("Filter spaces");
  const links = menu.locator(".space-options a");
  const codes = () => menu.locator(".space-options small").allTextContents();
  const title = "FHIR Infrastructure";
  const restricted = process.argv.includes("--mixed") ? ["PANEL"] : [];
  try {
    await p.getByTitle("Switch space").click();
    await links.first().waitFor();
    assert.deepEqual(await codes(), ["CDS", "FHIRI", ...restricted]);
    await filter.press("ArrowDown");
    await p.keyboard.press("ArrowDown");
    assert.equal(await links.nth(1).evaluate(a => a === document.activeElement), true);
    await p.keyboard.press("Tab");
    const saved = p.waitForResponse(r => preferences(r) && r.request().method() === "PUT");
    await p.keyboard.press("Space");
    const created = await saved;
    assert(created.ok(), await created.text());
    await menu.getByTitle("Unpin " + title, { exact: true }).waitFor();
    assert.deepEqual(await codes(), ["FHIRI", "CDS", ...restricted]);
    assert.equal(p.url(), root + "/spaces");
    const draft = await created.json();
    assert.equal(draft.author.reference, "Practitioner/drew");
    assert.equal(draft.meta.versionId, "1");
    // A different user cannot change Drew's favorites.
    const denied = await p.request.put(created.url(), {
      headers: { "x-stoke-acting-as": "sam", "if-match": 'W/"1"' },
      data: { ...draft, extension: [] },
    });
    assert.equal(denied.status(), 403);
    const other = await open("sam", 390);
    try {
      await other.getByTitle("Switch space").click();
      const options = other.getByRole("dialog", { name: "Spaces" });
      await options.getByTitle("Pin " + title, { exact: true }).waitFor();
      assert.equal(await options.locator("small").first().textContent(), "CDS");
    } finally {
      await other.close();
    }
    await p.setViewportSize({ width: 320, height: 568 });
    await p.reload();
    await p.locator("main").getByText(title, { exact: true }).waitFor();
    await p.getByTitle("Switch space").click();
    await menu.getByTitle("Unpin " + title, { exact: true }).waitFor();
    assert.deepEqual(await codes(), ["FHIRI", "CDS", ...restricted]);
    assert(await menu.evaluate(el => el.scrollWidth <= el.clientWidth));
    await filter.fill("FHIR-I");
    const unpin = menu.getByTitle("Unpin " + title, { exact: true });
    assert((await unpin.boundingBox()).width >= 44);
    await unpin.click();
    await menu.getByTitle("Pin " + title, { exact: true }).waitFor();
    await filter.clear();
    assert.deepEqual(await codes(), ["CDS", "FHIRI", ...restricted]);
    await filter.fill("FHIR-I");
    await filter.press("Enter");
    await p.waitForURL(root + "/s/FHIRI");
    assert.deepEqual(errors, []);
    console.log("Space stars created, restored, isolated by account and removed at mobile width");
  } finally {
    await p.close();
  }
};
