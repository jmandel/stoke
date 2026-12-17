// Count-only and paged Task search on a disposable imported clone. Emit only
// sizes, timings and an ordered digest so results can be compared privately.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { Engine, scopedRead } from "../src/engine/store";
import { workbenchPlan, facets } from "../src/engine/workbench";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
const compare = process.argv.includes("--compare-counts");
const selected = process.argv.slice(2).find(arg => !arg.startsWith("--"));
const grant = { actor: "anonymous", scopes: ["public"], epoch: "bench" };
const cases = [
  "business-status",
  "status,business-status",
  "status,owner",
  "owner",
  "priority",
  "tracker",
  "status,owner,business-status,tracker",
];
// Exercise the HTTP reader on an idle clone. Both snapshot continuations
// and fresh windows must carry the full authorized breakdown.
async function pages() {
  const base = "http://localhost/fhir";
  const engine = new Engine(db, base);
  async function read(href: string, status = 200) {
    const response = await engine.handle(new Request(href), grant);
    const data: any = await response.json();
    assert.equal(response.status, status, data.issue?.[0]?.diagnostics);
    assert.equal(data.resourceType, status === 200 ? "Bundle" : "OperationOutcome");
    return data;
  }
  for (const predicate of ["", "status=completed&", "_text=ballot&"]) {
    const path = base + "/Task?" + predicate + "_facet=status";
    const all = await read(path + "&_summary=count");
    assert(all.total > (predicate ? 20 : 100000));
    assert(all.meta?.extension?.length);
    const results = new Map<string, string[]>();
    for (const sort of ["_id", "-modified,_id"]) {
      for (const bounded of [false, true]) {
        const href = path + "&_elements=id&_count=10&_sort=" + sort +
          (bounded ? "&_total=none&_maxresults=10" : "");
        const start = performance.now();
        const first = await read(href);
        const firstMs = performance.now() - start;
        const next = first.link.find((l: any) => l.relation === "next");
        assert.equal(!!next, !bounded);
        const second = await read(next?.url ?? href + "&_offset=10");
        const nextMs = performance.now() - start - firstMs;
        const ids = [first, second].flatMap(page => {
          assert.deepEqual(page.meta, all.meta);
          assert.equal(page.total, bounded ? undefined : all.total);
          return page.entry.map((e: any) => e.resource.id + "/" + e.resource.meta.versionId);
        });
        assert.equal(ids.length, 20);
        assert.equal(new Set(ids).size, 20);
        if (bounded) assert.deepEqual(ids, results.get(sort));
        else results.set(sort, ids);
        console.log(JSON.stringify({ predicate, sort, bounded, total: all.total,
          buckets: all.meta.extension.length, firstMs, nextMs }));
      }
    }
  }
  for (const path of [
    "Task?_revinclude=Communication:part-of",
    "Task?_include:iterate=Task:part-of",
    "Task/$or?branch=Task?status:missing=false&_sort=-modified",
  ]) {
    const outcome = await read(base + "/" + path + "&_count=10", 422);
    assert.match(outcome.issue[0].diagnostics, /snapshot budget/);
    assert.equal(outcome.entry, undefined);
    console.log(JSON.stringify({ path, error: outcome.issue[0].diagnostics }));
  }
}

async function counts() {
  for (const tracker of ["hta", "fhir", ...(compare ? ["ballot"] : []), "all"]) {
    for (const field of compare ? ["status", ...cases.slice(0, 2)] : cases) {
      if (selected && selected !== tracker + "-" + field) continue;
      const params = new URLSearchParams({ _summary: "count", _facet: field });
      if (tracker !== "all") params.set("tracker", "Basic/tracker-" + tracker);
      const { facetSource: source, fields } = workbenchPlan(params, false, true);
      assert(source);
      const sample = await scopedRead(db, grant, async (tx) => {
        await tx`set local statement_timeout='75s'`;
        const start = performance.now();
        const result = await facets(tx, source, fields);
        const end = performance.now();
        const repeat = await facets(tx, source, fields);
        const elapsed = performance.now() - end;
        assert.deepEqual(repeat, result);
        let listingMs: number | undefined;
        if (compare) {
          assert(source.counts);
          const before = performance.now();
          const direct = await facets(tx, { ...source, counts: undefined }, fields);
          listingMs = Math.round(performance.now() - before);
          assert.deepEqual(result, direct);
        }
        return {
          listingMs,
          first: Math.round(end - start),
          repeat: Math.round(elapsed),
          total: result.total,
          buckets: result.extensions.length,
          digest: new Bun.CryptoHasher("sha256").update(JSON.stringify(result)).digest("hex"),
        };
      });
      console.log(JSON.stringify({ tracker, field, ...sample }));
    }
  }
}
try {
  if (process.argv.includes("--pages")) await pages();
  else await counts();
} finally {
  await db.close();
}
