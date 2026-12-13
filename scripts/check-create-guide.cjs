// Run the answer example served by the rehearsal. Never print token or resource bodies.
const assert=require("node:assert/strict");
const origin="http://127.0.0.1:18879";
const actor={"x-stoke-acting-as":"u-you","content-type":"application/json"};
async function call(path,headers,body,method=body?"POST":"GET"){
  const r=await fetch(origin+path,{headers,body:body?JSON.stringify(body):undefined,method,redirect:"error"});
  assert(r.ok,method+" "+path.split("?")[0]+" HTTP "+r.status);
  return r.status===204?null:r.json();
}
(async()=>{
 const doc=await fetch(origin+"/llms-full.txt?section=create-issue").then(r=>r.text());
 const items=JSON.parse(doc.match(/```json\n([\s\S]*?)\n```/)[1]);
 const token=await call("/auth/agent-tokens",actor,{scope:"space:cf-fhiri",label:"Issue creation guide rehearsal"});
 assert(token.token && token.device);
 const headers={authorization:"Bearer "+token.token,accept:"application/fhir+json","content-type":"application/fhir+json"};
 let task;
 try{
   const form=await call("/fhir/Task/$populate?tracker=FHIR&space=FHIRI",headers);
   const response=form.parameter.find(p=>p.name==="response").resource;
   const merged=new Map(response.item.map(i=>[i.linkId,i]));
   for(const item of items)merged.set(item.linkId,item);
   const title="Feedback guide "+crypto.randomUUID();
   merged.get("summary").answer[0].valueString=title;
   merged.get("description").answer[0].valueString="Check the issue reporting guide.";
   response.item=[...merged.values()];
   response.status="completed";
   const body={resourceType:"Parameters",parameter:[
     {name:"requestId",valueString:crypto.randomUUID()},
     {name:"tracker",valueString:"FHIR"},
     {name:"space",valueString:"FHIRI"},
     {name:"questionnaireResponse",resource:response}
   ]};
   task=await call("/fhir/Task/$create",headers,body);
   assert.equal(task.description,title);
   assert(task.identifier.some(i=>i.system.endsWith("/sid/issue-key")&&/^FHIR-\d+$/.test(i.value)));
   const retry=await call("/fhir/Task/$create",headers,body);
   assert.equal(retry.id,task.id);
   const qr=await call("/fhir/QuestionnaireResponse?subject=Task/"+task.id,headers);
   assert.equal(qr.entry.length,1);
   const provenance=await call("/fhir/Provenance?target=Task/"+task.id,headers);
   assert(JSON.stringify(provenance).includes("Device/"+token.device));
   console.log("Guide answers, scoped creation, same-ID retry, single response and agent attribution passed");
 } finally {
   await call("/auth/agent-tokens/"+token.id+"/revoke",actor,undefined,"POST").catch(async err=>{
     const check=await fetch(origin+"/fhir/Task?_count=1",{headers});
     if(check.status!==401)throw err;
   });
   if(task?.id)await call("/fhir/Task/"+task.id,actor,undefined,"DELETE");
 }
})().catch(e=>{console.error(e.message);process.exitCode=1});
