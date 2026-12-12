import { describe, expect, test } from "bun:test";
import { fixtures } from "../../scripts/seed-ballot";
import { FHIR_FEEDBACK } from "../workflow/hl7";
import { taskToIssue, trackerToBasic } from "../model";
import { ballotProtected, ballotServer, planBallot } from "./server";
import { BALLOT, CHAIR, FEEDBACK, MEMBERS, project, type Command } from "./model";

const deny = (status:number, message:string) => new Error(status+" "+message);
const [alex,sam,maya] = MEMBERS.map(x=>x.id);
const time = new Date("2026-12-12T01:00:00Z");
function simulator() {
  const tracker = trackerToBasic({id:"tracker-fhir",key:"FHIR",name:"Feedback",counter:1,workflow:FHIR_FEEDBACK.workflow.id,fieldSet:FHIR_FEEDBACK.fieldSet.id});
  const records = fixtures({id:"fhiri"},tracker,time.toISOString());
  const tasks = new Map(records.filter(r=>r.resourceType==="Task").map(r=>[r.id,{...r,meta:{versionId:"1"}}]));
  const round = ()=>project([...tasks.values()],FEEDBACK.map(id=>taskToIssue(tasks.get(id))));
  let issued=1;
  function act(action:Command["action"], actor=CHAIR, values:Partial<Command>={},at=time) {
    const r=round();
    const writes=planBallot(r,{round:r.def.id,version:r.def.versionId!,action,...values},actor,deny,at);
    for (const w of writes) {
      const t=w.resource;
      if (t.resourceType==="QuestionnaireResponse") {
        expect(t.item.find((i:any)=>i.linkId==="actor").answer[0].valueString).toBe(actor);
        expect(t.item.find((i:any)=>i.linkId==="action").answer[0].valueString).toBe(action);
        expect(ballotProtected(t)).toBe(true);
        continue;
      }
      const old=tasks.get(t.id);
      if (old) expect("ifMatch" in w && w.ifMatch).toBe('W/"'+old.meta.versionId+'"');
      else { expect("creating" in w && w.creating).toBe(true); t.identifier=[{...r.def.raw.identifier[0],value:"BALLOT-"+(++issued)}]; }
      t.meta={versionId:String(1+Number(old?.meta.versionId||0))};
      expect(ballotProtected(t)).toBe(true);
      tasks.set(t.id,t);
    }
    return writes;
  }
  function resolve(id:string) {
    const t=tasks.get(id);
    t.businessStatus.coding[0].code="resolved-change-required";
    t.meta.versionId="2";
  }
  function open() {
    act("start");
    for (const voter of [alex,sam,maya]) act("register",voter);
    act("open");
  }
  return {records,tasks,round,act,open,resolve};
}
const vote=(i:number,choice="negative")=>({choice,feedback:FEEDBACK[i],feedbackVersion:"1"});
describe("BALLOT local exercise",()=>{
  test("two votes on one submission, two voters on one target, a nonvoter and a post-close withdrawal",()=>{
    const {act,round,open,resolve,tasks}=simulator();
    open();
    act("vote",alex,vote(0));
    act("vote",alex,vote(1));
    act("vote",sam,vote(0,"affirmative"));
    expect(round().votes.length).toBe(3);
    expect(round().submissions.length).toBe(3);
    expect(round().submission(maya)?.status).toBe("pending");
    act("close");
    const original=round().vote(alex,FEEDBACK[0])!.fields.original[0];
    const withdrawal={feedback:FEEDBACK[0],feedbackVersion:"2",reason:"The fix addresses my concern."};
    expect(()=>act("withdraw",alex,{...withdrawal,feedbackVersion:"1"})).toThrow(/disposition/);
    resolve(FEEDBACK[0]);
    tasks.get(FEEDBACK[0]).description="Updated after close";
    expect(()=>act("withdraw",sam,withdrawal)).toThrow(/outstanding/);
    act("withdraw",alex,withdrawal);
    expect(round().vote(alex,FEEDBACK[0])!.fields.original[0]).toBe(original);
    expect(round().vote(alex,FEEDBACK[0])!.status).toBe("withdrawn");
    expect(round().vote(alex,FEEDBACK[0])!.fields.atclose).toEqual(["negative"]);
    expect(round().submission(alex)?.status).toBe("negative");
    expect(round().submission(alex)?.fields.atclose).toEqual(["negative"]);
    expect(round().submission(sam)?.status).toBe("affirmative");
    expect(()=>act("finalize")).toThrow(/Resolve/);
    resolve(FEEDBACK[1]);
    act("finalize");
    expect(()=>act("withdraw",alex,{...withdrawal,feedback:FEEDBACK[1]})).toThrow(/period/);
    act("next");
    expect(round().definitions).toHaveLength(2);
    expect(round().def.status).toBe("dormant");
    expect(round().votes).toHaveLength(0);
  });
  test("unvote retains the independent position and a single administrative row",()=>{
    const {act,round,open}=simulator();
    open();
    act("position",alex,{choice:"abstain"});
    act("vote",alex,vote(0));
    act("vote",alex,vote(0,"affirmative"));
    act("vote",alex,vote(0,"unvoted"));
    expect(round().submission(alex)?.status).toBe("abstain");
    expect(round().votes).toHaveLength(1);
    expect(round().votes[0].parent).toBe(round().submission(alex)?.id);
    expect(round().votes[0].tracker).toBe(BALLOT);
    expect(round().votes[0].raw.focus.reference).toBe("Task/"+FEEDBACK[0]);
  });
  test("direct actions enforce role, period, target, version, registration, deadline and eligibility",()=>{
    const {act,round,tasks,resolve}=simulator();
    expect(()=>act("start",alex)).toThrow(/coordinator/);
    expect(()=>act("register",alex)).toThrow(/period/);
    act("start");
    expect(()=>act("register","unknown")).toThrow(/entitlement/);
    act("register",alex);
    expect(()=>act("register",alex)).toThrow(/already/);
    expect(()=>act("vote",alex,vote(0))).toThrow(/not open/);
    const stale=round().def.versionId;
    act("open");
    expect(()=>act("vote",alex,{...vote(0),version:stale})).toThrow(/changed/);
    expect(()=>act("vote",sam,vote(0))).toThrow(/Registration/);
    expect(()=>act("vote",alex,{...vote(0),feedback:"unrelated"})).toThrow(/within/);
    expect(()=>act("vote",alex,vote(0,"other"))).toThrow(/Choose/);
    expect(()=>act("vote",alex,vote(0),new Date(time.getTime()+7*86400000))).toThrow(/not open/);
    tasks.get(FEEDBACK[1]).code.coding[0].code="question";
    expect(()=>act("vote",alex,vote(1))).toThrow(/eligible/);
    resolve(FEEDBACK[0]);
    expect(()=>act("vote",alex,vote(0))).toThrow(/changed/);
    expect(()=>act("vote",alex,{...vote(0),feedbackVersion:"2"})).toThrow(/eligible/);
    expect(ballotProtected(tasks.get(FEEDBACK[0]))).toBe(false);
  });
  test("never grants a ballot write to an agent",async()=>{
    const fail=async()=>{throw new Error("Must not touch HAPI")};
    const server=ballotServer({deny,read:fail,send:fail});
    await expect(server.act({action:"start",round:"x",version:"1"},{method:"token",practitioner:CHAIR})).rejects.toThrow(/403/);
  });
});
