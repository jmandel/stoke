// Two minutes editors under a single identity and browser profile. Every
// request is intercepted. No running Stoke or HAPI instance is needed.
const { chromium } = require("playwright-core");
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:19003";
const bundle = JSON.parse(
  execFileSync(
    "bun",
    [
      "-e",
      `
import {pageComposition} from "./src/wiki/model";
import {SYS_SPACE_KEY} from "./src/model";
const compiled=await Bun.build({entrypoints:["index.html"],minify:true,splitting:true,publicPath:"/",target:"browser",define:{"process.env.NODE_ENV":JSON.stringify("production")}});
if(!compiled.success) throw Error(JSON.stringify(compiled.logs));
const [page,group]=[
  {...pageComposition({id:"test-minutes",title:"WGM minutes",author:"u-you",space:"cf-fhiri",sections:[{markdown:"Agenda\\n\\nDiscussion [Project Scope Statements](/t/PSS)"}]}),meta:{versionId:"1"}},
  {resourceType:"Group",id:"cf-fhiri",name:"FHIR Infrastructure",identifier:[{system:SYS_SPACE_KEY,value:"FHIRI"}]}
];
const assets={};
for (const out of compiled.outputs)assets["/"+out.path.split("/").pop()]={contentType:out.type,body:Buffer.from(await out.arrayBuffer()).toString("base64")};
console.log(JSON.stringify({page,group,assets}))
`,
    ],
    { maxBuffer: 16 * 1024 * 1024 }
  )
);
const url = origin + "/pages/test-minutes/edit";
const canvas = (p) => p.locator(".folio-canvas .cm-content");
const copies = async (p) =>
  p.evaluate(() =>
    Object.entries(localStorage)
      .filter(([k]) => k.startsWith("stoke.unsaved."))
      .map(([, raw]) => JSON.parse(raw).text)
  );
const button = (p, name) => p.getByRole("button", { name, exact: true });
async function type(p, where, text) {
  await canvas(p).focus();
  await p.keyboard.press(where);
  await p.keyboard.insertText(text);
  await p.waitForFunction(
    (text) => Object.entries(localStorage).some(([k, v]) => k.startsWith("stoke.unsaved.") && v.includes(text)),
    text
  );
}
async function check(browser, linksOnly = false) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 830 }, serviceWorkers: "block" });
  const errors = [];
  context.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
  await context.addInitScript(() => {
    if (location.protocol === "http:") localStorage.setItem("stoke.person", "u-you");
  });
  await context.route("**/*", (r) => {
    const req = r.request(),
      u = new URL(req.url());
    if (u.origin !== origin || req.method() !== "GET") return r.abort();
    const asset = bundle.assets[req.resourceType() === "document" ? "/index.html" : u.pathname];
    if (asset) return r.fulfill({ ...asset, body: Buffer.from(asset.body, "base64") });
    if (u.pathname === "/fhir/Composition/test-minutes") return r.fulfill({ json: bundle.page });
    if (u.pathname === "/fhir/Practitioner/$directory")
      return r.fulfill({ json: [{ id: "u-you", name: "Demo User" }] });
    if (u.pathname.endsWith("/$outline")) return r.fulfill({ json: [] });
    return r.fulfill({
      json: {
        resourceType: "Bundle",
        type: "searchset",
        entry: u.pathname === "/fhir/Group" ? [{ resource: bundle.group }] : [],
      },
    });
  });
  async function open(mobile = false) {
    const p = await context.newPage();
    p.setDefaultTimeout(10000);
    if (mobile) await p.setViewportSize({ width: 390, height: 830 });
    await p.goto(url);
    await canvas(p).waitFor();
    return p;
  }
  try {
    if (linksOnly) {
      const p=await open();
      for (const width of [1366, 360]) {
        await p.setViewportSize({width,height:680});
        const link=p.locator(".wr-link").filter({hasText:"Project Scope Statements"}).first();
        await link.click();
        const popup=p.getByRole("dialog",{name:"Link details"});
        await popup.waitFor({timeout:3000});
        assert.equal(await popup.locator("a").getAttribute("href"),"/t/PSS");
        assert.equal(await popup.locator("a").getAttribute("target"),"_blank");
        const rect=await popup.boundingBox();
        assert(rect.x>=0 && rect.x+rect.width<=width);
        if(process.env.SHOTS) await p.screenshot({path:process.env.SHOTS+"/link-"+width+".png"});
        await button(p,"Edit link").click();
        const form=p.getByRole("dialog",{name:"Edit link"});
        await form.getByLabel("Text",{exact:true}).fill("Proposals");
        await form.getByLabel("Link",{exact:true}).fill("javascript:alert(1)");
        await button(p,"Apply").click();
        await form.getByRole("alert").waitFor();
        await form.getByLabel("Link",{exact:true}).fill("/issues");
        await button(p,"Apply").click();
        await p.locator(".wr-link").filter({hasText:"Proposals"}).click();
        assert.equal(await popup.locator("a").getAttribute("href"),"/issues");
        await button(p,"Remove link").click();
        assert.match(await canvas(p).innerText(),/Proposals/);
        assert.equal(await p.locator(".wr-link").count(),0);
        await p.keyboard.press("Control+z");
        await p.locator(".wr-link").filter({hasText:"Proposals"}).waitFor({timeout:1500});
        await p.keyboard.press("Control+z");
        await link.waitFor();
      }
      assert.deepEqual(errors,[]);
      console.log("Visual link actions and undo passed at desktop and phone widths");
      return;
    }
    const [a, b] = await Promise.all([open(), open()]);
    await type(a, "Control+Home", "Attendance: 18 ");
    await type(b, "Control+End", " Motion passed");
    assert.equal((await copies(a)).length, 2);
    const third = await open();
    assert.equal(
      await button(third, "Review local changes").count(),
      0,
      "Active tabs must not be offered as abandoned work"
    );
    await Promise.all([a.close(), b.close(), third.close()]);
    const [review, stale] = await Promise.all([open(true), open()]);
    await review.getByText("2 unsaved copies on this device").waitFor();
    await type(review, "Control+End", " Recorded");
    assert.equal((await copies(review)).length, 3, "Typing during recovery needs its own slot");
    for (const p of [review, stale]) await button(p, "Review local changes").click();
    const pick = review.getByLabel("Local copy", { exact: true });
    const sample = async () => review.locator(".folio-recovery .redline").innerText();
    const before = await sample();

    await pick.selectOption({ index: 1 });
    assert.notEqual(before, await sample());
    await pick.selectOption({ index: 0 });
    const dialog = review.getByRole("dialog");
    assert.ok(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)
    );
    // A full quota must leave both source copies and the working text intact.
    await review.evaluate(() => {
      window.savedWrite = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("stoke.unsaved.")) throw new DOMException("Full", "QuotaExceededError");
        return window.savedWrite.call(this, key, value);
      };
    });
    await button(review, "Merge into draft").click();
    await dialog.getByRole("alert").waitFor();
    assert.equal((await copies(review)).length, 3);
    await review.evaluate(() => {
      Storage.prototype.setItem = window.savedWrite;
    });
    await button(review, "Merge into draft").click();
    await dialog.waitFor({ state: "detached" });
    await button(stale, "Merge into draft").click();
    await stale.getByRole("dialog").waitFor({ state: "detached" });
    assert.ok(!(await canvas(stale).innerText()).includes("Motion passed"));
    assert.ok(!(await canvas(stale).innerText()).includes("Attendance: 18"));
    assert.equal((await copies(review)).length, 2);
    await button(review, "Review local changes").click();
    await button(review, "Merge into draft").click();
    await dialog.waitFor({ state: "detached" });
    const entries = await copies(review);
    assert.equal(entries.length, 1);
    for (const text of ["Attendance: 18", "Motion passed", "Recorded"]) {
      assert.equal((await canvas(review).innerText()).split(text).length, 2);
      assert.equal(entries[0].split(text).length, 2);
    }
    assert.deepEqual(errors, []);
    console.log(
      "Same-account tabs retained separate edits. A stale review was rejected and both copies merged once into the third draft."
    );
  } finally {
    await context.close();
  }
}
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    await check(browser,true);
    await check(browser);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
