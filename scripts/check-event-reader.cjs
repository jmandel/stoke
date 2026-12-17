// Read every imported Connectathon 44 track. No external requests or page text in logs.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin="http://127.0.0.1:8798";
(async()=>{
  const rows=await (await fetch(origin+"/fhir/Group/cf-fhir/$outline")).json();
  const tracks=rows.filter(r=>r.parent==="cf-498537691" && /^cf-\d+$/.test(r.id));
  assert.equal(tracks.length,26);
  const browser=await chromium.launch({executablePath:"/usr/bin/chromium"});
  const failures=[];
  try {
    const p=await browser.newPage({viewport:{width:390,height:840},isMobile:true,hasTouch:true,colorScheme:"dark"});
    await p.route("**/*",r=>r.request().method()==="GET" && new URL(r.request().url()).origin===origin ? r.continue():r.abort());
    p.setDefaultTimeout(10000);
    await p.goto(origin+"/pages/cf-498537691");
    await p.locator(".ct-navigation").getByRole("link",{name:/Tracks/}).click();
    await p.locator(".ct-line").first().waitFor();
    const links=await p.locator(".ct-directory .ct-line").evaluateAll(els=>els.map(el=>el.pathname));
    for (const {id} of tracks) {
      const path=links.find(x=>x.endsWith("/"+id.slice(3)));
      if (!path) {failures.push([id,"directory"]);continue}
      await p.goto(origin+path);
      const panel=p.locator(".ct-panel");
      await p.locator(".folio-article").waitFor();
      await panel.getByRole("button",{name:"Sign up",exact:true}).waitFor();
      await p.locator(".ct-navigation").getByRole("link",{name:/Participants/}).click();
      await panel.locator(".ct-members").waitFor();
      assert.equal(await panel.locator('a[href="/pages/cf-498537691?ct=tracks"]').count(),1);
      for (const width of [390,320,768]) {
        await p.setViewportSize({width,height:840});
        const ok=await p.evaluate(async()=>{
          await document.fonts.ready;
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          const panel=document.querySelector(".ct-panel");
          return document.documentElement.scrollWidth<=innerWidth+1 && panel.scrollWidth<=panel.clientWidth+1;
        });
        if (!ok) failures.push([id,width]);
      }
      await p.setViewportSize({width:390,height:840});
    }
    assert.deepEqual(failures,[]);
    console.log(tracks.length,"imported tracks, event navigation, sign-up controls, participants and layout at 320, 390 and 768");
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
