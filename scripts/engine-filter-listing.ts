// Compare two compatible planners on one immutable snapshot per pair. Read
// only keys, versions and totals. Never print the actual keys or resources.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { SQL } from "bun";
import { scopedRead } from "../src/engine/store";
import { plan } from "../src/engine/query";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const baseline = process.argv[2];
assert(baseline, "Pass the path to the baseline checkout");
const previous: typeof plan = (await import(resolve(baseline, "src/engine/query.ts"))).plan;
const db = new SQL(url.href, { max: 1 });
const access = { actor: "reader", epoch: "1", scopes: ["public", "load-1", "load-40"] };
const cases = [
  ["status", "status eq REQUESTED"],
  ["tracker", "tracker re Basic/tracker-fhir"],
  ["open", "tracker re Basic/tracker-fhir and not (status eq completed or status eq cancelled)"],
  [
    "mixed",
    "(tracker re Basic/tracker-hta or tracker re Basic/tracker-cda) and (status ne completed and status ne cancelled)",
  ],
  ["workflow", "business-status eq closed or business-status eq published"],
  ["absent", "not (tracker pr true) or business-status pr false"],
  ["combo", "tracker re Basic/tracker-fhir and status ne completed and summary co subscription"],
  [
    "state",
    "business-status eq https://stoke.exe.xyz/fhir/CodeSystem/workflow-state|balloted and tracker re Basic/tracker-baldef",
  ],
  ["rare", "tracker re Basic/tracker-hta and summary sw request"],
  ["child", "tracker re Basic/tracker-fhir and _has:Communication:part-of[_content match quorum]"],
];
try {
  for (const mode of ["count", "page"])
    for (const [name, _filter] of cases) {
      const params = new URLSearchParams({
        _filter,
        ...(mode === "count"
          ? { _summary: "count" }
          : { _sort: "-modified,_id", _count: "50", _maxresults: "50", _total: "accurate" }),
      });
      await scopedRead(db, access, async (tx, _, stamp, visibility, indexes) => {
        await tx`set local statement_timeout='15s'`;
        const queries = [previous, plan].map((f) => f("Task", params, undefined, true, indexes));
        const times: number[][] = [[], []];
        let reference: string | undefined;
        let total = 0;
        for (const k of [0, 1, 1, 0]) {
          const q = queries[k];
          const sql = q.countKeys
            ? q.groupedTotal ?? `select count(*)::text as total from (${q.countKeys}) matches`
            : q.sql;
          const start = performance.now();
          const first = q.leading ? await tx.unsafe(q.leading, q.values) : [];
          const rows = first.length && first.length === q.count ? first : await tx.unsafe(sql, q.values);
          times[k].push(+(performance.now() - start).toFixed(2));
          total = Number(rows[0]?.total ?? 0);
          const signature = JSON.stringify([total, rows.map((r: any) => [r.key, r.version])]);
          reference ??= signature;
          assert(signature === reference, "Mismatched results in " + mode + " " + name);
        }
        console.log(JSON.stringify({ mode, name, total, beforeMs: times[0], afterMs: times[1] }));
      });
    }
} finally {
  await db.close();
}
