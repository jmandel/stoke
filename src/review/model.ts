import { STAFF,type Report } from "./track";
// Local process definitions. Each published source revision can have its own review
// request and independent replies. External approval services are not connected.
import { joinTracker, type FieldSet, type Issue, type TrackerRecord, type Workflow } from "../model";
import { item, transitionForm } from "../workflow/forms";

export const REVIEW="tracker-review";
export const AUTHOR="review-author", FMG="review-fmg", TSC="review-tsc";
export const workingGroups=[
  ["review-infra","FHIR Infrastructure"],["review-dev","Devices"],["review-sec","Security"],
  ["review-pc","Patient Care"],["review-oo","Orders & Observations"],
];
export const voters=[[TSC,"TSC · Ari"],["review-tsc-two","TSC · Bea"],["review-tsc-three","TSC · Cy"]];
export const accounts=[[AUTHOR,"Project lead"],[STAFF,"Event staff"],[FMG,"FMG"],...workingGroups,...voters];
export const role=(id?:string)=>accounts.find(a=>a[0]===id)?.[1]||id||"No account";
export const types={ig:"IG proposal",pss:"Project scope statement",publication:"Publication request",track:"Track proposal",report:"Track report"};
export type Kind=keyof typeof types;
export const stages:Record<string,string>={
  staff:"Staff review",fmg:"FMG review",wg:"Work group review",tsc:"TSC review",poll:"TSC e-vote",requested:"Awaiting reply",
  agreed:"Agreed",disagreed:"Disagreed",optedout:"Opted out",approved:"Approved",returned:"Changes requested",
  affirmative:"Affirmative",negative:"Negative",abstain:"Abstain",refer:"Refer to call",published:"Published locally",
};
export function optionsFor(task: Issue) {
  if (task.status==="requested")return task.type==="signoff"?["agreed","disagreed","optedout"]:["affirmative","negative","abstain","refer"];
  if (task.status==="staff"||task.status==="fmg"||task.status==="tsc")return ["approved","returned"];
  if (task.status==="approved"&&task.type==="publication") return ["published"];
  return [];
}
export const pageIdOf=(i:Issue):string=>i.raw.focus.reference.split("/")[1];
export const f=(i:Issue,key:string)=>i.fields[key]?.[0]||"";
const reportLabels={artifacts:"Tested artifacts",systems:"Systems tested",results:"Test outcomes",target:"Target FMM",evidence:"Maturity evidence"};
const labels={...reportLabels,revision:"Submitted version",round:"Review round",question:"Question",reviewgroup:"Reviewing body",answer:"Decision evidence",
  sponsor:"Sponsor",psslink:"PSS key",release:"Release",approval:"WG approval evidence",reconciliation:"Reconciliation",
  roster:"Requested reviewers",notice:"Local activity",management:"Management decision",deadline:"Poll deadline",sourcepage:"Page id"};
export const reviewFields:FieldSet={id:"fields-review",key:"review",name:"Review fields",fields:Object.entries(labels).map(([key,name])=>({
  key,name,multiple:key==="roster"||key==="notice",type:[...Object.keys(reportLabels),"notice","question","answer","management","approval","reconciliation"].includes(key)?"markdown":"text",
}))};
export const workflow:Workflow={
  id:"workflow-review",key:"review",name:"Page and publication reviews",types:Object.entries({...types,signoff:"Group sign-off",pollvote:"Poll vote"}).map(([code,name])=>({code,name,pickable:false})),
  states:Object.entries(stages).map(([code,name])=>{
    const active=["staff","fmg","wg","tsc","poll","requested"].includes(code);
    return {code,name,category:active?"indeterminate":"done",taskStatus:active?"in-progress":"completed"};
  }),locked:Object.keys(labels),resolutions:[],transitions:[],
  description:"Exercise actions run through Task/$review, which enforces roles and the decision order across related Tasks.",
};
export const reviewRecord:TrackerRecord={id:REVIEW,key:"REVIEW",counter:0,name:"Review requests",workflow:workflow.id,fieldSet:reviewFields.id,
  description:"Local review exercise. Each request cites a published page version. Responses are logged here without outbound notices."};
export const tracker=joinTracker(reviewRecord,workflow,reviewFields);
export const reviewForm=transitionForm(workflow,"action","Review action",[
  item("action","Action","choice",{required:true,options:["submit","reply","close"]}),
  item("actor","Acting account","string",{calculated:"%user.id"}),
  item("revision","Submitted revision","string",{required:true}),
  item("answer","Answer","choice",{options:Object.keys(stages)}),
  item("evidence","Question or evidence","text",{required:true}),
  ...["sponsor","psslink","release","approval","reconciliation"].map(k=>item(k,labels[k as keyof typeof labels],"text")),
]);
export const reportForm=transitionForm(workflow,"report","Track results for FMG",[
  ...reviewForm.item!,
  ...Object.entries(reportLabels).map(([k,name])=>item(k==="evidence"?"implementation":k,name,"text",{required:k!=="evidence"})),
]);
export const reviewSearch="Task?tracker=Basic/"+REVIEW+"&_count=200";
export type Submit={action:"submit";page:string;revision:string;kind:Kind;question:string;sponsor:string;psslink?:string;groups?:string[];release?:string;approval?:string;reconciliation?:string;report?:Report};
export type Reply={action:"reply"|"close";root:string;version:string;target:string;answer:string;evidence:string};
export type ReviewCommand=Submit|Reply;
