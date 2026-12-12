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
    expect(cutoffs).toHaveLength(2);
    expect(cutoffs[0]).toMatch(/^le\d{4}/);
    expect(cutoffs[1]).toBe(cutoffs[0]);
  } finally {hapi.stop(true)}
});
