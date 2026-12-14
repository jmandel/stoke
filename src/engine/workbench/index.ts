import type { TransactionSQL } from "bun";
import { MAX_BRANCHES } from "../../query";
import { sortPlan } from "../../orSearch";
import { plan, SearchError } from "../query";
import { parametersFor } from "../metadata";
import { NS } from "../../model";

export const facetUrl = NS + "/StructureDefinition/task-facet";
const dimensions = new Map(
  parametersFor("Task")
    .filter(
      (p) =>
        ["token", "reference", "date"].includes(p.type) &&
        p.code !== "_id" &&
        !p.code.startsWith("_")
    )
    .map((p) => [p.code, p.type])
);
type Hit = { key: string; version: number };

// Reconstruct only the scalar sort inputs used by the Stoke comparator.
// The first projected coding/identifier wins in source order, as in orSearch.
const sortKeys = new Map([
  ["_lastUpdated", "_lastUpdated"],
  ["modified", "modified"],
  ["authored-on", "authored-on"],
  ["priority-order", "priority"],
  ["status-order", "status"],
  ["identifier", "identifier"],
  ["summary", "summary"],
  ["code", "code"],
  ["due", "due"],
]);

export function workbenchPlan(params: URLSearchParams, union: boolean) {
  const args = new URLSearchParams(params);
  const fields = [
    ...new Set(args.getAll("_facet").flatMap((s) => s.split(","))),
  ];
  if (fields.some((code) => !dimensions.has(code)))
    throw new SearchError("Unsupported Task facet");
  args.delete("_facet");
  if (!union) return { query: plan("Task", args), fields };

  const searches = args.getAll("branch");
  if (!searches.length || searches.length > MAX_BRANCHES)
    throw new SearchError("Use 1 to " + MAX_BRANCHES + " Task branches");
  const branches = searches.map((branch) => {
    if (!/^Task\?[^#]+$/.test(branch))
      throw new SearchError("Expected Task? search");
    return new URLSearchParams(branch.slice(5));
  });
  args.delete("branch");
  for (const name of args.keys())
    if (
      ![
        "_sort",
        "_count",
        "_total",
        "_offset",
        "_elements",
        "_summary",
      ].includes(name)
    )
      throw new SearchError("Use Task filters inside branches");
  if (args.getAll("_sort").length > 1) throw new SearchError("Duplicate sort");
  const sort = args.get("_sort") ?? "-_lastUpdated";
  if (sort === "_id" || sort === "-_id")
    return { query: plan("Task", args, branches), fields };
  const parts = sort.split(",");
  if (parts.at(-1) === "_id") parts.pop();
  if (
    parts.length > 12 ||
    parts.some((s) => !sortKeys.has(s.replace(/^-/, "")))
  )
    throw new SearchError("Unsupported workbench sort");
  args.delete("_sort");
  return { query: plan("Task", args, branches), fields, sort: parts.join(",") };
}

export async function orderUnion(
  tx: TransactionSQL,
  hits: Hit[],
  sort: string
) {
  if (hits.length < 2) return;
  const { cmp } = sortPlan(sort);
  const codes = sort.split(",").map((s) => sortKeys.get(s.replace(/^-/, ""))!);
  const terms = await tx`select distinct on (key,code) key,code,value from term
    where key in (select jsonb_array_elements_text(${JSON.stringify(
      hits.map((h) => h.key)
    )}::text::jsonb))
      and code in (select jsonb_array_elements_text(${JSON.stringify(
        codes
      )}::text::jsonb))
    order by key,code,ordinal`;
  const values = new Map<string, Map<string, string>>();
  for (const t of terms) {
    let row = values.get(t.key);
    if (!row) values.set(t.key, (row = new Map()));
    row.set(t.code, t.value);
  }
  const lean = hits.map((hit) => {
    const row = values.get(hit.key);
    return {
      hit,
      id: hit.key.slice(5),
      meta: { lastUpdated: row?.get("_lastUpdated") },
      lastModified: row?.get("modified"),
      authoredOn: row?.get("authored-on"),
      priority: row?.get("priority"),
      status: row?.get("status"),
      identifier: [{ value: row?.get("identifier") }],
      description: row?.get("summary"),
      code: { coding: [{ code: row?.get("code") }] },
      restriction: { period: { end: row?.get("due") } },
    };
  });
  lean.sort(cmp);
  for (const [i, row] of lean.entries()) hits[i] = row.hit;
}

type Bucket = {
  code: string;
  value: string | null;
  system: string | null;
  n: number;
};
function extension({ code, value, system, n }: Bucket) {
  const type = dimensions.get(code);
  const item =
    value === null
      ? { url: "missing", valueBoolean: true }
      : type === "reference"
      ? { url: "value", valueReference: { reference: value } }
      : type === "date"
      ? { url: "value", valueDateTime: value }
      : {
          url: "value",
          valueCoding: { ...(system ? { system } : {}), code: value },
        };
  return {
    url: facetUrl,
    extension: [
      { url: "field", valueCode: code },
      item,
      { url: "count", valueInteger: n },
    ],
  };
}
export type Facet = ReturnType<typeof extension>;

// The keys come from the compiler for count-only requests, or from the
// existing pinned snapshot when the caller also requested a page.
export async function facets(
  tx: TransactionSQL,
  source: Hit[] | { keys: string; values: string[] },
  fields: string[]
): Promise<{ total: number; extensions: Facet[] }> {
  const { keys, values } = Array.isArray(source)
    ? {
        keys: 'select jsonb_array_elements_text($1::text::jsonb) collate "C" as key',
        values: [JSON.stringify(source.map((h) => h.key))],
      }
    : source;
  const defs = fields.map((code) => ({
    code,
    ref: dimensions.get(code) === "reference",
  }));
  // Restrict the field list to metadata in workbenchPlan. Only the compiled
  // SQL fragment and placeholder number enter this statement as syntax.
  const sql = `with hits as materialized (${keys}), fields as (
    select * from jsonb_to_recordset($${
      values.length + 1
    }::text::jsonb) as f(code text,ref boolean)
  ), matched as (
    select t.key,t.code,t.system,t.value from hits join term t using(key) join fields f using(code)
    where not f.ref or exists(select from resource target where target.key=t.value and not target.deleted)
  ), totals as (select count(*) as n from hits), buckets as (
    select code,system,value,count(distinct key) as n from matched group by code,system,value
    union all
    select code,null,null,(select n from totals)-count(distinct key) as n
    from fields left join matched using(code) group by code
  )
  select null as code,null as system,null as value,n::text as size from totals
  union all
  select code,system,value,n::text from buckets where n>0
  order by code nulls first,system,value limit 10002`;
  const [summary, ...rows] = await tx.unsafe<
    Array<Omit<Bucket, "n"> & { size: string }>
  >(sql, [...values, JSON.stringify(defs)]);
  const total = Number(summary.size);
  if (total > 2147483647)
    throw new SearchError("Total exceeds FHIR integer range", 422);
  if (rows.length > 10000) throw new SearchError("Too many facet values", 422);
  return {
    total,
    extensions: rows.map(({ code, system, value, size }) =>
      extension({ code, system, value, n: Number(size) })
    ),
  };
}
