const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.argv[2];
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
const canvas = ".folio-canvas .cm-content";
const ack = "Approved agenda.";
const lost = "Motion carried with one abstention.";
const peerEdit = "Prepare revised wording.";
const pageId = "wgm-week";
async function draft() {
  const res = await fetch(root + "/fhir/Composition/" + pageId + "-draft", { redirect: "error" });
  assert.equal(res.status, 200);
  return res.json();
}
async function open(context, id) {
  const p = await context.newPage();
  p.setDefaultTimeout(12000);
  await p.route("**/*", (r) => (new URL(r.request().url()).origin === root ? r.continue() : r.abort()));
  await p.addInitScript((user) => localStorage.setItem("stoke.person", user), id);
  await p.goto(root + "/pages/" + pageId + "/edit");
  await p.locator(canvas).waitFor();
  await p.locator(".folio-canvas .wgm-panel").waitFor();
  return p;
}
async function edit(p, line, addition) {
  const target = p
    .locator(canvas + " .cm-line")
    .filter({ hasText: line })
    .first();
  await target.click();
  await p.keyboard.press("End");
  await p.keyboard.insertText(" " + addition);
  await target.filter({ hasText: addition }).waitFor();
}
// The ribbon can still show the previous checkpoint until the next editor tick.
// Require a new durable revision, then check its contents without retrying.
async function saved(p, previousVersion) {
  const deadline = Date.now() + 12000;
  for (;;) {
    const current = await draft();
    if (Number(current.meta.versionId) > previousVersion) {
      await p.getByText("Draft saved", { exact: true }).waitFor();
      return current;
    }
    assert(Date.now() < deadline, "Draft version did not advance");
    await new Promise(resolve => setTimeout(resolve, 120));
  }
}
const count = (r, s) => JSON.stringify(r.section, (k, v) => (k === "text" ? undefined : v)).split(s).length - 1;
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  try {
    const opts = { viewport: { width: 1366, height: 950 }, serviceWorkers: "block" };
    const context = await browser.newContext(opts);
    const first = await open(context, "drew");
    await edit(first, "Decision summary:", ack);
    await first.getByText("Draft saved", { exact: true }).waitFor();
    const checkpoint = await draft();
    assert.equal(count(checkpoint, ack), 1);
    await context.setOffline(true);
    await edit(first, "Decision summary:", lost);
    await first.waitForFunction(
      (s) => Object.entries(localStorage).some(([k, v]) => k.startsWith("stoke.unsaved.") && v.includes(s)),
      lost
    );
    const cdp = await context.newCDPSession(first);
    const crashed = first.waitForEvent("crash");
    void cdp.send("Page.crash").catch(() => {});
    await crashed;
    await first.close();
    console.log("restart");
    for await (const msg of process.stdin) {
      assert.equal(msg.toString().trim(), "ready");
      break;
    }
    assert.deepEqual(await draft(), checkpoint);
    const other = await open(await browser.newContext(opts), "sam");
    await edit(other, "Follow-up owner:", peerEdit);
    const updated = await saved(other, Number(checkpoint.meta.versionId));
    assert.equal(count(updated, peerEdit), 1);
    assert.equal(count(updated, lost), 0);
    await context.setOffline(false);
    const recovered = await open(context, "drew");
    await recovered.getByRole("button", { name: "Review local changes" }).click();
    await recovered.getByRole("button", { name: "Merge into draft" }).click();
    for (const page of [recovered, other]) {
      await page.locator(canvas).getByText(lost, { exact: false }).first().waitFor();
    }
    const merged = await saved(recovered, Number(updated.meta.versionId));
    for (const text of [ack, peerEdit, lost]) assert.equal(count(merged, text), 1, text);
    assert.equal(Number(merged.meta.versionId), Number(checkpoint.meta.versionId) + 2);
    assert.deepEqual(merged.author.map((a) => a.reference).sort(), ["Practitioner/drew", "Practitioner/sam"]);
    console.error(
      "Renderer crash and proxy restart recovered the checkpoint, local edit and peer edit exactly once"
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
