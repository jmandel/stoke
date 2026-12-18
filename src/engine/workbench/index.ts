import { taskTerms } from "../search/task-terms";
import type { TransactionSQL } from "bun";
import { MAX_BRANCHES } from "../../query";
import { sortPlan } from "../../orSearch";
import { plan, SearchError, type SearchIndexes } from "../query";
import { containedEnabled, parametersFor } from "../metadata";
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

// Reconstruct only the scalar sort inputs installed in this build's Task registry.
// The first projected coding/identifier wins in source order, as in orSearch.
const installedTaskCodes = new Set(parametersFor("Task").map((p) => p.code));
const sortKeys = new Map<string, string>(
  ([
    ["_lastUpdated", "_lastUpdated", ["_lastUpdated"]],
    ["modified", "modified", ["modified"]],
    ["authored-on", "authored-on", ["authored-on"]],
    ["priority-order", "priority", ["priority-order", "priority"]],
    ["status-order", "status", ["status-order", "status"]],
    ["identifier", "identifier", ["identifier"]],
    ["summary", "summary", ["summary"]],
    ["code", "code", ["code"]],
    ["due", "due", ["due"]],
  ] as const)
    .filter(([, , required]) => required.every((code) => installedTaskCodes.has(code)))
    .map(([key, termCode]) => [key, termCode] as const)
);

export function workbenchPlan(params: URLSearchParams, union: boolean, scopeCounts = false, indexes?: SearchIndexes) {
  const args = new URLSearchParams(params);
  if (containedEnabled) {
    const contained = args.get("_contained");
    if (contained && contained !== "false")
      throw new SearchError(union ? "_contained is not supported in Task/$or" : "_facet is not supported with _contained");
    if (args.has("_containedType"))
      throw new SearchError("_containedType requires _contained=true or _contained=both");
  }
  const fields = [
    ...new Set(args.getAll("_facet").flatMap((s) => s.split(","))),
  ];
  if (fields.some((code) => !dimensions.has(code)))
    throw new SearchError("Unsupported Task facet");
  args.delete("_facet");
  const compile = (branches?: URLSearchParams[], sort?: string) => {
    const query = plan("Task", args, branches, scopeCounts, indexes);
    if (!fields.length) return { query, fields, sort };
    // Validate the original controls first. The companion count uses the
    // same filters and grant, with no sort joins or page-specific bindings.
    const params = new URLSearchParams(args);
    params.delete("_maxresults");
    params.delete("_stoke-excerpt");
    params.set("_count", "0");
    const all = query.countKeys ? query : plan("Task", params, branches, scopeCounts, indexes);
    const facetSource = { keys: all.countKeys!, values: all.values, listing: all.listingSource, counts: all.counts };
    return { query, fields, sort, facetSource };
  };
  if (!union) return compile();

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
    return compile(branches);
  const parts = sort.split(",");
  if (parts.at(-1) === "_id") parts.pop();
  if (
    parts.length > 12 ||
    parts.some((s) => !sortKeys.has(s.replace(/^-/, "")))
  )
    throw new SearchError("Unsupported workbench sort");
  args.delete("_sort");
  return compile(branches, parts.join(","));
}

export async function orderUnion(
  tx: TransactionSQL,
  hits: Hit[],
  sort: string
) {
  if (hits.length < 2) return;
  const { cmp } = sortPlan(sort);
  const codes = sort.split(",").map((s) => sortKeys.get(s.replace(/^-/, ""))!);
  const termCodes = codes.filter((c) => c !== "_lastUpdated");
  const values = new Map<string, Map<string, string>>();
  if (termCodes.length) {
    const terms = await tx`select distinct on (key,code) key,code,value from term
      where key in (select jsonb_array_elements_text(${JSON.stringify(
        hits.map((h) => h.key)
      )}::text::jsonb))
        and code in (select jsonb_array_elements_text(${JSON.stringify(
          termCodes
        )}::text::jsonb))
      order by key,code,ordinal`;
    for (const t of terms) {
      let row = values.get(t.key);
      if (!row) values.set(t.key, (row = new Map()));
      row.set(t.code, t.value);
    }
  }
  if (codes.includes("_lastUpdated")) {
    const updated = await tx`select v.key, v.body::jsonb->'meta'->>'lastUpdated' as val
      from jsonb_to_recordset(${JSON.stringify(hits)}::text::jsonb) as h(key text, version integer)
      join revision v on v.key = (h.key collate "C") and v.version = h.version`;
    for (const u of updated as Array<{ key: string; val: string | null }>) {
      if (u.val === null) continue;
      let row = values.get(u.key);
      if (!row) values.set(u.key, (row = new Map()));
      row.set("_lastUpdated", u.val);
    }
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

// Aggregate the entire visible set inside the same transaction as the page.
export async function facets(
  tx: TransactionSQL,
  source: { keys: string; values: string[]; listing?: string; counts?: string },
  fields: string[],
  basePrefix = ""
): Promise<{ total: number; extensions: Facet[] }> {
  const { keys, values, listing } = source;
  // Listing columns preserve distinct status codings, including an empty
  // array for a missing status. Use them even in a multi-field request.
  const compact = fields.filter(code => listing && (code === "business-status" || code === "status"));
  const general = fields.filter(code => !compact.includes(code));
  const column = (code: string) => code === "status" ? "statuses" : "business_status";
  const grouped = compact.length > 0 && general.length === 0;
  const counts = grouped && source.counts;
  const hits = counts ? `select r.weight as n, ${compact.map(column).join(",")} ${counts}` : compact.length
    ? `select ${grouped ? "count(*) as n" : "r.key"},${compact.map(code => "r." + column(code)).join(",")}
        ${listing} ${grouped ? "group by " + compact.map(code => "r." + column(code)).join(",") : ""}`
    : keys;
  const parts = [
    `hits as materialized (${hits})`,
    `totals as (select ${grouped ? "coalesce(sum(n),0)" : "count(*)"} as n from hits)`,
  ];
  const results = ["select null::text as code,null::text as system,null::text as value,n::text as size from totals"];
  const extraParams: string[] = [];
  for (const code of compact) {
    const status = code === "status";
    const source = grouped ? "hits" :
      `(select ${column(code)},count(*) as n from hits group by 1) h`;
    const lateral = status
      ? `unnest(${column(code)}) as coding(value)`
      : `(select system,value from unnest(${column(code)}) where value is not null) as coding`;
    results.push(`select '${status ? "status" : "business-status"}',${status ? "null::text" : "coding.system"},
        coding.value,sum(n)::text
      from ${source} left join lateral ${lateral} on true
      group by 2,3`);
  }
  if (general.length) {
    const params = general.map((code) => "$" + (values.length + extraParams.push(code)) + "::text");
    const hasRef = general.some((code) => dimensions.get(code) === "reference");
    const baseSlot = hasRef && basePrefix ? "$" + (values.length + extraParams.push(basePrefix)) + "::text" : undefined;
    const baseLen = basePrefix.length + 1;
    // Strip exact local server base URL and versioned /_history/<v> suffix on reference
    // values so relative, absolute local, and pinned references resolve to their logical
    // target key and match reference search & _include semantics.
    const refLocal = baseSlot
      ? `case when starts_with(value,${baseSlot}) then substring(value from ${baseLen}) else value end`
      : "value";
    const refLogical = `split_part(${refLocal},'/_history/',1) collate "C"`;
    parts.push(`fields(code,ref) as (values ${params.map((param,i) =>
      `(${param},${dimensions.get(general[i]) === "reference"})`).join(",")})`);
    // Expose code and Task key bounds to the planner. Joining hits inside
    // each arm permits point probes for a narrow filter or one index scan
    // per field for broad counts. Both arms read the same RLS-filtered view.
    parts.push(`selected as materialized (${taskTerms(params, true)})`);
    parts.push(`normalized as (
      select key,code,system,ref,
        case when ref then ${refLogical} else value end as value
      from selected join fields using(code)
    )`);
    // Check each distinct target once under the same grant. A hidden or
    // deleted target contributes only to the missing bucket.
    parts.push(`targets as materialized (
      select value from (select distinct value from normalized where ref) refs
      where exists(select from resource target where target.key=refs.value and not target.deleted)
    )`, `matched as (
      select key,code,system,value from normalized
      where not ref or value in (select value from targets)
    )`);
    // One grouping yields both per-value and per-field distinct counts.
    // Start missing counts from fields so an entirely absent field survives.
    parts.push(`counts as (
      select code,system,value,grouping(value) as subtotal,count(distinct key) as n
        from matched group by grouping sets ((code,system,value),(code))
    )`);
    results.push(`select code,system,value,n::text from counts where subtotal=0`,
      `select code,null,null,(totals.n-coalesce(c.n,0))::text
        from fields cross join totals left join (select code,n from counts where subtotal=1) c using(code)
        where totals.n>coalesce(c.n,0)`);
  }
  const sql = `with ${parts.join(",\n")} ${results.join("\nunion all\n")}
    order by code nulls first,system,value limit 10002`;
  const [summary, ...rows] = await tx.unsafe<
    Array<Omit<Bucket, "n"> & { size: string }>
  >(sql, [...values, ...extraParams]);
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
