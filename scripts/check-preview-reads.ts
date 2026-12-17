// Small sequential timing sample on the actual routes. No traffic generator,
// credentials, cache flush or application writes. Only print counts and timings.
import assert from "node:assert/strict";
import { listingPath } from "../client/issues/listing";

const [site, expected, repeats = "3"] = process.argv.slice(2);
const hosts: Record<string, string> = {
  woodear: "https://woodear.angler-snares.ts.net:8798",
  stoke: "https://stoke.exe.xyz",
};
assert(Object.hasOwn(hosts,site) || /^http:\/\/127\.0\.0\.1:\d+$/.test(site));
assert(/^[a-f0-9]{16}$/.test(expected) && /^[1-9]$/.test(repeats));
const root = hosts[site] ?? site;
const list = (tracker:string, sort:string) => listingPath(
  "Task?tracker=Basic/tracker-"+tracker+"&status:not=completed,cancelled&_sort="+sort+",_id&_count=50&_total=accurate&_maxresults=50",true);
const cases = [
  ["recent", "Task?_sort=-modified,_id&_count=8&_total=none&_maxresults=8"],
  ["FHIR", list("fhir","-modified")],
  ["HTA", list("hta","-modified")],
  ["priority", list("fhir","priority-order")],
  ["status", "Task?tracker=Basic/tracker-baldef&_summary=count&_facet=business-status"],
  ["minutes", "Composition?title:contains=minutes&_sort=-date,_id&_elements=id,date,title,subject&_count=20&_total=none"],
  ["body", "Composition?_text=epic&_sort=-date,_id&_elements=id,date,title,subject&_count=20&_total=none"],
  ["comments", "Communication?_content=epic&_sort=-sent,_id&_include=Communication:part-of&_count=20&_total=none"],
] as const;

async function get(path: string) {
  const r = await fetch(root + "/fhir/" + path, {
    redirect: "error", signal: AbortSignal.timeout(15000), headers: {"x-stoke-acting-as":"u-you"},
  });
  assert.equal(r.status,200);
  return r;
}
const check = async () => {
  const r = await get("Practitioner/$directory");
  assert.equal(r.headers.get("x-stoke-build"),expected);
  assert.equal(r.headers.get("x-stoke-engine"),"native-postgres");
  await r.arrayBuffer();
};
await check();
const results = new Map<string,number[]>();
for (let pass=0;pass<Number(repeats);pass++) {
  for (const [name,path] of cases) {
    const ms = results.get(name) ?? [];
    results.set(name,ms);
    const start = performance.now();
    try {
      const data = await (await get(path)).json() as any;
      const elapsed = Math.round(performance.now()-start);
      assert.equal(data.resourceType,"Bundle");
      if (name==="status") assert(data.total > 0);
      else {
        const entries = (data.entry ?? []).filter((e:any)=>e.search?.mode !== "include");
        assert(entries.length > 0 && new Set(entries.map((e:any)=>e.resource.id)).size===entries.length);
        if (name==="priority" || name==="FHIR" || name==="HTA") {
          assert.equal(entries.length,Math.min(data.total,50));
        }
      }
      ms.push(elapsed);
    } catch (error) {
      console.error(JSON.stringify({site,expected,name,pass,error:error instanceof Error ? error.name : "failed"}));
      process.exitCode=1;
    }
  }
}
await check();
console.log(JSON.stringify({site,build:expected,ms:Object.fromEntries(results)}));
