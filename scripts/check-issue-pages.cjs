// Read-only fixture in the FHIR-I import. No screenshots of page contents are saved.
const {chromium}=require("playwright-core");
const assert=require("node:assert/strict");
const origin=process.env.STOKE_ORIGIN || "http://127.0.0.1:8798";
(async()=>{
 const b=await chromium.launch({executablePath:process.env.CHROMIUM||"/usr/bin/chromium"});
 try {
  for(const width of [1280,390,320]){
   const p=await b.newPage({viewport:{width,height:820},colorScheme:width===390?"dark":"light",hasTouch:width<500,isMobile:width<500});
   const errors=[];
   p.on("pageerror",e=>errors.push(e.message));
   p.setDefaultTimeout(12000);
   await p.goto(origin+"/browse/FHIR-52350?tab="+(width===390?"pages":"links"));
   const tabs=p.locator(".iq-note-tabs");

   const a=p.locator('.iq-mention').filter({has:p.locator('a[href*="/513540888?"]')});
   await a.waitFor();
   assert(await a.evaluate(e=>e.getBoundingClientRect().top>0 && e.getBoundingClientRect().bottom<innerHeight));
   assert(await tabs.evaluate(e=>e.getBoundingClientRect().top>=45));
   await a.locator("summary").click();
   assert.equal(await a.locator("mark").innerText(),"FHIR-52350");
   assert(await tabs.evaluate(e=>e.scrollWidth<=e.clientWidth));
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   assert.match(await a.locator("p").innerText(),/was resolved/);
   await a.locator("a").click();
   await p.waitForURL(/version=\d+&mention=FHIR-52350/);
   const hit=p.locator(".folio-cited-issue").nth(Number(new URL(p.url()).searchParams.get("occurrence"))-1);
   await hit.waitFor();
   assert(await hit.evaluate(e=>e.getBoundingClientRect().top>0 && e.getBoundingClientRect().top<innerHeight));
   await p.getByRole("button",{name:"Linked issues",exact:true}).click();
   const linked=p.locator('.folio-mentions li').filter({has:p.locator('a[href="/browse/FHIR-52350"]')});
   await linked.waitFor();
   assert.equal(await p.locator(".folio-notes").getByText(/Create linked issue|File issue against/).count(),0);
   assert.equal(await linked.count(),1);
   assert.match(await linked.innerText(),/Disposition · Persuasive/);
   assert(await p.locator(".folio-notes").evaluate(e=>e.scrollWidth<=e.clientWidth+1));
   await linked.locator("a").click();
   await p.waitForURL(/browse\/FHIR-52350/);
   const field=p.locator('.iq-facts a[href*="relatedartifacts"]').first();
   await field.click();
   await p.waitForURL(/issues\?q=.*relatedartifacts/);
   await p.locator('.iq-desk a[href*="FHIR-52350"]').first().waitFor();
   const list=p.url();
   const row=p.locator('.iq-desk [data-key="FHIR-52350"]');
   await row.locator('a[href="/browse/FHIR-52350"]').first().click();
   const preview=p.locator(".iq-preview");
   await preview.getByRole("heading",{name:"Links",exact:true}).scrollIntoViewIfNeeded();
   await a.locator("a").click();
   await p.waitForURL(/version=\d+&mention=FHIR-52350/);
   await p.goBack();
   await preview.getByRole("button",{name:"Back to results"}).click();
   await p.waitForURL(list);
   await row.waitFor();
   await p.waitForFunction(()=>document.activeElement?.getAttribute("data-key")==="FHIR-52350");
   assert(await row.evaluate(e=>e.getBoundingClientRect().bottom>0 && e.getBoundingClientRect().top<innerHeight));
   // Parallel calls on the same day. Every result needs its own evidence.
   await p.goto(origin+"/browse/FHIR-58496");
   assert.equal(await tabs.getByRole("button",{name:"Pages",exact:true}).count(),0);
   await p.locator(".iq-mention").first().waitFor();
   for (const link of await p.locator(".iq-mention").all())
     assert.equal(await link.locator("mark").textContent(),"FHIR-58496");
   assert.deepEqual(errors,[]);
   console.log(width,"Issue → published passage → issue → artifact query → minutes → focused result");
   await p.close();
  }
 } finally {await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
