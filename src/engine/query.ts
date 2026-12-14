import { parametersFor } from "./metadata";
export class SearchError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}
export function plan(kind: string, params: URLSearchParams) {
  const values: string[] = [];
  const bind = (v: string) => "$" + values.push(v);
  const clauses = [`r.kind=${bind(kind)}`, "not r.deleted"];
  const parameters = parametersFor(kind);
  if (!parameters.length) throw new SearchError("Unsupported resource type");
  const includes: string[] = [];
  let sortJoin = "",
    order = "r.key",
    count = 50;
  for (const [code, value] of params) {
    if (!value) throw new SearchError("Empty search parameter");
    if (
      ["_total", "_sort", "_count"].includes(code) &&
      params.getAll(code).length !== 1
    )
      throw new SearchError("Duplicate search control");
    if (code === "_count") {
      if (!/^\d+$/.test(value) || Number(value) > 500)
        throw new SearchError("Use _count between 0 and 500");
      count = Number(value);
      continue;
    }
    if (code === "_total" && value === "accurate") continue;
    if (code === "_sort") {
      const field = value.replace(/^-/, "");
      if (!parameters.some((p) => p.code === field && p.type === "date"))
        throw new SearchError("Expected date sort");
      const desc = value.startsWith("-");
      // Aggregate once across visible terms. A correlated aggregate can re-run
      // the term visibility policy for every candidate.
      sortJoin = `left join (select key,${
        desc ? "max" : "min"
      }(value::timestamptz) as stamp from term where code=${bind(
        field
      )} group by key) sorted on sorted.key=r.key`;
      order = `sorted.stamp ${desc ? "desc" : "asc"} nulls last,r.key`;
      continue;
    }
    if (code === "_include") {
      const [base, name, ...tail] = value.split(":");
      if (
        base !== kind ||
        tail.length ||
        !parameters.some((p) => p.code === name && p.type === "reference")
      )
        throw new SearchError("Expected a reference include");
      includes.push(name);
      continue;
    }
    const chain = /^([\w-]+):([A-Z]\w*)\.family$/.exec(code);
    const param = parameters.find((p) => p.code === (chain?.[1] ?? code));
    if (!param) throw new SearchError("Unsupported search parameter " + code);
    const field = bind(param.code);
    if (chain) {
      if (
        chain[2] !== "Practitioner" ||
        param.type !== "reference" ||
        !param.target?.includes("Practitioner")
      )
        throw new SearchError("Unsupported chain");
      clauses.push(`exists(select from term ref join term target on target.key=ref.value
      where ref.key=r.key and ref.code=${field} and target.key like 'Practitioner/%'
      and target.code='family' and starts_with(lower(target.value),lower(${bind(
        value
      )})))`);
    } else {
      if (!["reference", "token"].includes(param.type) || /[\\,]/.test(value))
        throw new SearchError("Unsupported filter");
      const parts = value.split("|");
      if (
        parts.length > 2 ||
        !parts.at(-1) ||
        (param.type === "reference" && parts.length > 1)
      )
        throw new SearchError("Expected a single value");
      const v = bind(parts.at(-1)!);
      clauses.push(`exists(select from term t where t.key=r.key and t.code=${field}
       and md5(t.value)=md5(${v}) and t.value=${v}${
        parts.length === 2 ? " and coalesce(t.system,'')=" + bind(parts[0]) : ""
      })`);
    }
  }
  return {
    sql: `select r.key,r.current_version as version from resource r ${sortJoin} where ${clauses.join(
      " and "
    )} order by ${order} limit 100001`,
    values,
    count,
    includes,
  };
}
