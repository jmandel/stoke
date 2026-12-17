// Compare PostgreSQL field lookup strategies on a static loopback import.
// The temporary projection belongs to one authorized snapshot. It estimates
// a lower bound on work before write maintenance and per-reader visibility.
import { SQL } from "bun";
import { plan } from "../src/engine/query";

const url = new URL(process.env.ENGINE_TEST_DB!);
if (url.hostname !== "127.0.0.1" || url.pathname !== "/postgres")
  throw Error("Expected local benchmark database");
const db = new SQL(url.href, { max: 1 });
try {
  await db.begin("isolation level repeatable read", async tx => {
    const grant = JSON.stringify({ actor: "anonymous", scopes: ["public"], epoch: "bench" });
    await tx`select set_config('role','engine_reader',true),
      set_config('jit','off',true), set_config('engine.access',${grant},true)`;
    const start = performance.now();
    await tx`create temp table raw_fields on commit drop as
      select distinct key,system,value from term where code='field' and key like 'Task/%'
        and system is not null and value<>''`;
    await tx`create temp table dictionary on commit drop as
      select row_number() over ()::integer as id,system,value,count(*) as n
      from raw_fields group by system,value`;
    await tx`create index on dictionary(system,md5(value))`;
    await tx`analyze dictionary`;
    await tx`create temp table packed_fields on commit drop as
      select r.key,r.version,r.modified,c.codes from task_listing r join (
        select key,array_agg(id order by id) as codes
        from raw_fields join dictionary using(system,value) group by key
      ) c using(key)`;
    await tx`create index on packed_fields using gin(codes)`;
    await tx`analyze packed_fields`;
    const [stats] = await tx`select (select count(*)::int from dictionary) as tokens,
      count(*)::int tasks,pg_size_pretty(pg_total_relation_size('packed_fields')
      +pg_total_relation_size('dictionary')) as size from packed_fields`;
    console.log({ ...stats, buildMs: Math.round(performance.now()-start) });
    const candidates = await tx`select system,value from (
      select system,value,row_number() over(partition by system order by n desc, value) as pos
      from dictionary where system in ('https://stoke.exe.xyz/fhir/field/workgroup',
        'https://stoke.exe.xyz/fhir/field/specification','https://stoke.exe.xyz/fhir/field/raisedinversion',
        'https://stoke.exe.xyz/fhir/field/organization') and value ~ '^[a-zA-Z0-9.-]+$'
      ) d where pos<=25 order by pos,system`;
    if (!candidates.length) throw Error("No field values");
    const totals = new Map<string, number[][]>();
    for (let i=0; i<candidates.length; i++) {
      const {system,value} = candidates[i];
      const q = plan("Task", new URLSearchParams({field:system+"|"+value,
        _sort:"-modified,_id", _count:"50", _maxresults:"50", _total:"accurate"}));
      const runs = [
        () => tx.unsafe(q.sql,q.values),
        () => tx`select key,version,count(*) over() as total from packed_fields
          where codes @> array[(select id from dictionary where system=${system}
            and md5(value)=md5(${value}) and value=${value})]
          order by modified desc nulls last,key limit 50`
      ];
      const name = system.split("/").at(-1)!;
      const times = totals.get(name) ?? [[],[]];
      totals.set(name,times);
      let reference = "";
      for (const j of i%2 ? [0,1] : [1,0]) {
        const t = performance.now();
        const rows = await runs[j]();
        times[j].push(performance.now()-t);
        const fingerprint = JSON.stringify(rows.map((r:any)=>[r.key,r.version,Number(r.total)]));
        if (reference && reference !== fingerprint) throw Error("Mismatch at query "+i);
        reference = fingerprint;
      }
    }
    for (const [name,times] of totals) console.log(JSON.stringify({name, count:times[0].length,
      medianAndP95ms:times.map(t=>{
        t.sort((a,b)=>a-b);
        return [0.5,0.95].map(p=>+t[Math.ceil(p*t.length)-1].toFixed(2));
      })}));
  });
} finally {
  await db.close();
}
