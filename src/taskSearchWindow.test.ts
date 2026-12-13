import {test,expect} from "bun:test";
import {readCache} from "./readCache";
import {CS_STATE,EXT} from "./model";
import {taskSearchWindow} from "./taskSearchWindow";

const query=(offset:number)=>"Task?tracker=Basic/a&business-status="+CS_STATE+"|triaged&_count=50&_offset="+offset+"&_sort=-modified,_id&_total=accurate";
const state=(code:string)=>({businessStatus:{coding:[{system:CS_STATE,code}]},extension:[{url:EXT.issueTracker,valueReference:{reference:"Basic/a"}}]});
test("coalesced adjacent pages preserve resource decimals, order, totals and next links, then invalidate on moves and edits",async()=>{
  const cache=readCache({warm:false});
  let calls=0;
  const load=async(path:string)=>{
    calls++;
    const url="http://localhost/fhir/"+path;
    const entry=Array.from({length:72},(_,i)=>({fullUrl:"http://localhost/fhir/Task/"+i,resource:{resourceType:"Task",id:String(i),input:[{valueDecimal:1.2}]},search:{mode:"match"}}));
    return new Response(JSON.stringify({resourceType:"Bundle",type:"searchset",total:122,link:[{relation:"self",url}],entry}).replaceAll("1.2}","1.200}"),{headers:{"Content-Type":"application/fhir+json"}});
  };
  const get=(offset:number)=>taskSearchWindow(cache,query(offset),"scope",load);
  const [a,b]=await Promise.all([get(50),get(100)]);
  expect(calls).toBe(1);
  const raw=await a.text();
  expect(raw).toContain('"valueDecimal":1.200');
  const first=JSON.parse(raw), last:any=await b.json();
  expect(first.entry.length).toBe(50);
  expect(first.total).toBe(122);
  expect(last.entry.length).toBe(22);
  expect(last.entry[0].resource.id).toBe("50");
  expect(first.link.find((l:any)=>l.relation==="next").url).toBe(last.link[0].url);
  expect(last.link.map((l:any)=>l.relation)).toEqual(["self","previous"]);
  for(const [before,after,want] of [["other","other",1],["triaged","triaged",2],["triaged","other",3],["other","triaged",4]] as const){
    cache.wroteResources([{type:"Task",id:"1",before:state(before),after:state(after)}]);
    await get(100);
    expect(calls).toBe(want);
  }
});

test("first pages, other query shapes and nonstandard bundles fall through",async()=>{
  const calls:string[]=[];
  const load=async(p:string)=>{calls.push(p);return Response.json({resourceType:"OperationOutcome"})};
  const cache=readCache();
  for(const path of [query(0),query(51),query(100)+"&foo=1",query(50).replace("_count=50","_count=10"),query(50).replace(",_id","")]){
    await taskSearchWindow(cache,path,"scope",load);
    expect(calls.splice(0)).toEqual([path]);
  }
  await taskSearchWindow(cache,query(50),"scope",load);
  expect(calls.length).toBe(2);
  expect(calls[1]).toBe(query(50));
});
