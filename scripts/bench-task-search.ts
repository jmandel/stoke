import {CS_STATE} from "../src/model";
import {readCache} from "../src/readCache";
import {taskSearchWithTotal} from "../src/readCacheTotals";
import {taskSearchWindow} from "../src/taskSearchWindow";
import assert from "node:assert/strict";

const origin="http://127.0.0.1:8196/fhir/";
const stats={windowsBuilt:0,windowsReused:0,windowsRetried:0};
async function read(path:string) {
  const r=await fetch(origin+path,{redirect:"error",headers:{accept:"application/fhir+json","cache-control":"no-cache"}});
  if(r.status!==200)throw Error("HAPI status "+r.status);
  return r;
}
for(const [state,sort] of [["triaged","modified"],["published","-modified"],["waiting-for-input","-modified"],["triaged","-modified"],["published","modified"]]){
  const path=(i:number)=>"Task?tracker=Basic/tracker-fhir&business-status="+CS_STATE+"|"+state+"&_sort="+sort+",_id&_count=50&_total=accurate&_offset="+50*i;
  const baseline:any[]=[];
  const timing:any={};
  for(const mode of ["original","adjacent","ids","direct"]){
    const cache=readCache({warm:false});
    const load=(url:string)=>taskSearchWithTotal(cache,url,origin,false,read,read);
    const times:number[]=[];
    let slab:string[]=[];
    for (let i=0;i<5;i++){
      const before=performance.now();
      const id=(e:any)=>e.resource.id;
      let b:any;
      if(mode==="ids"&&i>0){
        if(i===1){
          const window=await (await load(path(i).replace("_count=50","_count=200")+"&_elements=id")).json() as any;
          slab=window.entry.map(id);
          assert.equal(window.total,baseline[0].total);
        }
        const ids=slab.slice((i-1)*50,i*50);
        const full=await (await read("Task?_id="+ids.join(",")+"&_count="+ids.length+"&_total=none")).json() as any;
        const found=new Map(full.entry.map((e:any)=>[id(e),e]));
        b={total:baseline[0].total,entry:ids.map(k=>found.get(k))};
      }else{
        b=await (await (mode==="adjacent"?taskSearchWindow(cache,path(i),origin,load,stats):mode==="direct" ? read(path(i)) : load(path(i)))).json() as any;
        for(const l of b.link){
          const u=new URL(l.url);
          assert.equal(u.searchParams.get("_count"),"50");
          assert.equal(Number(u.searchParams.get("_offset")),50*(i+({next:1,previous:-1,self:0} as any)[l.relation]));
        }
      }
      times.push(Math.round(performance.now()-before));
      if(mode==="original")baseline.push(b);
      else {
        assert.equal(b.total,baseline[i].total);
        assert.deepEqual(b.entry.map(id),baseline[i].entry.map(id));
        assert.ok(b.entry.every((e:any,j:number)=>JSON.stringify(e.resource)===JSON.stringify(baseline[i].entry[j].resource)));
      }
      if((i+1)*50>=b.total)break;
    }
    timing[mode]=times;
  }
  console.log(state,sort,baseline[0].total,JSON.stringify(timing));
}
console.log(stats);
