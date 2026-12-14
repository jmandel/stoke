import type { Parameter } from "./metadata";
import { parametersFor } from "./metadata";
import { compareDate, start } from "./search/date";
import r4 from "./wire/r4.json";

export class SearchError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}
const kinds = new Set<string>(r4.resources);
type Bind = (v: string) => string;

// Split alternatives and token components before unescaping FHIR delimiters.
function alternatives(value: string) {
  const rows = [[""]];
  for (let i = 0; i < value.length; i++) {
    const row = rows.at(-1)!;
    if (value[i] === ",") rows.push([""]);
    else if (value[i] === "|") row.push("");
    else {
      if (value[i] === "\\" && !["\\", ",", "|", "$"].includes(value[++i]))
        throw new SearchError("Invalid search escape");
      row[row.length - 1] += value[i];
    }
  }
  if (
    rows.length > 1000 ||
    rows.some((row) => row.length > 2 || !row.some(Boolean))
  )
    throw new SearchError("Invalid alternatives");
  return rows;
}

function predicate(
  p: Parameter,
  mod: string,
  parts: string[],
  field: string,
  bind: Bind
) {
  const exact = (v: string) => {
    const key = bind(v);
    return `md5(t.value)=md5(${key}) and t.value=${key}`;
  };
  const [v, code] = parts;
  if (p.type === "token") {
    if (
      p.code === "_id" &&
      (parts.length > 1 || !/^[A-Za-z0-9.-]{1,64}$/.test(v))
    )
      throw new SearchError("Invalid logical ID");
    if (code === undefined) return exact(v);
    const system = `coalesce(t.system,'')=${bind(v)}`;
    return code ? `${system} and ${exact(code)}` : system;
  }
  const canonical = p.code === "questionnaire" || p.code === "_profile";
  if (canonical) {
    if (!v || code === "") throw new SearchError("Invalid canonical");
    if (code) return exact(v + "|" + code);
    return `split_part(t.value,'|',1)=${bind(v)}`;
  }
  if (parts.length !== 1) throw new SearchError("Unexpected token system");
  switch (p.type) {
    case "string":
      if (mod === "exact") return exact(v);
      if (mod === "contains")
        return `strpos(lower(t.value),lower(${bind(v)}))>0`;
      return `starts_with(lower(t.value),lower(${bind(v)}))`;
    case "reference": {
      if (/^[a-z][a-z0-9+.-]*:\S+$/i.test(v)) return exact(v);
      const ref =
        /^(?:([A-Z][A-Za-z]+)\/)?([A-Za-z0-9.-]{1,64})(?:\/_history\/([A-Za-z0-9.-]{1,64}))?$/.exec(
          v
        );
      if (
        !ref ||
        (ref[1] &&
          (!kinds.has(ref[1]) || (p.target && !p.target.includes(ref[1]))))
      )
        throw new SearchError("Invalid reference target");
      if (ref[3]) {
        if (!ref[1]) throw new SearchError("Expected typed reference");
        return exact(v);
      }
      if (!ref[1]) return `split_part(t.value,'/',2)=${bind(v)}`;
      return `(${exact(v)} or starts_with(t.value,${bind(v + "/_history/")}))`;
    }
    case "uri":
      return mod === "below" ? `starts_with(t.value,${bind(v)})` : exact(v);
    case "date": {
      const sql = compareDate(v, field, bind);
      if (!sql) throw new SearchError("Invalid date comparison");
      return sql;
    }
    default:
      throw new SearchError("Unsupported search type");
  }
}

function filter(
  kind: string,
  code: string,
  value: string,
  bind: Bind,
  alias = "r"
): string {
  const chain = /^([\w-]+):([A-Z]\w*)\.(.+)$/.exec(code);
  const [name, mod, ...tail] = (chain?.[1] ?? code).split(":");
  const p = parametersFor(kind).find((x) => x.code === name);
  if (!p || tail.length || mod === "")
    throw new SearchError("Unsupported search parameter " + code);
  const field = bind(name);
  if (chain) {
    const [, , target, child] = chain;
    if (
      p.type !== "reference" ||
      !p.target?.includes(target) ||
      child.includes(".")
    )
      throw new SearchError("Unsupported chain");
    return `exists(select from term ref join resource child on child.key=ref.value
      where ref.key=r.key and ref.code=${field} and child.kind=${bind(target)}
      and not child.deleted and ${filter(
        target,
        child,
        value,
        bind,
        "child"
      )})`;
  }
  const exists = `exists(select from term t where t.key=${alias}.key and t.code=${field}`;
  if (mod === "missing") {
    if (value !== "true" && value !== "false")
      throw new SearchError("Expected boolean");
    return (value === "true" ? "not " : "") + exists + ")";
  }
  if (
    mod &&
    !(
      (mod === "not" && ["reference", "token"].includes(p.type)) ||
      (["exact", "contains"].includes(mod) && p.type === "string") ||
      (mod === "below" && p.type === "uri" && name === "from-template")
    )
  )
    throw new SearchError("Unsupported modifier");
  const terms = alternatives(value).map((parts) =>
    predicate(p, mod, parts, field, bind)
  );
  return `${mod === "not" ? "not " : ""}${exists} and (${terms.join(" or ")}))`;
}

const controls = new Set([
  "_total",
  "_sort",
  "_count",
  "_offset",
  "_elements",
  "_summary",
]);

export function plan(kind: string, params: URLSearchParams) {
  if (!kinds.has(kind)) throw new SearchError("Unsupported resource type");
  const parameters = parametersFor(kind);
  const values: string[] = [];
  const bind = (v: string) => "$" + values.push(v);
  const clauses = [`r.kind=${bind(kind)}`, "not r.deleted"];
  const includes: string[] = [],
    joins: string[] = [],
    order: string[] = [];
  let count = 50,
    offset = 0,
    elements: string[] | undefined;
  for (const [code, value] of params) {
    if (!value || value.includes("\0"))
      throw new SearchError("Empty or invalid search parameter");
    if (controls.has(code) && params.getAll(code).length !== 1)
      throw new SearchError("Duplicate search control");
    switch (code) {
      case "_content":
      case "_text": {
        if (code === "_content" && kind !== "Communication")
          throw new SearchError(
            "Content search supports Communication payloads only"
          );
        const predicate =
          value.startsWith('"') && value.endsWith('"')
            ? "phraseto_tsquery"
            : "plainto_tsquery";
        clauses.push(`exists(select from term t where t.key=r.key and t.code in ('_text','_content') and t.code=${bind(
          code
        )}
        and to_tsvector('simple',t.value) @@ ${predicate}('simple',${bind(
          value
        )}))`);
        break;
      }
      case "_count":
      case "_offset":
        if (
          !/^\d+$/.test(value) ||
          Number(value) > (code === "_count" ? 1000 : 2147483647)
        )
          throw new SearchError("Invalid " + code);
        if (code === "_count") count = Number(value);
        else offset = Number(value);
        break;
      case "_elements":
        elements = [...new Set(value.split(","))];
        if (elements.some((x) => !/^[a-z][A-Za-z0-9]*$/.test(x)))
          throw new SearchError("Expected top-level element names");
        break;
      case "_total":
        if (!["accurate", "none", "estimate"].includes(value))
          throw new SearchError("Unsupported total");
        break;
      case "_summary":
        if (value !== "count" && value !== "false")
          throw new SearchError("Unsupported summary");
        break;
      case "_sort":
        for (const item of value.split(",")) {
          const field = item.replace(/^-/, "");
          const p = parameters.find((x) => x.code === field);
          if (!p || order.length >= 12) throw new SearchError("Invalid sort");
          const desc = item.startsWith("-");
          let key = "r.key";
          if (field !== "_id") {
            // Reduce visible repeating terms before joining, keeping one result per ID.
            const alias = "s" + joins.length;
            const expression =
              p.type === "date"
                ? start("value")
                : p.type === "number"
                ? "value::numeric"
                : p.type === "string"
                ? "lower(value)"
                : "value";
            joins.push(`left join (select key,${
              desc ? "max" : "min"
            }(${expression}) as val
              from term where code=${bind(
                field
              )} group by key) ${alias} on ${alias}.key=r.key`);
            key = alias + ".val";
          }
          order.push(`${key} ${desc ? "desc" : "asc"} nulls last`);
        }
        break;
      case "_include": {
        const [base, name, ...tail] = value.split(":");
        if (
          base !== kind ||
          tail.length ||
          !parameters.some((p) => p.code === name && p.type === "reference")
        )
          throw new SearchError("Expected a reference include");
        includes.push(name);
        break;
      }
      default:
        clauses.push(filter(kind, code, value, bind));
    }
  }
  order.push("r.key");
  return {
    sql: `select r.key,r.current_version as version from resource r ${joins.join(
      " "
    )} where ${clauses.join(" and ")} order by ${order.join(",")} limit 100001`,
    values,
    count: params.get("_summary") === "count" ? 0 : count,
    offset,
    elements,
    includes,
  };
}
