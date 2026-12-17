// Compare ordered hit IDs for valid FHIR alternatives and literal commas.
// One isolated imported clone, no HTTP service, all reads under public grants.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Engine } from "../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
const grant = {actor:"anonymous",epoch:"public",scopes:["public"]};
try {
  for (const q of ["asynchronous,DocumentReference", "minutes,ballot", "Patient access,SMART", "zznone,zzmissing", "minutes,zz", "minutes\\,ballot"]) {
    const path = "Task?" + new URLSearchParams({"summary:contains":q, _sort:"-modified,_id",
        _count:"20", _total:"none", _maxresults:"20", _elements:"id"});
    const times = [], hashes = new Set<string>();
    for (let i=0;i<3;i++) {
      const reader = new Engine(db, "http://localhost/fhir"); // independent result windows
      const start = performance.now();
      const page = await reader.search(grant, path);
      times.push(Math.round(performance.now() - start));
      const ids = page.entry.map(e=>e.resource.id);
      assert.equal(new Set(ids).size,ids.length);
      hashes.add(createHash("sha256").update(JSON.stringify(ids)).digest("hex").slice(0,16));
    }
    assert.equal(hashes.size,1);
    console.log(JSON.stringify({q,times,hash:[...hashes][0]}));
  }
} finally {await db.close()}
