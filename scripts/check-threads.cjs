// Exercise a private pair of browser contexts against a disposable local wiki page.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const origin = "http://127.0.0.1:18879",
  owner = "u-you",
  reviewer = "sim-ballot-a";
const id = "thread-" + crypto.randomUUID();
async function api(path, method = "GET", body, version, who = owner) {
  const u = new URL(path, origin + "/fhir/");
  assert.equal(u.origin, origin);
  assert(u.pathname.startsWith("/fhir/"));
  const res = await fetch(u, {
    method,
    redirect: "error",
    headers: {
      "x-stoke-acting-as": who,
      accept: "application/fhir+json",
      "content-type": "application/fhir+json",
      ...(version ? { "if-match": 'W/"' + version + '"' } : {}),
    },
    body: body && JSON.stringify(body),
  });
  assert(res.ok, method + " " + u.pathname + " " + res.status);
  return res.status === 204 ? undefined : res.json().catch(() => undefined);
}
const ref = "Composition/" + id;
const url = origin + "/pages/" + id + "/edit";
const canvas = (p) => p.locator(".folio-canvas .cm-content");
const waitText = (p, word) =>
  p.waitForFunction((word) => document.querySelector(".folio-canvas .cm-content")?.textContent.includes(word), word, {
    timeout: 15000,
  });
async function type(p, key, text) {
  await canvas(p).focus();
  await p.keyboard.press(key);
  await p.keyboard.insertText(text);
}
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    // A missing identity opens the sign-in picker when posting. Check the
    // clean seed up front so setup failures never look like lost replies.
    for (const person of [owner, reviewer]) assert.equal((await api("Practitioner/" + person)).id, person);
    const page = JSON.parse(
      execFileSync(
        "bun",
        [
          "-e",
          'import {pageComposition} from "./src/wiki/model";console.log(JSON.stringify(pageComposition(JSON.parse(await Bun.stdin.text()))))',
        ],
        {
          input: JSON.stringify({
            id,
            author: owner,
            space: "cf-fhiri",
            title: id,
            sections: [{ markdown: "Agenda\n\nReview **open issues** before voting.\n\nNotes" }],
          }),
        },
      ),
    );
    await api(ref, "PUT", page);
    const a = await browser.newPage({ viewport: { width: 1440, height: 900 } }),
      b = await browser.newPage({
        hasTouch: true,
        isMobile: true,
        colorScheme: "dark",
        viewport: { width: 390, height: 830 },
      });
    const location = origin + "/pages/" + id;
    for (const [p, user] of [
      [a, owner],
      [b, reviewer],
    ]) {
      p.setDefaultTimeout(9500);
      await p.route("**/*", (r) => r.request().url().startsWith(origin + "/") ? r.continue() : r.abort());
      await p.addInitScript((user) => localStorage.setItem("stoke.person", user), user);
      p.on("pageerror", (e) => console.error(e.message));
      p.on("response", async (r) => {
        if (!r.ok() && r.url().endsWith("/Communication"))
          console.log(r.status(), (await r.json()).issue?.[0]?.diagnostics?.slice(0, 120));
      });
    }
    const button = (p, name) => p.getByRole("button", { name, exact: true });
    const comments = async () =>
      (await api("Communication?part-of=" + ref + "&_count=50")).entry?.map((e) => e.resource) ?? [];
    await a.goto(location);
    await a.locator(".folio-article strong").waitFor();
    await a.locator(".folio-article strong").evaluate((el) => {
      const r = new Range();
      r.selectNodeContents(el.firstChild);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
    await button(a, "Comment").click();
    await a.getByLabel("New comment").fill("Which issues?");
    await button(a, "Post comment").click();
    await a.locator(".thread-message").getByText("Which issues?").waitFor();
    const [root] = await comments();
    assert.equal(root.sender.reference, "Practitioner/" + owner);
    assert(root.extension.some((e) => e.valueUri === ref + "/_history/1"));
    assert(root.extension.some((e) => e.valueString === "open issues"));
    await button(a, "Close panel").click();
    await a.locator(".folio-article strong").click();
    await a.locator(".thread-active").waitFor();
    const permalink = location + "?comment=" + root.id;
    await b.goto(location);
    const phrase = b.locator(".folio-article strong");
    await phrase.evaluate((el) => {
      const r = new Range();
      r.selectNodeContents(el.firstChild);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
    await b.waitForTimeout(240);
    assert.equal(await button(b, "Comment").count(), 0);
    assert.equal(await b.evaluate(() => getSelection().toString()), "open issues");
    await b.evaluate(() => getSelection().removeAllRanges());
    await b.waitForFunction(() => CSS.highlights.get("stoke-comments")?.size === 1);
    await phrase.tap();
    await button(b, "← All comments").waitFor();
    assert.equal(await b.getByLabel("New comment").count(), 0);
    await button(b, "Reply").click();
    await b.getByLabel("Reply text").fill("From the live list.");
    if (process.env.THREAD_SHOTS) await b.screenshot({ path: process.env.TMPDIR + "/thread-reply.png" });
    await button(b, "Post reply").click();
    await b.locator(".thread-replies").getByText("From the live list.").waitFor();
    assert(await b.locator(".folio-notes").evaluate((el) => el.scrollWidth <= el.clientWidth));
    await button(b, "Resolve").click();
    await button(b, "Reopen").waitFor();
    if (process.env.THREAD_SHOTS) {
      await b.screenshot({ path: process.env.TMPDIR + "/thread-phone.png" });
      await a.screenshot({ path: process.env.TMPDIR + "/thread-wide.png" });
    }
    await button(b, "← All comments").tap();
    await b.getByLabel("Filter threads").selectOption("open");
    await b.getByText("No matching threads").waitFor();
    await a.reload();
    await button(a, /^Comments(, \d+)?$/).click();
    await button(a, "Reopen").click();
    await button(a, "Resolve").waitFor();
    const log = await comments();
    assert.equal(log.length, 4);
    assert.equal(log.filter((c) => c.inResponseTo?.[0].reference === "Communication/" + root.id).length, 3);
    assert.equal(log.filter((c) => c.sender.reference === "Practitioner/" + reviewer).length, 2);
    // Tap a single sentence across formatting without selecting browser text.
    await b.goto(location + "?activity=comments");
    await button(b, "Choose a sentence").tap();
    await b.locator(".passage-picker button").tap();
    await b.getByLabel("New comment").fill("Keep this thought");
    await button(b, "Choose a sentence").tap();
    await phrase.tap();
    await b.locator(".thread-context").getByText("Review open issues before voting.", {exact:true}).waitFor();
    assert.equal(await b.getByLabel("New comment").inputValue(), "Keep this thought");
    assert.equal(await b.evaluate(() => getSelection().toString()), "");
    await button(b, "Post comment").tap();
    await b.locator(".thread-message").getByText("Keep this thought").waitFor();
    const posted = (await comments()).find(c=>c.payload[0].contentString==="Keep this thought");
    assert(posted.extension.some(e=>e.valueString==="Review open issues before voting."));
    await b.goto(url);
    await waitText(b,"Notes");
    await button(b, /^Comments(, \d+)?$/).tap();
    await button(b, "Choose a sentence").tap();
    await canvas(b).getByText("Notes", {exact:true}).tap({ position:{x:16,y:10} });
    await b.locator(".thread-context").getByText("Notes", {exact:true}).waitFor();
    await b.close();
    await a.goto(url);
    await waitText(a, "Notes");
    await button(a, /^Comments(, \d+)?$/).click();
    await a.getByTitle("Show passage").first().waitFor();
    await canvas(a).focus();
    await a.keyboard.press("Control+Home");
    await a.keyboard.press("Shift+End");
    await button(a, "Comment").click();
    await a.locator(".thread-context").getByText("Agenda").waitFor();
    await a.getByLabel("New comment").fill("From the editor");
    await button(a, "Post comment").click();
    await a.locator(".thread-message").getByText("From the editor").waitFor();
    await button(a, "Close panel").click();
    await canvas(a).focus();
    await a.keyboard.press("Control+a");
    await a.keyboard.insertText("The agenda was revised.");
    await a.keyboard.press("Control+a");
    await a.waitForTimeout(250);
    assert.equal(await button(a, "Comment").count(), 0);
    await a.keyboard.press("ArrowRight");
    await button(a, "Review changes").click();
    await button(a, "Publish").click();
    await a.waitForURL(origin + "/p/*/" + id);
    await a.goto(permalink);
    await a.getByLabel("Filter threads").selectOption("unplaced");
    await a
      .locator(".thread-quote")
      .getByText(/Unplaced/)
      .first()
      .waitFor();
    await a.getByRole("link", { name: "Original version 1" }).first().click();
    await a.getByTitle("Show passage").first().waitFor();
    await a.waitForFunction(() => CSS.highlights.get("stoke-selected")?.size === 1);
    assert.equal(await button(a, "Resolve").count(), 0);
    console.log("Anchored thread, reply, resolve, reopen, narrow layout, deleted passage and original version passed.");
  } finally {
    await browser.close();
    const log = (await api("Communication?part-of=" + ref + "&_count=50")).entry?.map((e) => e.resource) ?? [];
    for (const c of log.sort((a, b) => Number(!!b.inResponseTo) - Number(!!a.inResponseTo))) {
      await api("Communication/" + c.id, "DELETE", undefined, c.meta.versionId, c.sender.reference.split("/")[1]);
    }
    for (const path of [ref + "-draft", ref]) {
      const r = await fetch(origin + "/fhir/" + path);
      if (r.ok) await api(path, "DELETE", undefined, (await r.json()).meta.versionId);
    }
  }
})();
