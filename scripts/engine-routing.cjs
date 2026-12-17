const assert = require("node:assert/strict");
module.exports = async function (browser, root) {
  const pages = [],
    errors = [];
  const issue = "Task/work-fhir-2";
  const route = root + "/browse/FHIR-2";
  async function open(actor, width) {
    const page = await browser.newPage({ viewport: { width, height: 840 } });
    pages.push(page);
    page.setDefaultTimeout(7000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (r) =>
      new URL(r.request().url()).origin === root ? r.continue() : r.abort()
    );
    // Disconnect the second client's live stream. A refresh cannot mask a
    // lost acknowledgment or remove the retry control during this check.
    if (actor === "sam") await page.route("**/fhir/$stream?*", (r) => r.abort());
    await page.addInitScript((id) => localStorage.setItem("stoke.person", id), actor);
    const options = page.waitForResponse((r) =>
      r.url().includes("/" + issue + "/$populate?transition=reassign-unit")
    );
    await page.goto(route);
    assert.equal((await options).status(), actor === "drew" ? 200 : 403);
    return page;
  }
  const change = (page) => page.getByRole("button", { name: "Change responsible group", exact: true });
  const link = (page, key) => page.locator('.iq-detail a[href="/s/' + key + '"]');
  async function check(page, key, chair) {
    await link(page, key).first().waitFor();
    if (chair) await change(page).waitFor();
    else assert.equal(await change(page).count(), 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  async function move(page, key) {
    // Simulate an unavailable gateway before commit on one client, then
    // lose the acknowledgment after the actual database commit on the other.
    const attempts = [];
    const endpoint = root + "/fhir/" + issue + "/$transition";
    await page.route(endpoint, async (r) => {
      const request = r.request();
      attempts.push([
        request.headers()["idempotency-key"],
        request.headers()["if-match"],
        request.postData(),
      ]);
      if (attempts.length > 1) return r.continue();
      if (key === "pc") {
        const result = await r.fetch();
        assert.equal(result.status(), 200);
      }
      return r.fulfill({ status: 502, body: "Gateway error" });
    });
    await change(page).click();
    await page.getByRole("combobox", { name: "New responsible group" }).selectOption("Organization/" + key);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.ROUTING_SCREEN)
      await page.screenshot({ path: process.env.ROUTING_SCREEN + "-" + key + ".png" });
    await page.getByRole("button", { name: "Save group", exact: true }).click();
    const retry = page.getByRole("button", { name: "Retry save" });
    const updated = link(page, key.toUpperCase()).first();
    await retry.click();
    await updated.waitFor();
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[1], attempts[0]);
    assert.ok(attempts[0][0]);
    console.log(key, attempts.length, "attempt(s) including the simulated gateway failure");
    await link(page, key.toUpperCase()).first().waitFor();
    assert.equal(page.url(), route);
  }
  try {
    const a = await open("drew", 1366),
      b = await open("sam", 390);
    await check(a, "PC", true);
    await check(b, "PC", false);
    await move(a, "oo");
    await b.reload();
    await check(b, "OO", true);
    await a.reload();
    await check(a, "OO", false);
    await move(b, "pc");
    // The first client must observe the other chair’s action without reloading.
    await check(a, "PC", true);
    const task = await (await a.request.get(root + "/fhir/" + issue)).json();
    assert.equal(task.meta.versionId, "3");
    assert.equal(task.owner.reference, "Practitioner/drew");
    assert.equal(task.identifier[0].value, "FHIR-2");
    const headers = {
      "x-stoke-acting-as": "drew",
      "if-match": 'W/"3"',
      "content-type": "application/fhir+json",
    };
    const rollback = await a.request.put(root + "/fhir/" + issue, {
      headers,
      data: {
        ...task,
        extension: task.extension
          .filter((e) => !e.url.endsWith("/responsible-unit"))
          .concat({
            url: task.extension
              .find((e) => e.url.endsWith("/issue-tracker"))
              .url.replace("/issue-tracker", "/issue-space"),
            valueReference: { reference: "Group/community" },
          }),
      },
    });
    assert.equal(rollback.status(), 403, await rollback.text());
    assert.equal((await (await a.request.get(root + "/fhir/" + issue)).json()).meta.versionId, "3");
    await a.getByRole("button", { name: "History", exact: true }).click();
    const event = a
      .locator(".iq-notes details")
      .filter({ has: a.locator("summary b").filter({ hasText: /^v2 ·/ }) })
      .first();
    await event.locator("summary").first().click();
    const diff = event.locator("p").filter({ hasText: "Responsible group" }).first();
    await diff.waitFor();
    assert.match(await diff.innerText(), /Patient Care \(pc\).*Orders & Observations \(oo\)/);
    await a.goto(route + "?revision=" + issue + "/_history/2");
    await a.getByText("Snapshot · revision 2").waitFor();
    await check(a, "OO", false);
    await link(a, "OO").first().click();
    await a.getByText("Working documents for Orders & Observations.").first().waitFor();
    await a.goBack();
    await a.getByText("Snapshot · revision 2").waitFor();
    await check(a, "OO", false);
    assert.deepEqual(errors, []);
    console.log(
      "Two chairs transferred one Task both ways at 1366 and 390 px, preserving the issue URL, key and owner."
    );
  } catch (e) {
    for (const page of pages) console.error((await page.locator("body").innerText()).slice(0, 1100));
    throw e;
  } finally {
    for (const page of pages) await page.close();
  }
};
