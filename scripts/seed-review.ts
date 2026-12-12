// Demonstration identities only. The first sample is an ordinary editable wiki page.
import { EXT, SYS_SPACE_KEY, fieldSetToBasic, trackerToBasic, workflowToBasic } from "../src/model";
import { pageComposition } from "../src/wiki/model";
import { stampNarrative } from "../src/narrative";
import { reportForm, accounts, AUTHOR, REVIEW, reviewFields, reviewForm, reviewRecord, workflow } from "../src/review/model";
import { base } from "./seed-ballot";

async function local(path:string,body?:any){
  const res=await fetch(base+(path?"/"+path:""),{
    redirect:"error",headers:{accept:"application/fhir+json","content-type":"application/fhir+json","cache-control":"no-cache"},
    ...(body?{method:"POST",body:JSON.stringify(body)}:{}),
  });
  if(res.status===404&&!body)return undefined;
  if(!res.ok)throw new Error("Local HAPI "+res.status+" "+(await res.text()).slice(0,500));
  return res.json();
}
if(process.argv.slice(2).some(a=>a!==base))throw new Error("Only the dedicated local HAPI workspace is supported");
const group=(await local("Group?identifier="+encodeURIComponent(SYS_SPACE_KEY+"|FHIRI")))?.entry?.[0]?.resource;
if(!group)throw new Error("Seed FHIRI before the review examples.");
const resources:any[]=[
  ...accounts.map(([id,label])=>({resourceType:"Practitioner",id,name:[{text:label+" (review demo)"}],active:true})),
  fieldSetToBasic(reviewFields),workflowToBasic(workflow),trackerToBasic(reviewRecord),stampNarrative(reviewForm),stampNarrative(reportForm),
  pageComposition({
    id:"review-home-monitoring",space:group.id,author:AUTHOR,title:"Home monitoring · Review exercise",
    sections:[
      {title:"Scope",markdown:"Exchange blood pressure readings from a home cuff with a clinic. Retain the unit, measurement time and device identity."},
      {title:"Pilot",markdown:"Test the same example on two independent systems. Record how the clinic handles missing values."},
      {title:"Maintenance",markdown:"FHIR Infrastructure will review the pilot findings at its next meeting."},
    ],
  }),
];
const exists=await Promise.all(resources.map(r=>local(r.resourceType+"/"+r.id)));
// Upgrade only schema resources protected by the local exercise. Preserve edited sample pages and every response.
const entry:any[]=[];
for(const [i,resource] of resources.entries()){
  const old=exists[i];
  const url=resource.resourceType+"/"+resource.id;
  if(!old)entry.push({resource,request:{method:"PUT",url,ifNoneMatch:"*"}});
  else if(resource.id===reviewFields.id||resource.id===workflow.id){
    const missing=resource.extension.filter((x:any)=>!old.extension.some((e:any)=>e.url===x.url&&
      (x.extension?e.extension?.[0]?.valueCode===x.extension[0]?.valueCode:e.valueCode===x.valueCode)));
    if(missing.length)entry.push({resource:{...old,extension:[...old.extension,...missing]},request:{method:"PUT",url,ifMatch:'W/"'+old.meta.versionId+'"'}});
  }
}
if(!group.extension?.some((e:any)=>e.url===EXT.spaceTracker&&e.valueReference?.reference==="Basic/"+REVIEW)){
  (group.extension??=[]).push({url:EXT.spaceTracker,valueReference:{reference:"Basic/"+REVIEW}});
  entry.push({resource:group,request:{method:"PUT",url:"Group/"+group.id,ifMatch:'W/"'+group.meta.versionId+'"'}});
}
if(entry.length)await local("",{resourceType:"Bundle",type:"transaction",entry});
console.log(JSON.stringify({simulation:"local reviews",writes:entry.length,route:"/reviews"}));
