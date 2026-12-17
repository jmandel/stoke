// Overlay the workspace bundle on a read-only demo. All document writes and
// realtime requests are blocked. Mock an outside agent save in this tab only.
const { chromium } = require("playwright-core");
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:8798";
const fixture = "cf-498545302";
const replacement = JSON.parse(
  execFileSync(
    "bun",
    [
      "-e",
      `
const result=await Bun.build({entrypoints:["index.html"],minify:true,publicPath:"/",target:"browser",define:{"process.env.NODE_ENV":JSON.stringify("production")},plugins:[{
 name:"test-bridge",setup(b){
  b.onLoad({filter:/Canvas\\.tsx$/},async({path})=>{
   const source=await Bun.file(path).text()
   return {loader:"tsx",contents:'import {draftComposition} from "../../src/wiki/model";import {fromText} from "../../src/wiki/draft";'+source.replace("editor.current = v;", "editor.current = v; window.sessionProbe={s,v,asDraft:md=>draftComposition(s.page.raw,fromText(s.page,s.title,md))};")}
  })
 }
}]})
if(!result.success)throw Error("build failed")
const asset=ext=>result.outputs.find(x=>x.path.endsWith(ext)).text()
console.log(JSON.stringify({script:await asset(".js"),stylesheet:await asset(".css")}))
`,
    ],
    { maxBuffer: 16 * 1024 * 1024 },
  ),
);
async function check(browser, width, colorScheme) {
  const mobile = width < 500;
  const p = await browser.newPage({
    viewport: { width, height: 830 },
    hasTouch: mobile,
    isMobile: mobile,
    colorScheme,
    serviceWorkers: "block",
  });
  p.setDefaultTimeout(11000);
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.name));
  await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
  let draft;
  await p.route("**/*", (r) => {
    const req = r.request(),
      url = new URL(req.url());
    if (url.origin !== origin || req.method() !== "GET") return r.abort();
    if (req.resourceType() === "script")
      return r.fulfill({ contentType: "application/javascript", body: replacement.script });
    if (req.resourceType() === "stylesheet")
      return r.fulfill({ contentType: "text/css", body: replacement.stylesheet });
    if (url.pathname === "/fhir/Composition" && url.searchParams.get("_id") === fixture + "-draft")
      return r.fulfill({
        json: { resourceType: "Bundle", type: "searchset", entry: draft ? [{ resource: draft }] : [] },
      });
    return r.continue();
  });
  async function bounds(name) {
    const result = await p.evaluate(() => ({
      overflow: document.body.scrollWidth > innerWidth,
      clipped: [...document.querySelectorAll(".folio-notes:not([hidden]),.folio-ribbon,.folio-bottom")].some(
        (el) => el.scrollWidth > el.clientWidth + 1,
      ),
      tiny: [
        ...document.querySelectorAll(
          ".folio-ribbon button,.folio-ribbon .icon-button,.folio-notes .icon-button,.folio-tools button,.folio-bottom button",
        ),
      ].filter((e) => e.offsetWidth && (e.offsetWidth < 40 || e.offsetHeight < 40)).length,
    }));
    assert(
      !result.overflow && !result.clipped && (!mobile || result.tiny === 0),
      width + " " + name + " " + JSON.stringify(result),
    );
  }
  async function busyBar() {
    if (!mobile) return;
    const test = await p.locator(".folio-ribbon").evaluate((el) => {
      const actions = el.querySelector(":scope > div"),
        comments = el.querySelector('[aria-label^="Comments"]');
      const edit = el.querySelector("button.primary"),
        saved = el.querySelector(".folio-saved");
      const pos = edit.offsetTop;
      const old = comments.lastChild.nodeValue,
        oldAction = edit.lastChild.nodeValue,
        status = saved?.dataset.coedit;
      comments.lastChild.nodeValue = "198";
      if (!saved) edit.lastChild.nodeValue = "Open draft";
      const presence = document.createElement("span");
      presence.className = "folio-people";
      presence.innerHTML =
        '<span><span class="avatar" style="width:25px;height:25px"></span></span>'.repeat(4) + "<small>+18</small>";
      actions.prepend(presence);
      if (saved) saved.dataset.coedit = "saved";
      const drift = edit.offsetTop - pos;
      presence.remove();
      if (saved) saved.dataset.coedit = status;
      else edit.lastChild.nodeValue = oldAction;
      comments.lastChild.nodeValue = old;
      return drift;
    });
    assert.equal(test, 0, width + " busy toolbar moved by " + test);
  }
  const button = (name) => p.getByRole("button", { name, exact: true });
  const panel = async (name) => {
    await button(/^Comments(, \d+)?$/).click();
    await p.locator(".thread-message").first().waitFor();
    await p.waitForTimeout(220);
    await bounds(name);
    const filter = p.getByLabel("Filter threads");
    const before = await filter.boundingBox();
    await filter.selectOption("resolved");
    assert.deepEqual(await filter.boundingBox(), before);
    await filter.selectOption("all");
    assert(
      await p
        .locator(".thread-who .avatar")
        .evaluateAll((nodes) => nodes.length > 0 && nodes.every((n) => n.offsetHeight === n.offsetWidth)),
    );
    await button("Close panel").click();
  };
  await p.goto(origin + "/pages/cf-441520961");
  await p.locator(".md-grid-scroll").first().waitFor();
  await bounds("tables");
  const grids = await p
    .locator(".folio-article .md-grid-scroll table")
    .evaluateAll((list) => list.map((t) => Math.min(...[...t.querySelectorAll("td")].map((c) => c.clientWidth))));
  assert(grids.length > 1 && grids.every((w) => w >= 90), width + " table widths " + grids);
  await p.goto(origin + "/pages/" + fixture);
  await p.locator(".folio-article").waitFor();
  await p.getByRole("button", { name: /^Version \d+, show all versions/ }).waitFor();
  await p.waitForTimeout(200);
  await bounds("reader");
  await busyBar();
  await p
    .locator(".folio-article .markdown")
    .first()
    .evaluate((el) => {
      const it = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = it.nextNode(); n; n = it.nextNode())
        if (n.textContent.trim().length > 4) {
          const r = new Range();
          r.selectNodeContents(n);
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          break;
        }
    });
  await p.waitForTimeout(180);
  assert(await p.evaluate(() => !!getSelection().toString()));
  assert.equal(await p.locator(".quote-pick").count(), mobile ? 0 : 1);
  await p.evaluate(() => getSelection().removeAllRanges());
  await panel("comments");
  await p.goto(origin + "/pages/" + fixture + "/edit");
  await p.locator(".cm-content").waitFor();
  await bounds("editor");
  await busyBar();
  await p.locator(".wr-import").waitFor();
  await panel("editcomments");
  await p.evaluate(() => {
    const { s, v } = window.sessionProbe;
    window.saved = s.text.toString();
    if (v.state.selection.main.head <= window.saved.indexOf("-->")) throw Error("Selection inside import metadata");
  });
  await button("Markdown").click();
  await p.locator(".wr-literal,.wr-import").first().waitFor({ state: "hidden" });
  assert(await p.evaluate(() => window.sessionProbe.v.state.doc.toString() === window.saved));
  await button("Write").click();
  await p.locator(".wr-import").waitFor();
  draft = await p.evaluate(() => {
    const { s, v, asDraft } = window.sessionProbe;
    if (s.text.toString() !== window.saved) throw Error("Changed Markdown on mode switch");
    v.dispatch({ changes: { from: v.state.doc.length, insert: "\n\nHuman comment" } });
    const external = window.saved.replace(/version (\d+)/, "version 9999");
    return { ...asDraft(external), meta: { versionId: "2" } };
  });
  await p.evaluate(() => window.sessionProbe.s.refresh());
  assert(await p.locator(".wr-import").evaluate((el) => el.textContent.includes("v9999")));
  await button("Markdown").click();
  assert(
    await p.evaluate(
      () =>
        window.sessionProbe.v.state.doc.toString() ===
        window.saved.replace(/version (\d+)/, "version 9999") + "\n\nHuman comment",
    ),
  );
  // A hand-written comment or a second adjacent comment is never folded.
  await p.evaluate(() => {
    const { v } = window.sessionProbe;
    const end = v.state.doc.line(1).to;
    v.dispatch({ changes: { from: end, insert: " <!-- Author note -->" } });
  });
  await button("Write").click();
  assert.equal(await p.locator(".wr-import").count(), 0);
  assert(await p.locator(".cm-content").evaluate((el) => el.textContent.includes("Author note")));
  assert.deepEqual(errors, []);
  console.log({ width, colorScheme, grids: grids.length, selection: mobile ? "native" : "desktop", merge: true });
  await p.close();
}
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    await Promise.all(
      [
        [320, "light"],
        [390, "dark"],
        [1366, "light"],
      ].map((x) => check(browser, ...x)),
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(
    e.message.slice(0, 200),
    e.stack
      .split("\n")
      .filter((s) => s.includes("check-wiki-layout"))
      .slice(0, 3),
  );
  process.exitCode = 1;
});
