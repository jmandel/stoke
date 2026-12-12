// After mirror-jira. Only this workspace's loopback container, never the public proxy.
// Existing demo records are not rewritten. One transaction for the complete fixture.
import {
  basicToTracker, EXT, fieldSetToBasic, issueToTask, joinTracker, SYS_ISSUE_KEY, SYS_SPACE_KEY,
  trackerToBasic, workflowToBasic, type Issue,
} from "../src/model";
import { stampNarrative } from "../src/narrative";
import { FHIR_FEEDBACK } from "../src/workflow/hl7";
import {
  BALLOT, ballotFields, ballotForm, ballotRecord, ballotTracker, ballotWorkflow, CHAIR,
  FEEDBACK, makeDefinition, MEMBERS, person, SPEC,
} from "../src/ballot/model";

export const base = "http://127.0.0.1:8196/fhir";
const data = [
  ["Clarify the blood pressure unit in the home example", "The example shows a reading without a unit. Specify the UCUM unit so the receiving system can interpret it."],
  ["Show how to report a missing reading", "A missed measurement should be distinguishable from zero. Please add a worked example."],
];
export function fixtures(group: any, tracker: any, now: string) {
  const practice = [...MEMBERS, { id:CHAIR, name:person(CHAIR) }].map(m => ({
    resourceType:"Practitioner", id:m.id, active:true, name:[{text:m.name+" (ballot demo)"}],
  }));
  const fhir = joinTracker(basicToTracker(tracker),FHIR_FEEDBACK.workflow,FHIR_FEEDBACK.fieldSet);
  if (fhir.id !== "tracker-fhir" || fhir.workflow !== FHIR_FEEDBACK.workflow.id) throw new Error("Expected the local FHIR feedback workflow");
  const targets = FEEDBACK.map((id,index) => {
    const issue: Issue = {
      id, key:"FHIR-"+(90000001+index), type:"change-request", priority:"urgent", summary:data[index][0],
      description:"**Local ballot exercise.** "+data[index][1], space:group.id, tracker:fhir.id,
      status:"triaged", done:false, reporter:CHAIR, created:now, updated:now, labels:["local-exercise"],
      fields:{workgroup:["FHIR Infrastructure"], specification:[SPEC]}, links:[],
    };
    return issueToTask(issue,fhir);
  });
  const def = makeDefinition(1,group.id,now);
  def.key="BALLOT-1";
  return [...practice, fieldSetToBasic(ballotFields),workflowToBasic(ballotWorkflow),trackerToBasic(ballotRecord),
    structuredClone(ballotForm), ...targets, issueToTask(def,ballotTracker)].map(stampNarrative);
}
async function local(path: string, body?: any) {
  const res=await fetch(base+(path?"/"+path:""), {
    redirect:"error", headers:{accept:"application/fhir+json","content-type":"application/fhir+json","cache-control":"no-cache"},
    ...(body?{method:"POST",body:JSON.stringify(body)}:{}),
  });
  if (res.status===404 && !body) return undefined;
  if (!res.ok) throw new Error("Local HAPI "+res.status+" "+(await res.text()).slice(0,500));
  return res.json();
}
async function seed() {
  if (process.argv.slice(2).some(a=>a!==base)) throw new Error("Only the dedicated local HAPI workspace is supported");
  const [spaces,tracker] = await Promise.all([
    local("Group?identifier="+encodeURIComponent(SYS_SPACE_KEY+"|FHIRI")), local("Basic/tracker-fhir"),
  ]);
  const group=spaces?.entry?.[0]?.resource;
  if (!group || spaces.entry.length!==1 || !tracker) throw new Error("Seed FHIRI and the FHIR tracker before the ballot");
  const resources=fixtures(group,tracker,new Date().toISOString());
  const present=await Promise.all(resources.map(r=>local(r.resourceType+"/"+r.id)));
  const missing=resources.filter((_,i)=>!present[i]);
  if (missing.length && missing.length!==resources.length) throw new Error("Incomplete fixture or reserved id conflict. Refusing to overwrite existing records.");
  if (missing.length) {
    for (const task of missing.filter(r=>r.resourceType==="Task")) {
      const id=task.identifier[0].value;
      if ((await local("Task?identifier="+encodeURIComponent(SYS_ISSUE_KEY+"|"+id)))?.entry?.length) throw new Error("Issue key in use: "+id);
    }
  }
  const entry:any[]=missing.map(resource=>({resource,request:{method:"PUT",url:resource.resourceType+"/"+resource.id,ifNoneMatch:"*"}}));
  const chair="Practitioner/"+CHAIR;
  const uses=group.extension?.some((e:any)=>e.url===EXT.spaceTracker && e.valueReference?.reference==="Basic/"+BALLOT);
  const member=group.member?.some((m:any)=>m.entity?.reference===chair);
  if (!member || !uses) {
    if (!uses) (group.extension??=[]).push({url:EXT.spaceTracker,valueReference:{reference:"Basic/"+BALLOT}});
    if (!member) (group.member??=[]).push({entity:{reference:chair}});
    entry.push({resource:group,request:{method:"PUT",url:"Group/"+group.id,ifMatch:'W/"'+group.meta.versionId+'"'}});
  }
  if (entry.length) await local("",{resourceType:"Bundle",type:"transaction",entry});
  console.log(JSON.stringify({simulation:"local ballot",writes:entry.length,tracker:"/t/BALLOT",feedback:FEEDBACK,members:[CHAIR,...MEMBERS.map(m=>m.id)]}));
}
if (import.meta.main) await seed();
