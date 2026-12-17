// Cold document loads on an isolated, populated Stoke rehearsal. No writes
// through the UI. Only emit timings and route families, never page content.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.argv[2];
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
const requireDirectory = process.argv.includes("--directory");
const demoUser = process.argv.includes("--demo-user");
const cases = [
  ["home", "/", ".pulse a.iq-compact"],
  ["spaces", "/spaces", ".space-row a"],
  ["pages", "/s/FMG/pages", ".directory-row a"],
  ["page", "/pages/cf-40743450", ".folio h1"],
  ["calendar", "/calendar?view=agenda&date=2026-12-14", ".cal-event"],
  ["minutes", "/find?in=all&q=minutes&space=FHIRI", ".discovery li a"],
  ["issues", "/issues", ".iq-table tbody a"],
  ["priority", "/issues?q=done+%3D+false+ORDER+BY+priority", ".iq-table tbody a"],
  ["workgroup", "/s/FHIRI/issues", ".iq-table tbody a"],
  ["tracker", "/t/FHIR", ".iq-table tbody a"],
  ["issue", "/browse/FHIR-45425", "main h1"],
  ["issue-history", "/browse/FHIR-45425?tab=history", "details summary b","^v[0-9]+"],
  ["ballots", "/ballots", 'main select[aria-label="Ballot cycle"]:has(option)'],
  ["ballot-imports", "/ballots", "main.ballot-screen details summary", "^Imported ballots and feedback$"],
  ["forms", "/forms", '.fm-row, p','^No matching forms[.]$', '.fm-row'],
  ["directory-access", "/community?member=1", ".community-person .community-identity a"],
  ["analytics", "/analytics", "main a[href*='definitions']"],
];
(async()=>{
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || "/usr/bin/chromium"});
  try {
    let delay;
    async function open() {
      const ctx = await browser.newContext({viewport:{width:1440,height:900},serviceWorkers:"block"});
      await ctx.route("**/*", async r=>{
        const url = new URL(r.request().url());
        if (url.origin!==root) return r.abort();
        if (delay) await delay(url);
        return r.continue();
      });
      const page=await ctx.newPage();
      await page.addInitScript(({demoUser, requireDirectory})=>{
        if (demoUser || (requireDirectory && location.pathname === "/community"))
          localStorage.setItem("stoke.person","u-you");
        else localStorage.removeItem("stoke.person");
      },{demoUser, requireDirectory});
      page.setDefaultTimeout(6000);
      return page;
    }
    const page = await open();
    // Locator.waitFor backs off to long polling intervals. Measure the first
    // frame with a visible marker, including for in-page transitions.
    async function visible(selector,pattern="",unconditional="",target=page) {
      await target.waitForFunction(([css,re,any]) => {
        const match = new RegExp(re);
        return Array.from(document.querySelectorAll(css)).some(node =>
          node.getClientRects().length && (!re || (any && node.matches(any)) || match.test(node.textContent.trim())));
      },[selector,pattern,unconditional]);
    }
    if (demoUser) cases.push(["inbox","/inbox",".inbox-grid"]);
    async function visit(page, [label,path,selector,pattern,any]) {
      if (label==="analytics" && !process.argv.includes("--analytics")) {
        console.log(JSON.stringify({label,skipped:"requires local analytics snapshot"}));
        return;
      }
      const errors=[];
      const onError = () => errors.push("script");
      const onResponse = r => {
        // An account with no stored preferences starts with defaults.
        if (r.status()===404 && new URL(r.url()).pathname.startsWith("/fhir/Basic/pref-")) return;
        if (label==="directory-access" && new URL(r.url()).pathname==="/fhir/Practitioner/$community") return;
        if (r.status()>=400) errors.push(r.status());
      };
      page.on("pageerror",onError);
      page.on("response",onResponse);
      let ready=false;
      try {
        if (label==="directory-access") {
          const [response] = await Promise.all([
            page.waitForResponse(root + "/fhir/Practitioner/$community"),
            page.goto(root+path,{waitUntil:"domcontentloaded"}),
          ]);
          if (!requireDirectory && response.status()===404) {
            selector=".member-dir .community-access";
            pattern="directory is unavailable";
          } else if (!requireDirectory && !demoUser) {
            assert.equal(response.status(),403);
            selector=".member-dir button";
            pattern="Choose an account to view Community";
          } else {
            assert.equal(response.status(),200);
            assert.equal(response.request().headers()["x-stoke-acting-as"],"u-you");
          }
        } else await page.goto(root+path,{waitUntil:"domcontentloaded"});
        await visible(selector,pattern,any,page);
        if (label === "ballot-imports") {
          await page.locator(selector).click();
          await page.locator('main.ballot-screen a[href="/t/BALDEF"]').click();
          await visible('.iq-scroll[aria-busy="false"] tbody a', "^BALDEF-", "", page);
        }
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
        ready=true;
      } catch { errors.push("missing marker or timeout"); }
      const metrics = await page.evaluate(()=>{
        const resources = performance.getEntriesByType("resource");
        const requests = resources.filter(e=>["fetch","xmlhttprequest"].includes(e.initiatorType));
        const bytes=requests.reduce((n,r)=>n+r.decodedBodySize,0);
        const completed = [...performance.getEntriesByType("navigation"), ...resources];
        const encoded = entries => entries.reduce((n,r)=>n+r.encodedBodySize,0);
        const slowest=requests.sort((a,b)=>b.duration-a.duration)[0];
        return {ms:Math.round(performance.now()),requests:requests.length,bytes,
          encodedApi:encoded(requests),encodedTotal:encoded(completed),
          encodedAssets:encoded(resources.filter(e=>/\.(js|css|woff2?)$/.test(new URL(e.name).pathname))),
          transfer:completed.reduce((n,r)=>n+r.transferSize,0),
          slowest:slowest && new URL(slowest.name).pathname.split("/").slice(0,3).join("/"),
          duration:slowest && Math.round(slowest.duration)};
      });
      console.log(JSON.stringify({label,ready,errors,...metrics}));
      page.off("pageerror",onError);
      page.off("response",onResponse);
      if(!ready||errors.length) process.exitCode=1;
    }
    // Independent contexts avoid the per-origin connection cap of
    // shared tabs. This includes Chromium contention on the test host.
    if (process.argv.includes("--wave")) {
      const targets = cases.filter(([label])=>label!=="analytics");
      const peers = await Promise.all(targets.map((_,i)=>i ? open() : page));
      await Promise.all(targets.map((test,i)=>visit(peers[i],test)));
      return;
    }
    for (const test of cases) await visit(page,test);
    // Hold back one slow secondary group. The global page results must
    // render independently and keep their order when comments arrive.
    let release;
    const gate = new Promise(resolve=>{ release=resolve; });
    const comments = url => url.origin===root && url.pathname==="/fhir/Communication" &&
      url.searchParams.get("_content")==="minutes";
    delay = url=>comments(url) ? gate : undefined;
    let firstDates;
    const held = page.waitForRequest(r=>comments(new URL(r.url())));
    try {
      await page.goto(root+"/find?in=all&q=minutes",{waitUntil:"domcontentloaded"});
      await Promise.all([held,visible(".discovery section li time")]);
      const first = await page.evaluate(()=>{
        const rows = [...document.querySelectorAll(".discovery section:first-of-type li")];
        return {ms:Math.round(performance.now()), dates:rows.map(r=>r.querySelector("time")?.textContent),
          spaces:new Set(rows.map(r=>r.querySelector("small")?.textContent)).size};
      });
      firstDates=first.dates;
      assert(first.spaces>1);
      assert.deepEqual(first.dates,[...first.dates].sort().reverse());
      console.log(JSON.stringify({label:"global minutes before comments",ms:first.ms,spaces:first.spaces}));
    } finally {
      release();
      delay = undefined;
    }
    await visible(".discovery section:nth-of-type(2) li a");
    assert.deepEqual(await page.locator(".discovery section:first-of-type li time").allTextContents(),firstDates);
    await page.goto(root+"/issues",{waitUntil:"domcontentloaded"});
    const rows = '.iq-scroll[aria-busy="false"] tbody a';
    await visible(rows);
    async function time(label,act) {
      const start = await page.evaluate(()=>performance.now());
      await act();
      const end = await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(performance.now())))));
      console.log(JSON.stringify({label,ms:Math.round(end-start)}));
    }
    // Measure a completed mixed search from the masthead. Require both a
    // hit and settled groups, so an early partial result cannot mask errors.
    await page.keyboard.press("Control+k");
    const search = page.locator("#global-find");
    for (const [label,q] of [
      ["issue key","FHIR-60100"],
      ["space minutes","space:FHIRI minutes"],
      ["title","FHIR Infrastructure Minutes"],
      ["dotted path","Patient.name"],
      ["pasted title","Technical Steering Committee Meeting Minutes"],
    ]) {
      await time("find "+label, async()=>{
        await search.fill(q);
        await visible('#matches[aria-busy="false"] [role="option"]');
        assert.equal(await page.locator(".jump-error").count(),0);
      });
    }
    await page.keyboard.press("Escape");
    for (const key of ["FHIR","HTA","BALDEF","FHIR"]) {
      await time("switch "+key, async()=>{
        await page.locator('.iq-rail a[href="/t/'+key+'"]').click();
        await visible('.iq-scroll[aria-busy="false"] tbody a',"^"+key+"-");
      });
      await time("counts "+key, async()=>{
        await page.getByRole("button",{name:"By status",exact:true}).click();
        await visible('dialog .iq-option small','[0-9]');
      });
      await page.getByRole("dialog").getByRole("button",{name:"Close",exact:true}).click();
    }
    for (const field of ["Priority","Status","Summary","Key"]) {
      await time("sort "+field,async()=>{
        const button=page.locator(".iq-table th button").filter({hasText:field});
        const response=page.waitForResponse(r=>new URL(r.url()).pathname==="/fhir/Task" && r.ok());
        await button.click();
        await response;
        await visible(rows);
      });
    }
  } finally {await browser.close();}
})();
