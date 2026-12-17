import assert from "node:assert/strict";
import { discover } from "../../client/discovery";

// Offline driver against an isolated worker, with no concurrent edits. Exercise
// the same renderer as discovery. Never print a message, author or destination.
export async function commentProjection(origin: string, actor: string) {
  const stats = [false, true].map((typed) => ({
    typed,
    decoded: 0,
    encoded: 0,
    hits: 0,
    parents: 0,
    times: [] as number[],
  }));
  const terms = [
    "FHIR",
    "US Core",
    "epic",
    "resource",
    "async",
    "patient",
    "ballot reconciliation",
    "extension",
    "search",
    "quorum",
    "definition",
    "implementation guide",
    "status",
    "binding",
    "terminology",
    "profile",
  ];
  for (const [i, q] of terms.entries())
    for (const start of [0, 20, 40]) {
      let expected: string | undefined;
      for (const n of [i % 2, 1 - (i % 2)]) {
        const run = stats[n];
        const at = performance.now();
        const result = await discover(
          { mode: "comments", q, start },
          [],
          new Map(),
          async (path) => {
            const r = await fetch(origin + "/fhir/" + path, {
              redirect: "error",
              headers: { "x-stoke-acting-as": actor, "accept-encoding": "gzip" },
              decompress: false,
              signal: AbortSignal.timeout(10000),
            });
            assert.equal(r.status, 200);
            const data = new Uint8Array(await r.arrayBuffer());
            const body = r.headers.get("content-encoding") === "gzip" ? Bun.gunzipSync(data) : data;
            run.encoded += data.length;
            run.decoded += body.length;
            const bundle = JSON.parse(new TextDecoder().decode(body));
            for (const e of bundle.entry ?? []) {
              if (e.search.mode === "include") run.parents++;
              if (n)
                assert(
                  e.resource.meta?.tag?.some((t: any) => t.code === "SUBSETTED"),
                  "Projection missing",
                );
            }
            return bundle;
          },
          { bounded: true, typedElements: run.typed },
        );
        run.times.push(performance.now() - at);
        run.hits += result.hits.length;
        const actual = JSON.stringify(result);
        expected ??= actual;
        assert(actual === expected, "Comment results differ for case " + i + " offset " + start);
      }
    }
  assert(stats[0].parents && stats[0].hits && stats[0].parents === stats[1].parents);
  for (const { times, ...s } of stats) {
    times.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        ...s,
        n: times.length,
        p50: times[Math.floor((times.length - 1) * 0.5)],
        p95: times[Math.floor((times.length - 1) * 0.95)],
      }),
    );
  }
}
