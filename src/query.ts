// Stoke's issue query language, compiled to FHIR Task searches.
//
//   query   := expr [ORDER BY field [ASC|DESC] (, field [ASC|DESC])*]
//   expr    := term (OR term)*
//   term    := factor (AND factor)*
//   factor  := NOT factor | ( expr ) | clause
//   clause  := field op value | field [NOT] IN (v, ...) | field IS [NOT] EMPTY
//   op      := = | != | ~ | >= | <= | > | <
//
// NOT is pushed down onto the clauses (De Morgan), then the query is expanded into an
// OR of AND-only branches. Every AND-only branch is an ordinary search (AND across
// parameters, OR inside a comma list):
//  - one branch: a single search, sorted and paged by the server;
//  - a few branches use the proxy's Task/$or to merge and page the results;
//  - more than MAX_BRANCHES: one FHIR `_filter` expression. A few clause kinds (chained
//    sprint state, `_has` commenter, IS EMPTY, key, updated, resolved, due) have no
//    `_filter` form on HAPI, so there they must sit at the top level, ANDed with the rest.
import { childParam,childParams } from "./childSearch";
import { PRIORITIES, CS_STATE, CS_ISSUE_TYPE, CS_LABEL, CS_RESOLUTION, fieldKey, fieldSystem, fieldToken, type FieldDef, type Tracker } from "./model";

export interface QueryContext {
  me: string; userByName: (s: string) => string | undefined; issueIdByKey: (k: string) => string | undefined;
  /** Every tracker: `tracker = FHIR`, and the names of states, resolutions, types and fields. */
  trackers: Tracker[];
  /** A space key -> its Group id (`space = FHIRI`). */
  spaceIdByKey: (k: string) => string | undefined;
  /** In a page's live list (src/blocks): the page's space key, for `in this space`. */
  thisSpace?: string;
}
/** Every custom field of every tracker, by key (the same key in two trackers is one field in queries). */
export function queryFields(trackers: Tracker[]): Map<string, FieldDef> {
  const out = new Map<string, FieldDef>();
  for (const t of trackers) for (const f of t.fields) if (!out.has(f.key)) out.set(f.key, f);
  return out;
}
/** A custom field named in a query: by key (`workgroup`) or by its name ("Work Group"). */
export function findField(trackers: Tracker[], name: string): FieldDef | undefined {
  const k = fieldKey(name);
  for (const t of trackers) for (const f of t.fields) if (f.key === k || fieldKey(f.name) === k) return f;
}
/** Use issueSearchPath for an executable URL, including branch unions. */
export interface Compiled { query: string; usesFilter: boolean; filter?: string; sort: string; accurate?: boolean; branches?: string[]; fallback?: string }
export const MAX_BRANCHES = 24;

type Tok = { t: "word" | "str" | "op" | "lp" | "rp" | "comma"; v: string };
function lex(s: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1, v = "";
      while (j < s.length && s[j] !== c) { if (s[j] === "\\") j++; v += s[j++]; }
      if (j >= s.length) throw new Error("Unclosed quote");
      out.push({ t: "str", v }); i = j + 1; continue;
    }
    if (c === "(") { out.push({ t: "lp", v: c }); i++; continue; }
    if (c === ")") { out.push({ t: "rp", v: c }); i++; continue; }
    if (c === ",") { out.push({ t: "comma", v: c }); i++; continue; }
    const op = s.slice(i).match(/^(!=|>=|<=|=|~|>|<)/);
    if (op) { out.push({ t: "op", v: op[1] }); i += op[1].length; continue; }
    const fn = s.slice(i).match(/^[A-Za-z]\w*\(\)/);
    if (fn) { out.push({ t: "word", v: fn[0] }); i += fn[0].length; continue; }
    const w = s.slice(i).match(/^[^\s(),=!~<>"']+/);
    if (!w) throw new Error(`Unexpected “${c}”`);
    out.push({ t: "word", v: w[0] }); i += w[0].length;
  }
  return out;
}

export interface Clause { kind: "clause"; field: string; op: string; values: string[] }
export type Node = Clause | { kind: "and" | "or"; items: Node[] } | { kind: "not"; item: Node };

/**
 * Parse a query into its tree and ORDER BY. Besides `field op value`, three page-relative scopes
 * are clauses (used by the live lists on wiki pages, src/blocks):
 *   under this page | under "Title"   -> { field: "under", values: ["this page"] | [Title] }
 *   in this space                     -> { field: "space", values: ["this space"] }
 *   from template "Name"              -> { field: "template", values: [Name] }
 */
export function parseQuery(src: string) { return parse(src); }
function parse(src: string) {
  const toks = lex(src);
  let p = 0;
  const peek = () => toks[p];
  const kw = (k: string) => peek()?.t === "word" && peek().v.toUpperCase() === k;
  const value = () => {
    const t = toks[p++];
    if (!t || (t.t !== "word" && t.t !== "str")) throw new Error("Expected a value");
    // `space = this space`, `under = this page`: the page-relative values are two words.
    if (t.t === "word" && t.v.toLowerCase() === "this" && toks[p]?.t === "word" && /^(space|page)$/i.test(toks[p].v)) return `this ${toks[p++].v.toLowerCase()}`;
    return t.v;
  };
  const list = () => {
    if (peek()?.t === "word" && peek().v.endsWith("()")) return [toks[p++].v]; // e.g. sprint in openSprints()
    if (toks[p++]?.t !== "lp") throw new Error("Expected ( after IN");
    const vs: string[] = [];
    while (peek() && peek().t !== "rp") { vs.push(value()); if (peek()?.t === "comma") p++; }
    if (toks[p++]?.t !== "rp") throw new Error("Expected ) to close the IN list");
    if (!vs.length) throw new Error("IN list is empty");
    return vs;
  };
  const clause = (): Clause => {
    // Page-relative scopes.
    const w = (k: number) => toks[p + k]?.t === "word" ? toks[p + k].v.toLowerCase() : undefined;
    if (w(0) === "under" && toks[p + 1] && toks[p + 1].t !== "op" && !["in", "not", "is"].includes(w(1) ?? "")) {
      p++;
      if (w(0) === "this" && w(1) === "page") { p += 2; return { kind: "clause", field: "under", op: "=", values: ["this page"] }; }
      return { kind: "clause", field: "under", op: "=", values: [value()] };
    }
    if (w(0) === "in" && w(1) === "this" && w(2) === "space") { p += 3; return { kind: "clause", field: "space", op: "=", values: ["this space"] }; }
    if (w(0) === "from" && w(1) === "template" && toks[p + 2] && toks[p + 2].t !== "op") { p += 2; return { kind: "clause", field: "template", op: "=", values: [value()] }; }
    const field = value().toLowerCase();
    if (kw("IN")) { p++; return { kind: "clause", field, op: "in", values: list() }; }
    if (kw("NOT")) { p++; if (!kw("IN")) throw new Error("Expected IN after NOT"); p++; return { kind: "clause", field, op: "not in", values: list() }; }
    if (kw("IS")) {
      p++;
      const not = kw("NOT") ? (p++, true) : false;
      if (!kw("EMPTY") && !kw("NULL")) throw new Error("Expected EMPTY after IS");
      p++;
      return { kind: "clause", field, op: not ? "is not empty" : "is empty", values: [] };
    }
    const t = toks[p++];
    if (!t || t.t !== "op") throw new Error(`Expected an operator after “${field}”`);
    return { kind: "clause", field, op: t.v, values: [value()] };
  };
  const factor = (): Node => {
    if (kw("NOT")) { p++; return { kind: "not", item: factor() }; }
    if (peek()?.t === "lp") {
      p++;
      const e = expr();
      if (toks[p++]?.t !== "rp") throw new Error("Missing )");
      return e;
    }
    if (!peek()) throw new Error("Query ends too early");
    return clause();
  };
  const term = (): Node => {
    const items = [factor()];
    while (kw("AND")) { p++; items.push(factor()); }
    return items.length === 1 ? items[0] : { kind: "and", items };
  };
  const expr = (): Node => {
    const items = [term()];
    while (kw("OR")) { p++; items.push(term()); }
    return items.length === 1 ? items[0] : { kind: "or", items };
  };
  const root = peek() && !kw("ORDER") ? expr() : null;
  const order: { field: string; dir: "asc" | "desc" }[] = [];
  if (kw("ORDER")) {
    p++;
    if (!kw("BY")) throw new Error("Expected BY after ORDER");
    p++;
    do {
      if (peek()?.t === "comma") p++;
      const field = value().toLowerCase();
      let dir: "asc" | "desc" = "asc";
      if (kw("ASC") || kw("DESC")) dir = toks[p++].v.toLowerCase() as any;
      order.push({ field, dir });
    } while (peek()?.t === "comma");
  }
  if (p < toks.length) throw new Error(`Expected AND, OR or ORDER BY near “${peek().v}”`);
  return { root, order };
}

const NEGATED: Record<string, string> = {
  "=": "!=", "!=": "=", in: "not in", "not in": "in", "is empty": "is not empty", "is not empty": "is empty", ">=": "<", "<": ">=", "<=": ">", ">": "<=",
};
/** Push NOT down to the clauses, so the tree holds only AND, OR and clauses. */
export function pushNot(n: Node, neg = false): Node {
  if (n.kind === "not") return pushNot(n.item, !neg);
  if (n.kind === "clause") {
    if (!neg) return n;
    if (!NEGATED[n.op] || n.op === "~") throw new Error(`NOT can't be applied to “${n.field} ${n.op}”`);
    return { ...n, op: NEGATED[n.op] };
  }
  return { kind: neg ? (n.kind === "and" ? "or" : "and") : n.kind, items: n.items.map((x) => pushNot(x, neg)) };
}
// A FHIR token or reference search accepts a comma-separated list. Preserve
// the author's expression in the editor and fold only equivalent positive tests.
const listFields = new Set(["status","resolution","type","issuetype","tracker","space","label","labels","priority","assignee","reporter","key"]);
function combineChoices(n:Node):Node {
  if(n.kind!=="and" && n.kind!=="or")return n;
  const items=n.items.map(combineChoices);
  const first=items[0];
  if(n.kind==="or" && first?.kind==="clause" && listFields.has(first.field) &&
    items.every((x):x is Clause=>x.kind==="clause" && x.field===first.field && (x.op==="="||x.op==="in"))){
    return {...first,op:"in",values:[...new Set(items.flatMap(x=>x.values))]};
  }
  return {...n,items};
}

// Decide on the _filter fallback before materializing the Cartesian product.
// This also runs on the main thread while editing the query.
function branchCount(n:Node):number {
  if(n.kind!=="and"&&n.kind!=="or")return 1;
  let total=n.kind==="and"?1:0;
  for(const child of n.items){
    const count=branchCount(child);
    total=n.kind==="and"?total*count:total+count;
    if(total>MAX_BRANCHES)break;
  }
  return total;
}

/** The query as an OR of AND-only branches (disjunctive normal form). */
function branchesOf(n: Node): Clause[][] {
  if (n.kind === "clause") return [[n]];
  if (n.kind === "not") throw new Error("NOT should have been pushed down");
  if (n.kind === "or") return n.items.flatMap(branchesOf);
  return n.items.reduce<Clause[][]>((acc, x) => { const bs = branchesOf(x); return acc.flatMap((a) => bs.map((b) => [...a, ...b])); }, [[]]);
}

const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, "");
/**
 * A date or a time window, as a day: `2026-01-31`, `-30d` (30 days ago), `-2w`, `-3m` (months of 30
 * days), `-1y`, `-12h`, `7d` (a week from now), `today` / `now()` / `startOfDay()`. Every list kind's
 * date fields take these (`updated > -30d`).
 */
export function relDate(v: string): string {
  const m = v.match(/^([-+]?)(\d+)([hdwmy])$/i);
  if (m) {
    const n = Number(m[2]) * ({ h: 1 / 24, d: 1, w: 7, m: 30, y: 365 } as any)[m[3].toLowerCase()];
    return new Date(Date.now() + (m[1] === "-" ? -n : n) * 864e5).toISOString().slice(0, 10);
  }
  if (/^(now|today|startofday)(\(\))?$/i.test(v)) return new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}(-\d{2})?/.test(v)) throw new Error(`Not a date: ${v} (use 2026-01-31, or a window such as -30d)`);
  return v;
}
/** The time windows offered after a date field and an operator (autocomplete, the help). */
export const DATE_WINDOWS: [string, string][] = [["-1d", "since yesterday"], ["-7d", "last 7 days"], ["-30d", "last 30 days"], ["-90d", "last 90 days"], ["-1y", "last year"], ["today", "today"]];

const enc = (v: string) => encodeURIComponent(v).replace(/%2C/g, ",").replace(/%7C/g, "|").replace(/%2F/g, "/").replace(/%3A/g, ":");
const fq = (v: string) => (/^[\w.|/:-]+$/.test(v) ? v : `"${v.replace(/"/g, '\\"')}"`);

/** One leaf, in both renderings: ordinary params (always possible at top level) and a `_filter` fragment (when HAPI supports it). */
interface Leaf { params: [string, string][]; filter?: string; why?: string }

function compileClause(c: Clause, ctx: QueryContext): Leaf {
  const neg = c.op === "!=" || c.op === "not in";
  const eqLike = ["=", "!=", "in", "not in"].includes(c.op);
  const missing = c.op === "is empty" ? "true" : c.op === "is not empty" ? "false" : null;
  const or = (xs: string[]) => (xs.length === 1 ? xs[0] : `(${xs.join(" or ")})`);
  const and = (xs: string[]) => (xs.length === 1 ? xs[0] : `(${xs.join(" and ")})`);
  const leafFor = (param: string, codes: string[], sys = ""): Leaf => {
    if (missing) return { params: [[`${param}:missing`, missing]], why: "IS EMPTY" };
    if (!eqLike) throw new Error(`${c.field} supports =, !=, IN, NOT IN, IS EMPTY`);
    const params: [string, string][] = neg ? codes.map((v) => [`${param}:not`, `${sys}${v}`] as [string, string]) : [[param, codes.map((v) => `${sys}${v}`).join(",")]];
    return { params, filter: neg ? and(codes.map((v) => `${param} ne ${fq(v)}`)) : or(codes.map((v) => `${param} eq ${fq(v)}`)) };
  };
  const user = (v: string) => {
    if (/^currentuser\(\)$/i.test(v)) return `Practitioner/${ctx.me}`;
    const id = ctx.userByName(v);
    if (!id) throw new Error(`No user matches “${v}”`);
    return `Practitioner/${id}`;
  };
  const look = <T extends { id: string; name: string }>(xs: T[], label: string) => (v: string) => {
    const x = xs.find((o) => norm(o.name) === norm(v) || o.id === norm(v));
    if (!x) throw new Error(`Unknown ${label} “${v}”; use ${xs.map((o) => (o.name.includes(" ") ? `"${o.name}"` : o.name)).join(", ")}`);
    return x.id;
  };
  // A name of a state, resolution or type, in any tracker: every code it names (a name may mean
  // the same code in several trackers, or different codes).
  const named = (kind: "states" | "resolutions" | "types", label: string) => (v: string): string[] => {
    const all = ctx.trackers.flatMap((t) => t[kind] as { code: string; name: string }[]);
    const hits = [...new Set(all.filter((o) => norm(o.name) === norm(v) || o.code === v.toLowerCase()).map((o) => o.code))];
    if (!hits.length) {
      const names = [...new Set(all.map((o) => o.name))];
      throw new Error(`Unknown ${label} “${v}”; use ${names.slice(0, 20).map((n) => (/\s/.test(n) ? `"${n}"` : n)).join(", ")}${names.length > 20 ? ", …" : ""}`);
    }
    return hits;
  };
  const tokens = (param: string, codes: string[], sys: string): Leaf => {
    if (missing) return { params: [[`${param}:missing`, missing]], why: "IS EMPTY" };
    if (!eqLike) throw new Error(`${c.field} supports =, !=, IN, NOT IN, IS EMPTY`);
    const params: [string, string][] = neg ? codes.map((v) => [`${param}:not`, `${sys}${v}`] as [string, string]) : [[param, codes.map((v) => `${sys}${v}`).join(",")]];
    return { params, filter: neg ? and(codes.map((v) => `${param} ne ${fq(v)}`)) : or(codes.map((v) => `${param} eq ${fq(v)}`)) };
  };
  switch (c.field) {
    case "haschild": throw Error("Use hasChild with AND only");
    case "project":
      throw new Error("“project” is gone: use tracker (the key prefix, tracker = FHIR) or space (the space that owns an issue, space = FHIRI)");
    case "tracker": {
      if (missing) throw new Error("Every issue is in a tracker");
      return { ...leafFor("tracker", c.values.map((v) => {
        const t = ctx.trackers.find((x) => x.key.toUpperCase() === v.toUpperCase() || norm(x.name) === norm(v));
        if (!t) throw new Error(`No tracker “${v}”; trackers: ${ctx.trackers.map((x) => x.key).join(", ")}`);
        return `Basic/${t.id}`;
      })), filter: undefined, why: "tracker" };
    }
    case "space":
      if (missing) throw new Error("Every issue is in a space");
      return { ...leafFor("space", c.values.map((v) => {
        const key = v === "this space" ? ctx.thisSpace : v;
        if (!key) throw new Error("“in this space” works on a page in a space");
        const id = ctx.spaceIdByKey(key);
        if (!id) throw new Error(`No space with key “${key}”`);
        return `Group/${id}`;
      })), filter: undefined, why: "space" };
    case "under": case "template":
      throw new Error(`“${c.field === "under" ? "under this page" : "from template"}” selects pages; use it in a pages list`);
    case "done": {
      // Whatever the tracker's workflow: a done-category state is Task.status completed or cancelled.
      if (c.op !== "=" && c.op !== "!=") throw new Error("Use done = true or done = false");
      const v = c.values[0].toLowerCase();
      if (v !== "true" && v !== "false") throw new Error("done is true or false");
      const yes = (v === "true") !== (c.op === "!=");
      return yes ? { params: [["status", "completed,cancelled"]], filter: "(status eq completed or status eq cancelled)" } : { params: [["status:not", "completed,cancelled"]], filter: "(status ne completed and status ne cancelled)" };
    }
    case "status":
      return tokens("business-status", [...new Set(c.values.flatMap(named("states", "status")))], `${CS_STATE}|`);
    case "resolution": {
      // How an issue was resolved: Task.statusReason (the custom `resolution` parameter). IS EMPTY: not resolved.
      if (missing) return { params: [["resolution:missing", missing]], why: "IS EMPTY" };
      return tokens("resolution", [...new Set(c.values.flatMap(named("resolutions", "resolution")))], `${CS_RESOLUTION}|`);
    }
    case "type": case "issuetype":
      return tokens("code", [...new Set(c.values.flatMap(named("types", "issue type")))], `${CS_ISSUE_TYPE}|`);
    case "priority":
      return leafFor("priority", c.values.map(look(PRIORITIES, "priority")));
    case "labels": case "label":
      return leafFor("label", c.values.map((v) => v.toLowerCase()), `${CS_LABEL}|`);
    case "assignee": return leafFor("owner", c.values.map(user));
    case "reporter": return leafFor("requester", c.values.map(user));
    // Anyone who takes part: assignee, reporter, whoever changed it, commented or was mentioned (one
    // indexed SearchParameter over owner, requester and the proxy-stamped issue-involved).
    case "involves": return leafFor("involves", c.values.map(user));
    case "parent": case "epic": {
      // Chained search on the parent's key: the server resolves it, so the query works
      // before (or without) the browser loading the parent. `_filter` needs the Task id.
      if (missing) return leafFor("part-of", []);
      if (!eqLike) throw new Error(`${c.field} supports =, !=, IN, NOT IN, IS EMPTY`);
      const keys = c.values.map((v) => v.toUpperCase());
      const ids = keys.map((k) => ctx.issueIdByKey(k));
      const filter = ids.every(Boolean) ? leafFor("part-of", ids.map((id) => `Task/${id}`)).filter : undefined;
      return { params: neg ? keys.map((k) => ["part-of:Task.identifier:not", k] as [string, string]) : [["part-of:Task.identifier", keys.join(",")]], filter, why: `${c.field} (chained search on the parent's key)` };
    }
    case "sprint": throw new Error("Sprints were removed (Dec 2026); try status, assignee or updated");
    case "commenter":
      if (!eqLike || neg) throw new Error("commenter supports = and IN");
      return { params: [["_has:Communication:part-of:sender", c.values.map(user).join(",")]], why: "commenter (_has reverse chain)" };
    case "mentioned":
      if (!eqLike || neg) throw new Error("mentioned supports = and IN");
      return { params: [["_has:Communication:part-of:recipient", c.values.map(user).join(",")]], why: "mentioned (_has reverse chain)" };
    case "key": case "issuekey":
      if (!eqLike || neg) throw new Error("key supports = and IN");
      return { params: [["identifier", c.values.map((v) => v.toUpperCase()).join(",")]], why: "key" };
    case "text":
      // Full text: the issue's narrative holds its summary and whole description (src/narrative.ts).
      // `_content` would miss the description (Markdown) and match status and type names, so `_text`.
      if (c.op !== "~") throw new Error(`Use text ~ "words"`);
      return { params: [["_text", c.values[0]]], why: "text (full-text search)" };
    case "summary":
      if (c.op !== "~") throw new Error(`Use summary ~ "words"`);
      return { params: [["summary:contains", c.values[0]]], filter: `summary co ${fq(c.values[0])}` };
    case "created": case "updated": case "resolved": case "due": {
      // "Updated" is Task.lastModified (the last change to the issue itself), not when the resource was last stored.
      const param = { created: "authored-on", updated: "modified", resolved: "period", due: "due" }[c.field]!;
      if (missing) return { params: [[`${param}:missing`, missing]], why: "IS EMPTY" };
      const pre = ({ ">=": "ge", "<=": "le", ">": "gt", "<": "lt", "=": "eq" } as any)[c.op];
      if (!pre) throw new Error(`${c.field} supports >=, <=, >, <, =`);
      const d = relDate(c.values[0]);
      return c.field === "created" ? { params: [[param, pre + d]], filter: `${param} ${pre} ${d}` } : { params: [[param, pre + d]], why: c.field };
    }
    default: {
      // A tracker's custom field (workgroup, "Work Group"): the `field` parameter on its index token.
      const f = findField(ctx.trackers, c.field);
      if (!f) {
        const custom = [...queryFields(ctx.trackers).keys()];
        throw new Error(`Unknown field “${c.field}”. Try tracker, space, status, resolution, type, priority, assignee, reporter, involves, commenter, labels, parent, key, text, summary, created, updated, resolved, due${custom.length ? `, or a tracker's field: ${custom.join(", ")}` : ""}.`);
      }
      if (f.type === "markdown") throw new Error(`${f.name} is long text; search it with text ~ "words"`);
      // Each field has its own token system. A system-only token matches any
      // value for that field. :missing would test every custom field together.
      const sys = `${fieldSystem(f.key)}|`;
      if (missing) return { params: [[missing === "true" ? "field:not" : "field", sys]], why: "IS EMPTY" };
      if (!eqLike) throw new Error(`${f.name} supports =, !=, IN, NOT IN, IS EMPTY`);
      const vals = c.values.map((v) => (f.type === "date" ? relDate(v) : fieldToken(v)));
      const params: [string, string][] = neg ? vals.map((v) => ["field:not", `${sys}${v}`] as [string, string]) : [["field", vals.map((v) => `${sys}${v}`).join(",")]];
      return { params, why: `${f.name} (a tracker field)` };
    }
  }
}

export function compileQuery(src: string, ctx: QueryContext): Compiled {
  const { root, order } = parse(src);
  const SORTS: Record<string, string> = { updated: "modified", created: "authored-on", priority: "priority-order", status: "status-order", key: "identifier", summary: "summary", type: "code", due: "due" };
  const sort = (order.length ? order : [{ field: "updated", dir: "desc" as const }]).map((o) => {
    const f = SORTS[o.field];
    if (!f) throw new Error(`Can't ORDER BY ${o.field}; try ${Object.keys(SORTS).join(", ")}`);
    return (o.dir === "desc" ? "-" : "") + f;
  }).join(",");

  const qs = (params: [string, string][], filter?: string) =>
    `Task?${[...params.map(([k, v]) => `${k}=${enc(v)}`), ...(filter ? [`_filter=${encodeURIComponent(filter)}`] : []), `_sort=${sort}`].join("&")}`;
  if (!root) return { query: qs([]), usesFilter: false, sort };
  const tree = combineChoices(pushNot(root));
  const branches = branchCount(tree) <= MAX_BRANCHES ? branchesOf(tree) : [];
  const plain = (b: Clause[]) => b.flatMap((c) => compileClause(c, ctx).params);
  // Keep child filters inside a single Task/$or branch. They are never
  // forwarded as ordinary HAPI parameters or expanded into independent _has.
  if (branches.length === 1 && branches[0].some(c=>c.field==="haschild")) {
    const children=branches[0].filter(c=>c.field==="haschild");
    if(children.length!==1 || children[0].op!=="=")throw Error('Use hasChild = "issue query" once, joined with AND');
    const inner=parseQuery(children[0].values[0]);
    const clauses=inner.root?.kind==="and"?inner.root.items:[inner.root];
    const filters=clauses.flatMap(c=>{
      if(!c||c.kind!=="clause"||c.field==="haschild"||inner.order.length)throw Error("hasChild takes simple clauses joined with AND");
      return compileClause(c,ctx).params;
    });
    const child=childParams(new URLSearchParams(filters).toString());
    const params=plain(branches[0].filter(c=>c.field!=="haschild"));
    params.push([childParam,child.toString()]);
    const branch=qs(params).split("&_sort=")[0];
    return {query:branch,branches:[branch],sort,usesFilter:false,accurate:true};
  }
  if (branches.length === 1) {
    const params = plain(branches[0]), query = qs(params);
    // Even one full-text branch needs the proxy's ordered ID scan. HAPI
    // can count Lucene matches before the other filters are applied.
    const text = params.some(([k]) => k === "_text");
    return { query, usesFilter: false, sort, ...(text ? { branches: [query.split("&_sort=")[0]] } : {}) };
  }

  // Top-level conjuncts can always be plain params; the rest becomes one _filter expression.
  const filterQuery = (): Compiled => {
    const params: [string, string][] = [];
    const complex: Node[] = [];
    for (const n of tree.kind === "and" ? tree.items : [tree]) {
      if (n.kind === "clause") params.push(...compileClause(n, ctx).params);
      else complex.push(n);
    }
    const render = (n: Node, top: boolean): string => {
      if (n.kind === "clause") {
        const leaf = compileClause(n, ctx);
        if (!leaf.filter) throw new Error(`${leaf.why} can't be used inside OR or parentheses (HAPI's _filter has no form for it); move it to the top level, joined with AND`);
        return leaf.filter;
      }
      if (n.kind === "not") throw new Error("NOT should have been pushed down");
      const inner = n.items.map((x) => render(x, false)).join(` ${n.kind} `);
      return top ? inner : `(${inner})`;
    };
    const filter = complex.map((n) => render(n, complex.length === 1)).join(" and ");
    return { query: qs(params, filter), usesFilter: true, filter, sort };
  };
  if (!branches.length) return filterQuery();
  const queries = [...new Set(branches.map((b) => `Task?${plain(b).map(([k, v]) => `${k}=${enc(v)}`).join("&")}`))];
  let fallback: string | undefined;
  try { fallback = filterQuery().query; } catch { /* no _filter form; the merge has to fit */ }
  return { query: `Task?_id=…&_sort=${sort}`, usesFilter: false, sort, branches: queries, fallback };
}

/** The proxy's OR search for a compiled query with branches: one page of their union. */
export const orPath = (c: Compiled, page = 50, offset = 0) => `Task/$or?${(c.branches ?? []).map((b) => `branch=${encodeURIComponent(b)}`).join("&")}&_sort=${encodeURIComponent(c.sort)}&_count=${page}${offset ? `&_offset=${offset}` : ""}`;
/** A single stable paging contract for the navigator, live lists and agent handoff. */
export const issueSearchPath = (c: Compiled, offset = 0, count = 50) =>
  c.branches ? orPath(c, count, offset) + (c.accurate ? "&_total=accurate" : "") : c.query + ",_id&_count=" + count + "&_offset=" + offset + "&_total=accurate";

export const QUERY_EXAMPLES: { name: string; query: string }[] = [
  { name: "My open issues", query: `assignee = currentUser() AND done = false ORDER BY priority` },
  { name: "Open bugs, highest first", query: `type = Bug AND done = false ORDER BY priority, updated DESC` },
  { name: "In flight", query: `status in ("In Progress", "In Review") ORDER BY updated DESC` },
  { name: "Open and unassigned", query: `assignee is EMPTY AND done = false ORDER BY updated DESC` },
  { name: "Open SMART Imaging decisions", query: `tracker = SIA AND type = Decision AND done = false ORDER BY key` },
  { name: "SMART Imaging GitHub issues", query: `tracker = SIA AND labels = github` },
  { name: "Proposals in review, or anything mentioning DICOMweb", query: `(tracker = SIA AND status = "In Review") OR text ~ "DICOMweb"` },
  { name: "Mentions “accession”", query: `text ~ "accession" ORDER BY created DESC` },
  { name: "Issues lloydbot commented on", query: `commenter = lloydbot ORDER BY updated DESC` },
  { name: "Where I'm @-mentioned", query: `mentioned = currentUser() ORDER BY updated DESC` },
  { name: "Created in the last 30 days", query: `created >= -30d ORDER BY created DESC` },
];
