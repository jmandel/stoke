// Compare two independent, stationary local page imports. Alternate run
// order. Time SQL separately from digesting the exact ordered results.
import { SQL } from "bun";
import { createHash } from "node:crypto";
import { scopedRead } from "../src/engine/store";
import { plan } from "../src/engine/query";

const access = { actor:"bench", epoch:"1", scopes:["public"] };
const root = new URL(process.env.ENGINE_TEST_DB!);
const names = process.argv.slice(2);
if (root.hostname !== "127.0.0.1" || names.length !== 2 ||
    names[0] === names[1] || names.some(n => !/^labwiki_[a-z]+_[0-9]+$/.test(n)))
  throw Error("Expected two distinct labwiki databases on loopback");
const dbs = names.map(name => new SQL(new URL("/"+name, root).href, { max:1 }));

type Query = { name:string; sql:string; values:string[]; leading?:string; count?:number };
const queries: Query[] = [
  {name:"outline",sql:"select key,value from term where code='@outline' and system=$1 order by key",values:["cf-fmg"]},
  {name:"individual terms",sql:`select key,ordinal,code,system,value from term where key in
    (select key from resource where kind='Composition' and not deleted order by key limit 50)
    order by key,ordinal`,values:[]},
];
for (const q of ["minutes","ballot reconciliation","FHIR Infrastructure Minutes",'"implementation guide"']) {
  queries.push({
    name:"narrative "+q,
    sql:"select k from narrative_keys('_text',$1,$2,'Composition') hits(k) order by k collate \"C\"",
    values:[q,String(q.startsWith('"'))],
  });
}
for (const q of ["title:contains=minutes","title:contains=minutes&subject=Group/cf-fmg",
  "title:contains=minutes&subject=Group/cf-oo","title:contains=publication",
  "_text=minutes","_text=ballot reconciliation"]) {
  const p = plan("Composition",new URLSearchParams(
    "type=wiki-page&status=amended,final&category:not=archived&_sort=-date,_id&_total=none&_count=21&_maxresults=21&"+q));
  queries.push({name:q,...p});
}

try {
  for (const query of queries) {
    const results: number[][] = [[],[]];
    let digest:string | undefined, count=0;
    for (let run=0;run<4;run++) {
      for (const i of run%2 ? [1,0] : [0,1]) {
        await scopedRead(dbs[i],access,async tx=>{
          const start=performance.now();
          let rows=query.leading ? await tx.unsafe(query.leading,query.values) : undefined;
          if (!rows || rows.length!==query.count) rows=await tx.unsafe(query.sql,query.values);
          results[i].push(Math.round((performance.now()-start)*10)/10);
          const hash=createHash("sha256").update(JSON.stringify(rows)).digest("hex");
          digest ??= hash;
          if (digest!==hash) throw Error("Result changed for "+query.name);
          count=rows.length;
        });
      }
    }
    console.log(JSON.stringify({name:query.name,count,before:results[0],after:results[1]}));
  }
} finally {
  await Promise.all(dbs.map(db=>db.close()));
}
