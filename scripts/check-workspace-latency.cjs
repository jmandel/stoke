// Local read-only Chromium run on a seeded Stoke demo. Overlay this checkout
// without restarting the server or omitting the real HAPI data. Two animation
// frames from trusted keydown approximate an opportunity to paint, not INP.
// Run node scripts/check-workspace-latency.cjs with playwright-core on NODE_PATH.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const origin = "http://127.0.0.1:8798";
const bundle =
  JSON.parse(
    execFileSync(
      "bun",
      [
        "-e",
        `
const out=await Bun.build({entrypoints:["index.html"],minify:true,publicPath:"/",target:"browser",define:{"process.env.NODE_ENV":JSON.stringify("production")}});
if(!out.success)throw new Error("build failed");
const get=async ext=>{
 const chunks=out.outputs.filter(f=>f.path.endsWith(ext))
 if(chunks.length!==1)throw new Error("Expected one SPA bundle for "+ext);
 return chunks[0].text()
};
console.log(JSON.stringify({script:await get(".js"),stylesheet:await get(".css")}))
`,
      ],
      { maxBuffer: 24 * 1024 * 1024 },
    ),
  );

async function check(browser, width) {
  const mobile = width < 500;
  const page = await browser.newPage({
    viewport: { width, height: 840 },
    colorScheme: mobile ? "dark" : "light",
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: mobile ? 4 : 1 });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.name));
  let pageTwo = 0, delayed = false;
  let release, advance;
  const gate = new Promise((resolve) => { release = resolve; });
  const boundary = new Promise((resolve) => { advance = resolve; });
  await page.route("**/*", async (route) => {
    const req = route.request(), u = new URL(req.url()), type = req.resourceType();
    if (u.origin !== origin || req.method() !== "GET") return route.abort();
    if (Object.hasOwn(bundle, type))
      return route.fulfill({ body: bundle[type], contentType: type === "script" ? "application/javascript" : "text/css" });
    if (u.pathname === "/fhir/Task" && u.searchParams.get("summary:contains") === "minutes") {
      delayed = true;
      await gate;
    }
    if (u.pathname === "/fhir/Task" && u.searchParams.get("_offset") === "50") {
      pageTwo++;
      await boundary;
    }
    return route.continue();
  });
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.addInitScript(() => {
    localStorage.setItem("stoke.person", "u-you");
    window.timings = [];
    addEventListener("keydown", (e) => {
      if (e.key === "Alt" || e.key === "Control") return;
      const sample = { start: e.timeStamp };
      window.timings.push(sample);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        sample.delay = Math.round(performance.now() - sample.start);
      }));
    }, true);
  });
  async function measure(name, press, count, budget) {
    await page.evaluate(() => { window.timings = []; });
    await press();
    await page.waitForFunction(() => window.timings.length && window.timings.every((x) => x.delay != null));
    const timings = await page.evaluate(() => window.timings.map((x) => x.delay));
    assert.equal(timings.length, count, name+" keyboard input lost");
    timings.sort((a,b) => a-b);
    const p95 = timings[Math.ceil(timings.length * .95)-1];
    console.log({width,name,count,p95,max:timings.at(-1),budget});
    assert(p95 <= budget, name+" p95 over "+budget+" ms");
  }
  const press = (key) => page.keyboard.press(key);
  const repeat = async (key, count, delay = 0) => {
    for (let i=0;i<count;i++) {
      await press(key);
      if (delay) await page.waitForTimeout(delay);
    }
  };
  const fast = mobile ? 120 : 80;
  const rows = page.locator(".iq-table tr[data-key]");
  try {
    await page.goto(origin+"/t/FHIR");
    await rows.nth(49).waitFor();
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await measure("move", () => repeat("j", 12), 12, fast);
    assert(await rows.nth(11).evaluate((el) => el === document.activeElement));
    await measure("select", () => repeat("x", 8, 35), 8, mobile ? 170 : 110);
    assert.equal(await page.locator(".iq-picked").count(), 0);
    await measure("open preview", () => press("Enter"), 1, mobile ? 250 : 180);
    await page.locator(".iq-preview").waitFor();
    await measure("step", () => repeat("Alt+ArrowDown", 12, 45), 12, mobile ? 180 : 120);
    assert(await rows.nth(23).evaluate((el) => el.classList.contains("iq-current")));
    await press("Escape");
    await page.waitForFunction(() => document.activeElement.matches(".iq-table tr[data-key]"));
    const input = page.locator("#global-find");
    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        if (!document.querySelector('#matches a[href^="/p/"]')) return;
        observer.disconnect();
        requestAnimationFrame(() => requestAnimationFrame(() => { window.titlePaint = performance.now(); }));
      });
      observer.observe(document.body, {childList:true,subtree:true});
    });
    await measure("global typing", async () => {
      await press("/");
      await input.pressSequentially("minutes", {delay:45});
    }, 8, fast);
    assert(await input.evaluate((el) => el === document.activeElement));
    // Keep the issue source blocked. Measure browser work from completion
    // of the independent title search, excluding cold backend latency.
    await page.locator('#matches a[href^="/p/"]').first().waitFor({timeout:5000});
    assert(delayed, "issue request was never made");
    await page.waitForFunction(() => window.titlePaint);
    const pagePaint = await page.evaluate(() => {
      const results = performance.getEntriesByType("resource").filter(e => {
        const u = new URL(e.name);
        return u.pathname === "/fhir/Composition" && u.searchParams.get("title:contains") === "minutes";
      });
      const first = results.find(r => !new URL(r.name).searchParams.has("author") && r.responseEnd <= window.titlePaint) || results[0];
      return Math.round(window.titlePaint - first.responseEnd);
    });
    console.log({width, titleResponseToPaint:pagePaint});
    assert(pagePaint>=0 && pagePaint <= (mobile ? 500 : 300), "title results slow or absent");
    await measure("result navigation", () => repeat("ArrowDown", 10), 10, fast);
    const key = await input.getAttribute("aria-activedescendant");
    const link = await page.locator("#"+key).getAttribute("href");
    release();
    await page.waitForTimeout(300);
    assert.equal(await page.locator("#"+key).getAttribute("href"),link);
    await press("Escape");
    // Hold page 2 through key repeat, then verify exactly one list request
    // supplies both preview and table at the boundary.
    await rows.last().focus();
    await press("Enter");
    await page.locator(".iq-preview").waitFor();
    await repeat("Alt+ArrowDown", 3, 35);
    advance();
    await page.waitForURL(u => u.searchParams.get("offset") === "50");
    await rows.first().evaluate((el) => el.isConnected);
    await page.waitForFunction(() => document.querySelector(".iq-table tr[data-key]")?.classList.contains("iq-current"));
    await page.waitForTimeout(300);
    assert.equal(pageTwo,1,"duplicate page fetch on preview boundary");
    assert.deepEqual(errors,[]);
  } finally {
    release();
    advance();
    await page.close();
  }
}
(async()=>{
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || "/usr/bin/chromium"});
  try {
    for (const width of [1366,390]) await check(browser,width);
  } finally {
    await browser.close();
  }
})();
