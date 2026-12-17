// Exercise the same three reads as wgm-issues.ts without the public proxy's
// cache. The engine can share public hit IDs within a single snapshot.
// Only run against an isolated, static local import. Pass --http to include loopback HTTP and parsing.
import { SQL } from "bun";
import { Engine, scopedRead, type AccessSource } from "../src/engine/store";
import { viewer } from "../src/engine/service";
import { createHash } from "node:crypto";

const url = new URL(process.env.ENGINE_TEST_DB!);
if (url.hostname !== "127.0.0.1" || url.pathname !== "/postgres")
  throw Error("Expected local benchmark database");
const db = new SQL(url.href, { max: 8 });

const user = (i: number) => ({ actor: "reader-" + i, epoch: "1", scopes: ["public"] });
let isolated = false;
let people: string[] = [];
function access(i:number): AccessSource {
  if (people.length) return tx => viewer(tx, people[i % people.length]);
  return isolated ? {...user(i), only: []} : user(i);
}
const server = process.argv.includes("--http") ? Bun.serve({
  hostname:"127.0.0.1", port:0,
  fetch(request): Promise<Response> {
    return engine.handle(request,access(Number(request.headers.get("x-bench-reader"))));
  },
}) : undefined;
const engine: Engine = new Engine(db, (server?.url.origin ?? "http://127.0.0.1") + "/fhir");
async function search(i:number,path:string): ReturnType<Engine["search"]> {
  if (!server) return engine.search(access(i),path);
  const res = await fetch(engine.base + "/" + path,{
    headers:{"x-bench-reader":String(i),"cache-control":"no-cache"},
  });
  if (!res.ok) throw Error("Reader HTTP " + res.status);
  return res.json();
}

async function run(label: string, size: number, job: (i: number) => Promise<void>) {
  const start = performance.now();
  const results = await Promise.allSettled(Array.from({length:size}, async (_, i) => {
    const t = performance.now();
    await job(i);
    return performance.now() - t;
  }));
  const times = results.flatMap(r => r.status === "fulfilled" ? [r.value] : []).sort((a,b) => a-b);
  const percentile = (p: number) => Math.round(times[Math.ceil(p*times.length)-1]);
  console.log(JSON.stringify({ label, size, elapsed: Math.round(performance.now()-start),
    median: percentile(.5), p95: percentile(.95), max: percentile(1), failures:size-times.length }));
  const failure = results.find(r => r.status === "rejected");
  if (failure) throw failure.reason;
}

try {
  const issues = await scopedRead(db, user(0), tx => tx`
    select t.key, t.value as identifier, count(*)::int as comments from term t
    join term c on c.code='part-of' and c.value=t.key and c.key like 'Communication/%'
    where t.code='identifier' and t.value ~ '^FHIR-[0-9]+$' and t.key like 'Task/%'
    group by t.key,t.value order by count(*) desc,t.key limit 20`);
  if (issues.length !== 20) throw Error("Load the public Tasks and issue comments first");
  const view = async (i:number, room:number, sample = issues) => {
    const issue = sample[room];
    const detail = await search(i, "Task?identifier=" + issue.identifier + "&_count=2");
    if (detail.total !== 1 || "Task/" + detail.entry[0]?.resource.id !== issue.key)
      throw Error("Wrong issue");
    const [comments, attachments] = await Promise.all([
      search(i, "Communication?part-of=" + issue.key + "&_sort=-sent&_count=100"),
      search(i, "DocumentReference?related=" + encodeURIComponent(issue.key) + "&status=current&_count=100"),
    ]);
    if (comments.total !== issue.comments || attachments.total == null)
      throw Error("Incomplete issue view");
  };
  const workbench = [
    "tracker=Basic/tracker-fhir&status:not=completed,cancelled",
    "tracker=Basic/tracker-fhir&business-status=https://stoke.exe.xyz/fhir/CodeSystem/workflow-state|triaged",
    "tracker=Basic/tracker-cda&status:not=completed,cancelled",
    "status:not=completed,cancelled",
  ];
  const list = async (i:number) => {
    const result = await search(i,"Task?"+workbench[i]+"&_sort=-modified,_id&_count=50&_offset=0&_total=accurate");
    if (!result.total || result.entry.length !== Math.min(50,result.total))
      throw Error("Missing issue list " + i);
    const keys = result.entry.map((e:any)=>[e.resource.id,e.resource.meta.versionId]);
    console.log("list",i,result.total,createHash("sha256").update(JSON.stringify(keys)).digest("hex").slice(0,16));
  };
  const activeAccounts = async () => scopedRead(db,user(0),tx=>tx`
      select key from resource join revision using(key,scope)
      where kind='Practitioner' and not deleted and version=current_version and scope='public'
        and (body::jsonb->>'active') is distinct from 'false' order by key limit 450`);
  if (!process.argv.includes("--distinct")) await run("one view",1,i=>view(i,0));
  for (let i=0;i<workbench.length;i++) await run("list "+i,1,()=>list(i));
  if (process.argv.includes("--distinct")) {
    // Deterministic disjoint cohorts, including quiet issues. No two calls
    // to any of the three searches can share an ordered result.
    const samples = await scopedRead(db,user(0),tx => tx`
      with sample as materialized (
        select t.key,min(t.value) as identifier,md5(t.key) as h from term t
        where t.code='identifier' and t.value ~ '^FHIR-[0-9]+$' and t.key like 'Task/%'
        group by t.key order by h,t.key limit 1350
      )
      select s.key,s.identifier,count(distinct c.key)::int as comments
      from sample s left join term c on c.code='part-of' and c.value=s.key and c.key like 'Communication/%'
      group by s.key,s.identifier,s.h order by s.h,s.key`);
    if (new Set(samples.map((r:any)=>r.identifier)).size !== 1350) throw Error("Need 1,350 distinct FHIR issues");
    const accounts = await activeAccounts();
    if (!accounts.length) throw Error("No active accounts");
    console.log("distinct cohort",createHash("sha256").update(JSON.stringify(samples)).digest("hex").slice(0,16));
    await run("distinct public",450,i=>view(i,i,samples));
    isolated = true;
    await run("distinct independent",450,i=>view(i,i+450,samples));
    people = accounts.map((p:any)=>p.key);
    await run("distinct resolved",450,i=>view(i,i+900,samples));
    isolated = false;
    people = [];
  }
  if (process.argv.includes("--burst")) {
    await run("one room",23,i=>view(i,0));
    await run("independent lists",workbench.length,list);
    await run("twenty rooms",450,i=>view(i,i%20));
    // Make public windows expire independently of query execution. An
    // allocated XID changes visibility without editing the benchmark data.
    const writer = new SQL(url.href, {max:1});
    let active = true, transactions = 0;
    const churn = (async () => {
      while (active) {
        await writer`select pg_current_xact_id()`;
        transactions++;
        await Bun.sleep(100);
      }
    })();
    try {
      await run("twenty rooms with snapshot churn",450,i=>view(i,i%20));
    } finally {
      active = false;
      await churn;
      await writer.close();
    }
    console.log("concurrent XIDs", transactions);
    // Narrow grants cannot share results. This fixture has only public
    // content, so all three runs must return the same issues and counts.
    isolated = true;
    await run("twenty rooms with independent grants",450,i=>view(i,i%20));
    const practitioners = await activeAccounts();
    if (practitioners.length) {
      console.log("active identities", practitioners.length);
      people = practitioners.map((p:any) => p.key);
      await run("twenty rooms with real viewer resolution",450,i=>view(i,i%20));
    }
  }
} finally {
  server?.stop(true);
  await db.close();
}
