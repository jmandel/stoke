// Context-aware query typeahead: decides what can come next at the cursor
// (field, operator, value, keyword, ORDER BY field) and ranks matching options.
import { PRIORITIES, type Tracker } from "./model";
import { DATE_WINDOWS, queryFields, issueField, categoryNames } from "./query";

export interface Vocab {
  spaces: { key: string; name: string; homeUnit?: string }[];
  /** Trackers: their keys, and the names of their states, resolutions, types and fields. */
  trackers: Tracker[];
  users: { login: string; name: string }[];
  labels: string[];
  epics: { key: string; summary: string }[];
}
export type SuggestKind = "field" | "operator" | "value" | "keyword" | "function";
export interface Suggestion { label: string; insert: string; hint?: string; kind: SuggestKind }
export interface SuggestResult { from: number; to: number; items: Suggestion[]; context: string }

const ISSUE_FIELDS: { name: string; hint: string; ops: string[] }[] = [
  { name: "tracker", hint: "Key prefix (issue-tracker)", ops: ["=", "in", "!="] },
  { name: "responsible", hint: "Workgroup, committee or accelerator by key or name", ops: ["=", "in", "!=", "not in", "is EMPTY", "is not EMPTY"] },
  { name: "space", hint: "Legacy issue space", ops: ["=", "in", "!="] },
  { name: "status", hint: "Workflow status by name or code", ops: ["=", "!=", "in", "not in"] },
  { name: "statuscategory", hint: "To do, In progress or Done across workflows", ops: ["=", "!=", "in", "not in"] },
  { name: "statuscode", hint: "Exact workflow status code", ops: ["=", "!=", "in", "not in"] },
  { name: "done", hint: "Open (false) or finished (true)", ops: ["="] },
  { name: "resolution", hint: "How it was resolved (statusReason)", ops: ["=", "!=", "in", "not in", "is EMPTY", "is not EMPTY"] },
  { name: "type", hint: "Issue type", ops: ["=", "!=", "in", "not in"] },
  { name: "priority", hint: "Highest … Low", ops: ["=", "!=", "in", "not in"] },
  { name: "assignee", hint: "Task.owner", ops: ["=", "!=", "in", "is EMPTY", "is not EMPTY"] },
  { name: "reporter", hint: "Task.requester", ops: ["=", "in"] },
  { name: "involves", hint: "assignee, reporter, changed, commented or mentioned", ops: ["=", "in"] },
  { name: "commenter", hint: "_has:Communication", ops: ["=", "in"] },
  { name: "mentioned", hint: "@-mentioned in a comment", ops: ["=", "in"] },
  { name: "labels", hint: "Label extension", ops: ["=", "!=", "in", "not in", "is EMPTY"] },
  { name: "haschild", hint: 'Has a child matching an issue query, e.g. "resolution IS EMPTY"', ops: ["="] },
  { name: "parent", hint: "Epic / parent (chained part-of)", ops: ["=", "!=", "in", "not in", "is EMPTY"] },
  { name: "text", hint: "Words in the summary or description (full text)", ops: ["~"] },
  { name: "summary", hint: "Summary contains the characters", ops: ["~"] },
  { name: "key", hint: "Issue key", ops: ["=", "in"] },
  { name: "created", hint: "authored-on", ops: [">=", "<=", ">", "<", "="] },
  { name: "updated", hint: "Last change (Task.lastModified)", ops: [">=", "<=", ">", "<"] },
  { name: "resolved", hint: "executionPeriod", ops: [">=", "<=", "is EMPTY", "is not EMPTY"] },
  { name: "due", hint: "restriction.period.end", ops: ["<", "<=", ">", ">=", "is EMPTY", "is not EMPTY"] },
];
export { ISSUE_FIELDS as FIELDS };
/** The issue fields plus every tracker's custom fields (by key). */
export function issueFields(trackers: Tracker[]): { name: string; hint: string; ops: string[] }[] {
  return [...ISSUE_FIELDS, ...[...queryFields(trackers).values()].filter((f) => f.type !== "markdown").map((f) => ({ name: f.key, hint: `${f.name} (tracker field)`, ops: ["=", "!=", "in", "not in", "is EMPTY", "is not EMPTY"] }))];
}
const uniq = <T,>(xs: T[], key: (x: T) => string) => { const seen = new Set<string>(); return xs.filter((x) => (seen.has(key(x)) ? false : (seen.add(key(x)), true))); };
const ISSUE_ORDER_FIELDS = ["updated", "created", "priority", "status", "key", "summary", "type", "due"];
const OP_HINT: Record<string, string> = {
  "=": "equals", "!=": "not equal", "~": "contains text", in: "any of (…)", "not in": "none of (…)",
  "is EMPTY": "no value", "is not EMPTY": "has a value", ">=": "on or after", "<=": "on or before", ">": "after", "<": "before",
};

type Tok = { v: string; start: number; end: number; kind: "word" | "str" | "op" | "lp" | "rp" | "comma" };
function lex(s: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== c) j++;
      out.push({ v: s.slice(i + 1, j), start: i, end: Math.min(j + 1, s.length), kind: "str" });
      i = j + 1; continue;
    }
    if ("(),".includes(c)) { out.push({ v: c, start: i, end: i + 1, kind: c === "(" ? "lp" : c === ")" ? "rp" : "comma" }); i++; continue; }
    const op = s.slice(i).match(/^(!=|>=|<=|=|~|>|<)/);
    if (op) { out.push({ v: op[1], start: i, end: i + op[1].length, kind: "op" }); i += op[1].length; continue; }
    const w = s.slice(i).match(/^[^\s(),=!~<>"']+(\(\))?/)!;
    out.push({ v: w[0], start: i, end: i + w[0].length, kind: "word" }); i += w[0].length;
  }
  return out;
}

const quote = (v: string) => (/^[\w.@()-]+$/.test(v) ? v : `"${v.replace(/"/g, '\\"')}"`);
const up = (t?: Tok) => t?.v.toUpperCase();

export function issueValues(field: string, vocab: Vocab): Suggestion[] {
  const v = (label: string, hint?: string, kind: SuggestKind = "value"): Suggestion => ({ label, insert: quote(label), hint, kind });
  switch (field) {
    case "responsible": return vocab.spaces.filter(s => s.homeUnit).map(s => v(s.key, s.name));
    case "space": return vocab.spaces.map((p) => v(p.key, p.name));
    case "tracker": return vocab.trackers.map((t) => v(t.key, t.name));
    case "done": return [v("false", "open"), v("true", "done or otherwise resolved")];
    case "statuscategory": return Object.entries(categoryNames).map(([code, label]) => v(label, code));
    case "status":
    case "statuscode": {
      const choices = new Map<string, Set<string>>();
      for (const t of vocab.trackers) for (const state of t.states) {
        const label = field === "status" ? state.name : state.code;
        const hints = choices.get(label) ?? new Set<string>();
        hints.add(`${categoryNames[state.category]} · ${field === "status" ? state.code : state.name}`);
        choices.set(label, hints);
      }
      return [...choices].map(([label, hints]) => v(label, [...hints].join(" / ")));
    }
    case "resolution": return uniq(vocab.trackers.flatMap((t) => t.resolutions.map((r) => ({ r, t }))), (x) => x.r.name).map(({ r, t }) => v(r.name, t.key));
    case "type": case "issuetype": return uniq(vocab.trackers.flatMap((t) => t.types), (x) => x.name).map((x) => v(x.name));
    case "priority": return PRIORITIES.map((p) => v(p.name, `Task.priority = ${p.id}`));
    case "assignee": case "reporter": case "involves": case "commenter": case "mentioned":
      return [{ label: "currentUser()", insert: "currentUser()", hint: "you", kind: "function" as SuggestKind }, ...vocab.users.map((u) => v(u.login, u.name !== u.login ? u.name : undefined))];
    case "labels": case "label": return vocab.labels.map((l) => v(l));
    case "parent": case "epic": case "key": return vocab.epics.map((e) => v(e.key, e.summary));
    case "due":
      return [["now()", "today"], ["7d", "within a week"], ["-1d", "yesterday"], [new Date().toISOString().slice(0, 10), "a date"]]
        .map(([l, h]) => ({ label: l, insert: l, hint: h, kind: (l.endsWith(")") ? "function" : "value") as SuggestKind }));
    case "created": case "updated": case "resolved":
      return dateValues();
    case "text": case "summary": return [{ label: '"…"', insert: '""', hint: "type words to search", kind: "value" }];
  }
  const defs = vocab.trackers.flatMap(t=>t.fields.filter(f=>f.key===field));
  if (defs.some(f=>f.type==="date")) return dateValues();
  return [...new Set(defs.flatMap(f=>f.options??[]))].map(o=>v(o));
}

/** Time windows and today's date, after a date field and an operator (every list kind's date fields). */
export const dateValues = (): Suggestion[] => [...DATE_WINDOWS, [new Date().toISOString().slice(0, 10), "a date"]].map(([l, h]) => ({ label: l, insert: l, hint: h, kind: "value" as SuggestKind }));

/** Suggestions for the cursor position. `from`/`to` is the span the chosen item replaces. */
/**
 * Other field sets (the live lists on wiki pages, src/blocks/editor.ts): their fields, values and
 * extra items at a field position (the page scopes), and the ORDER BY fields.
 */
export interface SuggestOptions {
  fields?: { name: string; hint: string; ops: string[] }[];
  values?: (field: string) => Suggestion[] | undefined;
  scopes?: Suggestion[];
  orderFields?: string[];
}

export function suggest(text: string, cursor: number, vocab: Vocab, opts: SuggestOptions = {}): SuggestResult {
  const FIELDS = opts.fields ?? issueFields(vocab.trackers ?? []);
  const ORDER_FIELDS = opts.orderFields ?? ISSUE_ORDER_FIELDS;
  const values = (f: string, v: Vocab) => opts.values?.(f) ?? issueValues(f, v);
  const before = text.slice(0, cursor);
  const toks = lex(before);
  // The token being typed (touching the cursor) is the partial; everything before it is context.
  let partial = "";
  let from = cursor;
  const last = toks[toks.length - 1];
  const openQuote = last?.kind === "str" && (last.end - last.start === 1 || before[last.end - 1] !== before[last.start]);
  if (last && last.end === cursor && (last.kind === "word" || openQuote || (last.kind === "op" && /^[!<>]$/.test(last.v)))) {
    partial = last.kind === "str" ? before.slice(last.start) : last.v;
    from = last.start;
    toks.pop();
  }
  // Extend the replaced span over the rest of the word under the cursor.
  const rest = text.slice(cursor).match(/^[^\s(),"]*/)?.[0] ?? "";
  const to = cursor + (partial ? rest.length : 0);

  const prev = toks[toks.length - 1];
  const prev2 = toks[toks.length - 2];
  let items: Suggestion[] = [];
  let context = "";

  const orderIdx = toks.findIndex((t, k) => up(t) === "ORDER" && up(toks[k + 1]) === "BY");
  const fieldNames = FIELDS.map((f) => f.name);
  const fieldName = (v: string) => fieldNames.includes("responsible") ? issueField(v) : v.toLowerCase();
  // Field governing the current clause: walk back to the nearest field name before an operator/IN.
  const clauseField = () => {
    for (let k = toks.length - 1; k >= 0; k--) {
      const t = toks[k];
      if (t.kind === "word" && fieldNames.includes(fieldName(t.v)) && (toks[k + 1]?.kind === "op" || ["IN", "NOT", "IS"].includes(up(toks[k + 1]) ?? ""))) return fieldName(t.v);
      if (["AND", "OR"].includes(up(t) ?? "")) return null;
    }
    return null;
  };
  const insideIn = () => {
    let depth = 0;
    for (let k = toks.length - 1; k >= 0; k--) {
      if (toks[k].kind === "rp") depth++;
      if (toks[k].kind === "lp") { if (depth === 0) return up(toks[k - 1]) === "IN"; depth--; }
    }
    return false;
  };

  if (orderIdx >= 0) {
    context = "ORDER BY";
    if (up(prev) === "BY" || prev?.kind === "comma") items = ORDER_FIELDS.map((f) => ({ label: f, insert: f, kind: "field" as SuggestKind }));
    else if (prev && ORDER_FIELDS.includes(prev.v.toLowerCase())) items = [{ label: "DESC", insert: "DESC", kind: "keyword", hint: "newest / highest first" }, { label: "ASC", insert: "ASC", kind: "keyword" }, { label: ",", insert: ",", kind: "keyword", hint: "then by…" }];
    else if (["ASC", "DESC"].includes(up(prev) ?? "")) items = [{ label: ",", insert: ",", kind: "keyword", hint: "then by…" }];
  } else if (!prev || ["AND", "OR"].includes(up(prev)!) || prev.kind === "lp" && up(prev2) !== "IN" || (up(prev) === "NOT" && up(prev2) !== "IS" && !(prev2?.kind === "word" && fieldNames.includes(fieldName(prev2.v))))) {
    context = "field";
    items = [
      ...(opts.scopes ?? []),
      ...FIELDS.map((f) => {
        const label = f.name === "statuscategory" ? "statusCategory" : f.name === "statuscode" ? "statusCode" : f.name;
        return { label, insert: /^[\w-]+$/.test(label) ? label : `"${label}"`, hint: f.hint, kind: "field" as SuggestKind };
      }),
      { label: "(", insert: "(", hint: "group with parentheses", kind: "keyword" },
      ...(up(prev) !== "NOT" ? [{ label: "NOT", insert: "NOT", hint: "negate the next clause or group", kind: "keyword" as SuggestKind }] : []),
    ];
    if (!prev) items.push({ label: "ORDER BY", insert: "ORDER BY", kind: "keyword" });
  } else if (prev.kind === "word" && fieldNames.includes(fieldName(prev.v)) && !(prev2?.kind === "op")) {
    const f = FIELDS.find((x) => x.name === fieldName(prev.v))!;
    context = `operator for ${f.name}`;
    items = f.ops.map((o) => ({ label: o, insert: o === "in" || o === "not in" ? `${o} (` : o, hint: OP_HINT[o], kind: "operator" as SuggestKind }));
  } else if (up(prev) === "IS") {
    items = [{ label: "EMPTY", insert: "EMPTY", kind: "keyword" }, { label: "not EMPTY", insert: "not EMPTY", kind: "keyword" }];
  } else if (up(prev) === "NOT" && up(prev2) === "IS") {
    items = [{ label: "EMPTY", insert: "EMPTY", kind: "keyword" }];
  } else if (up(prev) === "NOT") {
    items = [{ label: "in (", insert: "in (", kind: "operator" }];
  } else if (prev.kind === "op" || (up(prev) === "IN" ) || (insideIn() && (prev.kind === "lp" || prev.kind === "comma"))) {
    const f = clauseField();
    context = f ? `value for ${f}` : "value";
    if (up(prev) === "IN") items = [{ label: "(", insert: "(", kind: "keyword" }];
    else items = f ? values(f, vocab) : [];
  } else if (insideIn()) {
    context = "list";
    items = [{ label: ",", insert: ",", hint: "another value", kind: "keyword" }, { label: ")", insert: ")", hint: "close list", kind: "keyword" }];
  } else {
    // A complete clause precedes the cursor.
    context = "keyword";
    let depth = 0;
    for (const t of toks) depth += t.kind === "lp" ? 1 : t.kind === "rp" ? -1 : 0;
    items = [
      { label: "AND", insert: "AND", kind: "keyword", hint: "both must match" },
      { label: "OR", insert: "OR", kind: "keyword", hint: "either condition matches" },
      ...(depth > 0 ? [{ label: ")", insert: ")", kind: "keyword" as SuggestKind, hint: "close group" }] : []),
      { label: "ORDER BY", insert: "ORDER BY", kind: "keyword", hint: "sort results" },
    ];
  }

  const p = partial.replace(/^["']/, "").toLowerCase();
  if (p) {
    const scored = items
      .map((it) => {
        const l = it.label.toLowerCase(), h = (it.hint ?? "").toLowerCase();
        const score = l.startsWith(p) ? 0 : l.split(/[\s._-]+/).some((w) => w.startsWith(p)) ? 1 : l.includes(p) ? 2 : h.includes(p) ? 3 : 9;
        return { it, score };
      })
      .filter((x) => x.score < 9)
      .sort((a, b) => a.score - b.score);
    items = scored.map((x) => x.it);
    // Don't offer exactly what is already typed as the only choice.
    if (items.length === 1 && items[0].insert.toLowerCase() === partial.toLowerCase()) items = [];
  }
  return { from, to, items: items.slice(0, 14), context };
}

// Read positive filters even while the clause at the cursor is incomplete.
export function filterCodes(text:string, field:string) {
  const tokens=lex(text);
  const codes=new Set<string>();
  for(let i=0;i<tokens.length;i++){
    if(tokens[i].kind!=="word" || tokens[i].v.toLowerCase()!==field) continue;
    const op=tokens[i+1];
    const list=up(op)==="IN" && tokens[i+2]?.kind==="lp";
    if(!list && op?.v!=="=")continue;
    for(let j=i+(list?3:2);tokens[j]?.kind==="str"||tokens[j]?.kind==="word";j+=2){
      codes.add(tokens[j].v.toLowerCase());
      if(!list || tokens[j+1]?.kind!=="comma")break;
    }
  }
  return codes;
}
