// Usage: bun scripts/workflow-counts.ts <read-only Jira export> > src/workflow/counts.json
// Count actual status changes, never synthetic steps from replay.
import { Database } from "bun:sqlite";
import { isRestricted } from "../src/workflow/replay";
const db=new Database(process.argv[2],{readonly:true});
const counts:Record<string,Record<string,number>>={};
const slug=(s:string)=>s.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"");
for(const {data} of db.query("SELECT data FROM issues WHERE key NOT IN (SELECT key FROM restricted)").iterate() as Iterable<{data:string}>){
 const d=JSON.parse(data);
 if(isRestricted(d)||!["FHIR","PSS","HTA","UP"].includes(d.project))continue;
 const history=d.changelog?.histories||[];
 let prior:string|undefined;
 for(const h of history.slice().sort((a:any,b:any)=>a.created.localeCompare(b.created)||Number(a.id)-Number(b.id))){
   const status=h.items.find((i:any)=>i.field==="status");
   const resolution=h.items.find((i:any)=>i.field==="resolution");
   if(status?.fromString&&status?.toString&&status.fromString!==status.toString){
     const from=slug(status.fromString),to=slug(status.toString);
     const key=d.project+"/"+from;
     for(const k of prior?[key,key+"/"+prior]:[key]){
       const row=counts[k]??={};
       row[to]=(row[to]||0)+1;
     }
   }
   if(resolution)prior=resolution.toString?slug(resolution.toString):undefined;
 }
}
console.log(JSON.stringify(Object.fromEntries(Object.entries(counts).sort().filter(([key,row])=>key.split("/").length===2||Object.values(row).reduce((a,b)=>a+b,0)>=30)),null,2));
