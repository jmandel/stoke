// Import HL7's generated Jira dropdowns into the local demo. No connection
// to Jira and no network request when somebody opens a reporting form.
import { resolve } from "node:path";
import config from "../deploy/ingestion.json";
import { demoBase } from "./demo-target";
import { NS } from "../src/model";
import { familySetFor, optionSystem, type FeedbackOption } from "../src/workflow/feedback";

const source="https://hl7.github.io/JIRA-Spec-Artifacts/SPECS.json";
const FAMILIES: [string, string][] = [
  ["FHIR", "FHIR specifications"],
  ["CDA", "CDA specifications"],
];
type Option={key:string;name:string;deprecated?:boolean};
type Spec=Option & {version:Option[];page:Option[];artifact?:Option[]};
const options=(field:string,rows:Option[]):FeedbackOption[]=>rows.map(r=>{
  if (!r.key || !r.name) throw Error("Incomplete "+field+" option");
  return {system:optionSystem(field),code:r.key,display:r.name,...(r.deprecated?{inactive:true}:{})};
});
export function feedbackSets(input:Spec[],timestamp:string) {
  function set(id:string,title:string,contains:FeedbackOption[]) {
    if(!/^[A-Za-z0-9.-]{1,64}$/.test(id)) throw Error("Invalid ValueSet id");
    return {resourceType:"ValueSet",id,url:NS+"/ValueSet/"+id,title,status:"active",meta:{source},
      expansion:{timestamp,total:contains.length,contains}};
  }
  const out: ReturnType<typeof set>[] = [];
  for (const [family, title] of FAMILIES) {
    const specs = input.filter(r => r.key.startsWith(family + "-"));
    if (!specs.length) {
      if (family === "FHIR") throw Error("Invalid FHIR specification list");
      continue;
    }
    if (new Set(specs.map(r => r.key)).size !== specs.length) throw Error(`Invalid ${family} specification list`);
    out.push(
      ...specs.map(s => set("jira-" + s.key, s.name, [
        ...options("raisedinversion", s.version),
        ...options("relatedpages", s.page),
        ...options("relatedartifacts", s.artifact ?? []),
      ])),
      set(familySetFor(family), title, options("specification", specs)),
    );
  }
  return out;
}

export async function loadFeedbackSets(file?:string) {
  const root=process.env.STOKE_EXPORTS || resolve(import.meta.dir,"..",config.exports.root);
  const path=file || process.env.STOKE_FEEDBACK_OPTIONS || resolve(root,config.exports.specifications);
  const snapshot=Bun.file(path);
  if(!await snapshot.exists()) throw Error("Missing "+path+". Run bun run jira:specifications in fhir-community-search.");
  return feedbackSets(await snapshot.json(),new Date(snapshot.lastModified).toISOString());
}

if(import.meta.main){
  const records=await loadFeedbackSets(process.argv[2]);
  let changed=0;
  for(const r of records){
    const url=demoBase+"/ValueSet/"+r.id;
    const old=await fetch(url,{redirect:"error"});
    if(!old.ok && old.status!==404)throw Error(r.id+" read "+old.status);
    const saved=old.ok ? await old.json() : undefined;
    if(saved && saved.url!==r.url)throw Error("Unexpected canonical at "+r.id);
    if(saved?.title===r.title && Bun.deepEquals(saved.expansion?.contains,r.expansion.contains)) continue;
    const result=await fetch(url,{method:"PUT",redirect:"error",headers:{
      "content-type":"application/fhir+json",...(saved?{"if-match":'W/"'+saved.meta.versionId+'"'}:{"if-none-match":"*"})
    },body:JSON.stringify(r)});
    if(!result.ok) throw Error(r.id+" write "+result.status);
    changed++;
  }
  console.log(records.length+" ValueSets, "+changed+" changed");
}
