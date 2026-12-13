// Only the isolated rehearsal can create an issue. --demo is read-only.
const assert=require("node:assert/strict");
const {chromium}=require("playwright-core");
const demo=process.argv.includes("--demo");
const origin=demo?new URL(process.env.STOKE_ORIGIN || "http://127.0.0.1:8798").origin:"http://127.0.0.1:18879";
const params=new URLSearchParams({tracker:"FHIR",specification:"FHIR-core",raisedinversion:"R5",relatedurl:"http://hl7.org/fhir/R5/patient.html",workgroup:"FHIR Infrastructure"});
const headers={"X-Stoke-Acting-As":"u-you"};
(async()=>{
  const b=await chromium.launch({executablePath:"/usr/bin/chromium"});
  let id;
  try {
    for(const width of [390,1366]){
      const p=await b.newPage({viewport:{width,height:850},isMobile:width<500,hasTouch:width<500});
      p.setDefaultTimeout(10000);
      await p.route("**/*",r=>new URL(r.request().url()).origin===origin ? r.continue():r.abort());
      await p.addInitScript(()=>localStorage.setItem("stoke.person","u-you"));
      await p.goto(origin+"/issues/new?"+params);
      const input=name=>p.getByLabel(name,{exact:true}).first();
      const spec=input("Specification");
      assert.equal(await spec.inputValue(),"FHIR-core");
      assert.equal(await input("Raised in Version").inputValue(),"R5");
      assert.equal(await input("Related URL").inputValue(),params.get("relatedurl"));
      const artifact=input("Related Artifact(s)");
      await artifact.fill("Patient");
      await p.locator('datalist option[value="FHIR-core-Patient"]').first().waitFor({state:"attached"});
      await artifact.fill("FHIR-core-Patient");
      await input("Related Page(s)").fill("search");
      await p.locator('datalist option[value="FHIR-core-search"]').first().waitFor({state:"attached"});
      await input("Related Page(s)").fill("FHIR-core-search");
      await spec.fill("FHIR-extensions");
      await input("Raised in Version").fill("5.3.0");
      await p.locator('datalist option[value="5.3.0-ballot"]').first().waitFor({state:"attached"});
      assert.equal(await p.locator('datalist option[value="FHIR-core-search"]').count(),0);
      assert.equal(await artifact.inputValue(),"FHIR-core-Patient");
      await spec.fill("FHIR-core");
      await input("Raised in Version").fill("R4");
      await input("Related URL").fill("https://hl7.org/fhir/R4/patient.html");
      assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      if(!demo && width===1366){
        const title="Feedback rehearsal "+crypto.randomUUID();
        await input("Summary").fill(title);
        await input("Description").fill("Editable launch context check");
        const saved=p.waitForResponse(r=>r.url().endsWith("/Task/$create"));
        await p.locator(".iq-create form button.primary").click();
        const response=await saved;
        assert(response.ok(),"create returned "+response.status());
        const created=await response.json();
        assert.equal(created.description,title);
        id=created.id;
        const stored=await fetch(origin+"/fhir/Task/"+id,{headers}).then(r=>r.json());
        const fields=JSON.stringify(stored.extension);
        for(const value of ["FHIR-core-Patient","FHIR-core-search","R4","https://hl7.org/fhir/R4/patient.html"])assert(fields.includes(value),value);
        assert(!fields.includes(params.get("relatedurl")));
      }
      console.log(width,"deep link, manual edits, dependent suggestions"+(id?", persisted issue":""));
      await p.close();
    }
  }finally{
    await b.close();
    if(id)assert((await fetch(origin+"/fhir/Task/"+id,{method:"DELETE",headers,redirect:"error"})).ok);
  }
})().catch(e=>{console.error(e);process.exitCode=1});
