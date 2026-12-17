// Compare the native listing plan to a full check of each visible Task's
// repeated values. Use a disposable local import and one repeatable snapshot.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { scopedRead } from "../src/engine/store";
import { plan } from "../src/engine/query";
import { listingSort } from "../src/engine/search/task-list";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
const grant = { actor: "bench", scopes: ["public"], epoch: "bench" };
const columns = ["trackers", "workgroups", "specifications"] as const;
const orders = ["-modified", "priority-order", "status-order", "summary", "-authored-on", "due", "identifier"];
const digest = (data: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(data)).digest("hex");

try {
  await scopedRead(db, grant, async (tx, _grant, _stamp, _visibility, indexes) => {
    for (const column of columns) {
      // Sample both ends and the middle of the frequency distribution.
      const tracker = column === "trackers";
      const extra = tracker ? " and not (statuses && array['completed','cancelled']::text[])" : "";
      const distribution = await tx.unsafe<{ value: string }[]>(`
        select value from task_listing r cross join lateral unnest(r.${column}) code(value)
        where value ~ '${tracker ? "^Basic/[a-zA-Z0-9.-]+$" : "^[a-zA-Z0-9.-]+$"}' ${extra}
        group by value order by count(distinct key) desc,value collate "C"`);
      assert(distribution.length >= 3);
      for (const rank of [0, Math.floor(distribution.length / 2), distribution.length - 1]) {
        const { value } = distribution[rank];
        for (const order of orders) {
          const params = new URLSearchParams({
            _sort: order + ",_id", _count: "50", _offset: "0", _total: "accurate", _maxresults: "50",
          });
          if (tracker) {
            params.set("tracker", value);
            params.set("status:not", "completed,cancelled");
          } else {
            params.set("field", "https://stoke.exe.xyz/fhir/field/" + column.slice(0, -1) + "|" + value);
          }
          const q = plan("Task", params, undefined, true, indexes);
          assert(q.bounded && q.pageTotal);
          const sort = listingSort(order.replace(/^-/, ""), order.startsWith("-"));
          assert(sort);
          const expected = await tx.unsafe(`select key,version,count(*) over()::text as total
            from task_listing r where $1=any(r.${column}) ${extra}
            order by ${sort} ${order.startsWith("-") ? "desc" : "asc"} nulls last, key limit 50`, [value]);
          const rows = (items: any[]) => items.map(r => [r.key, r.version, String(r.total)]);
          const reference = digest(rows(expected));
          const ms = [];
          for (let i = 0; i < 3; i++) {
            const start = performance.now();
            const result = await tx.unsafe(q.sql, q.values);
            ms.push(+(performance.now() - start).toFixed(2));
            assert.equal(digest(rows(result)), reference, `${column} rank ${rank} sort ${order}`);
          }
          console.log(JSON.stringify({ column, rank, order, total: Number(expected[0].total), ms, reference }));
        }
      }
    }
  });
} finally {
  await db.close();
}
