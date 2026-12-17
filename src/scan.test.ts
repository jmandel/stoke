import {expect,test} from "bun:test";
import {fullTextPages, scanAll} from "./scan";
import {collectPages} from "../client/api";
import {fetchAll} from "./blocks/resolve";
function hapi(n:number,repeat=false,total=n){
 return async (path:string)=>{
   const p=new URL("http://localhost/"+path).searchParams;
   if(p.has("_summary"))return {resourceType:"Bundle",total};
   const start=repeat?0:Number(p.get("_offset"));
   const entries=Array.from({length:Math.min(n-start,Number(p.get("_count")))},(_,i)=>({resource:{resourceType:"Task",id:String(i+start)}}));
   return {resourceType:"Bundle",entry:entries,total:Math.min(n,3000)};
 };
}
test("scan continues after missing next and a truncated total",async()=>{
 const rows=await scanAll("Task?_elements=id",hapi(3501));
 expect(rows.length).toBe(3501);
 expect(rows.at(-1).id).toBe("3500");
});
test("scans fail on duplicates or a wrong count",async()=>{
 await expect(scanAll("Task",hapi(1000,true))).rejects.toThrow("duplicate");
 await expect(scanAll("Task",hapi(15,false,16))).rejects.toThrow("expected 16");
});
test("bounded scans merge by offset, even with capped totals and slower first pages",async()=>{
 let active=0, peak=0;
 const get=hapi(3501);
 const rows=await scanAll("Task?_elements=id",async path=>{
   peak=Math.max(peak,++active);
   await Bun.sleep(path.includes("_offset=0") ? 10 : 1);
   active--;
   return get(path);
 },3);
 expect(peak).toBe(3);
 expect(rows.map(r=>r.id)).toEqual(Array.from({length:3501},(_,i)=>String(i)));
 await expect(scanAll("Task",hapi(1200,true),3)).rejects.toThrow("duplicate");
 await expect(scanAll("Task",hapi(1200,false,1201),3)).rejects.toThrow("expected 1201");
});

test("outcome entries do not consume offsets, match limits or include slots", async () => {
  const warning = {search:{mode:"outcome"},resource:{resourceType:"OperationOutcome",issue:[{severity:"warning"}]}};
  const task = (id:string) => ({resourceType:"Task",id});
  const owner = {resourceType:"Practitioner",id:"owner"};
  const first = {resourceType:"Bundle",entry:[
    warning,{resource:task("a")},{resource:owner,search:{mode:"include"}},
  ],link:[{relation:"next",url:"/fhir/Task?_cursor=next"}]};
  const last = {resourceType:"Bundle",entry:[{resource:task("b"),search:{mode:"match"}},warning]};
  const get = async (p:string) => p.includes("_cursor=next") ? last : first;
  expect(await fetchAll({get},"Task",2)).toEqual({resources:[task("a"),task("b")],more:false});
  const observed:string[]=[];
  expect(await collectPages("Task",get,"http://localhost",e=>observed.push(e.resource.id)))
    .toEqual([task("a"),owner,task("b")]);
  expect(observed).toEqual(["a","owner","b"]);
  const pages=[];
  for await (const page of fullTextPages("Task",get)) pages.push([page.matches,page.included,page.more]);
  expect(pages).toEqual([[[task("a")],[owner],true],[[task("b")],[],false]]);

  const offsets:number[]=[];
  const rows=await scanAll("Task?_count=1",async path=>{
    const p=new URLSearchParams(path.split("?")[1]);
    if(p.has("_summary"))return {resourceType:"Bundle",total:2};
    const offset=Number(p.get("_offset"));
    offsets.push(offset);
    return {resourceType:"Bundle",entry:offset===0?[warning,{resource:task("a")}]:offset===1?last.entry:[warning]};
  });
  expect(offsets).toEqual([0,1,2]);
  expect(rows).toEqual([task("a"),task("b")]);
});

test("Task unions return Task rows and resume through the original local operation", async () => {
  const paths: string[] = [];
  const search = "Task/$or?branch=Task%3Fstatus%3Drequested&_count=1";
  const ids: string[] = [];
  for await (const page of fullTextPages(search, async path => {
    paths.push(path);
    return {
      resourceType: "Bundle",
      entry: [{ resource: { resourceType: "Task", id: String(paths.length) } }],
      link: paths.length === 1 ? [{ relation: "next", url: "https://elsewhere.invalid/Task?_cursor=a" }] : [],
    };
  })) ids.push(page.matches[0].id);
  expect(paths).toEqual([search, "Task/$or?_cursor=a"]);
  expect(ids).toEqual(["1", "2"]);
});
