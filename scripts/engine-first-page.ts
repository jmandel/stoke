// Run on an idle imported journey clone. Only aggregate counts and timings leave
// this process. A fresh reader for each pair of pages avoids result cache hits.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { Engine, scopedRead } from "../src/engine/store";
import { plan } from "../src/engine/query";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(
  url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname),
);
const db = new SQL(url.href, { max: 1 });
const base = "http://localhost/fhir";
const grant = { actor: "anonymous", epoch: "public", scopes: ["public"] };
const cases = [
  ["Task ID order", "Task", "_id", ""],
  ["Composition ID order", "Composition", "_id", ""],
  ["Communication ID order", "Communication", "_id", ""],
  ["all issues", "Task", "-modified,_id", ""],
  ["minutes", "Composition", "-date,_id", "_text=minutes"],
  ["requested issues", "Task", "-modified,_id", "status=requested"],
  ["owner chain", "Task", "-modified,_id", "owner:Practitioner.family=Mand"],
  ["comments", "Communication", "-sent,_id", "_content=epic"],
] as const;
const size = 10;

async function ask(engine: Engine, href: string) {
  const response = await engine.handle(new Request(href), grant);
  assert.equal(response.status, 200);
  const data: any = await response.json();
  const rows: [string, string][] = (data.entry ?? [])
    .filter((e: any) => e.search.mode === "match")
    .map((e: any) => [e.resource.id, e.resource.meta.versionId]);
  return {
    rows,
    next: data.link?.find((l: any) => l.relation === "next")?.url,
    total: data.total,
  };
}

try {
  for (const [label, kind, sort, filter] of cases) {
    const link = base + "/" + kind + "?";
    const params = new URLSearchParams(filter);
    params.set("_summary", "count");
    const count = (await ask(new Engine(db, base), link + params)).total;
    assert(Number.isSafeInteger(count) && count >= 0);
    params.delete("_summary");
    params.set("_sort", sort);
    params.set("_count", String(size));
    params.set("_total", "none");
    params.set("_elements", "id");
    const bounded = new URLSearchParams(params);
    bounded.set("_maxresults", String(size));
    const modes = [
      { name: "snapshot", query: params, times: [] as number[] },
      { name: "window", query: bounded, times: [] as number[] },
    ];
    for (let round = 0; round < 6; round++) {
      const outputs: string[] = [];
      for (const mode of round % 2 ? [...modes].reverse() : modes) {
        const engine = new Engine(db, base);
        const href = link + mode.query;
        const start = performance.now();
        const page = await ask(engine, href);
        mode.times.push(Math.round((performance.now() - start) * 10) / 10);
        assert.equal(page.rows.length, Math.min(size, count));
        assert.equal(!!page.next, mode.query === params && count > size);
        if (page.total !== undefined) assert.equal(page.total, count);
        const other =
          count > size
            ? (await ask(engine, page.next ?? href + "&_offset=" + size)).rows
            : [];
        const rows = [...page.rows, ...other];
        assert.equal(
          new Set(rows.map((r) => r[0])).size,
          Math.min(size * 2, count),
        );
        outputs.push(JSON.stringify(rows));
      }
      assert(outputs[0] === outputs[1], label + " first two pages disagree");
    }
    await scopedRead(db, grant, async (tx, g, stamp, auth, indexes) => {
      for (const { name, query, times } of modes) {
        const p = plan(kind, query, undefined, g.only === undefined, {
          ...indexes,
          base,
        });
        // p.sql is the packed fallback. The ID reader seeks directly by
        // key and never executes that statement.
        if (p.idOrder && name === "snapshot") {
          console.log(
            JSON.stringify({
              label,
              count,
              name: "keyset",
              firstPageMs: times,
            }),
          );
          continue;
        }
        const probes = [];
        for (const [stage, stmt] of [
          ["leading", p.leading],
          ["main", p.sql],
        ] as const) {
          if (!stmt) continue;
          const result = await tx.unsafe(
            "explain(analyze,buffers,format json) " + stmt,
            p.values,
          );
          const explain = result[0]["QUERY PLAN"][0],
            root = explain.Plan;
          probes.push({
            stage,
            node: root["Node Type"],
            rows: root["Actual Rows"],
            hits: root["Shared Hit Blocks"],
            reads: root["Shared Read Blocks"],
            tempWrites: root["Temp Written Blocks"],
            executionMs: explain["Execution Time"],
          });
          if (stage === "leading" && root["Actual Rows"] === size) break;
        }
        console.log(
          JSON.stringify({ label, count, name, firstPageMs: times, probes }),
        );
      }
    });
  }
} finally {
  await db.close();
}
