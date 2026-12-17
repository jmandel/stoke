const assert = require("node:assert/strict");

// Exercise the real editor, application and native bridge after the WGM
// publication. Only the browser transport is interrupted.
module.exports = async function recovery(page, root, published, leader, follower) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  const key = "Composition/" + published.id;
  const draft = root + "/fhir/" + key + "-draft";
  const button = name => page.getByRole("button", { name, exact: true });
  const title = page.locator(".folio-title");
  const get = async url => {
    const response = await fetch(url, { redirect: "error" });
    assert.equal(response.status, 200);
    return response.json();
  };
  const line = page.locator(".folio-canvas .cm-line").filter({ hasText: "Follow-up owner:" }).first();
  const followUp = "Review the changes at the next call.";
  let resume;
  const typed = new Promise(resolve => { resume = resolve; });
  async function autosave(value, body = false) {
    const save = page.waitForResponse(r => r.url() === draft && r.request().method() === "PUT");
    await title.fill(value);
    if (body) {
      await line.click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(" " + followUp);
      resume();
    }
    assert((await save).ok());
    await page.getByText("Draft saved", { exact: true }).waitFor();
    const head = await get(draft);
    assert.equal(head.title, value);
    return head;
  }

  await button("Edit").click();
  assert.equal(await title.inputValue(), published.title);
  const before = await autosave("Provisional agenda");
  const attempts = [];
  await page.route(draft, async route => {
    const request = route.request();
    if (request.method() !== "DELETE") return route.fallback();
    attempts.push(request.headers()["if-match"]);
    if (attempts.length === 2) {
      // On the second attempt the deletion committed, but its response
      // never reached the browser. The first attempt never left the tab.
      const response = await route.fetch();
      assert(response.ok(), "The bridge must commit the draft deletion");
    }
    return route.abort("failed");
  });
  const discard = async () => {
    await button("Discard changes").click();
    const lost = page.waitForEvent("requestfailed", r => r.url() === draft && r.method() === "DELETE");
    await button("Discard draft").click();
    await lost;
  };
  await discard();
  await page.getByRole("dialog").getByRole("alert").waitFor();
  assert.equal((await get(draft)).meta.versionId, before.meta.versionId);
  await button("Keep editing").click();
  const revised = await autosave("Revised after interrupted discard");
  assert.deepEqual(revised.section, published.section);
  await discard();
  await page.locator(".folio-article").waitFor();
  assert.equal((await get(root + "/fhir/Composition?_id=" + published.id + "-draft")).total, 0);
  assert.deepEqual(attempts, [before, revised].map(r => 'W/"' + r.meta.versionId + '"'));

  // Reuse the same draft ID after deletion. Confirm the editor starts from
  // the publication and subsequent edits survive both autosave and reload.
  // The mixed case holds the retained session's checkpoint until the
  // offline editor opens and we type. A late reset must preserve both edits.
  const slow = process.argv.includes("--mixed");
  const owner = slow ? page : leader;
  let delayed = false;
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  await owner.route(draft + "/_history/**", async route => {
    delayed = true;
    await (slow ? typed : ready);
    await route.continue();
  }, { times: 1 });
  const edit = async tab => {
    const presence = tab.waitForResponse(r => r.url() === root + "/fhir/$process-message" &&
      r.request().postDataJSON().entry[0].resource.eventCoding.code === "awareness" && r.ok());
    await tab.getByRole("button", { name: "Edit", exact: true }).click();
    await presence;
  };
  await edit(owner);
  if (!slow) {
    // Join while the leader's history read is in flight. Neither tab
    // should offer the discarded title or perform a second merge.
    let followerReads = 0;
    follower.on("request", r => { if (r.url().startsWith(draft + "/_history/")) followerReads++; });
    await edit(follower);
    try {
      assert.equal(await follower.locator(".folio-title").count(), 0);
      assert.equal(await leader.locator(".folio-title").count(), 0);
    } finally {
      release();
    }
    for (const tab of [leader, follower]) assert.equal(await tab.locator(".folio-title").inputValue(), published.title);
    assert.equal(followerReads, 0);
    await (page === leader ? follower : leader).close();
    console.log("Joining editor waited for the leader to reconcile the discarded draft");
  }
  const next = await autosave("Follow-up meeting agenda", true);
  assert(delayed, "Expected the retained draft checkpoint to be reconciled");
  assert.equal(Number(next.meta.versionId), Number(revised.meta.versionId) + 2);
  // Count only Markdown, as each section also has generated XHTML.
  const markdown = JSON.stringify(next.section, (key, value) => key === "text" ? undefined : value);
  assert.equal(markdown.split(followUp).length, 2);
  assert.deepEqual(next.section.slice(1), published.section.slice(1));
  await page.reload();
  assert.equal(await title.inputValue(), next.title);
  assert.equal((await line.innerText()).split(followUp).length, 2);
  const proofs = async target => (await get(root + "/fhir/Provenance?target=" + target)).entry.map(e => e.resource);
  const deletions = (await proofs(key + "-draft")).filter(p => p.activity.coding.some(c => c.code === "DELETE"));
  assert.equal(deletions.length, 1);
  assert.equal(deletions[0].target[0].reference, key + "-draft/_history/" + revised.meta.versionId);
  assert.equal((await proofs(key)).length, 1);
  assert.deepEqual(await get(root + "/fhir/" + key), published);
  console.log("Lost discard before and after commit, autosave, reload, one deletion and one publication verified");
};
