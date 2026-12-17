// Read only. Use an idle imported journey clone after engine-capacity.ts
// has installed its 400 readers. Hash the complete grant in request order,
// independent of completion order, to compare two resolver implementations.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { viewer } from "../src/engine/service";
import { scopedRead, type Access } from "../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const concurrency = 8;
const db = new SQL(url.href, { max: concurrency });
async function run(count: number) {
  const records = new Array<{ grant: Access; ms: number }>(count);
  const start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async (_, i) => {
    for (let j = i; j < count; j += concurrency) {
      const actor = (j * 113) % 400;
      const person = "Practitioner/load-reader-" + actor;
      const at = performance.now();
      const grant = await scopedRead(db, tx => viewer(tx, person), async (_, access) => access);
      records[j] = { grant, ms: performance.now() - at };
      assert.equal(grant.actor, person);
      const expected = ["public", "load-" + (actor % 40)];
      if (actor % 2 === 0) expected.push("load-40");
      assert.deepEqual(grant.scopes.filter(x => x !== "load-rotate").sort(), expected.sort());
    }
  }));
  const elapsed = performance.now() - start;
  const digest = new Bun.CryptoHasher("sha256");
  for (const record of records) digest.update(JSON.stringify(record.grant));
  const times = records.map(r => r.ms).sort((a, b) => a - b);
  const percentile = (q: number) => times[Math.floor(q * count)];
  return { count, concurrency, elapsed, p50: percentile(.5), p95: percentile(.95), digest: digest.digest("hex") };
}
try {
  await run(30);
  console.log(JSON.stringify(await run(1600)));
} finally {
  await db.close();
}
