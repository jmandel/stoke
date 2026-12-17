// Compare planners on the same authorized snapshot. No author IDs or issue keys in output.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { SQL } from "bun";
import { scopedRead } from "../src/engine/store";
import { plan } from "../src/engine/query";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const baseline = process.argv[2];
assert(baseline, "Pass the path to the baseline checkout");
const links = baseline === "--links";
const previous: typeof plan = links ? plan : (await import(resolve(baseline, "src/engine/query.ts"))).plan;
const db = new SQL(url.href, { max: 1 });
const grant = { actor: "bench", epoch: "public", scopes: ["public"] };
try {
  await scopedRead(db, grant, async (tx, _grant, _stamp, _version, indexes) => {
    if (links) assert(indexes.communicationLinks, "Install communication links first");
    assert(indexes.datedText, "Install the projected text lookup first");
    await tx`set local statement_timeout = '15s'`;
    const [largest] = await tx`
      select value,count(*)::int n from term
      where code='part-of' and key like 'Communication/%' and value like 'Task/%'
      group by value order by count(*) desc,value collate "C" limit 1`;
    assert(largest?.n, "Need a discussion");
    if (!process.argv.includes("--largest"))
      assert(largest.n > 1024, "Need a discussion larger than the small probe budget");
    const participants: { value: string }[] = await tx`
      select distinct a.value from term a join term b using(key)
      where a.code='sender' and b.code='part-of' and b.value=${largest.value}
        and a.value ~ '^Practitioner/[A-Za-z0-9.-]+$'`;
    const members = new Set(participants.map((r) => r.value));
    const senders: { value: string; n: number }[] = await tx`
      select value,count(*)::int n from term
      where code='sender' and key like 'Communication/%'
      group by value order by count(*),value collate "C"`;
    const authors = senders.filter((r) => members.has(r.value));
    assert(authors.length, "Need at least one identifiable sender");
    const edge = "_has:Communication:part-of";
    const samples = new Set([authors[0], authors.find((a) => a.n >= 25), authors.find((a) => a.n >= 120)]);
    for (const author of samples) {
      if (!author) continue;
      for (const text of ["FHIR", "ballot reconciliation", "zzzxabsenttt", "resource", "questionnaire", "the"]) {
        const params = new URLSearchParams({
          [edge + ":sender"]: author.value,
          [edge + ":_content"]: text,
          _sort: "-modified,_id",
          _total: "accurate",
          _count: "50",
          _maxresults: "50",
        });
        const page = async (compile: typeof plan, communicationLinks = false) => {
          const query = compile("Task", params, undefined, true, { ...indexes, referenceEdges: links && indexes.referenceEdges, communicationLinks });
          const start = performance.now();
          const rows = await tx.unsafe<{ key: string; version: number; total: number }[]>(query.sql, query.values);
          return { ms: Math.round(performance.now() - start), rows: rows.map((r) => [r.key, r.version, r.total]) };
        };
        const a = await page(previous),
          b = await page(plan, links),
          c = await page(plan, links),
          d = await page(previous);
        for (const result of [b, c, d]) assert.deepEqual(result.rows, a.rows);
        console.log(
          JSON.stringify({
            references: largest.n,
            comments: author.n,
            text,
            matches: Number(a.rows[0]?.[2] ?? 0),
            previousMs: [a.ms, d.ms],
            currentMs: [b.ms, c.ms],
          })
        );
      }
    }
  });
} finally {
  await db.close();
}
