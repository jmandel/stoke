// Run with Node, playwright-core and a system Chromium. Local seeded demo only.
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const origin='http://127.0.0.1:8798';
async function exercise(browser,width){
 const page=await browser.newPage({viewport:{width,height:850}});
 page.setDefaultTimeout(7000);
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message.slice(0,120)));
 await page.route('**/*',route=>{
   const r=route.request();
   return r.url().startsWith(origin+'/')&&r.method()==='GET'?route.continue():route.abort();
 });
 const find=s=>page.locator(s).first();
 const settle=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
 const visit=async path=>{
   await page.goto(origin+path);
   await page.waitForSelector('main h1');
   await page.evaluate(()=>document.fonts.ready);
   await settle();
 };
 async function stable(selectors){
   const measure=async()=>Promise.all(selectors.map(s=>find(s).boundingBox()));
   await settle();
   const initial=await measure();
   return async()=>{
     await settle();
     const current=await measure();
     for(const [n,box] of initial.entries()){
       assert(box&&current[n],selectors[n]+' missing');
       for(const dim of ['x','y','width','height']){
         const a=box[dim],b=current[n][dim];
         assert(Math.abs(a-b)<1,width+' '+selectors[n]+' '+dim+' changed '+a+' to '+b);
       }
     }
   };
 }
 await visit('/spaces');
 await find('.person-trigger').click();
 const account=find('.palette input');
 await account.waitFor();
 const picker=await stable(['.palette','.palette input']);
 for(const q of ['jmand','zzzzzzzz','']){await account.fill(q);await picker()}
 await page.keyboard.press('Escape');
 const filter=find('input[placeholder="Filter spaces"]');
 const directory=await stable(['.masthead', 'input[placeholder="Filter spaces"]']);
 for(const q of ['FHIR','zzzzzzzz','']){await filter.fill(q);await directory()}
 const search=find('#global-find');
 await search.click();
 assert(await search.evaluate(e=>document.activeElement===e));
 const header=await stable(['#global-find','.masthead']);
 await search.pressSequentially('2026',{delay:30});
 await header();
 await page.waitForTimeout(450);
 await header();
 await page.keyboard.press('Escape');
 await page.evaluate(()=>localStorage.setItem('stoke.person','cf-jmandel'));
 if(width>840){
   await visit('/s/FHIRI');
   await page.waitForSelector('.branch');
   await page.getByTitle('Find in these pages').click();
   const tree=await stable(['.tree-filter','.branches']);
   for(const q of ['2','20','2026','xxxxxx','']){await find('.tree-filter').fill(q);await tree()}
 }
 await visit('/issues');
 await page.getByRole('button',{name:'Agent',exact:true}).first().click();
 const grant=find('.handoff select');
 const handoff=await stable(['.handoff','.handoff textarea','.handoff select','.handoff .primary']);
 await grant.selectOption('account');
 await handoff();
 await find('.handoff summary').click();
 await handoff();
 await page.keyboard.press('Escape');
 await visit('/browse/FHIR-60118');
 await find('.iq-map-button').click();
 const workflow=await stable(['.iq-workflow','.iq-sources','.iq-map-rows','.iq-map-rows th:first-child']);
 for(const button of await page.locator('.iq-sources button').all()){
   await button.click();await workflow();
 }
 await page.getByRole('button',{name:'Matrix',exact:true}).click();
 await find('.iq-matrix td button').click();
 await find('.iq-map-rows').waitFor();
 await page.keyboard.press('Escape');
 await page.getByRole('button',{name:/Propose disposition|Edit proposal/}).first().click();
 const resolution=find('dialog select');
 await resolution.waitFor();
 await resolution.focus();
 await page.evaluate(()=>document.querySelector('.iq-sheet-body').scrollTop=60);
 const form=await stable(['.iq-sheet','.iq-sheet header','.iq-sheet-body','dialog select']);
 for(const label of ['Persuasive','Retracted','Persuasive']){
   await resolution.selectOption({label});await form();
 }
 assert.deepEqual(errors,[]);
 await page.close();
 console.log(width+' px passed');
}
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM||'/usr/bin/chromium'});
 try{for(const width of [1366,390])await exercise(browser,width)}
 finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
