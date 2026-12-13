// Rehearsal server only. Leaves an attributed two-version comment in its disposable corpus.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879";
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const path = "/browse/FHIR-3002",
      text = "Revision check " + Date.now();
    const open = async (id, url = path, width = 390) => {
      const p = await browser.newPage({ viewport: { width, height: 844 }, colorScheme: "dark", hasTouch: true });
      p.setDefaultTimeout(12000);
      await p.route("**/*", (r) =>
        r
          .request()
          .url()
          .startsWith(origin + "/")
          ? r.continue()
          : r.abort(),
      );
      await p.addInitScript((id) => localStorage.setItem("stoke.person", id), id);
      await p.goto(origin + url);
      await p.locator(".iq-notes section").first().waitFor();
      return p;
    };
    const button = (scope, name) => scope.getByRole("button", { name, exact: true });
    const a = await open("u-you");
    const box = a.getByLabel("Add a comment", { exact: true });
    await box.fill(text + " Monday");
    const submit = a.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/Communication"));
    await button(a, "Post comment").tap();
    const posted = await submit;
    assert.ok(posted.ok(), "POST " + posted.status());
    const row = a.locator(".iq-notes section").filter({ hasText: text });
    await row.waitFor();
    const id = (await row.getAttribute("id")).slice(8);
    const link = path + "?comment=" + id;
    const b = await open("u-you", link, 1366);
    const other = await open("u-importer", link, 320);
    const selected = (p) => p.locator("#comment-" + id);
    assert.equal(await button(selected(other), "Edit").count(), 0);
    await box.fill("Unsent new comment");
    for (const p of [a, b]) {
      await button(selected(p), "Edit").tap();
      await p.getByLabel("Edit comment", { exact: true }).fill(text + (p === a ? " Friday" : " Tuesday"));
    }
    await button(a, "History").tap();
    await a.getByPlaceholder(/Filter by person/).waitFor();
    await button(a, "Discussion").tap();
    assert.equal(await box.inputValue(), "Unsent new comment");
    assert.equal(await a.getByLabel("Edit comment", { exact: true }).inputValue(), text + " Friday");
    const put = (p) =>
      p.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/Communication/" + id));
    let release;
    const hold = new Promise((resolve) => (release = resolve));
    await b.route("**/Communication/" + id, async (route) => {
      if (route.request().method() === "PUT") await hold;
      await route.continue();
    });
    const stale = put(b);
    const pending = b.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/Communication/" + id));
    await button(b, "Save edit").click();
    await pending;
    const write = put(a);
    await button(a, "Save edit").tap();
    const saved = await write;
    assert.ok(saved.ok(), "PUT " + saved.status());
    await button(selected(a), "Edited").waitFor();
    assert.equal(await box.inputValue(), "Unsent new comment");
    release();
    const conflict = await stale;
    assert.ok([409, 412].includes(conflict.status()), "stale edit " + conflict.status());
    assert.equal(await b.getByLabel("Edit comment", { exact: true }).inputValue(), text + " Tuesday");
    await selected(b).getByText("Newer version").waitFor();
    await other.reload();
    await button(selected(other), "Edited").tap();
    await selected(other).locator(".redline").waitFor();
    const changes = await selected(other)
      .locator(".redline")
      .evaluate((el) => {
        const contentWithout = (selector) => {
          const copy = el.cloneNode(true);
          copy.querySelectorAll(selector).forEach((x) => x.remove());
          return copy.textContent;
        };
        return [contentWithout("ins"), contentWithout("del"), document.documentElement.scrollWidth <= innerWidth];
      });
    assert.deepEqual(changes, [text + " Monday", text + " Friday", true]);
    const original = await a.request.get(origin + "/fhir/Communication/" + id, {
      headers: { "X-Stoke-Acting-As": "u-you" },
    });
    const resource = await original.json();
    const denied = await other.request.put(origin + "/fhir/Communication/" + id, {
      headers: {
        "X-Stoke-Acting-As": "u-importer",
        "If-Match": 'W/"' + resource.meta.versionId + '"',
        "Content-Type": "application/fhir+json",
      },
      data: { ...resource, payload: [{ contentString: "Unauthorized edit" }] },
    });
    assert.equal(denied.status(), 403);
    assert.ok(await button(b, "Save edit").isDisabled());
    await b.getByLabel("Edit comment", { exact: true }).fill(text + " Friday and Tuesday");
    await selected(b).getByRole("checkbox").check();
    const retry = put(b);
    await button(b, "Save edit").click();
    assert.ok((await retry).ok());
    await other.reload();
    await button(selected(other), "Edited").tap();
    await selected(other).locator(".iq-comment-log li").nth(2).waitFor();
    console.log(
      "Independent drafts, history switch, stale edit, three-version recovery, 320px layout and author permissions passed",
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
