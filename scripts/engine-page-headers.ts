// Validate all current public headers against immutable FHIR bodies and
// compare exact-version hydration on a disposable local import.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { scopedRead } from "../src/engine/store";
import { parseRevision, serializeResource } from "../src/engine/wire";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
const grant = { actor: "bench", epoch: "public", scopes: ["public"] };
type Head = {key: string; version: number};
try {
  await scopedRead(db, grant, async (tx, _access, _stamp, _visible, indexes) => {
    assert(indexes.pageHeaders, "Install composition-header.sql first");
    const keys = await tx<Head[]>`select key,current_version as version from resource
      where kind='Composition' and not deleted order by md5(key),key`;
    assert(keys.length >= 1100);
    const bytes = { original:0, header:0, narrative:0 };
    for (let i=0; i<keys.length; i+=128) {
      const chunk = keys.slice(i,i+128);
      const rows = await tx`select v.body as original,h.body,h.narrative from
        jsonb_to_recordset(${JSON.stringify(chunk)}::text::jsonb) p(key text,version integer)
        join revision v using(key,version) join composition_header h using(key,version)`;
      assert.equal(rows.length,chunk.length);
      for (const row of rows) {
        const resource = parseRevision(row.original);
        const text = resource.text;
        for (const key of Object.keys(resource)) {
          if (key === "text" || ["section","extension","contained"].includes(key.replace(/^_/,""))) delete resource[key];
        }
        // Compare on the wire, including precision-bearing primitive values.
        // Do not print document contents if any comparison fails.
        assert(serializeResource(resource) === serializeResource(parseRevision(row.body)), "Header mismatch");
        if (text === undefined) assert.equal(row.narrative, null);
        else {
          const source = serializeResource({resourceType:"Composition",text});
          const projected = parseRevision('{"resourceType":"Composition","text":' + row.narrative + '}');
          assert(source === serializeResource(projected), "Narrative mismatch");
        }
        bytes.original += Buffer.byteLength(row.original);
        bytes.header += Buffer.byteLength(row.body);
        bytes.narrative += Buffer.byteLength(row.narrative ?? "");
      }
    }
    console.log(JSON.stringify({checked:keys.length,bytes}));
    const trials = {full: [] as number[], header: [] as number[], excerpt: [] as number[]};
    for (let i=0; i<100; i++) {
      const wanted = JSON.stringify(keys.slice(i*11, (i+1)*11));
      const order = ["full","header","excerpt"] as const;
      for (let j=0; j<3; j++) {
        const source = order[(i+j)%3];
        const start = performance.now();
        const rows = source === "full"
          ? await tx`select v.key,v.body from jsonb_to_recordset(${wanted}::text::jsonb) p(key text,version integer)
              join revision v using(key,version)`
          : await tx`select v.key,v.body,case when ${source === "excerpt"} then v.narrative end as narrative
              from jsonb_to_recordset(${wanted}::text::jsonb) p(key text,version integer)
              join composition_header v using(key,version)`;
        assert.equal(rows.length,11);
        trials[source].push(performance.now()-start);
      }
    }
    for (const [source, times] of Object.entries(trials)) {
      times.sort((a,b)=>a-b);
      console.log(JSON.stringify({source,n:times.length,medianMs:times[49],p95Ms:times[94]}));
    }
  });
} finally {
  await db.close();
}
