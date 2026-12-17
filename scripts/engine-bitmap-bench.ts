// Exploratory transfer from Neon's Bitmap-PG. Keep a single authorized
// snapshot open for both algorithms. No bitmap survives this transaction.
import { SQL } from "bun";
import { scopedRead } from "../src/engine/store";
import { plan } from "../src/engine/query";

const url = new URL(process.env.ENGINE_TEST_DB!);
if(url.hostname !== "127.0.0.1" || url.pathname !== "/postgres") throw Error("Only a disposable local import");
const db = new SQL(url.href,{max:1});
const started = performance.now();
const baseline = process.memoryUsage.rss();
const wordCount = (n:number) => Math.ceil(n/32);
type Posting = Uint32Array | number[];
function include(posting:Posting, index:number) {
  if (posting instanceof Uint32Array) posting[index>>>5] |= 1<<(index&31);
  else posting.push(index);
}
function select(a:Posting,b:Uint32Array|undefined,offset:number,count:number) {
  let total=0;
  const ids:number[]=[];
  function accept(index:number) {
    if (total>=offset && ids.length<count) ids.push(index);
    total++;
  }
  if (a instanceof Uint32Array) {
    for (let i=0;i<a.length;i++) {
      let mask=a[i] & (b ? b[i] : -1);
      while(mask) {
        accept(i*32 + 31 - Math.clz32(mask & -mask));
        mask &= mask-1;
      }
    }
  } else {
    for(const i of a) if(!b || (b[i>>>5] & (1<<(i&31)))) accept(i);
  }
  return {total,ids};
}
try {
  await scopedRead(db,{actor:"anonymous",epoch:"bench",scopes:["public"]},async tx=>{
    // Ordinals follow the exact date and ID order, including missing dates.
    const tasks = await tx`select key,version,tracker,trackers,
      not (statuses && array['completed','cancelled']::text[]) as open,
      'completed'=any(statuses) as completed
      from task_listing order by modified desc nulls last,key`;
    const ordinal = new Map<string,number>();
    const masks = ["tracker=Basic/tracker-fhir","status:not=completed,cancelled","status=completed"]
      .map(f=>[f,new Uint32Array(wordCount(tasks.length))] as const);
    for(let i=0;i<tasks.length;i++){
      const t=tasks[i];
      ordinal.set(t.key,i);
      if(t.tracker==="Basic/tracker-fhir" || t.trackers.includes("Basic/tracker-fhir")) include(masks[0][1],i);
      if(t.open) include(masks[1][1],i);
      if(t.completed) include(masks[2][1],i);
    }
    const postings = new Map<string,Posting>();
    await tx`declare fields no scroll cursor for select key,system,value from term where code='field'
      and system in ('https://stoke.exe.xyz/fhir/field/workgroup','https://stoke.exe.xyz/fhir/field/specification')
      and value ~ '^[a-z0-9.-]+$'`;
    for(;;) {
      const batch=await tx`fetch forward 4096 from fields`;
      if(!batch.length)break;
      for(const {key,system,value} of batch) {
        const i=ordinal.get(key);
        if(i===undefined)continue;
        const token=system+"|"+value;
        let a=postings.get(token);
        if(!a)postings.set(token,a=[]);
        include(a,i);
      }
    }
    const counts = new Map<string,number>();
    let dense=0,bytes=0;
    for (const [token,p] of postings){
      const unique = [...new Set(p)].sort((a,b)=>a-b);
      counts.set(token,unique.length);
      if(unique.length>=wordCount(tasks.length)){
        const mask=new Uint32Array(wordCount(tasks.length));
        for(const id of unique) include(mask,id);
        postings.set(token,mask);dense++;bytes+=mask.byteLength;
      } else {postings.set(token,unique); bytes+=unique.length*8;}
    }
    const cases=["workgroup","specification"].flatMap(name=>[...counts].filter(([k])=>k.includes("/"+name+"|"))
      .sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,25));
    if(cases.length!==50)throw Error("Missing corpus");
    console.log({tasks:tasks.length,fields:postings.size,dense,bytes,buildMs:Math.round(performance.now()-started),rssDelta:process.memoryUsage.rss()-baseline});
    const sqlTimes:number[]=[],lookup:number[]=[];
    for(const [i,[token]] of cases.entries()){
      for (const clause of [undefined,masks[i%3]]){
        const offset=i%4===0?50:0;
        const params = new URLSearchParams("field="+encodeURIComponent(token)+(clause?"&"+clause[0]:"")+
          "&_sort=-modified,_id&_count=50&_offset="+offset+"&_total=accurate&_maxresults=50");
        const q=plan("Task",params);
        const start=performance.now();
        const rows=await tx.unsafe(q.sql,q.values);
        const count=rows.length?Number(rows[0].total):q.overflowCount?Number((await tx.unsafe(q.overflowCount,q.values))[0].total):0;
        sqlTimes.push(performance.now()-start);
        const then=performance.now();
        const result=select(postings.get(token)!,clause?.[1],offset,50);
        const hits=result.ids.map(n=>[tasks[n].key,tasks[n].version]);
        lookup.push(performance.now()-then);
        if(count!==result.total||JSON.stringify(hits)!==JSON.stringify(rows.map((r:{key:string,version:number})=>[r.key,r.version])))
          throw Error("Total or ordered hit mismatch for case "+i);
      }
    }
    for (const [name,v] of Object.entries({sqlTimes,lookup})){
      v.sort((a,b)=>a-b);
      console.log({name,n:v.length,median:v[49],p95:v[94]});
    }
  });
} finally { await db.close(); }
