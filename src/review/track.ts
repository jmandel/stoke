import { eventPageOf, TRACK_EVENT, TRACK_LEAD, importSourceOf } from "../connectathon/model";
import { participationFromPage } from "../connectathon/pages";
import { pageComposition, type Page } from "../wiki/model";
export const EVENT="cf-498537691";
export const STAFF="review-staff";
export const trackPage=(p:Page)=>eventPageOf(p.raw)==="Composition/"+EVENT;
export function trackAuthor(p:Page,id:string){
  if(!trackPage(p))return false;
  // A designated demo lead can exercise the legacy pages without claiming an imported identity.
  return Boolean((id==="review-author"&&importSourceOf(p.raw)) ||
    p.raw.extension?.some((e:any)=>e.url===TRACK_LEAD&&e.valueReference?.reference==="Practitioner/"+id));
}
export type NewTrack={
  action:"track";title:string;sponsor:string;spec:string;goal:string;roles:string;scenario:string;kickoff:string;
};
export type Report={
  artifacts:string;systems:string;results:string;target:string;evidence?:string;
};
export function reportProblem(data?:Report){
  if(!data||![data.artifacts,data.systems,data.results].every(v=>typeof v==="string"&&v.trim()&&v.length<=4000))return "List tested artifacts, systems and results.";
  if(typeof data.target!=="string"||!["0","1","2","3","4","5"].includes(data.target))return "Choose the target maturity level.";
  if(Number(data.target)>=2){
    if(new Set(data.systems.split("\n").map(x=>x.trim().toLowerCase()).filter(Boolean)).size<3)
      return "For this FMM 2+ exercise, list at least three distinct systems, one per line.";
    if(typeof data.evidence!=="string"||!data.evidence.trim()||data.evidence.length>4000)return "Explain the independent implementation evidence for FMG.";
  }
}
export function newTrackWrites(c:NewTrack,actor:string,id:string,event:Page,template:Page,deny:(n:number,s:string)=>Error){
  if(!event.space||event.id!==EVENT||event.type!=="wiki-page"||event.draftOf||!template.versionId||template.space!==event.space||template.type!=="wiki-template")
    throw deny(422,"The local event or template is unavailable.");
  for(const v of [c.title,c.sponsor,c.spec,c.scenario,c.kickoff]){
    if(typeof v!=="string"||!v.trim()||/[\r\n]/.test(v)||v.length>200)throw deny(422,"Enter the title, sponsor, specification, scenario and kickoff.");
  }
  if(typeof c.goal!=="string"||!c.goal.trim()||c.goal.length>4000||typeof c.roles!=="string"||!c.roles.trim()||c.roles.length>1000)
    throw deny(422,"Describe your goal and name the participating roles.");
  const roles=[...new Set(c.roles.split("\n").map(s=>s.trim()).filter(Boolean))];
  const sections=[
    {code:"summary",markdown:c.goal},
    {code:"properties",title:"Properties",markdown:"- Leads: @"+actor+"\n- Kickoff: "+c.kickoff+"\n- Work group: "+c.sponsor+"\n- Specification: "+c.spec},
    {code:"roles",title:"Roles",markdown:"",sections:roles.map(title=>({title,code:"role",markdown:""}))},
    {code:"scenarios",title:"Scenarios",markdown:"",sections:[{title:c.scenario,code:"scenario",markdown:c.goal}]},
  ];
  const page=pageComposition({id,space:event.space,parent:event.id,title:c.title,author:actor,sections,fromTemplate:"Composition/"+template.id+"/_history/"+template.versionId});
  page.extension.push({url:TRACK_EVENT,valueReference:{reference:"Composition/"+event.id}},
    {url:TRACK_LEAD,valueReference:{reference:"Practitioner/"+actor}});
  const q=participationFromPage(id,{title:c.title,sections});
  for(const u of q.useContext??[])u.valueReference.reference="Group/"+event.space;
  return [page,q].map(resource=>({type:resource.resourceType,id:resource.id,method:"PUT",review:true,resource}));
}
