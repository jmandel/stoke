// Run against the local seeded rehearsal only. Read-only HAPI requests, no proxy cache.
// Compare cold-miss queue policies by feeding all jobs to the ordinary lane for FIFO.
import { searchConcurrency } from "../src/searchConcurrency";

const origin = "http://127.0.0.1:8196/fhir/";
const states = ["triaged", "submitted", "waiting-for-input", "resolved-change-required",
  "resolved-no-change", "applied", "published", "deferred", "duplicate"];
const terms = "minutes 2026 resource patient encounter observation medication search profile extensions operation definition value coding terminology questionnaire implementation guide version publication ballot normative agenda work group document plan project request connectathon track example".split(" ");

function list(i:number) {
  const round = Math.floor(i/states.length);
  return "Task?tracker=Basic/tracker-fhir&business-status=https://stoke.exe.xyz/fhir/CodeSystem/workflow-state|" +
    states[i%states.length]+"&_sort="+(round%2?"":"-")+"modified,_id&_count=50&_offset="+50*Math.floor(round/2)+"&_total=accurate";
}
function suggestions(i:number) {
  const term=terms[(i*17)%terms.length];
  return [
    "Task?_elements=identifier,description,lastModified,owner,requester&_sort=-modified&summary:contains="+term+"&_count=16",
    "Composition?type=wiki-page&status=amended,final&category:not=archived&_elements=title,subject,date,author,attester&_sort=-date&title:contains="+term+"&_count=24",
    "Questionnaire?status=active&title:contains="+term+"&_elements=title,date&_count=8",
  ];
}

async function read(path:string) {
  const response=await fetch(origin+path,{headers:{accept:"application/fhir+json","cache-control":"no-cache"},redirect:"error",signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error("Local HAPI status "+response.status);
  const b=await response.json() as {resourceType:string; type:string};
  if(b.resourceType!=="Bundle"||b.type!=="searchset")throw Error("Invalid search");
  return true;
}

async function trial(policy:"fifo"|"bounded") {
  const run=searchConcurrency(2);
  const samples:{list:number[];suggestions:number[];palette:number[]}={list:[],suggestions:[],palette:[]};
  let dropped=0;
  const launch=async(path:string)=>{
    // The lane selector is internal only. The complete query sent to HAPI never changes.
    const ok=await run(policy==="fifo"?"Task?_sort=-modified":path,()=>read(path));
    if(!ok)dropped++;
    return ok;
  };
  async function visit(job:"list"|"palette",i:number) {
    const start=performance.now();
    if(job==="list") {
      if(await launch(list(i)))samples.list.push(performance.now()-start);
    }else{
      const ok=await Promise.all(suggestions(i).map(async path=>{
        const done=await launch(path);
        if(done)samples.suggestions.push(performance.now()-start);
        return done;
      }));
      if(ok.every(Boolean))samples.palette.push(performance.now()-start);
    }
  }
  const work:Promise<void>[]=[];
  const start=performance.now();
  // First 32 distinct filters and 32 distinct palettes of the mixed driver.
  // Other journeys bypass this scheduler. Launch on time, independently of completions.
  for(let i=0;i<32;i++){
    const t=Math.floor(i/2)*240;
    for(const [job,offset] of [["list",i%2?200:20],["palette",i%2?220:80]] as const){
      const wait=start+t+offset-performance.now();
      if(wait>0)await Bun.sleep(Math.ceil(wait));
      work.push(visit(job,i));
    }
  }
  await Promise.all(work);
  const report=(values:number[])=>{
    values.sort((a,b)=>a-b);
    const p=(n:number)=>Math.round(values[Math.ceil(values.length*n)-1]);
    return {n:values.length,p50:p(.5),p95:p(.95),p99:p(.99)};
  };
  console.log(JSON.stringify({policy,dropped,ms:Math.round(performance.now()-start),
    list:report(samples.list),suggestions:report(samples.suggestions),palette:report(samples.palette)}));
}
for(const path of [list(0),list(1),...suggestions(0)])await read(path);
for(const mode of ["fifo","bounded","bounded","fifo"] as const)await trial(mode);
