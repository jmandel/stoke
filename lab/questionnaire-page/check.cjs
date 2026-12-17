const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.argv[2] || "https://woodear.angler-snares.ts.net:8797";
const id = "check-" + Date.now();
const url = root + "/p/" + id;
const fhir = root + "/fhir/QuestionnaireResponse/" + id;
const wait = (p, fn, ...args) => p.waitForFunction(fn, args, { timeout: 4500 });
const editor = (p, k) => p.locator('[data-field="' + k + '"] .cm-content');
const button = (p, name) => p.getByRole("button", { name, exact: true });
const cursor = (p, k) => p.locator('[data-field="' + k + '"] .cm-ySelectionCaret');
const insert = async (p, k, t) => {
  const box = editor(p, k);
  await box.focus();
  await box.press("Control+End");
  await p.keyboard.insertText(t);
};
const saved = (p) => p.getByText("Draft saved", { exact: true }).waitFor();
(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  const a = await b.newPage({ viewport: { width: 1300, height: 920 } });
  const errors = [];
  function listen(p) {
    p.setDefaultTimeout(5400);
    p.on("pageerror", (e) => {
      console.log("Page error", e.message.slice(0, 200));
      errors.push(e.message);
    });
  }
  try {
    listen(a);
    await a.goto(url);
    await editor(a, "scope").waitFor();
    const popup = a.waitForEvent("popup");
    await button(a, "Open second editor").click();
    const c = await popup;
    listen(c);
    await a.getByText("2 editing").waitFor();
    await c.getByText("2 editing").waitFor();
    console.log("Two editors", url);
    await insert(a, "scope", " New scope.");
    await insert(c, "plans", " Independent testing.");
    await cursor(a, "plans").waitFor({ state: "attached" });
    await cursor(c, "scope").waitFor({ state: "attached" });
    assert.equal(await cursor(a, "scope").count(), 0);
    assert.equal(await cursor(c, "plans").count(), 0);
    await wait(a, () => document.querySelector('[data-field="plans"]').textContent.includes("Independent testing."));
    await wait(c, () => document.querySelector('[data-field="scope"]').textContent.includes("New scope."));
    await a.screenshot({ path: "/tmp/qr-peers.png" });
    console.log("Reciprocal presence in separate passages");
    await Promise.all([insert(c, "scope", " Alex edits."), insert(a, "scope", " Sam edits.")]);
    for (const p of [a, c]) {
      await cursor(p, "scope").waitFor({ state: "attached" });
      await wait(p, () =>
        ["Sam edits.", "Alex edits."].every((x) =>
          document.querySelector('[data-field="scope"]').textContent.includes(x),
        ),
      );
    }
    assert.equal(await cursor(a, "plans").count(), 0);
    await c.locator("#sponsor").focus();
    await a.locator(".location").waitFor();
    assert.equal(await cursor(a, "scope").count(), 0);
    await a.locator("#sponsor").selectOption({ label: "Imaging Integration" });
    await wait(c, () => document.querySelector("#sponsor").value.endsWith("imaging-integration"));
    await c.locator("#sponsor").selectOption({ label: "Security" });
    await c.getByText("Review simultaneous edits").waitFor();
    await c.getByText("Use mine · Security").click();
    await wait(a, () => document.querySelector("#sponsor").value.endsWith("security"));
    console.log("Same passage merge, picker presence, guarded choice");
    await saved(a);
    await button(a, "Review changes").click();
    await insert(c, "related", " New text.");
    await button(a, "Review latest").waitFor();
    assert.equal(await button(a, "Publish").count(), 0);
    await button(a, "Review latest").click();
    await button(a, "Publish").click();
    await a.getByText("Published this version").waitFor();
    await button(c, "Published page").click();
    await c
      .locator("dialog")
      .getByText(/New text/)
      .waitFor();
    await button(c, "Close").click();
    const published = await (await a.request.get(fhir)).json();
    assert.equal(published.status, "completed");
    assert.equal(published.item[1].item[0].answer[0].valueReference.display, "Security");
    assert(published.item[2].answer[0].valueString.includes("Sam edits."));
    console.log("Guarded publication, real response");
    await button(a, "Try agent edit").click();
    await button(a, "Apply to draft").click();
    await wait(c, () => document.querySelector('[data-field="scope"]').textContent.includes("SMART application"));
    await c
      .locator('[data-field="scope"] .cm-ySelectionInfo')
      .filter({ hasText: "Agent" })
      .waitFor({ state: "attached" });
    await button(c, "FHIR data").click();
    await c
      .locator("pre")
      .getByText(/SMART application/)
      .waitFor();
    await button(c, "Close").click();
    await c.reload();
    await wait(c, () => document.querySelector('[data-field="scope"]')?.textContent.includes("SMART application"));
    assert.deepEqual(await (await a.request.get(fhir)).json(), published);
    await c.setViewportSize({ width: 390, height: 860 });
    await insert(c, "plans", " Mobile.");
    await wait(a, () => document.querySelector('[data-field="plans"]').textContent.includes("Mobile."));
    assert(await c.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await c.close();
    await a.getByText("1 editing").waitFor();
    await editor(a, "plans").focus();
    await a.keyboard.press("Control+End");
    await button(a, "Bold").click();
    await a.keyboard.insertText("verified");
    await saved(a);
    const draft = await (await a.request.get(fhir + "/$edit-draft")).json();
    assert(draft.item[3].answer[0].valueString.endsWith("**verified**"));
    assert(!draft.item[2].answer[0].valueString.includes("verified"));
    await editor(a, "scope").focus();
    await a.keyboard.press("Control+a");
    await a.keyboard.press("Backspace");
    await saved(a);
    await button(a, "Review changes").click();
    await a.getByText(/Complete before publishing/).waitFor();
    assert(await button(a, "Publish").isDisabled());
    assert.deepEqual(errors, []);
    console.log("Agent patch, published isolation, reload, mobile edit, departure");
  } catch (e) {
    await a.screenshot({ path: "/tmp/qr-fail.png" });
    console.log((await a.locator("body").innerText()).slice(-355));
    throw e;
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
