import { demoBase } from "./demo-target";
// The mirror supplies status histories but no authoritative group rosters.
// Configure the four imported workflows on the disposable HAPI only. Normal
// $transition checks, identity, agent scope, forms and history still apply.
const root=demoBase+"/";
for(const workflow of ["fhir-feedback","pss","hta","utg-proposal"]){
 const url=root+"Basic/workflow-"+workflow;
 const response=await fetch(url,{redirect:"error",headers:{accept:"application/fhir+json"}});
 if(!response.ok)throw Error(workflow+" read failed");
 const resource=await response.json();
 let count=0;
 for(const extension of resource.extension){
   const role=extension.extension?.find((p:any)=>p.url==="who");
   if(role?.valueCode==="members"){role.valueCode="anyone";count++}
 }
 if(!count)continue;
 const saved=await fetch(url,{method:"PUT",redirect:"error",headers:{"Content-Type":"application/fhir+json","If-Match":'W/"'+resource.meta.versionId+'"'},body:JSON.stringify(resource)});
 if(!saved.ok)throw Error(workflow+" update failed "+saved.status);
 console.log(workflow,count);
}
export {};
