// Run against the isolated public import. Dispatch interactive reads on a
// clock so slow responses don't reduce the number of samples collected.
import { SQL } from "bun";
import { Engine, scopedRead } from "../src/engine/store";

const url = new URL(process.env.ENGINE_TEST_DB!);
if (url.hostname !== "127.0.0.1" || url.pathname !== "/postgres")
  throw Error("Expected local benchmark database");
const db = new SQL(url.href, { max: 8 });
const access = { actor:"bench", epoch:"1", scopes:["public"], only:[] };
const server = Bun.serve({
  hostname:"127.0.0.1",port:0,
  fetch: req => engine.handle(req,access),
});
const engine: Engine = new Engine(db,server.url.origin+"/fhir");
async function read(path:string) {
  const res = await fetch(engine.base+"/"+path);
  if (!res.ok) throw Error(path+" HTTP " + res.status);
  return res.json();
}
const stats = (times:number[]) => {
  times.sort((a,b)=>a-b);
  const at = (p:number) => Math.round(times[Math.ceil(times.length*p)-1]);
  return {n:times.length,median:at(.5),p95:at(.95),max:at(1)};
};
try {
  if ((await db`select from resource where scope<>'public' limit 1`).length)
    throw Error("Expected public fixture");
  const tasks = await scopedRead(db,access,tx=>tx`
    select key,value from term where code='identifier' and value ~ '^FHIR-[0-9]+$'
    and key like 'Task/%' order by key limit 24`);
  if(tasks.length!==24) throw Error("Need imported issues");
  const broad = ["minutes","meeting","draft","FHIR","work","agenda","call","review"].flatMap(term=>[
    "Composition?title:contains="+term+"&_sort=-date&_count=50",
    "Task?summary:contains="+term+"&_sort=-modified,_id&_count=50",
  ]);
  const expected = new Map<string,string>();
  for(const load of [false,true,true]) {
    const point:number[] = [], lookups:number[] = [], searches:number[] = [];
    const start = performance.now();
    const jobs = (load ? broad : []).map(async path=>{
      const result = await read(path);
      searches.push(performance.now()-start);
      const hash = Bun.hash(JSON.stringify([result.total,result.entry])).toString();
      if (expected.has(path) && expected.get(path)!==hash) throw Error("Changed results");
      expected.set(path,hash);
    });
    const batch = Promise.all(jobs).then(()=>Math.round(performance.now()-start));
    const probes = tasks.map(async ({key,value}:any,i:number)=>{
      await Bun.sleep(30*(i+1));
      const t = performance.now();
      await Promise.all([
        read(key).then(r=>{
          point.push(performance.now()-t);
          if ("Task/"+r.id!==key) throw Error("Wrong Task");
        }),
        read("Task?identifier="+value+"&_count=2").then(r=>{
          lookups.push(performance.now()-t);
          if (r.total!==1 || "Task/"+r.entry[0]?.resource.id!==key) throw Error("Wrong identifier");
        })
      ]);
    });
    const [batchMs] = await Promise.all([batch,Promise.all(probes)]);
    console.log(JSON.stringify({batchMs,point:stats(point),lookups:stats(lookups),searches:load?stats(searches):undefined}));
  }
} finally {
  server.stop(true);
  await db.close();
}
