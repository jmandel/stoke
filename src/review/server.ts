import { EVENT, STAFF, newTrackWrites, reportProblem, trackAuthor, type NewTrack } from "./track";
import { trackTemplateId } from "../connectathon/pages";
import { createHash } from "node:crypto";
import { CS_TRANSITION, EXT, issueToTask, SYS_ISSUE_KEY, taskToIssue, taskTrackerId, type Issue } from "../model";
import { canonicalOf, type QuestionnaireResponse } from "../forms/model";
import { checkResponse, normalizedItems } from "../workflow/engine";
import { compositionToPage, isPageResource, sectionsToMarkdown, type Page } from "../wiki/model";
import type { WfPrincipal } from "../workflow/server";
import {
  reportForm,f, FMG, optionsFor, pageIdOf, REVIEW, reviewFields, reviewForm, reviewSearch, role, stages, tracker, TSC, types, voters,
  workflow, workingGroups, type ReviewCommand,
} from "./model";

export function reviewProtected(r:any) {
  if(!r)return false;
  switch(r.resourceType){
    case "Task":return taskTrackerId(r)===REVIEW;
    case "Basic":return [REVIEW,workflow.id,reviewFields.id].includes(r.id);
    case "Questionnaire":return [reviewForm,reportForm].some(q=>r.id===q.id||r.url===q.url);
    case "QuestionnaireResponse":return [reviewForm,reportForm].some(q=>r.questionnaire?.split("|")[0]===q.url);
    default:return false;
  }
}
type Deny=(status:number,message:string)=>Error;
type Deps={read(path:string):Promise<any>;deny:Deny;send(writes:any[],p:WfPrincipal):Promise<Response>};
const deterministicId=(...parts:string[])=>"review-"+createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0,36);
const valid=(s:unknown,max=4000)=>typeof s==="string"&&s.trim().length>0&&s.length<=max;

function writesFor(i:Issue,c:ReviewCommand,actor:string,deny:Deny){
  const task=issueToTask(i,tracker);
  const answers:Record<string,string|undefined>={
    action:c.action,revision:f(i,"revision"),evidence:c.action==="submit"?c.question:c.evidence,
    ...(c.action==="reply"?{answer:c.answer}:{}),
    ...(c.action==="submit"?{sponsor:c.sponsor,psslink:c.psslink,release:c.release,approval:c.approval,reconciliation:c.reconciliation}:{}),
  };
  const form=c.action==="submit"&&c.kind==="report"?reportForm:reviewForm;
  if(form===reportForm)for(const k of ["artifacts","systems","target","results","evidence"])answers[k==="evidence"?"implementation":k]=f(i,k);
  const ctx={user:{resourceType:"Practitioner",id:actor},issue:task};
  const qr:QuestionnaireResponse={
    resourceType:"QuestionnaireResponse",questionnaire:canonicalOf(form),status:"completed",subject:{reference:"Task/"+i.id},
    extension:[{url:EXT.transitionRecord,extension:[
      {url:"workflow",valueReference:{reference:"Basic/"+workflow.id}},{url:"code",valueCode:c.action},
      ...(i.versionId?[{url:"from",valueCode:i.raw.businessStatus.coding[0].code}]:[]),{url:"to",valueCode:i.status},
    ]}],
    item:Object.entries(answers).flatMap(([linkId,valueString])=>valueString?[{linkId,answer:[{valueString}]}]:[]),
  };
  const checked=checkResponse(form,qr,ctx);
  if(checked.errors.length)throw deny(422,checked.errors.map(e=>e.message).join("; "));
  qr.item=normalizedItems(form,checked.state,ctx);
  const fullUrl="urn:uuid:"+crypto.randomUUID();
  return [
    {review:true,method:"PUT",type:"Task",id:i.id,resource:task,...(i.versionId?{ifMatch:'W/"'+i.versionId+'"'}:{creating:true}),
      transition:{coding:{system:CS_TRANSITION,code:c.action},text:role(actor)+" · "+stages[i.status],also:fullUrl}},
    {review:true,method:"POST",type:"QuestionnaireResponse",resource:qr,fullUrl,recording:true},
  ];
}
export function reviewPlan(rows:Issue[],page:Page|undefined,c:ReviewCommand,actor:string,deny:Deny,date=new Date()){
  const now=date.toISOString();
  const changed:Issue[]=[];
  function notify(root:Issue,text:string){
    (root.fields.notice??=[]).push(now+" · "+text);
  }
  function invite(root:Issue,people:string[],type:"signoff"|"pollvote"){
    root.fields.roster=people;
    for(const id of people){
      changed.push({
        ...root,id:deterministicId(root.id,id),key:"",versionId:undefined,parent:root.id,summary:role(id)+" · "+root.summary,
        type,status:"requested",assignee:id,fields:{revision:root.fields.revision,round:root.fields.round,question:root.fields.question,
          sourcepage:root.fields.sourcepage,reviewgroup:[role(id)]},created:now,updated:now,
        raw:{focus:root.raw.focus,input:root.raw.input},links:[],description:f(root,"question"),
      });
      notify(root,"Request for "+role(id));
    }
  }
  if(c.action==="submit"){
    if(!page||!page.space||page.type!=="wiki-page"||page.id!==c.page||page.draftOf||!["final","amended"].includes(page.status)
      ||!c.revision||c.revision!==page.versionId)throw deny(409,"Review the latest published revision before submitting.");
    const isTrack=c.kind==="track"||c.kind==="report";
    if(isTrack&&!trackAuthor(page,actor))throw deny(403,"Only the track lead or the exercise lead for imported tracks can submit.");
    if(!isTrack&&!page.authors.includes(actor)&&page.publishedBy!==actor)throw deny(403,"Only a contributor or publisher can submit this page.");
    if(!Object.hasOwn(types,c.kind)||!valid(c.question)||!valid(c.sponsor,120))throw deny(422,"Choose a review and enter a sponsor and question.");
    const prior=rows.filter(r=>!r.parent&&r.type===c.kind&&pageIdOf(r)===page.id);
    const sameVersion=prior.filter(r=>f(r,"revision")===c.revision);
    const reportRetry=c.kind==="report"&&sameVersion.every(r=>r.status==="returned");
    if(prior.some(r=>!r.done)||(sameVersion.length&&!reportRetry))throw deny(409,"This revision was already sent or an earlier review is open.");
    const body=sectionsToMarkdown(page.sections);
    if(!body.trim())throw deny(422,"Publish some content before requesting review.");
    const r:Issue={
      id:c.kind==="report"?deterministicId(page.id,c.kind,c.revision,String(prior.length)):deterministicId(page.id,c.kind,c.revision),key:"",space:page.space,tracker:REVIEW,summary:types[c.kind]+" · "+page.title,
      description:body,type:c.kind,status:c.kind==="pss"?"wg":"fmg",priority:"urgent",reporter:actor,assignee:c.kind==="pss"?undefined:FMG,
      fields:{revision:[c.revision],sourcepage:[page.id],round:[String(prior.length+1)],question:[c.question],sponsor:[c.sponsor],
        reviewgroup:[c.kind==="pss"?"Work groups":"FMG"]},created:now,updated:now,labels:["local-exercise"],links:[],done:false,
      raw:{focus:{reference:"Composition/"+page.id},input:[{type:{text:"Published source revision"},valueUri:"Composition/"+page.id+"/_history/"+c.revision}]},
    };
    changed.push(r);
    if(c.kind==="report"){
      const error=reportProblem(c.report);
      if(error)throw deny(422,error);
      for(const k of ["artifacts","systems","results","target","evidence"] as const){
        const value=c.report?.[k]; if(value)r.fields[k]=[value];
      }
    }
    if(c.kind==="ig"&&c.psslink){
      if(!/^PSS-[0-9]{1,9}$/.test(c.psslink))throw deny(422,"Enter a PSS issue key.");
      r.fields.psslink=[c.psslink];
    }
    if(c.kind==="track"){
      r.status="staff"; r.assignee=STAFF; r.fields.reviewgroup=["Event staff"];
      notify(r,"Track proposal sent to event staff");
    }else if(c.kind==="pss"){
      const selected=c.groups;
      if(!Array.isArray(selected)||!selected.length||new Set(selected).size!==selected.length||selected.some(id=>!workingGroups.some(g=>g[0]===id)))
        throw deny(422,"Choose distinct work groups.");
      invite(r,selected,"signoff");
    }else{
      if(c.kind==="publication"){
        if(!valid(c.release,120)||!valid(c.approval)||!valid(c.reconciliation))throw deny(422,"Supply the release, WG evidence and reconciliation.");
        r.fields.release=[c.release!];r.fields.approval=[c.approval!];r.fields.reconciliation=[c.reconciliation!];
        notify(r,"Publication request lodged for "+c.release);
      }
      notify(r,"Request for FMG");
    }
  }else{
    const r=rows.find(i=>i.id===c.root&&!i.parent);
    if(!r||!r.versionId||r.versionId!==c.version)throw deny(409,"Review changed. Refresh before responding.");
    const child=rows.filter(i=>i.parent===r.id);
    if(!valid(c.evidence))throw deny(422,"Enter the reason or evidence.");
    changed.push(r);
    if(c.action==="close"){
      if(actor!==TSC||r.status!=="poll"||c.target!==r.id)throw deny(403,"Only the TSC chair can close a publication poll.");
      if(child.length!==voters.length||child.some(i=>i.status==="requested")&&date.getTime()<Date.parse(f(r,"deadline")))
        throw deny(409,"Wait for all replies or the end of the voting window.");
      const accepted=child.every(i=>i.status==="affirmative");
      r.status=accepted?"approved":"returned";
      r.assignee=r.reporter;
      r.fields.answer=[c.evidence];
      notify(r,"Poll closed · "+stages[r.status]+" · requester notified");
    }else{
      const target=[r,...child].find(x=>x.id===c.target);
      if(!target||target.assignee!==actor||!optionsFor(target).includes(c.answer))throw deny(403,"This response is not available to this account.");
      if(target!==r){
        if(target.type==="pollvote"&&(r.status!=="poll"||date.getTime()>=Date.parse(f(r,"deadline"))))throw deny(409,"Voting has closed.");
        if(target.type==="signoff"&&r.status!=="wg")throw deny(409,"Work group review has closed.");
        target.status=c.answer;target.fields.answer=[c.evidence];target.resolved=now;changed.push(target);
        notify(r,role(actor)+" · "+stages[c.answer]+" · requester notified");
        if(r.status==="wg"&&r.fields.roster.every(id=>child.some(t=>t.assignee===id&&t.status!=="requested"))){
          const returned=child.some(t=>t.status==="disagreed")||!child.some(t=>t.status==="agreed");
          r.status=returned?"returned":"tsc";r.assignee=returned?r.reporter:TSC;
          r.fields.reviewgroup=[returned?"Project lead":"TSC"];notify(r,"Next · "+role(r.assignee));
        }
      }else if(r.status==="fmg"&&r.type==="publication"&&c.answer==="approved"){
        r.fields.management=[c.evidence];r.fields.reviewgroup=["TSC"];r.status="poll";r.assignee=TSC;
        r.fields.deadline=[new Date(+date+7*86400000).toISOString()];
        invite(r,voters.map(([id])=>id),"pollvote");
      }else{
        r.status=c.answer;
        if(c.answer==="published")r.fields.notice.push(now+" · Local publication record · "+c.evidence);
        else r.fields.answer=[c.evidence];
        r.assignee=r.reporter;
        notify(r,stages[r.status]+" · requester notified");
      }
    }
    if(["approved","returned","published"].includes(r.status))r.resolved=now;
  }
  return changed.flatMap(i=>writesFor(i,c,actor,deny));
}
export function reviewServer(d:Deps){
  return {async act(c:ReviewCommand|NewTrack,p:WfPrincipal){
    if(process.env.STOKE_DEMO!=="1"||!p.practitioner||p.method!=="picked"||p.agent)throw d.deny(403,"Select a local account to use simulated reviews.");
    if(c?.action==="track"){
      const [event,template]=await Promise.all([d.read("Composition/"+EVENT),d.read("Composition/"+trackTemplateId(EVENT))]);
      if(!event||!template)throw d.deny(409,"Seed the event and track template first.");
      const id="track-"+crypto.randomUUID();
      return d.send(newTrackWrites(c,p.practitioner,id,compositionToPage(event),compositionToPage(template),d.deny),p);
    }
    if(!c||!["submit","reply","close"].includes(c.action))throw d.deny(400,"Unknown review action.");
    const bundle=await d.read(reviewSearch);
    if(bundle?.resourceType!=="Bundle"||bundle.link?.some((x:any)=>x.relation==="next"))throw d.deny(409,"Incomplete review queue.");
    const rows:Issue[]=(bundle.entry||[]).map((x:any)=>taskToIssue(x.resource)).filter((i:Issue)=>i.tracker===REVIEW);
    let page:Page|undefined;
    if(c.action==="submit"){
      if(!/^[a-zA-Z0-9.-]{1,64}$/.test(c.page))throw d.deny(400,"Invalid page id");
      const raw=await d.read("Composition/"+c.page);
      if(!raw||!isPageResource(raw))throw d.deny(404,"Published page not found.");
      page=compositionToPage(raw);
      if(c.psslink){
        const b=await d.read("Task?identifier="+encodeURIComponent(SYS_ISSUE_KEY+"|"+c.psslink));
        if(!b?.entry?.length)throw d.deny(422,"PSS key not found.");
      }
    }
    return d.send(reviewPlan(rows,page,c,p.practitioner,d.deny),p);
  }};
}
