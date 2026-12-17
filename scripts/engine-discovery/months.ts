// Compare complete ordered keys and versions on one imported snapshot. Times
// include both statements on a prefix miss. No resource data leaves the run.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { plan } from "../../src/engine/query";
import { scopedRead } from "../../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
const grant = { actor: "bench", epoch: "public", scopes: ["public"] };
const texts = [
  "minutes", "epic", "FHIR", "FHIR Infrastructure Minutes", "ballot reconciliation",
  "asynchronous", "the", '"US Core"', "2026-11-23 InM WG Agenda Minutes", "SMART App Launch",
  "publication", "quorum", '"FHIR Infrastructure"', "no-such-token-zzzzz",
];
const rounds = Number(process.argv[2] ?? 6);
assert(Number.isSafeInteger(rounds) && rounds >= 2);
try {
  await scopedRead(db, grant, async (tx, access, _stamp, _visibility, indexes) => {
    assert(indexes?.textMonths, "Install text-months.sql and text-hits.sql first");
    for (const offset of [0, 80, 400]) {
      for (const text of texts) {
        const query = new URLSearchParams("type=wiki-page&status=amended,final&category:not=archived&_sort=-date,_id&_count=21&_maxresults=21&_total=none");
        query.set("_offset", String(offset));
        query.set("_text", text);
        const plans = [false, true].map(textMonths =>
          plan("Composition", query, undefined, access.only === undefined, {...indexes,textMonths}));
        const [before, after] = plans;
        const changed = !text.startsWith('"') && offset + 21 <= 128;
        assert.equal(before.leading !== after.leading, changed);
        if (!changed) continue;
        assert.equal(before.sql, after.sql);
        assert.deepEqual(before.values, after.values);
        const times = [[], []] as number[][];
        const expected = [...await tx.unsafe(after.sql, after.values)];
        const hits = [false, false];
        for (let i = 0; i <= rounds; i++) {
          for (const n of i % 2 ? [1, 0] : [0, 1]) {
            const p = plans[n];
            const start = performance.now();
            const recent = p.leading ? await tx.unsafe(p.leading, p.values) : [];
            hits[n] = recent.length === p.count;
            const rows = hits[n] ? recent : await tx.unsafe(p.sql, p.values);
            if (i) times[n].push(performance.now() - start);
            assert.deepEqual([...rows], expected);
          }
        }
        const ms = times.map(a => +a.sort((a,b) => a-b)[Math.floor(a.length / 2)].toFixed(2));
        console.log(JSON.stringify({offset,text,rows:expected.length,hits,ms}));
      }
    }
  });
} finally {
  await db.close();
}
