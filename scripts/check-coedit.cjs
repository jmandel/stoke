// Exercise isolated editor contexts against a disposable local wiki page.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const week = process.argv.includes("--week");
const reconnect = process.argv.includes("--reconnect");
if (reconnect && !process.argv.includes("--rehearsal")) throw Error("Use --rehearsal with --reconnect");
if (week && (!process.argv.includes("--rehearsal") || reconnect)) throw Error("Use --rehearsal --week");
const origin = week
    ? "http://127.0.0.1:18881"
    : process.argv.includes("--rehearsal") ? "http://127.0.0.1:18879" : "http://127.0.0.1:8798",
  owner = "u-you";
const id = "coedit-" + crypto.randomUUID();
async function api(path, method = "GET", body, version) {
  const u = new URL(path, origin + "/fhir/");
  assert.equal(u.origin, origin);
  assert(u.pathname.startsWith("/fhir/"));
  const res = await fetch(u, {
    method,
    redirect: "error",
    headers: {
      "x-stoke-acting-as": owner,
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
    const weekly = week && require("./scribe-week.cjs");
    const source = weekly && await weekly.source(api);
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
            sections: [{ markdown: source ? "Notes\n\n" + source + "\n\nWrap up" : "Agenda\n\nNotes" }],
          }),
        },
      ),
    );
    await api(ref, "PUT", page);
    async function open(who) {
      const p = await browser.newPage();
      await p.addInitScript((id) => { if (location.origin !== "null") localStorage.setItem("stoke.person", id); }, who);
      await p.route("**/*", (r) =>
        r
          .request()
          .url()
          .startsWith(origin + "/")
          ? r.continue()
          : r.abort(),
      );
      await p.goto(url);
      await waitText(p, "Notes");
      return p;
    }
    if (weekly) return await weekly.run({ api, open, source, origin, id, ref, url, owner, canvas, type, waitText });
    const a = await open(owner);
    await a.locator(".folio-title").focus();
    await a.keyboard.press("Control+End");
    await a.keyboard.insertText(" shared");
    await a.getByText("Draft saved", { exact: true }).waitFor();
    const b = await open("u-importer");
    await b.setViewportSize({ width: 390, height: 850 });
    const titlePeer = b.locator(".folio-title-peer").filter({ hasText: "Demo User" });
    await titlePeer.waitFor({ timeout: 8000 });
    assert.equal(await b.locator(".folio-title").inputValue(), id + " shared");
    await canvas(b).focus();
    await b.keyboard.press("Control+Home");
    await a.locator(".cm-ySelectionInfo").filter({ hasText: "Import Bot" }).waitFor({ timeout: 8000 });
    assert(await titlePeer.isVisible());
    const field = await b.locator(".folio-title").boundingBox();
    const nameTag = await titlePeer.locator("span").boundingBox();
    assert(nameTag && field && (nameTag.y + nameTag.height <= field.y + 1 ||
      nameTag.y >= field.y + field.height - 1), "Name should never cover a wrapped title");
    assert.equal(await b.locator(".cm-ySelectionInfo").count(), 0);
    await a.locator(".folio-title").fill(id);
    await a.getByText("2 editing", { exact: true }).waitFor();
    const start = performance.now();
    await type(a, "Control+End", "Shared");
    await waitText(b, "Shared");
    console.log("Peer edit seen in", Math.round(performance.now() - start), "ms");
    const verifyPeer = async (p, name, width) => {
      await p.setViewportSize({ width, height: 850 });
      const avatar = p.locator('.folio-people [data-state="editing"] .avatar').first();
      await avatar.waitFor({ timeout: 10000 });
      await p.locator(".cm-ySelectionInfo").filter({ hasText: name }).waitFor({ timeout: 8000 });
      await p.waitForFunction(() => getComputedStyle(document.querySelector(".cm-ySelectionInfo")).opacity === "1");
      assert(await avatar.evaluate((el) => el.offsetHeight === el.offsetWidth && el.offsetWidth >= 24));
      for (const el of [
        avatar,
        p.locator(".cm-ySelectionInfo").first(),
        p.getByRole("button", { name: "Review changes", exact: true }),
      ]) {
        const box = await el.boundingBox();
        assert(
          box && box.x >= 0 && box.x + box.width <= (await p.evaluate(() => document.documentElement.clientWidth)),
          name + " visible at " + width,
        );
      }
    };
    await verifyPeer(b, "Demo User", 390);
    await titlePeer.waitFor({ state: "detached" });
    await canvas(b).focus();
    await b.keyboard.press("Control+Home");
    await verifyPeer(a, "Import Bot", 1366);
    await verifyPeer(a, "Import Bot", 320);
    for (const p of [a, b]) await p.setViewportSize({ width: 1366, height: 850 });
    console.log("Circular editing avatars, labeled cursors and header actions visible on both peers");
    await a.getByText("Draft saved", { exact: true }).waitFor();
    if (reconnect) {
      // One browser context loses its real connection while both users type.
      // Also fail the first join POST while keeping the new SSE connection up.
      const errors = [];
      for (const peer of [a, b]) peer.on("pageerror", (e) => errors.push(e.message));
      await b.getByText("Draft saved", { exact: true }).waitFor();
      // Deliver the next update normally, but hold its acknowledgement
      // until after the rejoin and another keystroke. A late response to the
      // old batch must never remove the next edit from the outgoing queue.
      await b.evaluate(() => {
        const send = window.fetch;
        window.fetch = async (url, init) => {
          if (
            String(url).endsWith("/$process-message") &&
            JSON.parse(init.body).entry[0].resource.eventCoding.code === "update"
          ) {
            window.fetch = send;
            const response = await send(url, init);
            await new Promise((release) => {
              window.acknowledge = release;
            });
            return response;
          }
          return send(url, init);
        };
      });
      await type(b, "Control+End", " Delivered");
      await waitText(a, "Delivered");
      await b.waitForFunction(() => typeof window.acknowledge === "function");
      await b.context().setOffline(true);
      await b.locator('[data-coedit="offline"]').waitFor({ timeout: 3000 });
      await type(b, "Control+Home", "LocalNotes ");
      await type(a, "Control+End", " PeerNotes");
      await b.waitForFunction(() =>
        Object.keys(localStorage).some(
          (k) => k.startsWith("stoke.unsaved.") && localStorage[k].includes("LocalNotes")
        )
      );
      assert(!(await canvas(a).innerText()).includes("LocalNotes"));
      assert(!(await canvas(b).innerText()).includes("PeerNotes"));
      assert(await b.getByRole("button", { name: "Review changes" }).isDisabled());
      let attempts = 0;
      await b.route("**/fhir/$process-message", async (route) => {
        const code = route.request().postDataJSON()?.entry?.[0]?.resource?.eventCoding?.code;
        if (code === "join" && ++attempts === 1) return route.abort("connectionreset");
        return route.continue();
      });
      await b.context().setOffline(false);
      await waitText(b, "PeerNotes");
      await waitText(a, "LocalNotes");
      assert(attempts >= 2, "Dropped join was not retried");
      await type(b, "Control+End", " BackOnline");
      await b.evaluate(() => window.acknowledge());
      await waitText(a, "BackOnline");
      await Promise.all(
        [a, b].map((p) => p.getByText("Draft saved", { exact: true }).waitFor({ timeout: 25000 }))
      );
      const draft = await api(ref + "-draft");
      const markdown = JSON.stringify(draft.section);
      for (const label of ["Delivered", "LocalNotes", "PeerNotes", "BackOnline"]) {
        assert(markdown.includes(label), "Missing draft edit: " + label);
        for (const peer of [a, b]) assert.equal((await canvas(peer).innerText()).split(label).length, 2);
      }
      await b.waitForFunction(() => !Object.keys(localStorage).some((k) => k.startsWith("stoke.unsaved.")));
      assert.deepEqual(errors, []);
      console.log(
        "Disconnected edits converged once after",
        attempts,
        "join attempts and survived a FHIR checkpoint."
      );
      return;
    }
    await b.context().setOffline(true);
    await type(b, "Control+Home", "Offline addition ");
    await waitText(b, "Offline addition");
    await b.waitForFunction(() =>
      Object.keys(localStorage).some(
        (k) => k.startsWith("stoke.unsaved.") && localStorage[k].includes("Offline addition"),
      ),
    );
    await b.goto("about:blank");
    await type(a, "Control+End", " later");
    await a.waitForFunction(() => document.querySelector(".folio-saved")?.textContent !== "Draft saved");
    await a.getByText("Draft saved", { exact: true }).waitFor({ timeout: 45000 });
    assert(JSON.stringify(await api(ref + "-draft")).includes("later"));
    await b.context().setOffline(false);
    await b.goto(url);
    await waitText(b, "later");
    await b.getByRole("button", { name: "Review local changes", exact: true }).click({ timeout: 4000 });
    await type(a, "Control+End", " during review");
    await b.getByRole("button", { name: "Refresh comparison" }).click({ timeout: 5000 });
    await b.getByRole("button", { name: "Merge into draft", exact: true }).click();
    await waitText(a, "Offline addition");
    await canvas(a).focus();
    await a.keyboard.press("Control+End");
    const frozen = "/browse/FHIR-60100?revision=Task/jira-fhir-60100/_history/1";
    const snapshot = "| Issue revision | Status |\n| --- | --- |\n| [FHIR-60100 · v1](" + frozen + ") | Submitted |";
    await canvas(a).evaluate((editor, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, snapshot);
    await b.locator(".wr-grid table").first().waitFor({ timeout: 5000 });
    await canvas(a).focus();
    await a.keyboard.press("Control+End");
    await canvas(a).evaluate((editor) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "Scenario\tResults\nReview\tFlattened");
      clipboardData.setData(
        "text/html",
        `<table><tr><th>Scenario</th><th>Results</th></tr>
        <tr><td>Review</td><td><table><tr><th>Test</th><th>Outcome</th></tr>
        <tr><td>A|B</td><td><input type="checkbox" checked>passed</td></tr></table></td></tr></table>`,
      );
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    for (const peer of [a, b]) await peer.locator(".wr-grid table").nth(2).waitFor({ timeout: 5000 });
    await canvas(a).focus();
    await a.keyboard.press("Control+End");
    await canvas(a).evaluate((editor) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "Agenda Review timing");
      clipboardData.setData(
        "text/html",
        '<h2>Agenda</h2><p>Review <strong>timing</strong> with <a href="/browse/FHIR-60100">the group</a>.</p>' +
          '<ul><li>Confirm scope</li><li>Record motion</li></ul><script>throw Error()</script>' +
          '<table><tr><th>Quarter</th><th>Role</th></tr><tr><td rowspan="2">Q1</td><td>Scribe</td></tr><tr><td>Chair</td></tr></table>',
      );
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    await b.locator(".wr-grid table").nth(3).waitFor({ timeout: 5000 });
    const json = '{"resourceType":"Observation","valueQuantity":{"value":1.00},"note":[{"text":"FHIR-60100"}]}';
    await canvas(a).focus();
    await a.keyboard.press("Control+End");
    await canvas(a).evaluate((editor, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, json);
    await b.locator(".wr-code").filter({ hasText: "Observation" }).first().waitFor({ timeout: 5000 });
    await canvas(a).evaluate((editor) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "## Pasted notes\n\n- **First**\n- Second");
      clipboardData.setData("text/html", "<b>Clipboard decoration</b>");
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    const example = async (syntax, text) => {
      await canvas(a).focus();
      await a.keyboard.press("Control+End");
      await a.locator(".folio-insert").click();
      await a.getByRole("button", { name: "Code, JSON or Markdown" }).click();
      const dialog = a.getByRole("dialog");
      await dialog.getByLabel("Insert as").selectOption(syntax);
      await dialog.getByLabel("Content", {exact:true}).fill(text);
      if (syntax === "json") await dialog.getByRole("button", {name:"Format JSON"}).click();
      await dialog.getByRole("button", {name:"Insert", exact:true}).click();
    };
    await example("json", '{"value":1.00}');
    await example("render", "## Follow-up\n\n**Vote** on Friday");
    await example("markdown", "## Example\n\n```json\n{}\n```");
    await a.getByRole("button", { name: "Review changes" }).click();
    await a.getByRole("button", { name: "Publish", exact: true }).click();
    await a.waitForURL(origin + "/p/*/" + id);
    const saved = JSON.stringify(await api(ref));
    const published = execFileSync(
      "bun",
      [
        "-e",
        'import {compositionToPage} from "./src/wiki/model"; import {toText} from "./src/wiki/draft";console.log(toText(compositionToPage(JSON.parse(await Bun.stdin.text()))))',
      ],
      { input: saved, encoding: "utf8" },
    );
    assert.equal(
      published.trim(),
      [
        "Offline addition Agenda\n\nNotes\nShared later during review",
        snapshot,
        "| Scenario | Results |\n| --- | --- |\n| Review | See table 1 below |",
        "**Table 1 — Review · Results**",
        "| Test | Outcome |\n| --- | --- |\n| A\\|B | [x] passed |",
        "## Agenda",
        "Review **timing** with [the group](/browse/FHIR-60100).",
        "- Confirm scope\n- Record motion",
        "| Quarter | Role |\n| --- | --- |\n| Q1 | Scribe |\n|  | Chair |",
        "```json\n" + json + "\n```",
        "## Pasted notes\n\n- **First**\n- Second",
        '```json\n{\n  "value": 1.00\n}\n```',
        "## Follow-up\n\n**Vote** on Friday",
        "````markdown\n## Example\n\n```json\n{}\n```\n````",
      ].join("\n\n"),
    );
    await a.reload();
    await a.locator(".folio-article h2").filter({hasText:"Follow-up"}).waitFor({timeout:5000});
    assert.equal((await a.locator(".folio-article pre code").first().textContent()).trim(), json);
    assert.equal(await a.locator(".folio-article pre a").count(), 0);
    await a.locator(".folio-article table").nth(2).waitFor({ timeout: 6000 });
    assert.equal(
      await a.getByRole("link", { name: "FHIR-60100 · v1" }).getAttribute("href", { timeout: 3000 }),
      frozen,
    );
    await a.getByRole("link", { name: "See table 1 below" }).click({ timeout: 3000 });
    await a.waitForURL(origin + "/p/*/" + id + "#stoke-table-1", { timeout: 3000 });
    assert.equal(await a.locator(":target").textContent(), "Table 1 — Review · Results");
    await a.goto(url);
    await a.locator(".wr-grid table").nth(2).waitFor({ timeout: 6000 });
    console.log("Clipboard grids shared, published, read back and reopened in Write.");
    console.log("Recovered disconnected edits after a later peer checkpoint and published both.");
  } finally {
    await browser.close();
    for (const path of [ref + "-draft", ref]) {
      const res = await fetch(origin + "/fhir/" + path);
      if (res.ok) await api(path, "DELETE", undefined, (await res.json()).meta.versionId);
      else assert([404, 410].includes(res.status));
    }
  }
})();
