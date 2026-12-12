// Smoke-test the disposable demo only. Never print a credential or resource.
import { strict as assert } from "node:assert";
import { pageComposition, draftComposition } from "../src/wiki/model";
import { pageTarget } from "../src/agent/targets";

const base = "http://127.0.0.1:8798";
const id = "probe-" + crypto.randomUUID(), path = "/fhir/Composition/"+id;
const owner="u-you";
const page=pageComposition({id,space:"cf-fhiri",title:"Draft delegation check",sections:[],author:owner});
const target=pageTarget({page:{id,title:page.title,space:"cf-fhiri",raw:page}});
const scope=target.scopes[0].value;
assert.equal(scope,"draft:"+id);
const prompt=target.prompt({origin:base,scope,task:"Prepare next week's agenda"});
assert(prompt.includes("Prepare next week's agenda") && !prompt.includes("/$publish"));
const acting={"X-Stoke-Acting-As":owner};
let bearer="", tokenId="";
const tokens="/auth/agent-tokens";
async function call(method:string,url:string,body?:unknown,agent=false,expected=[200,201],version?:string) {
  const res=await fetch(base+url,{method,redirect:"error",headers:{
    ...(agent?{Authorization:"Bearer "+bearer}:acting),
    "content-type":"application/json",accept:"application/json",
    ...(version?{"If-Match":'W/"'+version+'"'}:{}),
  },body:body===undefined?undefined:JSON.stringify(body)});
  const json:any=await res.json().catch(()=>({}));
  assert(expected.includes(res.status),method+" "+url.split("/revoke")[0].split("tokens/")[0]+" HTTP "+res.status+" "+(json.issue?.[0]?.diagnostics??json.error??"").slice(0,140));
  return json;
}
await call("PUT",path,page);
try {
  const t=await call("POST",tokens,{scope,label:"Demo verification",expiresInDays:1});
  bearer=t.token; tokenId=t.id;
  const draft=draftComposition(page,{title:page.title,sections:[{markdown:"Agenda\n\n```issues\nspace = FHIRI AND done = false\n```"}]});
  await call("PUT",path+"-draft",draft,true);
  const saved=await call("GET",path+"-draft");
  const v=saved.meta.versionId;
  assert(JSON.stringify(saved).includes("FHIRI AND done"));
  await call("PUT",path+"-draft",draft,true,[428]);
  await call("PUT",path+"-draft",draft,true,[409],"0");
  await call("POST",path+"/$publish",undefined,true,[403],v);
  await call("DELETE",path+"-draft",undefined,true,[403],v);
  await call("PUT",path+"2-draft",{...draft,id:id+"2-draft"},true,[403]);
  const history=await call("GET","/fhir/Provenance?target=Composition/"+id+"-draft");
  assert(JSON.stringify(history).includes("Device/"+t.device));
  await call("POST",tokens+"/"+tokenId+"/revoke");
  tokenId="";
  await call("PUT",path+"-draft",draft,true,[401],v);
  console.log("Draft saved and attributed. Missing and stale versions, publication, deletion, unrelated draft and revoked access rejected.");
} finally {
  if (tokenId) await call("POST",tokens+"/"+tokenId+"/revoke");
  await call("DELETE",path+"-draft",undefined,false,[200,204,404,410]);
  await call("DELETE",path,undefined,false,[200,204,404,410]);
}
