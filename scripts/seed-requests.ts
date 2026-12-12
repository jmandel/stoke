import { demoBase } from "./demo-target";
import {trackerToBasic} from "../src/model";
import {BASIC} from "../src/workflow/templates";
const url=demoBase+"/Basic/tracker-request";
const headers={accept:"application/fhir+json","content-type":"application/fhir+json"};
const r=await fetch(url,{headers});
if(r.status===404){
  const resource=trackerToBasic({id:"tracker-request",key:"REQUEST",name:"Form requests",counter:0,workflow:BASIC.workflow.id,fieldSet:BASIC.fieldSet.id});
  const save=await fetch(url,{method:"PUT",headers,body:JSON.stringify(resource)});
  if(!save.ok)throw Error("Request tracker failed "+save.status);
}else if(!r.ok)throw Error("Request tracker unavailable");
