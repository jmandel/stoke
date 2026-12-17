// Compare a bounded page against a full search, on an idle local clone.
// Construct each engine afresh so identical searches can't share windows.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { Engine } from "../../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href);
const publicReader = { actor: "public", epoch: "probe", scopes: ["public"] };
const preview = "&_maxresults=21&_total=none";
const ids = (bundle: any) => (bundle.entry ?? []).map((e: any) => e.resource.id);
try {
  for (const words of ["minutes", "FHIR", "SMART", "publication", "US", "2026", "zzzzzz", "Meeting", "FHIR Minutes"]) {
    const params = new URLSearchParams("type=wiki-page&status=amended,final&category:not=archived&_sort=-date,_id");
    for (const word of words.split(" ")) params.append("title:contains", word);
    const path = "Composition?" + params + "&_count=21";
    const run = (suffix: string) => new Engine(db, "http://127.0.0.1/fhir").search(publicReader, path + suffix);
    const samples = [];
    const expected = ids(await run(""));
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const actual = await run(preview);
      samples.push(performance.now() - start);
      assert.deepEqual(ids(actual), expected, words);
    }
    console.log(JSON.stringify({ words, hits: expected.length, medianMs: Math.round(samples.sort((a,b) => a-b)[2]) }));
  }
} finally {
  await db.close();
}
