import {expect,test} from "bun:test";
import {scanAll} from "./scan";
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
