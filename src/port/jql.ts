// Jira JQL -> Stoke's query language (src/query.ts), for Confluence pages whose `jira` macro shows a
// JQL table (docs/confluence-port.md). Pure. A query translates only when every clause has a Stoke
// meaning against the trackers that exist (mirrored Jira projects are trackers, their custom fields
// tracker fields); anything else comes back as `error`, and the port keeps the original as a note.
//
//   project = FHIR AND "Work Group" = "FHIR Infrastructure" AND status != Applied
//   -> tracker = FHIR AND responsible = "FHIR Infrastructure" AND status != Applied
import { fieldKey, type Tracker } from "../model";
import { categoryNames, compileQuery, statusCategory } from "../query";
import { WORK_GROUPS } from "../workgroups";

export interface JqlContext {
  trackers: Tracker[];
  /** A saved Jira filter's JQL, by id (`filter = 23033`), when the export fetched it. */
  filter?: (id: string) => string | undefined;
  /** A Jira username -> the Stoke account id it was mirrored as. */
  user?: (username: string) => string | undefined;
}
export type JqlResult = { query: string; order?: string; dropped: string[] } | { error: string };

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
      if (j >= s.length) throw Error("unterminated quoted value");
      out.push({ t: "str", v }); i = j + 1; continue;
    }
    if (c === "(") { out.push({ t: "lp", v: c }); i++; continue; }
    if (c === ")") { out.push({ t: "rp", v: c }); i++; continue; }
    if (c === ",") { out.push({ t: "comma", v: c }); i++; continue; }
    const op = /^(!=|!~|>=|<=|=|~|>|<)/.exec(s.slice(i));
    if (op) { out.push({ t: "op", v: op[1] }); i += op[1].length; continue; }
    // cf[11400] is one word; a function call keeps its arguments.
    const fn = /^[A-Za-z_][\w.]*\([^)]*\)/.exec(s.slice(i));
    if (fn && !/^(?:in|and|or|not)\(/i.test(fn[0])) { out.push({ t: "word", v: fn[0] }); i += fn[0].length; continue; }
    const w = /^[^\s(),=!~<>"']+/.exec(s.slice(i));
    if (!w) throw new Error(`Unexpected “${c}”`);
    out.push({ t: "word", v: w[0] }); i += w[0].length;
  }
  return out;
}

/** Jira field (name or cf[id]) -> what it is in Stoke. Custom fields map to the tracker field of that name. */
const CUSTOM: Record<string, string> = {
  "cf[12600]": "OSGVoter Requirement Met", "cf[10423]": "Proposal Type",
  "cf[11401]": "Scheduling", "cf[11000]": "Request in-person",
  "cf[11400]": "Work Group", "cf[11302]": "Specification", "cf[11402]": "Grouping", "cf[11301]": "Related Page(s)", "cf[11300]": "Related Artifact(s)",
  "cf[11808]": "Raised in Version", "cf[11807]": "Applied for Version", "cf[10902]": "Selected Ballot", "cf[10512]": "Change Category", "cf[10511]": "Change Impact",
};
const STANDARD: Record<string, string> = {
  statuscategory: "statuscategory", project: "tracker", issuetype: "type", type: "type", status: "status", resolution: "resolution", priority: "priority", assignee: "assignee", reporter: "reporter",
  key: "key", issuekey: "key", id: "key", labels: "labels", label: "labels", summary: "summary", description: "text", text: "text", comment: "text",
  created: "created", createddate: "created", updated: "updated", updateddate: "updated", resolved: "resolved", resolutiondate: "resolved", due: "due", duedate: "due",
};
const ORDERABLE: Record<string, string> = { issue: "key", issuekey: "key", key: "key", created: "created", updated: "updated", priority: "priority", status: "status", due: "due", duedate: "due", summary: "summary", issuetype: "type", type: "type" };
const PRIORITY: Record<string, string> = { highest: "Highest", high: "High", medium: "Medium", low: "Low", lowest: "Low", blocker: "Highest", critical: "Highest", major: "High", minor: "Low", trivial: "Low" };

const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, "");
const q = (v: string) => (/^[\w.@-]+$/.test(v) && !/^(and|or|not|in|is|empty|this|null)$/i.test(v) ? v : `"${v.replace(/"/g, '\\"')}"`);
/** A Jira option written with its code in brackets ("FHIR Core (FHIR) [FHIR-core]") -> the code Stoke stores. */
const optionValue = (v: string) => /\[([^\]]+)\]\s*$/.exec(v)?.[1] ?? v;

const textDifference = "Jira text search includes comments and covers different fields";

export function translateJql(jql: string, ctx: JqlContext, depth = 0): JqlResult {
  let toks: Tok[];
  try { toks = lex(jql.trim()); } catch (e: any) { return { error: `cannot read the JQL: ${e.message}` }; }
  const dropped: string[] = [];
  let child = false;
  let p = 0;
  let inheritedOrder: string | undefined;
  const peek = () => toks[p];
  const kw = (k: string) => peek()?.t === "word" && peek().v.toUpperCase() === k;
  const fail = (why: string): never => { throw new Error(why); };
  const trackersNamed = (v: string) => ctx.trackers.filter((t) => t.key.toUpperCase() === v.toUpperCase() || norm(t.name) === norm(v));
  const fieldNamed = (name: string) => { const k = fieldKey(name); for (const t of ctx.trackers) for (const f of t.fields) if (f.key === k || fieldKey(f.name) === k) return f; };
  const stateNamed = (v: string) => ctx.trackers.flatMap((t) => t.states).find((s) => norm(s.name) === norm(v) || norm(s.code) === norm(v));
  const typeNamed = (v: string) => ctx.trackers.flatMap((t) => t.types).find((s) => norm(s.name) === norm(v) || norm(s.code) === norm(v));
  const resNamed = (v: string) => ctx.trackers.flatMap((t) => t.resolutions).find((s) => norm(s.name) === norm(v) || norm(s.code) === norm(v));

  const value = (): string => {
    const t = toks[p++];
    if (!t || (t.t !== "word" && t.t !== "str")) fail("a value is missing");
    return t.v;
  };
  const values = (): string[] => {
    if (peek()?.t !== "lp") return [value()];
    p++;
    const vs = [value()];
    while (peek()?.t === "comma") { p++; vs.push(value()); }
    if (toks[p++]?.t !== "rp") fail("expected a comma or closing parenthesis");
    return vs;
  };
  /** One clause, as Stoke query text. */
  const clause = (): string => {
    const raw = value();
    const lower = raw.toLowerCase();
    // ScriptRunner parentsOf takes a JQL string. Restrict the port to the
    // positive, conjunctive form. A child must match every nested criterion.
    if (lower === "issuefunction" && kw("IN") && /^parentsOf\(/i.test(toks[p+1]?.v ?? "")) {
      const call = /^parentsOf\(\s*(["'])(.+)\1\s*\)$/i.exec(toks[p+1].v);
      if (!call || child || depth || toks.some(t=>t.t==="word" && /^(OR|NOT)$/i.test(t.v)))
        return fail("Only one positive parentsOf in a conjunction is supported");
      const inner = translateJql(call[2], { ...ctx, filter: undefined }, depth + 1);
      if ("error" in inner || inner.order || inner.dropped.some(d => d !== textDifference))
        return fail("Unsupported child issue query");
      p+=2;
      child = true;
      // Jira text search also indexes comments. Stoke indexes the issue's
      // summary and description. Report that difference rather than claiming
      // the same full-text semantics in both products.
      dropped.push(...inner.dropped);

      return "hasChild = " + q(inner.query);
    }
    // filter = 23033: the saved filter's own JQL, when the export has it.
    if (lower === "filter") {
      const op = toks[p++]?.v;
      const id = value();
      if (op !== "=") fail("Only equality is supported for a saved Jira filter");
      const sub = ctx.filter?.(id);
      if (!sub || typeof sub !== "string") fail("This saved Jira filter was not exported");
      if (depth > 2) fail("filters nest too deep");
      const r = translateJql(sub!, ctx, depth + 1);
      // These diagnostics become public page text. Never include the filter
      // definition or a nested error (it may quote a clause or a person).
      if ("error" in r) fail("Stoke cannot reproduce this saved Jira filter");
      const ok = r as Exclude<JqlResult, { error: string }>;
      dropped.push(...ok.dropped.filter(d => !d.startsWith("ORDER BY ")));
      // Only a standalone filter supplies the table sort. A caller may override it.
      if (p === 3 && !peek()) {
        inheritedOrder = ok.order;
        dropped.push(...ok.dropped.filter(d => d.startsWith("ORDER BY ")));
      }
      return `(${ok.query})`;
    }
    const group = fieldKey(CUSTOM[lower] ?? raw) === "workgroup";
    const field = group ? "responsible" : STANDARD[lower] ?? (CUSTOM[lower] ? `custom:${CUSTOM[lower]}` : undefined) ?? (fieldNamed(raw) ? `custom:${raw}` : undefined);
    if (!field) fail(`${raw} has no Stoke field`);
    // Operator.
    let op = "";
    if (kw("IN")) { p++; op = "in"; }
    else if (kw("NOT")) { p++; if (!kw("IN")) fail(`NOT after ${raw} must be NOT IN`); p++; op = "not in"; }
    else if (kw("IS")) {
      p++;
      const not = kw("NOT") ? (p++, true) : false;
      if (!kw("EMPTY") && !kw("NULL")) fail(`IS must be followed by EMPTY`);
      p++;
      op = not ? "is not empty" : "is empty";
    } else if (kw("WAS") || kw("CHANGED")) fail(`${raw} ${peek().v}: history operators have no Stoke form`);
    else { const t = toks[p++]; if (t?.t !== "op") fail(`no operator after ${raw}`); op = t!.v; }
    const firstValue = p;
    if ((op === "in" || op === "not in") !== (peek()?.t === "lp")) fail("Only IN and NOT IN take a list");
    const vs = op.includes("empty") ? [] : values();
    if (toks.slice(firstValue, p).some(({ t, v }) => t === "word" && /\(.*\)$/.test(v) && !/^(?:currentuser|now|startofday)\(\)$/i.test(v))) fail(`${raw} ${op} ${vs.join(", ")}: Jira functions have no Stoke form`);
    // An unquoted EMPTY denotes absence. Quoted "Empty" is an ordinary option.
    const unquotedEmpty = toks.slice(firstValue, p).some(t => t.t === "word" && /^empty$/i.test(t.v));
    if (unquotedEmpty && vs.length === 1 && ["=", "!=", "in", "not in"].includes(op)) {
      op = op === "=" || op === "in" ? "is empty" : "is not empty";
      vs.length = 0;
    } else if (unquotedEmpty) fail("Unsupported EMPTY comparison");
    const list = (f: string, xs: string[]) => {
      if (op === "is empty" || op === "is not empty") return `${f} ${op.toUpperCase()}`;
      if (op === "in" || op === "not in") return `${f} ${op.toUpperCase()} (${xs.map(q).join(", ")})`;
      if (op === "!~") fail(`${raw} !~ has no Stoke form`);
      return `${f} ${op} ${q(xs[0])}`;
    };
    switch (field) {
      case "responsible": {
        if (!["=", "!=", "in", "not in", "is empty", "is not empty"].includes(op)) fail("Unsupported group comparison");
        const query = list(field, vs.map(v => WORK_GROUPS[optionValue(v).toLowerCase()] ?? optionValue(v)));
        return op === "!=" || op === "not in" ? `(responsible IS NOT EMPTY AND ${query})` : query;
      }
      case "tracker": {
        const keys = vs.map((v) => { const ts = trackersNamed(v); if (!ts.length) fail(`project ${v} is not mirrored`); return ts[0].key; });
        return list("tracker", keys);
      }
      case "statuscategory":
        if (vs.length === 1 && /^done$/i.test(vs[0]) && (op === "=" || op === "!=")) return `done = ${op === "="}`;
        if (!["=", "!=", "in", "not in"].includes(op)) fail("Unsupported status category operator");
        return list("statusCategory", vs.map(v => categoryNames[statusCategory(v)]));
      case "status": return list("status", vs.map((v) => stateNamed(v)?.name ?? fail(`status “${v}” is not a status of the mirrored trackers`)));
      case "type": return list("type", vs.map((v) => typeNamed(v)?.name ?? fail(`issue type “${v}” is not one of the mirrored trackers'`)));
      case "resolution": {
        // Unresolved is Jira's word for no resolution.
        if (vs.length === 1 && /^unresolved$/i.test(vs[0]) && (op === "=" || op === "!=")) return `resolution IS ${op === "=" ? "" : "NOT "}EMPTY`;
        return list("resolution", vs.map((v) => resNamed(v)?.name ?? fail(`resolution “${v}” is not one of the mirrored trackers'`)));
      }
      case "priority": return list("priority", vs.map((v) => PRIORITY[v.toLowerCase()] ?? fail(`priority ${v}`)));
      case "assignee": case "reporter":
        return list(field, vs.map((v) => (/^currentuser\(\)$/i.test(v) ? "currentUser()" : ctx.user?.(v) ?? fail(`${field} ${v} is not a mirrored account`))));
      case "text": case "summary":
        if (op !== "~") fail(`${raw} ${op}: only ~ (contains) has a Stoke form`);
        if (field === "text") dropped.push(textDifference);
        return `${field} ~ ${q(vs[0])}`;
      case "key": return list("key", vs.map((v) => v.toUpperCase()));
      case "labels": return list("labels", vs);
      case "created": case "updated": case "resolved": case "due": return list(field, vs);
      default: {
        const f = fieldNamed(field.slice(7));
        if (!f) fail(`${raw}: the mirrored trackers have no such field`);
        if (f!.type === "markdown" || !["=", "!=", "in", "not in", "is empty", "is not empty"].includes(op)) fail(`${raw} ${op}: unsupported field comparison`);
        // Requesters are display names in this export. Jira comparisons use
        // account identifiers. Only presence checks are equivalent.
        if (f!.key === "requestinperson" && vs.length) fail("Only empty checks are supported for Request in-person");
        const query = list(f!.key, vs.map(optionValue));
        // Jira negative comparisons exclude issues with no value. A FHIR
        // :not search alone would also match those issues.
        return op === "!=" || op === "not in" ? `(${f!.key} IS NOT EMPTY AND ${query})` : query;
      }
    }
  };
  const factor = (): string => {
    if (kw("NOT")) { p++; return `NOT ${factor()}`; }
    if (peek()?.t === "lp") { p++; const e = expr(); if (toks[p++]?.t !== "rp") fail("a ) is missing"); return `(${e})`; }
    return clause();
  };
  const term = (): string => { const xs = [factor()]; while (kw("AND")) { p++; xs.push(factor()); } return xs.join(" AND "); };
  const expr = (): string => { const xs = [term()]; while (kw("OR")) { p++; xs.push(term()); } return xs.join(" OR "); };
  try {
    const query = peek() && !kw("ORDER") ? expr() : "";
    let order = inheritedOrder;
    if (kw("ORDER")) {
      p++;
      if (!kw("BY") || !toks[++p]) fail("expected ORDER BY and a field");
      const parts: string[] = [];
      while (peek()) {
        const f = value(), dir = kw("ASC") || kw("DESC") ? toks[p++].v.toUpperCase() : "";
        const ours = ORDERABLE[f.toLowerCase()];
        if (ours) parts.push(`${ours}${dir ? ` ${dir}` : ""}`); else dropped.push(`ORDER BY ${f}`);
        if (peek() && (toks[p++].t !== "comma" || !peek())) fail("expected another sort field");
      }
      if (parts.length) order = `ORDER BY ${parts.join(", ")}`;
    }
    if (p < toks.length) fail(`unexpected “${peek().v}”`);
    if (!query) fail("an empty query lists every issue");
    if (child) {
      // The child grammar is a subset of the issue grammar. Reject unsupported
      // operations at import time rather than inserting a broken live block.
      try { compileQuery(query, {trackers:ctx.trackers, me:"", userByName:u=>u, spaceIdByKey:()=>undefined, issueIdByKey:()=>undefined}); }
      catch { return {error:"Unsupported child issue query"}; }
    }
    return { query, order, dropped };
  } catch (e: any) {
    return { error: e.message };
  }
}

/** A Jira macro's `columns` -> a `show` line: the ones Stoke has (issue fields and tracker fields). */
export function jqlColumns(columns: string | undefined, trackers: Tracker[]): { show: string[]; dropped: string[] } {
  const map: Record<string, string> = { key: "key", issuekey: "key", summary: "summary", status: "status", type: "type", issuetype: "type", priority: "priority", assignee: "assignee", reporter: "reporter", resolution: "resolution", created: "created", updated: "updated", due: "due", duedate: "due", labels: "labels" };
  const show: string[] = [], dropped: string[] = [];
  for (const c of (columns ?? "key,summary,status").split(/[,;]/).map((x) => x.trim()).filter(Boolean)) {
    const name = CUSTOM[c.toLowerCase().replace(/^customfield_(\d+)$/, "cf[$1]")] ?? c;
    const ours = fieldKey(name) === "workgroup" ? "responsible" : map[c.toLowerCase()] ?? trackers.flatMap((t) => t.fields).find((f) => fieldKey(f.name) === fieldKey(name) || f.key === fieldKey(name))?.name;
    if (ours) { if (!show.includes(ours)) show.push(ours); } else dropped.push(c);
  }
  return { show: show.length ? show : ["key", "summary", "status"], dropped };
}
