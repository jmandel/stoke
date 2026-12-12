import { test, expect } from "bun:test";
import { taskToIssue } from "../model";
import { compositionToPage, pageComposition } from "../wiki/model";
import { AUTHOR, FMG, TSC, voters, workingGroups, type Reply, type Submit, type ReviewCommand } from "./model";
import { reviewPlan, reviewProtected } from "./server";
const page = (rev="1")=>compositionToPage({...pageComposition({id:"sample",space:"fhir",author:AUTHOR,title:"Version "+rev,sections:[{markdown:"Content "+rev}]}),meta:{versionId:rev}});
const base: Submit={action:"submit",kind:"ig",revision:"1",page:"sample",question:"Is this ready?",sponsor:"Test"};
const deny=(code:number,note:string)=>new Error(code+" "+note);
function exercise(){
  const rows=new Map<string,any>();
  const read=()=>[...rows.values()].map(taskToIssue);
  const parent=()=>read().find(r=>!r.parent)!;
  const children=()=>read().filter(r=>r.parent);
  function act(c:ReviewCommand,who=AUTHOR,rev="1"){
    const writes=reviewPlan(read(),page(rev),c,who,deny);
    for(const w of writes){
      expect(reviewProtected(w.resource)).toBe(true);
      if(w.type!=="Task")continue;
      const old=rows.get(w.resource.id);
      if(old)expect("ifMatch" in w&&w.ifMatch).toBe('W/"'+old.meta.versionId+'"');
      rows.set(w.resource.id,{...w.resource,meta:{versionId:String(1+Number(old?.meta.versionId||0))}});
    }
  }
  function respond(who:string,answer:string,child=false,patch:Partial<Reply>={}){
    const root=parent(),target=child?children().find(t=>t.assignee===who)!:root;
    act({action:"reply",root:root.id,target:target.id,version:root.versionId!,answer,evidence:"Test decision",...patch},who,"2");
  }
  return {act,respond,parent,children,read};
}
test("only the author can request review, only FMG can decide and the submitted revision stays fixed",()=>{
  const x=exercise();
  expect(()=>x.act(base,FMG)).toThrow("403");
  expect(()=>x.act(base,AUTHOR,"2")).toThrow("409");
  x.act(base);
  expect(()=>x.act(base)).toThrow("409");
  expect(()=>x.respond(AUTHOR,"approved")).toThrow("403");
  x.respond(FMG,"approved");
  expect(x.parent().description).toBe("Content 1\n");
  expect(x.parent().raw.input[0].valueUri).toBe("Composition/sample/_history/1");
  expect(()=>x.respond(FMG,"returned")).toThrow("403");
  x.act({...base,revision:"2"},AUTHOR,"2");
  expect(x.read().map(t=>t.fields.round[0])).toEqual(["1","2"]);
});
test("independent replies count only toward this PSS round and TSC must wait",()=>{
  const x=exercise(),groups=workingGroups.map(g=>g[0]);
  x.act({...base,kind:"pss",groups});
  expect(x.children()).toHaveLength(5);
  for(const id of groups.slice(0,4))x.respond(id,"agreed",true);
  expect(x.parent().status).toBe("wg");
  expect(()=>x.respond(TSC,"approved")).toThrow("403");
  expect(()=>x.respond(groups[0],"agreed",true)).toThrow("403");
  expect(()=>x.respond(groups[4],"agreed",true,{version:"1"})).toThrow("409");
  x.respond(groups[4],"optedout",true);
  x.respond(TSC,"approved");
  expect(x.parent().status).toBe("approved");
});
for(const pass of [true,false])test("TSC publication vote "+(pass?"passes":"fails"),()=>{
  const x=exercise();
  expect(()=>x.act({...base,kind:"publication"})).toThrow("422");
  x.act({...base,kind:"publication",release:"1.0",approval:"Vote",reconciliation:"Evidence"});
  x.respond(FMG,"approved");
  expect(()=>x.respond(TSC,"",false,{action:"close"})).toThrow("409");
  for(const [id] of voters)x.respond(id,!pass&&id===TSC?"negative":"affirmative",true);
  x.respond(TSC,"",false,{action:"close"});
  expect(x.parent().status).toBe(pass?"approved":"returned");
  if(pass){ x.respond(AUTHOR,"published");expect(x.parent().status).toBe("published"); }
  else expect(()=>x.respond(AUTHOR,"published")).toThrow("403");
});

import { EVENT, STAFF, newTrackWrites, trackAuthor, reportProblem } from "./track";
import { importSourceExt, TRACK_EVENT } from "../connectathon/model";

test("track creation binds the lead, event and participation options to the same page",()=>{
  const event={...page(),id:EVENT};
  const template={...page(),id:"template",type:"wiki-template" as const};
  const [draft,participation]=newTrackWrites({action:"track",title:"Devices",roles:"Viewer\nSender",goal:"Send a reading",
    scenario:"Share results",spec:"Demo",kickoff:"Monday",sponsor:"Devices"},AUTHOR,"local-track",event,template,deny);
  const created=compositionToPage({...draft.resource,meta:{versionId:"1"}});
  expect(trackAuthor(created,AUTHOR)).toBe(true);
  expect(trackAuthor(created,FMG)).toBe(false);
  expect(participation.resource.item.filter((i:any)=>i.type==="choice").map((i:any)=>i.answerOption.length)).toEqual([2,1]);
  expect(participation.resource.useContext[0].valueReference.reference).toBe("Group/fhir");
  const imported=page();
  imported.raw.extension=[{url:TRACK_EVENT,valueReference:{reference:"Composition/"+EVENT}}, importSourceExt({imported:"2026-12-12"})];
  expect(trackAuthor(imported,AUTHOR)).toBe(true);
  expect(()=>reviewPlan([],page(),{...base,kind:"track"},AUTHOR,deny)).toThrow("403");
  const writes=reviewPlan([],imported,{...base,kind:"track"},AUTHOR,deny);
  expect(taskToIssue(writes[0].resource).assignee).toBe(STAFF);
  const report={target:"2",systems:"Alpha\nBeta\nalpha",results:"OK",artifacts:"Profiles",evidence:"Independent systems"};
  expect(reportProblem(report)).toContain("three distinct");
  expect(()=>reviewPlan([],imported,{...base,kind:"report",report},AUTHOR,deny)).toThrow("422");
  report.systems="Alpha\nBeta\nGamma";
  expect(reportProblem({...report,evidence:""})).toContain("independent");
  const complete=reviewPlan([],imported,{...base,kind:"report",report},AUTHOR,deny);
  expect(taskToIssue(complete[0].resource).assignee).toBe(FMG);
  expect(complete[1].resource.item.find((i:any)=>i.linkId==="implementation").answer[0].valueString).toBe(report.evidence);
});
