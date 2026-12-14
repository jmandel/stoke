import { parseFilter } from "./filter-parser";
import type { Expr } from "./filter-parser";
import { actionState } from "./metadata/composite";
import type { Parameter } from "./metadata";
import { parametersFor } from "./metadata";
import { compareDate, start } from "./search/date";
import { compareNumber } from "./search/number";
import { childParam, childParams } from "../childSearch";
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
    return `t.folded_digest=md5(lower(${key}))::uuid and t.value=${key}`;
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
    case "number": {
      const sql = compareNumber(v, field, bind);
      if (!sql) throw new SearchError("Invalid numeric comparison");
      return sql;
    }
    case "date": {
      const sql = compareDate(v, field, bind);
      if (!sql) throw new SearchError("Invalid date comparison");
      return sql;
    }
    default:
      throw new SearchError("Unsupported search type");
  }
}

// One EXISTS per _has permits independent witnesses. The private Stoke
// parameter binds every inner predicate to one visible child instead.
function reverse(kind: string, code: string, value: string, bind: Bind) {
  const match = /^_has:([A-Z][A-Za-z]+):([\w-]+):([\w-]+(?::[\w-]+)?)$/.exec(
    code
  );
  if (!match) throw new SearchError("Invalid reverse chain");
  const [, source, reference, childCode] = match;
  const edge = parametersFor(source).find((p) => p.code === reference);
  if (
    !kinds.has(source) ||
    edge?.type !== "reference" ||
    (edge.target && !edge.target.includes(kind))
  )
    throw new SearchError("Invalid reverse reference");

  let filters: URLSearchParams;
  if (code === childParam) {
    try {
      filters = childParams(value);
    } catch (error) {
      throw new SearchError((error as Error).message);
    }
  } else {
    filters = new URLSearchParams([[childCode, value]]);
  }
  const terms = Array.from(filters, ([name, raw]) =>
    filter(source, name, raw, bind, "child")
  );
  return `exists(select from term ref join resource child on child.key=ref.key
    where ref.code=${bind(
      reference
    )} and split_part(ref.value,'/_history/',1) collate "C"=r.key
    and child.kind=${bind(source)} and not child.deleted and ${terms.join(
    " and "
  )})`;
}

function filter(
  kind: string,
  code: string,
  value: string,
  bind: Bind,
  alias = "r"
): string {
  if (value.includes("\0")) throw new SearchError("Invalid search value");
  if (code === "_text" || code === "_content") {
    if (code === "_content" && kind !== "Communication")
      throw new SearchError(
        "Content search supports Communication payloads only"
      );
    const predicate =
      value.startsWith('"') && value.endsWith('"')
        ? "phraseto_tsquery"
        : "plainto_tsquery";
    return `exists(select from term t where t.key=${alias}.key and t.code in ('_text','_content') and t.code=${bind(
      code
    )}
        and t.words @@ ${predicate}('simple',${bind(value)}))`;
  }
  if (alias === "r" && code.startsWith("_has:"))
    return reverse(kind, code, value, bind);
  const chain = /^([\w-]+):([A-Z]\w*)\.(.+)$/.exec(code);
  const [name, mod, ...tail] = (chain?.[1] ?? code).split(":");
  const p = parametersFor(kind).find((x) => x.code === name);
  if (!p || tail.length || mod === "")
    throw new SearchError("Unsupported search parameter " + code);
  if (p.type === "composite") {
    if (chain || mod || p.code !== actionState.code)
      throw new SearchError("Unsupported composite");
    const [left, right] = actionState.component!.map(
      (c) => parametersFor(kind).find((p) => p.url === c.definition)!
    );
    const owners = bind(left.code),
      flags = bind(right.code);
    const pairs = value.split(",");
    if (pairs.length > 1000)
      throw new SearchError("Too many action alternatives");
    const conditions = pairs.map((pair) => {
      const [owner, done, ...extra] = pair.split("$");
      if (
        !/^(?:Practitioner\/)?[a-zA-Z0-9.-]{1,64}$/.test(owner) ||
        !["true", "false"].includes(done) ||
        extra.length
      )
        throw new SearchError(
          "Expected Practitioner/id$true or Practitioner/id$false"
        );
      return (
        "(" +
        predicate(left, "", [owner], owners, bind) +
        " and flag.value=" +
        bind(done) +
        ")"
      );
    });
    return `exists(select from term t join term flag on flag.key=t.key and flag.occurrence=t.occurrence
      where t.key=${alias}.key and t.code=${owners} and flag.code=${flags} and (${conditions.join(
      " or "
    )}))`;
  }
  const field = bind(name);
  if (chain) {
    const [, , target, child] = chain;
    if (
      alias !== "r" ||
      p.type !== "reference" ||
      !p.target?.includes(target) ||
      child.includes(".")
    )
      throw new SearchError("Unsupported chain");
    return `exists(select from term ref join resource child on child.key=split_part(ref.value,'/_history/',1) collate "C"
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

// Keep boolean structure intact. Expanding ANDs of ORs into branches
// multiplies work and can make a small user expression enormous.
function booleanFilter(kind: string, input: string, bind: Bind) {
  let tree: Expr;
  try {
    tree = parseFilter(input);
  } catch (e) {
    throw new SearchError(e instanceof Error ? e.message : "Invalid _filter");
  }
  function visit(node: Expr): string {
    if (node.op === "not") return `not (${visit(node.child)})`;
    if (node.op !== "test")
      return `(${visit(node.left)} ${node.op === "and" ? "and" : "or"} ${visit(
        node.right
      )})`;
    const { path, operator: op, value } = node;
    const p = parametersFor(kind).find((x) => x.code === path);
    if (!p || p.type === "composite" || !value || value.includes("\0"))
      throw new SearchError("Unsupported _filter path or value");
    if (op === "pr" && /^(true|false)$/i.test(value))
      return filter(
        kind,
        path + ":missing",
        value.toLowerCase() === "true" ? "false" : "true",
        bind
      );
    const field = bind(path);
    function folded(v: string) {
      const key = bind(v);
      return `t.folded_digest=md5(lower(${key}))::uuid and lower(t.value)=lower(${key})`;
    }
    function match(p: Parameter) {
      if (p.type === "token" && op === "eq") {
        const [first, code, ...rest] = value.split("|");
        if (rest.length || code === "")
          throw new SearchError("Invalid _filter token");
        if (code === undefined) return folded(first);
        return `lower(coalesce(t.system,''))=lower(${bind(first)}) and ${folded(
          code
        )}`;
      }
      if (p.type === "string") {
        if (op === "eq") return folded(value);
        if (op === "ew")
          return `starts_with(reverse(lower(t.value)),reverse(lower(${bind(
            value
          )})))`;
        if (op === "sw" || op === "co")
          return predicate(
            p,
            op === "sw" ? "" : "contains",
            [value],
            field,
            bind
          );
      }
      if (
        p.type === "reference" &&
        op === "re" &&
        path !== "questionnaire" &&
        path !== "_profile"
      )
        return predicate(p, "", [value], field, bind);
      if (
        ["date", "number"].includes(p.type) &&
        ["gt", "ge", "lt", "le", "eq"].includes(op)
      )
        return predicate(p, "", [op + value], field, bind);
      throw new SearchError("Unsupported _filter comparison");
    }
    return `exists(select from term t where t.key=r.key and t.code=${field} and (${match(
      p
    )}))`;
  }
  return visit(tree);
}
const controls = new Set([
  childParam,
  "_total",
  "_sort",
  "_count",
  "_offset",
  "_elements",
  "_summary",
]);

export function plan(
  kind: string,
  params: URLSearchParams,
  branches?: URLSearchParams[]
) {
  if (!kinds.has(kind)) throw new SearchError("Unsupported resource type");
  const parameters = parametersFor(kind);
  // Validate every sort key, but a count needs no sort join or sort-only
  // bindings. A facet request can still use the full unordered match set.
  const countOnly =
    params.get("_summary") === "count" ||
    (params.has("_count") && Number(params.get("_count")) === 0);
  const values: string[] = [];
  const bind = (v: string) => "$" + values.push(v);
  const clauses = [`r.kind=${bind(kind)}`, "not r.deleted"];
  const includes: string[] = [],
    sortCodes: string[] = [],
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
      case "_filter":
        clauses.push(booleanFilter(kind, value, bind));
        break;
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
          if (!p || p.type === "composite" || order.length >= 12)
            throw new SearchError("Invalid sort");
          const desc = item.startsWith("-");
          let key = "r.key";
          if (field !== "_id" && !countOnly) {
            // One join regardless of sort depth. Aggregate after filtering the
            // candidate IDs, using each repeated field's own extremum.
            const code = bind(field);
            sortCodes.push(code);
            const expression =
              p.type === "date"
                ? start("s.value")
                : p.type === "number"
                ? "s.value::numeric"
                : p.type === "string"
                ? "lower(s.value)"
                : "s.value";
            key = `${
              desc ? "max" : "min"
            }(${expression}) filter (where s.code=${code})`;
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
  if (branches) {
    // EXISTS filters select from a unique resource key, so overlapping
    // alternatives contribute once, before the snapshot limit or sorting.
    if (!branches.length) throw new SearchError("Expected a branch");
    const predicates = branches.map((branch) => {
      if (
        !branch.size ||
        branch.getAll(childParam).length > 1 ||
        (branch.has(childParam) && branches.length !== 1)
      )
        throw new SearchError(
          "Expected one nonempty search, or independent branches"
        );
      return Array.from(branch, ([name, v]) => {
        if (!v || (controls.has(name) && name !== childParam))
          throw new SearchError("Branches require nonempty filters only");
        return filter(kind, name, v, bind);
      }).join(" and ");
    });
    clauses.push(`(${predicates.join(" or ")})`);
  }
  order.push("r.key");
  const sorting = sortCodes.length
    ? `left join term s on s.key=r.key and s.code in (${sortCodes.join(",")})`
    : "";
  return {
    countSql: countOnly
      ? `select count(*)::text as total from resource r where ${clauses.join(
          " and "
        )}`
      : undefined,
    sql: `select r.key,r.current_version as version from resource r ${sorting}
      where ${clauses.join(" and ")} ${sorting ? "group by r.key" : ""}
      order by ${order.join(",")}`,
    values,
    count: params.get("_summary") === "count" ? 0 : count,
    offset,
    elements,
    includes,
  };
}
