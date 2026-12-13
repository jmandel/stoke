import {test, expect} from "bun:test";
import {outlineService} from "./outlineServer";
import {pageComposition} from "./model";

test("outline reads share a cutoff and retain commits made during a cold scan", async () => {
  const page = (id:string, title:string) => pageComposition({id,title,space:"a",sections:[],author:"u"});
  const cutoffs:string[]=[];
  const hapi=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req){
    const params=new URL(req.url).searchParams;
    cutoffs.push(params.get("_lastUpdated") || "");
    return Response.json({resourceType:"Bundle",total:2,entry:params.has("_summary")?undefined:
      [page("p","old"), page("q","deleted")].map(resource=>({resource}))});
  }});
  try{
    const service=outlineService({upstream:hapi.url.origin});
    const pending=service.json("a");
    service.committed([page("p","new"),page("r","added")],["q"]);
    const result=JSON.parse(await pending);
    expect(result.map((x:any)=>x.title)).toEqual(["new","added"]);
    expect(cutoffs).toHaveLength(3);
    expect(cutoffs[0]).toMatch(/^le\d{4}/);
    expect(new Set(cutoffs).size).toBe(1);
  } finally {hapi.stop(true)}
});

test("concurrent readers share one retry when a page leaves the scan during publication",async()=>{
  const page=(id:string)=>pageComposition({id,title:id,space:"a",sections:[],author:"u"});
  let counts=0, reads=0;
  const hapi=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req){
    const params=new URL(req.url).searchParams;
    if(params.has("_summary")){
      counts++;
      return Response.json({resourceType:"Bundle",total:1});
    }
    const ids=++reads===1?["removed","kept"]:["kept"];
    return Response.json({resourceType:"Bundle",entry:ids.map(id=>({resource:page(id)}))});
  }});
  try{
    const service=outlineService({upstream:hapi.url.origin});
    const readers=Promise.all([service.json("a"),service.json("a")]);
    service.committed([page("added")],[]);
    const [first,second]=await readers;
    expect(JSON.parse(first).map((r:any)=>r.id)).toEqual(["kept","added"]);
    expect(second).toEqual(first);
    expect(await service.json("a")).toEqual(first);
    expect([reads,counts]).toEqual([2,4]);
  } finally {hapi.stop(true)}
});

test("persistent count mismatch fails closed and a bad upstream response is not retried",async()=>{
  let reads=0;
  const hapi=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){
    if(++reads>6)return new Response(null,{status:503});
    return Response.json({resourceType:"Bundle",total:1});
  }});
  try{
    const service=outlineService({upstream:hapi.url.origin});
    await expect(service.json("a")).rejects.toThrow("expected 1");
    expect(reads).toBe(6);
    await expect(service.json("a")).rejects.toThrow("HAPI 503");
    expect(reads).toBe(7);
  } finally {hapi.stop(true)}
});
