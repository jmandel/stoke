import { canonicalOf } from "../forms/model";
import { isSearchMatch } from "../scan";
import { hasChild } from "../childSearch";
import { branchIds } from "./branch";
import { join, parts, requireView, validViewId } from "../views";
import { EXT_TOTAL_AT_LEAST } from "../orSearch";
// The live-list resolver (docs/page-blocks.md, "Live lists"): one list's query compiled to a FHIR
// search, run, checked row by row and turned into cells. Shared by the page renderer in the
// browser and by the proxy's Composition/<id>/$render, so agents get exactly what readers see. It
// reads only through `io` (the browser's FHIR client, or the proxy's read cache), as the viewer,
// with bounded result sizes (MAX_ROWS), so no page author can make one view cost more than a few
// searches.
//
// One mechanism for every kind. A kind (LIST_KINDS) is data: its resource type, its fields (each
// with how a value resolves: a space key, a person, a page, template or form name; and the search
// parameter it narrows with, if any), its columns, and what any other field or column name means
// (a page property on pages, a question's text on responses). The engine:
//   1. parses the query (src/query.ts, with the page-relative scopes `under this page`,
//      `in this space`, `from template "Name"`) and resolves the names in it;
//   2. narrows the search with the clauses joined by AND at the top level that have a parameter;
//   3. checks the whole query on each row (so OR, NOT and comparisons on properties and answers
//      mean the same thing on every kind), sorts (ORDER BY, else the first column), builds cells.
// Issues are the one exception: the issue query language compiles to Task searches as it always
// has (src/query.ts), sorted by the server; `in this space` works there too.
import { CS_WIKI } from "../wiki/model";
import { homeUnitOf, EXT, SYS_SPACE_KEY, PRIORITIES, CS_KIND, fieldKey, resolutionName, stateOf, statusLabel, taskSpaceId, taskToIssue, typeName, type Issue, type Tracker } from "../model";
import { compileQuery, findField, parseQuery, pushNot, relDate, issueSearchPath, type Clause, type Node } from "../query";
import { CAT_EXT_GROUP } from "../connectathon/model";
import { propKey, propSystem, propsOf, propSortKey, propToken, type PropValue } from "./properties";
import { actionsOf, ownerSystem } from "./checklist";
import { EMBED_KINDS, MAX_COUNTED, MAX_COUNTS, MAX_ROWS, countSpec, isEmbedKind, storedTarget, type CountSpec, type Embed, type EmbedKind, type PageLink } from "./model";
import { FIELDS as ISSUE_FIELDS } from "../querySuggest";

// ---------- context ----------
export interface ResolveSpace { homeUnit?: string; id: string; key: string; name: string; raw?: any }
export interface ResolveUser { id: string; name: string; login?: string }
export interface ResolveCtx {
  nativeFilter?: boolean;
  /** The page the list is on: its id, its space (Group id) and its stored resolutions. */
  page?: { id: string; space?: string; links?: PageLink[] };
  spaces: ResolveSpace[];
  /** Every tracker (issue lists: `tracker = FHIR`, workflow names, custom fields). */
  trackers: Tracker[];
  users: ResolveUser[];
  /** Who is looking (`me`, currentUser()). */
  me?: string;
}
/** Reads as the viewer: GET a FHIR path (relative to the base), returning the JSON. */
export interface IO {
  get(path: string): Promise<any>;
  /** Direct HAPI readers implement the proxy operation locally. */
  union?(branches: string[], sort: string, count: number): Promise<any>;
}

/** Every result of a search, following next links, up to `max` resources (and whether there were more). */
export async function fetchAll(io: IO, path: string, max = MAX_ROWS): Promise<{ resources: any[]; more: boolean }> {
  const out: any[] = [];
  let b = await io.get(path);
  for (let pages = 0; ; pages++) {
    for (const e of b?.entry || []) if (isSearchMatch(e)) out.push(e.resource);
    const next = b?.link?.find((l: any) => l.relation === "next")?.url;
    if (!next || out.length >= max || pages > 10) return { resources: out.slice(0, max), more: Boolean(next) || out.length > max };
    b = await io.get(next.replace(/^.*?\/fhir\/?/, ""));
  }
}

// ---------- people ----------
const squash = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, "");
/** @login, a whole name, an id, `me` or currentUser() -> Practitioner id. */
export function personLookup(users: ResolveUser[], me?: string) {
  const by = new Map<string, string>();
  for (const u of users) {
    by.set(u.id.toLowerCase(), u.id);
    if (u.login) by.set(u.login.toLowerCase(), u.id);
    if (!/\s/.test(u.name)) by.set(u.name.toLowerCase(), u.id);
  }
  return (s: string): string | undefined => {
    const v = s.trim().replace(/^@/, "").replace(/^Practitioner\//, "");
    if (/^(me|currentuser\(\))$/i.test(v)) return me || undefined;
    return by.get(v.toLowerCase()) ?? users.find((u) => u.name.toLowerCase() === v.toLowerCase() || squash(u.name) === squash(v))?.id;
  };
}

// ---------- the list kinds ----------
type Resolver = "space" | "person" | "page" | "template" | "form" | "bool";
export interface FieldDef {
  name: string; hint: string; ops: string[];
  /** How a value in the query resolves before matching (a space key to its Group id, …). */
  resolve?: Resolver;
  /** The search parameter it narrows with at the top level (given the resolved values). */
  param?: (op: string, values: string[]) => string | undefined;
}
export interface ColumnDef { id: string; label: string; hint: string }
/** What a row names, for count columns (`row`, `row.<field>`): a space, a person, a page, a form… */
export type RefType = "space" | "person" | "page" | "form" | "response" | "issue";
/** One thing a row names: its id (a form's canonical url too). */
export interface Ref { type: RefType; id: string; url?: string }
/** The type of reference each resolver takes (what `row.<field>` must name to be compared with it). */
const REF_OF: Partial<Record<Resolver, RefType>> = { space: "space", person: "person", page: "page", template: "page", form: "form" };
export interface KindDef {
  kind: EmbedKind; resourceType: string; noun: string; plural: string;
  fields: FieldDef[]; columns: ColumnDef[]; defaults: string[];
  /** In a count column, `row` is the row itself (`self`) and `row.<name>` one of `refs`. */
  row: { self: RefType; refs: { name: string; type: RefType; hint: string }[] };
  /** What other field and column names mean: a page property (pages), a question's text (responses). */
  free?: "property" | "answer" | "field";
  /** Two fields that narrow together with one parameter when both are given (= or IN) at the top level. */
  pair?: { fields: [string, string]; param: (a: string[], b: string[]) => string };
}
const EQ = ["=", "!=", "in", "not in"], DATE = [">=", "<=", ">", "<", "="];
const enc = (v: string) => encodeURIComponent(v).replace(/%2C/g, ",").replace(/%7C/g, "|").replace(/%2F/g, "/").replace(/%3A/g, ":");
/** Escape FHIR search parameter special characters (\, $, |, ,) in literal values such as page/form titles. */
const encLit = (v: string) => encodeURIComponent(v.replace(/[\\$|,]/g, "\\$&")).replace(/%2C/g, ",");
const PREFIX: Record<string, string> = { ">=": "ge", "<=": "le", ">": "gt", "<": "lt", "=": "eq" };
const isEq = (op: string) => op === "=" || op === "in";
const dateParam = (name: string) => (op: string, v: string[]) => (PREFIX[op] ? `${name}=${PREFIX[op]}${relDate(v[0])}` : undefined);
const eqParam = (name: string, map: (v: string) => string = (v) => v) => (op: string, v: string[]) => (isEq(op) ? `${name}=${v.map((x) => enc(map(x))).join(",")}` : undefined);
const titleParam = (name: string) => (op: string, v: string[]) => (op === "~" ? `${name}:contains=${encLit(v[0])}` : op === "=" ? `${name}:exact=${encLit(v[0])}` : undefined);

/** The page-relative scopes, on every kind that lists pages or what is on them. */
const PAGE_SCOPES: FieldDef[] = [
  { name: "space", hint: "Space key, or `in this space`", ops: EQ, resolve: "space", param: eqParam("subject", (id) => `Group/${id}`) },
  { name: "under", hint: "Child pages of a page (`under this page`, `under \"Title\"`)", ops: ["=", "!="], resolve: "page", param: eqParam("parent-page", (id) => `Composition/${id}`) },
  { name: "template", hint: "Pages made from a template (`from template \"Name\"`)", ops: ["=", "!="], resolve: "template", param: (op, v) => (op === "=" && v.length === 1 ? `from-template:below=${enc(`Composition/${v[0]}/_history/`)}` : undefined) },
];

export const LIST_KINDS: Record<EmbedKind, KindDef> = {
  issues: {
    kind: "issues", resourceType: "Task", noun: "issue", plural: "issues", free: "field",
    fields: [], // the issue query language's own fields (src/querySuggest.ts FIELDS), plus the trackers' fields
    columns: [
      { id: "key", label: "Key", hint: "Issue key" }, { id: "summary", label: "Summary", hint: "Task.description" },
      { id: "status", label: "Status", hint: "Workflow state" }, { id: "tracker", label: "Tracker", hint: "Its tracker's key" }, { id: "assignee", label: "Assignee", hint: "Task.owner" },
      { id: "reporter", label: "Reporter", hint: "Task.requester" }, { id: "priority", label: "Priority", hint: "Task.priority" },
      { id: "type", label: "Type", hint: "Issue type" }, { id: "due", label: "Due", hint: "Due date" },
      { id: "updated", label: "Updated", hint: "Last change" }, { id: "created", label: "Created", hint: "Task.authoredOn" },
      { id: "labels", label: "Labels", hint: "Labels" }, { id: "resolution", label: "Resolution", hint: "How it ended" },
      { id: "responsible", label: "Responsible group", hint: "Official home of the assigned group" },
      { id: "space", label: "Space", hint: "Legacy issue space" },
    ],
    defaults: ["key", "summary", "assignee", "status"],
    row: { self: "issue", refs: [{ name: "space", type: "space", hint: "The issue's space" }, { name: "assignee", type: "person", hint: "Task.owner" }, { name: "reporter", type: "person", hint: "Task.requester" }] },
  },
  pages: {
    kind: "pages", resourceType: "Composition", noun: "page", plural: "pages", free: "property",
    fields: [
      ...PAGE_SCOPES,
      { name: "title", hint: "Page title", ops: ["=", "!=", "~"], param: titleParam("title") },
      { name: "text", hint: "Words anywhere in the page (full text)", ops: ["~"], param: (op, v) => (op === "~" ? `_text=${enc(v[0])}` : undefined) },
      { name: "updated", hint: "Last edited (Composition.date: the last publish; for a ported page, its last edit at the source)", ops: DATE, param: dateParam("date") },
      { name: "links", hint: "Pages that link to or show a page (`links = \"Title\"`, `links = row`)", ops: ["=", "!="], resolve: "page", param: eqParam("link-target", (id) => `Composition/${id}`) },
    ],
    columns: [
      { id: "title", label: "Title", hint: "Page title" }, { id: "space", label: "Space", hint: "The page's space" },
      { id: "updated", label: "Updated", hint: "Last edited (Composition.date)" }, { id: "updated by", label: "Updated by", hint: "Who published the last edit (for a ported page, its last editor at the source)" },
      { id: "parent", label: "Parent", hint: "The page it sits under" },
    ],
    defaults: ["title", "updated"],
    row: { self: "page", refs: [
      { name: "space", type: "space", hint: "The page's space" }, { name: "parent", type: "page", hint: "The page it sits under" },
      { name: "template", type: "page", hint: "The template it was made from" }, { name: "publisher", type: "person", hint: "Who published this version" },
      { name: "<people property>", type: "person", hint: "A property of type people (row.Leads)" },
    ] },
  },
  actions: {
    kind: "actions", resourceType: "Composition", noun: "action item", plural: "action items",
    fields: [
      { name: "owner", hint: "Whose item (@login, or me)", ops: EQ, resolve: "person", param: eqParam("action-owner", (id) => `Practitioner/${id}`) },
      { name: "done", hint: "true or false", ops: ["="], resolve: "bool", param: eqParam("action-done") },
      { name: "due", hint: "Due date (by …)", ops: [...DATE, "is EMPTY", "is not EMPTY"] },
      { name: "text", hint: "Words in the item", ops: ["~"] },
      { name: "page", hint: "The page's title", ops: ["=", "~"] },
      { name: "pageid", hint: "Exact page ID, independent of title and location", ops: ["=", "in"], param: eqParam("_id") },
      { name: "branch", hint: "A page ID and its descendants, including the page itself", ops: ["=", "in"], param: eqParam("_id") },
      { name: "label", hint: "Any exact label on the source page", ops: EQ },
      ...PAGE_SCOPES,
    ],
    columns: [
      { id: "item", label: "Item", hint: "The checklist line" }, { id: "owner", label: "Owner", hint: "Who it is for" },
      { id: "due", label: "Due", hint: "by <date>" }, { id: "page", label: "Page", hint: "Where it is written" },
      { id: "done", label: "Done", hint: "Ticked or not" }, { id: "space", label: "Space", hint: "The page's space" },
    ],
    defaults: ["item", "owner", "due", "page"],
    row: { self: "page", refs: [{ name: "owner", type: "person", hint: "Whose item" }, { name: "page", type: "page", hint: "Where it is written" }, { name: "space", type: "space", hint: "The page's space" }] },
    pair: { fields: ["owner", "done"], param: (owners, done) => `action-owner-done=${owners.flatMap((o) => done.map((d) => enc(`${ownerSystem(o)}|${d}`))).join(",")}` },
  },
  responses: {
    kind: "responses", resourceType: "QuestionnaireResponse", noun: "response", plural: "responses", free: "answer",
    fields: [
      { name: "form", hint: "Form, by name", ops: EQ, resolve: "form", param: eqParam("questionnaire") },
      { name: "page", hint: "Page this response is about", ops: EQ, resolve: "page", param: eqParam("subject", (id) => `Composition/${id}`) },
      { name: "space", hint: "Space key (the response's subject or its form's space)", ops: EQ, resolve: "space" },
      { name: "author", hint: "Who answered", ops: EQ, resolve: "person", param: eqParam("author", (id) => `Practitioner/${id}`) },
      { name: "status", hint: "in-progress, completed, amended", ops: EQ, param: eqParam("status", (v) => v.toLowerCase()) },
      { name: "submitted", hint: "QuestionnaireResponse.authored", ops: DATE, param: dateParam("authored") },
    ],
    columns: [
      { id: "author", label: "Author", hint: "Who answered" }, { id: "form", label: "Form", hint: "The form" },
      { id: "status", label: "Status", hint: "Response status" }, { id: "submitted", label: "Submitted", hint: "When" },
    ],
    defaults: ["author", "submitted"],
    row: { self: "response", refs: [{ name: "author", type: "person", hint: "Who answered" }, { name: "form", type: "form", hint: "The form" }, { name: "space", type: "space", hint: "The response's subject" }] },
  },
  forms: {
    kind: "forms", resourceType: "Questionnaire", noun: "form", plural: "forms",
    fields: [
      { name: "title", hint: "Form title", ops: ["=", "!=", "~"], param: titleParam("title") },
      { name: "space", hint: "Space key", ops: EQ, resolve: "space" },
      { name: "status", hint: "draft, active, retired", ops: EQ, param: eqParam("status", (v) => v.toLowerCase()) },
      { name: "owner", hint: "Who owns it", ops: EQ, resolve: "person" },
      { name: "updated", hint: "Last change (meta.lastUpdated)", ops: DATE, param: dateParam("_lastUpdated") },
    ],
    columns: [
      { id: "title", label: "Title", hint: "Form title" }, { id: "space", label: "Space", hint: "The form's space" },
      { id: "status", label: "Status", hint: "draft, active, retired" }, { id: "owner", label: "Owner", hint: "Who owns it" },
      { id: "version", label: "Version", hint: "Questionnaire.version" }, { id: "updated", label: "Updated", hint: "Last change" },
    ],
    defaults: ["title", "status", "owner"],
    row: { self: "form", refs: [{ name: "space", type: "space", hint: "The form's space" }, { name: "owner", type: "person", hint: "Who owns it" }] },
  },
  people: {
    kind: "people", resourceType: "Practitioner", noun: "person", plural: "people",
    fields: [
      { name: "name", hint: "Name", ops: ["=", "~"], param: (op, v) => (op === "~" ? `name:contains=${enc(v[0])}` : undefined) },
      { name: "login", hint: "GitHub login", ops: EQ },
      { name: "space", hint: "Members of a space", ops: EQ, resolve: "space" },
      { name: "role", hint: "A member role in their spaces (lead)", ops: EQ },
    ],
    columns: [
      { id: "name", label: "Name", hint: "Practitioner.name" }, { id: "login", label: "Login", hint: "GitHub login" },
      { id: "email", label: "Email", hint: "Practitioner.telecom" }, { id: "organization", label: "Organization", hint: "As written on its source page" },
    ],
    defaults: ["name", "organization"],
    row: { self: "person", refs: [{ name: "space", type: "space", hint: "The spaces they are a member of" }] },
  },
};

// ---------- result ----------
export interface Cell {
  text: string;
  kind?: "title" | "key" | "people" | "date" | "datetime" | "status" | "link" | "number" | "done" | "count";
  href?: string; people?: string[]; date?: string; done?: boolean;
  /** A property that does not fit its declared type, or a soft warning (outside its window). */
  problem?: string; warning?: boolean;
  sort: string | number;
}
export interface Row { id: string; ref: string; href: string; cells: Record<string, Cell>; done?: boolean }
export interface Column { id: string; label: string; count?: CountSpec }
export interface Result {
  followed?: { id: string; title: string; version: string; query: string };
  kind: EmbedKind; columns: Column[]; rows: Row[];
  /** How many matched (when known), and whether the list was cut at MAX_ROWS. */
  total: number; truncated: boolean; approximate?: boolean;
  /** The FHIR searches run, for the header. */
  searches: string[];
  /** Why the list could not be shown (an error in the query), or notes (unknown columns). */
  error?: string; notes: string[];
}

const cell = (text: string, extra: Partial<Cell> = {}): Cell => ({ text, sort: extra.sort ?? text.toLowerCase(), ...extra });
const none = cell("—", { sort: "" });
/** A date or a window (`-30d`) as a day, or the value as written when it is neither (a comparison on a text property). */
const relDay = (v: string): string => { try { return relDate(v); } catch { return v; } };
const fmtDay = (iso?: string) => iso?.slice(0, 10) ?? "";
const userName = (ctx: ResolveCtx, id?: string) => (id ? ctx.users.find((u) => u.id === id)?.name ?? id : "");
const peopleCell = (ctx: ResolveCtx, ids: string[]) => (ids.length ? cell(ids.map((id) => userName(ctx, id)).join(", "), { kind: "people", people: ids }) : none);
const dateCell = (iso?: string, kind: "date" | "datetime" = "date") => (iso ? cell(iso.length > 10 && kind === "datetime" ? iso : fmtDay(iso), { kind, date: iso, sort: iso }) : none);

function propCell(ctx: ResolveCtx, v?: PropValue): Cell {
  if (!v || !v.text) return none;
  const flag = v.problem ? { problem: v.problem, warning: v.warning } : {};
  if (!v.ok) return cell(v.text, { ...flag, sort: propSortKey(v) });
  switch (v.type) {
    case "people": return { ...peopleCell(ctx, v.people ?? []), ...flag };
    case "date": case "date-time": return v.date ? cell(v.date.length > 10 ? v.text : v.date, { kind: v.date.length > 10 ? "datetime" : "date", date: v.date, sort: v.date, ...flag }) : none;
    case "status": return cell(v.choice ?? v.text, { kind: "status", ...flag });
    case "link": return cell(v.link?.label ?? v.text, { kind: "link", href: v.link?.url, ...flag });
    case "number": return cell(v.text, { kind: "number", sort: v.number ?? 0, ...flag });
    default: return cell(v.choice ?? v.text, flag);
  }
}

// ---------- the engine ----------
/** What a field means on one row: tokens for = and IN (resolved ids, lower-cased words), texts for ~, dates and numbers for comparisons. */
interface Values { exact?: string[]; tokens: string[]; texts?: string[]; dates?: string[]; numbers?: number[] }
const V = (tokens: (string | undefined)[], extra: Omit<Values, "tokens"> = {}): Values => ({ tokens: tokens.filter((t): t is string => Boolean(t)).map((t) => t.toLowerCase()), ...extra });
const words = (s?: string): Values => V([propToken(s ?? "")], { texts: [s ?? ""] });

/** One row of a kind, before cells: its link, what each field means on it (undefined: applied by the search), each column's cell. */
interface Source {
  id: string; ref: string; href: string; done?: boolean; values(field: string): Values | undefined; cell(col: Column): Cell;
  /** What the row names, for count columns: itself (no field), or `row.<field>` (KindDef.row). */
  refs(field?: string): Ref[];
}
const refs = (type: RefType, ids: (string | undefined)[]): Ref[] => ids.filter((x): x is string => Boolean(x)).map((id) => ({ type, id }));

function check(n: Node | null, src: Source, resolved: Map<Clause, string[]>): boolean {
  if (!n) return true;
  if (n.kind === "and") return n.items.every((x) => check(x, src, resolved));
  if (n.kind === "or") return n.items.some((x) => check(x, src, resolved));
  if (n.kind === "not") return !check(n.item, src, resolved);
  if (n.kind !== "clause") return true;
  const v = src.values(n.field);
  if (!v) return true;
  const want = (resolved.get(n) ?? n.values).map((x) => x.toLowerCase());
  if (v.exact) {
    const matched = (resolved.get(n) ?? n.values).some(w => v.exact!.includes(n.field==="label"?w.toLowerCase():w));
    return isEq(n.op) ? matched : !matched;
  }
  const hit = () => want.some((w) => v.tokens.includes(w) || v.tokens.includes(propToken(w)) || (v.dates ?? []).some((d) => d.slice(0, 10) === w));
  const empty = !v.tokens.length && !(v.texts ?? []).some(Boolean) && !(v.dates ?? []).some(Boolean);
  switch (n.op) {
    case "=": case "in": return hit();
    case "!=": case "not in": return !hit();
    case "~": return (v.texts ?? []).some((t) => t.toLowerCase().includes(String(n.values[0]).toLowerCase()));
    case "is empty": return empty;
    case "is not empty": return !empty;
    default: {
      const cmp = (a: string | number, b: string | number) => (n.op === ">=" ? a >= b : n.op === "<=" ? a <= b : n.op === ">" ? a > b : a < b);
      if ((v.numbers ?? []).length && !Number.isNaN(Number(n.values[0]))) return v.numbers!.some((x) => cmp(x, Number(n.values[0])));
      const day = relDay(n.values[0]);
      return (v.dates ?? []).some((d) => Boolean(d) && cmp(d.slice(0, 10), day));
    }
  }
}

const topClauses = (n: Node | null): Clause[] => (!n ? [] : n.kind === "clause" ? [n] : n.kind === "and" ? n.items.flatMap((x) => (x.kind === "clause" ? [x] : [])) : []);
const clausesOf = (n: Node | null): Clause[] => (!n ? [] : n.kind === "clause" ? [n] : n.kind === "not" ? clausesOf(n.item) : n.items.flatMap(clausesOf));

async function resolveValue(how: Resolver, v: string, ctx: ResolveCtx, io: IO): Promise<string> {
  switch (how) {
    case "space": {
      const s = v === "this space" ? ctx.spaces.find((x) => x.id === ctx.page?.space) : ctx.spaces.find((x) => x.key.toLowerCase() === v.toLowerCase() || x.id === v || x.name.toLowerCase() === v.toLowerCase());
      if (!s) throw new Error(v === "this space" ? "“in this space” needs a page in a space" : `No space “${v}”`);
      return s.id;
    }
    case "person": { const id = personLookup(ctx.users, ctx.me)(v); if (!id) throw new Error(/^(me|currentuser\(\))$/i.test(v) ? "“me” needs an account" : `No account “${v}”`); return id; }
    case "bool": if (!/^(true|false)$/i.test(v)) throw new Error(`Use true or false (got “${v}”)`); return v.toLowerCase();
    case "page": {
      if (v === "this page") { if (!ctx.page?.id) throw new Error("“under this page” needs a page"); return ctx.page.id; }
      const ps = (await fetchAll(io, `Composition?type=${enc(`${CS_WIKI}|wiki-page`)}&title:exact=${encLit(v)}&status=final,amended&category:not=archived&_elements=id,subject&_count=20`, 20)).resources;
      if (!ps.length) throw new Error(`No page “${v}”`);
      return (ps.find((p) => p.subject?.reference === `Group/${ctx.page?.space}`) ?? ps[0]).id;
    }
    case "template": {
      const stored = storedTarget(ctx.page?.links ?? [], "names", v);
      if (stored?.startsWith("Composition/")) return stored.slice(12);
      const ts = (await fetchAll(io, `Composition?type=${enc(`${CS_WIKI}|wiki-template`)}&title:exact=${encLit(v)}&_elements=id,subject,extension&_count=20`, 20)).resources.filter((c) => !(c.extension || []).some((x: any) => x.url?.endsWith("/draft-of")));
      if (!ts.length) throw new Error(`No template “${v}”`);
      return (ts.find((t) => t.subject?.reference === `Group/${ctx.page?.space}`) ?? ts[0]).id;
    }
    case "form": {
      const stored = storedTarget(ctx.page?.links ?? [], "names", v);
      if (stored?.startsWith("Questionnaire/")) { const q = await io.get(stored); if (q?.url) return q.url; }
      const qs = (await fetchAll(io, `Questionnaire?title:exact=${encLit(v)}&_elements=id,url,useContext&_count=50`, 50)).resources;
      if (!qs.length) throw new Error(`No form “${v}”`);
      return (qs.find((q) => (q.useContext || []).some((u: any) => u.valueReference?.reference === `Group/${ctx.page?.space}`)) ?? qs[0]).url;
    }
  }
}

function columnsFor(e: Embed, def: KindDef): { columns: Column[]; notes: string[] } {
  const names = e.show?.length ? e.show : def.defaults;
  const notes: string[] = [];
  const columns: Column[] = [];
  let counts = 0;
  for (const n of names) {
    const known = def.columns.find((c) => c.id === n.toLowerCase() || c.label.toLowerCase() === n.toLowerCase());
    const count = countSpec(n);
    if (count) {
      if (++counts > MAX_COUNTS) { notes.push(`At most ${MAX_COUNTS} count columns in one list; “${n}” is not shown`); continue; }
      const label = countLabel(count, columns);
      columns.push({ id: `count:${counts}`, label, count });
    } else if (known) columns.push({ id: known.id, label: known.label });
    else if (def.free === "property") columns.push({ id: `property:${propKey(n)}`, label: n });
    else if (def.free === "answer") columns.push({ id: `answer:${n.toLowerCase()}`, label: n });
    else if (def.free === "field") columns.push({ id: `field:${fieldKey(n)}`, label: n });
    else notes.push(`Unknown column “${n}”; try ${def.columns.map((c) => c.id).join(", ")}`);
  }
  return { columns, notes };
}

function sortRows(rows: Row[], order: { field: string; dir: "asc" | "desc" }[], columns: Column[], def: KindDef) {
  const keys = order.length ? order : columns.length ? [{ field: columns[0].id, dir: "asc" as const }] : [];
  const colId = (f: string) => columns.find((c) => c.id === f || c.label.toLowerCase() === f.toLowerCase())?.id ?? (def.columns.some((c) => c.id === f) ? f : def.free === "property" ? `property:${propKey(f)}` : f);
  return rows.sort((a, b) => {
    for (const o of keys) {
      const id = colId(o.field);
      const x = a.cells[id]?.sort ?? "", y = b.cells[id]?.sort ?? "";
      if (x === y) continue;
      if (x === "") return 1; // empty last, whichever way
      if (y === "") return -1;
      return (x < y ? -1 : 1) * (o.dir === "desc" ? -1 : 1);
    }
    return 0;
  });
}

// ---------- each kind's rows ----------
const pageExt = (c: any, suffix: string) => (c.extension || []).find((x: any) => x.url?.endsWith(suffix));
const isDraftC = (c: any) => Boolean(pageExt(c, "/draft-of"));
function pageBits(c: any, ctx: ResolveCtx) {
  const sid = c.subject?.reference?.replace(/^Group\//, "");
  const space = ctx.spaces.find((s) => s.id === sid);
  const home = (c.category || []).some((cc: any) => cc.coding?.some((x: any) => x.code === "home"));
  return {
    sid, space, href: home && space ? `/s/${space.key}` : `/pages/${c.id}`, title: home && space ? space.name : c.title ?? "",
    parent: pageExt(c, "/parent-page")?.valueReference?.reference?.replace(/^Composition\//, "") as string | undefined,
    template: /^Composition\/([^/]+)\//.exec(pageExt(c, "/from-template")?.valueUri ?? "")?.[1],
  };
}
function pageScopeValues(field: string, b: ReturnType<typeof pageBits>): Values | undefined {
  if (field === "space") return V([b.sid, b.space?.key]);
  if (field === "under") return V([b.parent]);
  if (field === "template") return V([b.template]);
  return undefined;
}
/** A page's properties, as the proxy stamped them (src/blocks/stamp.ts; scripts/migrate-page-blocks.ts stamps older pages). */
const pageProps = (c: any): PropValue[] => propsOf(c);

function pageSources(c: any, ctx: ResolveCtx): Source[] {
  const b = pageBits(c, ctx);
  const props = pageProps(c);
  const prop = (label: string) => props.find((p) => p.key === propKey(label));
  const publisher = (c.attester || []).find((a: any) => a.mode === "official")?.party?.reference?.replace(/^Practitioner\//, "");
  // The pages it links to or shows (stamped issue-link extensions), for `links = …`.
  const linkTargets = (c.extension || []).filter((e: any) => e.url === EXT.link && ["links to", "transcludes"].includes(e.extension?.find((x: any) => x.url === "type")?.valueCode))
    .map((e: any) => e.extension?.find((x: any) => x.url === "target")?.valueReference?.reference).filter((r: any) => r?.startsWith("Composition/")).map((r: string) => r.slice(12));
  return [{
    id: c.id, ref: `Composition/${c.id}`, href: b.href,
    refs(field) {
      switch (field?.toLowerCase()) {
        case undefined: return refs("page", [c.id]);
        case "space": return refs("space", [b.sid]);
        case "parent": case "under": return refs("page", [b.parent]);
        case "template": return refs("page", [b.template]);
        case "publisher": return refs("person", [publisher]);
        default: return refs("person", prop(field!)?.people ?? []);
      }
    },
    values(field) {
      const scope = pageScopeValues(field, b);
      if (scope) return scope;
      if (field === "title") return words(c.title);
      if (field === "updated") return V([], { dates: [c.date ?? c.meta?.lastUpdated ?? ""] });
      if (field === "text") return undefined; // full text: applied by the search
      if (field === "links") return V(linkTargets);
      const p = prop(field);
      if (!p) return V([]);
      // Undeclared (text) values still compare as dates or numbers when they look like one.
      const date = p.date ?? (/^\d{4}-\d{2}-\d{2}/.test(p.text) ? p.text.slice(0, 10) : undefined);
      const num = p.number ?? (/^-?\d+(\.\d+)?$/.test(p.text) ? Number(p.text) : undefined);
      return V(p.people?.length ? p.people : [...p.index, propToken(p.choice ?? p.text)], { texts: [p.text], dates: date ? [date] : [], numbers: num != null ? [num] : [] });
    },
    cell(col) {
      switch (col.id) {
        case "title": return cell(b.title, { kind: "title", href: b.href });
        case "space": return b.space ? cell(b.space.key, { href: `/s/${b.space.key}` }) : none;
        case "updated": return dateCell(c.date ?? c.meta?.lastUpdated);
        case "updated by": return peopleCell(ctx, publisher ? [publisher] : []);
        case "parent": return b.parent ? cell(b.parent, { href: `/pages/${b.parent}` }) : none;
        default: return col.id.startsWith("property:") ? propCell(ctx, prop(col.label)) : none;
      }
    },
  }];
}

/** An action item's words without the handles and the "by <date>" (owner and due have their columns). */
export const itemWords = (text: string) => text.replace(/\s+(?:by|due)\s+\S.*$/i, "").replace(/(^|\s)@[A-Za-z0-9][\w-]*/g, "$1").replace(/\s+/g, " ").trim() || text;

function actionSources(c: any, ctx: ResolveCtx): Source[] {
  const b = pageBits(c, ctx);
  const labels = pageProps(c).filter(p=>p.key==="labels").flatMap(p=>p.text.split(",").map(s=>s.trim()));
  return actionsOf(c).map((a) => ({
    id: `${c.id}#${a.id}`, ref: `Composition/${c.id}`, href: b.href, done: a.done,
    refs(field) {
      switch (field?.toLowerCase()) {
        case undefined: case "page": return refs("page", [c.id]);
        case "owner": return refs("person", [a.owner]);
        case "space": return refs("space", [b.sid]);
        default: return [];
      }
    },
    values(field) {
      const scope = pageScopeValues(field, b);
      if (scope) return scope;
      if (field === "owner") return V([a.owner]);
      if (field === "done") return V([String(a.done)]);
      if (field === "due") return V([], { dates: a.due ? [a.due] : [] });
      if (field === "text") return V([], { texts: [a.text] });
      if (field === "page") return words(b.title);
      if (field === "branch" || field === "pageid") return V([c.id], { exact:[c.id] });
      if (field === "label") return V(labels, { exact:labels.map(x=>x.toLowerCase()) });
      return V([]);
    },
    cell(col) {
      switch (col.id) {
        case "item": return cell(itemWords(a.text), { kind: "title", href: b.href, done: a.done });
        case "owner": return peopleCell(ctx, a.owner ? [a.owner] : []);
        case "due": return dateCell(a.due);
        case "page": return cell(b.title, { href: b.href });
        case "done": return cell(a.done ? "Done" : "Open", { kind: "done", done: a.done, sort: a.done ? 1 : 0 });
        case "space": return b.space ? cell(b.space.key, { href: `/s/${b.space.key}` }) : none;
        default: return none;
      }
    },
  }));
}

function answerTexts(qr: any, question: string): string[] {
  const q = question.trim().toLowerCase();
  const out: string[] = [];
  const walk = (items: any[] = []) => {
    for (const it of items) {
      if ((it.text ?? "").trim().toLowerCase() === q || it.linkId?.toLowerCase() === q) {
        for (const a of it.answer || []) {
          const v = a.valueCoding ? a.valueCoding.display ?? a.valueCoding.code : a.valueString ?? a.valueBoolean ?? a.valueInteger ?? a.valueDecimal ?? a.valueDate ?? a.valueDateTime ?? a.valueUri ?? a.valueReference?.display ?? a.valueReference?.reference;
          if (v != null && v !== "") out.push(String(v));
        }
      }
      walk(it.item);
      for (const a of it.answer || []) walk(a.item);
    }
  };
  walk(qr.item);
  return out;
}

function responseSources(qr: any, ctx: ResolveCtx, forms: any[]): Source[] {
  const url = (qr.questionnaire ?? "").split("|")[0];
  const f = forms.find((q) => canonicalOf(q) === qr.questionnaire);
  const author = qr.author?.reference?.replace(/^Practitioner\//, "");
  const spaceIds = [qr.subject?.reference?.replace(/^Group\//, ""), ...(f?.useContext || []).map((u: any) => u.valueReference?.reference?.replace(/^Group\//, ""))];
  return [{
    id: qr.id, ref: `QuestionnaireResponse/${qr.id}`, href: `/responses/${qr.id}`,
    refs(field) {
      switch (field?.toLowerCase()) {
        case undefined: return refs("response", [qr.id]);
        case "author": return refs("person", [author]);
        case "form": return url ? [{ type: "form", id: f?.id ?? url, url }] : [];
        case "page": return refs("page", [qr.subject?.reference?.startsWith("Composition/") ? qr.subject.reference.slice(12) : undefined]);
        case "space": return refs("space", [qr.subject?.reference?.startsWith("Group/") ? qr.subject.reference.slice(6) : undefined]);
        default: return [];
      }
    },
    values(field) {
      if (field === "page") return V([qr.subject?.reference?.startsWith("Composition/") ? qr.subject.reference.slice(12) : undefined]);
      if (field === "form") return V([url], { texts: [f?.title ?? ""] });
      if (field === "author") return V([author], { texts: [userName(ctx, author)] });
      if (field === "status") return V([qr.status]);
      if (field === "submitted") return V([], { dates: [qr.authored ?? ""] });
      if (field === "space") return V(spaceIds);
      const a = answerTexts(qr, field);
      return V(a.map(propToken), { texts: a, dates: a.filter((x) => /^\d{4}-\d{2}-\d{2}/.test(x)), numbers: a.map(Number).filter((x) => Number.isFinite(x)) });
    },
    cell(col) {
      switch (col.id) {
        case "author": return author ? peopleCell(ctx, [author]) : cell(qr.author?.display ?? "Anonymous");
        case "form": return cell(f?.title ?? url, { href: f ? `/forms/${f.id}` : undefined });
        case "status": return cell(qr.status ?? "", { kind: "status", done: qr.status === "completed" || qr.status === "amended" });
        case "submitted": return dateCell(qr.authored);
        default: { const a = answerTexts(qr, col.label); return a.length ? cell(a.join(", ")) : none; }
      }
    },
  }];
}

function formSources(q: any, ctx: ResolveCtx): Source[] {
  const sid = (q.useContext || []).find((u: any) => u.valueReference?.reference?.startsWith("Group/"))?.valueReference.reference.slice(6);
  const space = ctx.spaces.find((s) => s.id === sid);
  const owner = (q.extension || []).find((x: any) => x.url?.endsWith("/form-owner"))?.valueReference?.reference?.replace(/^Practitioner\//, "");
  return [{
    id: q.id, ref: `Questionnaire/${q.id}`, href: `/forms/${q.id}`,
    refs(field) {
      switch (field?.toLowerCase()) {
        case undefined: return [{ type: "form", id: q.id, url: q.url ?? q.id }];
        case "space": return refs("space", [sid]);
        case "owner": return refs("person", [owner]);
        default: return [];
      }
    },
    values(field) {
      if (field === "title") return words(q.title);
      if (field === "space") return V([sid, space?.key]);
      if (field === "status") return V([q.status]);
      if (field === "owner") return V([owner], { texts: [userName(ctx, owner)] });
      if (field === "updated") return V([], { dates: [q.meta?.lastUpdated ?? ""] });
      return V([]);
    },
    cell(col) {
      switch (col.id) {
        case "title": return cell(q.title || q.name || q.id, { kind: "title", href: `/forms/${q.id}` });
        case "space": return space ? cell(space.key, { href: `/s/${space.key}` }) : none;
        case "status": return cell(q.status ?? "", { kind: "status", done: q.status === "retired" });
        case "owner": return peopleCell(ctx, owner ? [owner] : []);
        case "version": return cell(q.version ?? "1", { sort: parseInt(q.version ?? "1") || 1 });
        case "updated": return dateCell(q.meta?.lastUpdated);
        default: return none;
      }
    },
  }];
}

function personSources(p: any, ctx: ResolveCtx): Source[] {
  const name = p.name?.[0]?.text ?? ([p.name?.[0]?.given?.join(" "), p.name?.[0]?.family].filter(Boolean).join(" ") || p.id);
  const login = (p.extension || []).find((x: any) => x.url === EXT.githubLogin)?.valueString;
  const memberships = ctx.spaces.flatMap((s) => (s.raw?.member || []).filter((m: any) => m.entity?.reference === `Practitioner/${p.id}`).map((m: any) => ({ s, roles: (m.extension || []).filter((x: any) => x.url === CAT_EXT_GROUP.memberRole).map((x: any) => x.valueCode as string) })));
  return [{
    id: p.id, ref: `Practitioner/${p.id}`, href: `/issues?q=${encodeURIComponent(`assignee = ${login ?? p.id} ORDER BY updated DESC`)}`,
    refs(field) {
      switch (field?.toLowerCase()) {
        case undefined: return refs("person", [p.id]);
        case "space": return refs("space", memberships.map((m) => m.s.id));
        default: return [];
      }
    },
    values(field) {
      if (field === "name") return words(name);
      if (field === "login") return V([login]);
      if (field === "space") return V(memberships.flatMap((m) => [m.s.id, m.s.key]));
      if (field === "role") return V(memberships.flatMap((m) => m.roles));
      return V([]);
    },
    cell(col) {
      switch (col.id) {
        case "name": return cell(name, { kind: "people", people: [p.id] });
        case "login": return login ? cell(`@${login}`) : none;
        case "email": { const m = (p.telecom || []).find((x: any) => x.system === "email")?.value; return m ? cell(m, { kind: "link", href: `mailto:${m}` }) : none; }
        case "organization": { const o = (p.extension || []).find((x: any) => x.url === CAT_EXT_GROUP.organizationName)?.valueString; return o ? cell(o) : none; }
        default: return none;
      }
    },
  }];
}

/** The search for a kind, from the parameters its top-level clauses give. `lean`: only what a count checks. */
function searchFor(kind: EmbedKind, params: string[], lean = false, count = MAX_ROWS): string {
  // A count reads lean resources (a few elements each), so it asks for a whole page of them at once
  // (HAPI's largest, 1000) instead of following next links page by page (782 sign-ups were 5 round trips).
  const q = (base: string, extra: string[]) => `${base}?${[...extra, ...params, `_count=${lean ? 1000 : count}`].join("&")}`;
  const pages = [`type=${enc(`${CS_WIKI}|wiki-page`)}`, "status=final,amended&category:not=archived"];
  switch (kind) {
    // Only what lists show: the properties are stamped extensions, so the page bodies stay on the server.
    case "pages": return q("Composition", [...pages, "_elements=id,title,subject,category,date,extension,attester"]);
    case "actions": return q("Composition", [...pages, ...(params.some((p) => p.startsWith("action-")) ? [] : ["action-done=true,false"]), "_elements=id,title,subject,category,extension"]);
    case "responses": return q("QuestionnaireResponse", lean ? ["_elements=questionnaire,subject,author,status,authored"] : ["_sort=-authored"]);
    case "forms": return q("Questionnaire", ["_elements=id,url,name,title,status,version,useContext,extension,meta"]);
    default: return q("Practitioner", ["_elements=id,name,telecom,extension"]);
  }
}

/**
 * A query's rows before the per-row check: the names in it resolved, the search narrowed with its
 * top-level clauses, run, and each resource turned into a Source. `preset`: clauses whose values are
 * already resolved (a count column's `row` clauses, given every row's values); `lean`: a count's
 * smaller search (responses without their answers and forms).
 */
async function fetchSources(kind: EmbedKind, root: Node | null, ctx: ResolveCtx, io: IO, opts: { preset?: Map<Clause, string[]>; max?: number; lean?: boolean; sort?: string } = {}) {
  const def = LIST_KINDS[kind];
  const field = (name: string) => def.fields.find((f) => f.name === name);
  // Resolve every name in the query (spaces, people, pages, templates, forms) once.
  const resolved = new Map<Clause, string[]>(opts.preset ?? []);
  const person = personLookup(ctx.users, ctx.me);
  for (const c of clausesOf(root)) {
    const f = field(c.field);
    if (!f && !def.free) throw new Error(`Unknown field “${c.field}” for ${def.plural}; try ${def.fields.map((x) => x.name).join(", ")}`);
    if (f && !f.ops.some((o) => o.toLowerCase() === c.op)) throw new Error(`${c.field} supports ${f.ops.join(", ")}`);
    if (resolved.has(c)) continue;
    if (kind === "actions" && c.field === "branch") {
      if (clausesOf(root).filter(x=>x.field==="branch").length>1) throw Error("Use branch IN (...) for multiple page roots.");
      resolved.set(c,await branchIds(c.values, io));
      continue;
    }
    if (f?.resolve) resolved.set(c, await Promise.all(c.values.map((v) => resolveValue(f.resolve!, v, ctx, io))));
    else if (!f && def.free === "property") resolved.set(c, c.values.map((v) => (v.startsWith("@") || /^me$/i.test(v) ? person(v) ?? v : v)));
  }
  // Narrow the search with the top-level clauses that have a parameter (and a short list of values).
  const params: string[] = [];
  const tops = topClauses(root);
  if (kind === "pages" && clausesOf(root).some((c) => c.field === "text" && !tops.includes(c))) {
    throw new Error("`text ~` can only be used at the top level (with AND), not inside OR or NOT");
  }
  const usable = (c: Clause) => { const n = (resolved.get(c) ?? c.values).length; return n > 0 && n <= 100; };
  const paired = def.pair && def.pair.fields.map((n) => tops.find((c) => c.field === n && isEq(c.op) && usable(c)));
  if (def.pair && paired?.every(Boolean)) params.push(def.pair.param(resolved.get(paired[0]!) ?? paired[0]!.values, resolved.get(paired[1]!) ?? paired[1]!.values));
  for (const c of tops) {
    if ((paired?.every(Boolean) && paired.includes(c)) || !usable(c)) continue;
    const f = field(c.field);
    const vals = resolved.get(c) ?? c.values;
    const p = f?.param?.(c.op, vals);
    if (p) params.push(p);
    else if (!f && def.free === "property" && isEq(c.op)) {
      const token = (v: string, raw: string) => (v !== raw ? v : /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : propToken(raw));
      params.push(`property=${vals.map((v, k) => `${enc(propSystem(propKey(c.field)))}|${enc(token(v, c.values[k]))}`).join(",")}`);
    }
  }
  if (kind === "responses" && !params.some((p) => /^(questionnaire|author|subject)=/.test(p))) {
    // Without a form or an author the search is every response on the server: narrow by space.
    const sp = tops.find((c) => c.field === "space" && isEq(c.op) && usable(c));
    if (!sp) throw new Error("A responses list needs a form (form = \"Name\"), a page, a space or an author");
    params.push(`subject=${resolved.get(sp)!.map((id) => `Group/${id}`).join(",")}`);
  }
  if (opts.sort) params.push(`_sort=${opts.sort}`);
  const max = opts.max ?? (kind === "people" ? 2000 : MAX_ROWS);
  const search = searchFor(kind, params, opts.lean, Math.min(MAX_ROWS, max));
  // Mixed task reports can cover a space plus branches in other spaces.
  // Narrow each side independently before applying the read bound.
  const location = kind === "actions" && (root?.kind==="and" ? root.items : [root]).find(n =>
    n?.kind==="or" && n.items.length===2 && n.items.every(x =>
      x.kind==="clause" && ["space","branch"].includes(x.field) && isEq(x.op) && usable(x)));
  const searches = location && location.kind==="or" ? location.items.map(item=>{
    const c=item as Clause;
    const scope=field(c.field)!.param!(c.op,resolved.get(c)??c.values)!;
    return searchFor(kind,[...params,scope],opts.lean,Math.min(MAX_ROWS,max));
  }) : [search];
  const pages = await Promise.all(searches.map(path=>fetchAll(io,path,max)));
  const resources = pages.length===1 ? pages[0].resources :
    [...new Map(pages.flatMap(p=>p.resources).map(r=>[r.id,r])).values()];
  const more = pages.some(p=>p.more);
  let sources: Source[];
  if (kind === "pages") sources = resources.filter((c) => !isDraftC(c)).flatMap((c) => pageSources(c, ctx));
  else if (kind === "actions") sources = resources.filter((c) => !isDraftC(c)).flatMap((c) => actionSources(c, ctx));
  else if (kind === "responses") {
    const urls = opts.lean ? [] : [...new Set(resources.map((r) => (r.questionnaire ?? "").split("|")[0]).filter(Boolean))];
    const forms = urls.length ? (await fetchAll(io, `Questionnaire?url=${urls.map(enc).join(",")}&_elements=id,url,title,version,useContext&_count=200`, 500)).resources : [];
    sources = resources.flatMap((r) => responseSources(r, ctx, forms));
  } else if (kind === "forms") {
    const latest = new Map<string, any>();
    for (const q of resources) { const cur = latest.get(q.url ?? q.id); if (!cur || (parseInt(q.version ?? "1") || 1) > (parseInt(cur.version ?? "1") || 1)) latest.set(q.url ?? q.id, q); }
    sources = [...latest.values()].flatMap((q) => formSources(q, ctx));
  } else sources = resources.flatMap((p) => personSources(p, ctx));
  return { sources, resolved, search: searches[0], searches, more };
}

async function resolveGeneric(e: Embed, ctx: ResolveCtx, io: IO): Promise<Result> {
  const def = LIST_KINDS[e.kind];
  const parsed = parseQuery([e.query, e.order].filter(Boolean).join(" "));
  const root = parsed.root ? pushNot(parsed.root) : null;
  // The server sorts pages by their last edit when the list does (a space's 1,445 pages are more
  // than one list reads). `limit N` is the page size readers see first (PageBody's pager), not a cut:
  // the rows read are the same, so "N more" and the filter cover them all.
  const first = parsed.order[0];
  const sort = e.kind === "pages" && first?.field.toLowerCase() === "updated" ? (first.dir === "desc" ? "-date" : "date") : undefined;
  const { sources, resolved, searches, more } = await fetchSources(e.kind, root, ctx, io, { sort });
  const { columns, notes } = columnsFor(e, def);
  const matched = sources.filter((s) => check(root, s, resolved));
  const counted = await countColumns(e.kind, columns, matched.map((s) => (f?: string) => s.refs(f)), ctx, io);
  const rows: Row[] = matched.map((s, k) => ({
    id: s.id, ref: s.ref, href: s.href, ...(s.done != null ? { done: s.done } : {}),
    cells: Object.fromEntries(columns.map((c) => [c.id, c.count ? counted.cell(c, k) : s.cell(c)])),
  }));
  sortRows(rows, parsed.order, columns, def);
  return { kind: e.kind, columns, rows: rows.slice(0, MAX_ROWS), total: rows.length, truncated: more || rows.length > MAX_ROWS, ...(more ? { approximate:true } : {}), searches: [...counted.searches, ...searches], notes: [...notes, ...counted.notes] };
}

// ---------- count columns ----------
// `count(<kind> where <query>)` on a show line: for each row, how many <kind> match the query, where
// the query names the row as `row` (the row itself) or `row.<field>` (a space, person, page or form
// the row names; KindDef.row). One search per column for the whole list, never one per row: each
// `row` clause is given every row's values at once (narrowing the search, e.g.
// QuestionnaireResponse?subject=Group/a,Group/b,…), at most MAX_COUNTED items are read with only
// the elements the check needs, and the items are grouped by row here.

/** The issue fields a count can compare with the row, and what they take. */
const ISSUE_JOIN: Record<string, RefType> = { space: "space", assignee: "person", reporter: "person" };
const ROW_VALUE = /^row(?:\.(.+))?$/i;
const NOUN_OF: Record<RefType, string> = { space: "a space", person: "a person", page: "a page", form: "a form", response: "a response", issue: "an issue" };

/** The fields of a kind that a count can compare with the row, with what each takes. */
export const joinFields = (kind: EmbedKind): { name: string; type: RefType }[] => (kind === "issues"
  ? Object.entries(ISSUE_JOIN).map(([name, type]) => ({ name, type }))
  : LIST_KINDS[kind].fields.flatMap((f) => (f.resolve && REF_OF[f.resolve] ? [{ name: f.name, type: REF_OF[f.resolve]! }] : [])));

export interface CountJoin { clause: Clause; rowField?: string; accepts: RefType; top: boolean }
export interface CountPlan { kind: EmbedKind; root: Node | null; joins: CountJoin[] }

/**
 * Check a count column against the list it is in (the editor and the resolver share this): its kind,
 * its query, and that each `row` clause compares a field with something the row names of the same
 * type. Throws a readable message.
 */
export function planCount(outer: EmbedKind, spec: CountSpec): CountPlan {
  if (spec.problem) throw new Error(spec.problem);
  if (!isEmbedKind(spec.kind)) throw new Error(`“${spec.kind}” is not a list kind; count ${EMBED_KINDS.join(", ")}${/^comments?$/.test(spec.kind) ? " (comments are not a list kind)" : ""}`);
  const kind = spec.kind;
  const def = LIST_KINDS[kind], outerDef = LIST_KINDS[outer];
  const parsed = parseQuery(spec.where);
  if (parsed.order.length) throw new Error("A count has no ORDER BY");
  const root = parsed.root ? pushNot(parsed.root) : null;
  const tops = topClauses(root);
  const joins: CountJoin[] = [];
  const fieldNames = kind === "issues" ? ISSUE_FIELDS.map((f) => f.name) : def.fields.map((f) => f.name);
  for (const c of clausesOf(root)) {
    if (!fieldNames.includes(c.field) && !(kind !== "issues" && def.free)) throw new Error(`Unknown field “${c.field}” for ${def.plural}; try ${fieldNames.slice(0, 10).join(", ")}`);
    if (!c.values.some((v) => ROW_VALUE.test(v))) continue;
    if (c.values.length > 1 || !["=", "!="].includes(c.op)) throw new Error(`Compare with the row using = or != (${c.field} ${c.op} …)`);
    const accepts = kind === "issues" ? ISSUE_JOIN[c.field] : REF_OF[def.fields.find((f) => f.name === c.field)?.resolve as Resolver];
    const joinable = kind === "issues" ? Object.keys(ISSUE_JOIN) : def.fields.filter((f) => f.resolve && REF_OF[f.resolve]).map((f) => f.name);
    if (!accepts) throw new Error(`${def.plural} cannot compare ${c.field} with the row; compare ${joinable.join(", ")}`);
    if (kind === "issues" && (c.op !== "=" || !tops.includes(c))) throw new Error("In an issues count, compare with the row using = in a clause joined by AND");
    const rowField = ROW_VALUE.exec(c.values[0])![1]?.trim();
    const type: RefType | undefined = !rowField ? outerDef.row.self
      : outerDef.row.refs.find((r) => r.name.toLowerCase() === rowField.toLowerCase())?.type ?? (outer === "pages" ? "person" : undefined);
    if (!type) throw new Error(`row.${rowField}: a row of ${outerDef.plural} names ${outerDef.row.refs.map((r) => r.name).join(", ")} (or row, the ${outerDef.noun} itself)`);
    if (type !== accepts) throw new Error(`${c.field} takes ${NOUN_OF[accepts]}, and ${rowField ? `row.${rowField}` : "row"} is ${NOUN_OF[type]}${accepts === "space" ? "; try row.space" : ""}`);
    joins.push({ clause: c, rowField, accepts, top: tops.includes(c) });
  }
  if (!joins.length) throw new Error(`A count names the row it counts for, e.g. count(${kind} where space = row.space)`);
  return { kind, root, joins };
}

/** A count column's default name: its kind ("Responses"), numbered when two columns would share it. */
export function countLabel(spec: CountSpec, columns: Column[]): string {
  const base = spec.label ?? (isEmbedKind(spec.kind) ? LIST_KINDS[spec.kind].plural.replace(/^./, (x) => x.toUpperCase()) : spec.kind);
  let label = base;
  for (let n = 2; columns.some((c) => c.label.toLowerCase() === label.toLowerCase()); n++) label = `${base} (${n})`;
  return label;
}

/** A row's reference as the counted kind's field compares it (a form by its url, an issue's space by its key). */
function joinValue(ref: Ref, accepts: RefType, kind: EmbedKind, ctx: ResolveCtx): string | undefined {
  if (ref.type !== accepts) return undefined;
  if (accepts === "form") return ref.url ?? ref.id;
  if (accepts === "space" && kind === "issues") return ctx.spaces.find((s) => s.id === ref.id)?.key;
  return ref.id;
}

/** A query tree as text again (the issue compiler reads text). */
const qv = (v: string) => (/^[\w.@-]+$/.test(v) && !/^(and|or|not|in|is|empty|this)$/i.test(v) ? v : `"${v.replace(/"/g, '\\"')}"`);
function nodeText(n: Node): string {
  if (n.kind === "not") return `NOT (${nodeText(n.item)})`;
  if (n.kind !== "clause") return n.items.map((x) => `(${nodeText(x)})`).join(` ${n.kind.toUpperCase()} `);
  if (n.op === "in" || n.op === "not in") return `${n.field} ${n.op.toUpperCase()} (${n.values.map(qv).join(", ")})`;
  if (n.op === "is empty" || n.op === "is not empty") return `${n.field} ${n.op.toUpperCase()}`;
  return `${n.field} ${n.op} ${qv(n.values[0])}`;
}
function replaceClauses(n: Node | null, swap: Map<Clause, Node | null>): Node | null {
  if (!n) return null;
  if (n.kind === "clause") return swap.has(n) ? swap.get(n)! : n;
  if (n.kind === "not") { const x = replaceClauses(n.item, swap); return x && { kind: "not", item: x }; }
  const items = n.items.map((x) => replaceClauses(x, swap)).filter((x): x is Node => Boolean(x));
  return items.length === 0 ? null : items.length === 1 ? items[0] : { kind: n.kind, items };
}

interface Counted { counts: number[]; search?: string; truncated: boolean }

/** Rows per search when a count column is split (see countOne). */
const COUNT_CHUNK = 25;
/** Max concurrent count-chunk searches per count column to prevent $render fan-out bursts. */
const MAX_COUNT_CONCURRENCY = 4;

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

async function countOne(outer: EmbedKind, spec: CountSpec, rows: ((field?: string) => Ref[])[], ctx: ResolveCtx, io: IO): Promise<Counted> {
  const { kind, root, joins } = planCount(outer, spec);
  // Each row's values for each `row` clause, and all rows' values together.
  const perRow = joins.map((j) => rows.map((r) => [...new Set(r(j.rowField).map((ref) => joinValue(ref, j.accepts, kind, ctx)).filter((v): v is string => Boolean(v)))]));
  const union = perRow.map((xs) => [...new Set(xs.flat())]);
  if (!rows.length || joins.some((j, i) => j.top && j.clause.op === "=" && !union[i].length)) return { counts: rows.map(() => 0), truncated: false };
  if (kind === "issues") {
    const swap = new Map<Clause, Node | null>(joins.map((j, i) => [j.clause, { kind: "clause", field: j.clause.field, op: "in", values: union[i] }]));
    const text = nodeText(replaceClauses(root, swap)!);
    const compiled = compileQuery(text, await issueQueryCtx(text, ctx, io));
    if (compiled.branches?.some(hasChild)) throw Error("hasChild is supported in the issue list, not in count columns");
    const paths = (compiled.branches ?? [compiled.query]).map((p) => `${p}&_elements=extension,owner,requester&_count=${MAX_ROWS}`);
    const got = await Promise.all(paths.map((p) => fetchAll(io, p, MAX_COUNTED)));
    const tasks = [...new Map(got.flatMap((g) => g.resources).map((t) => [t.id, t])).values()];
    const spaceKey = (t: any) => ctx.spaces.find((s) => s.id === taskSpaceId(t))?.key;
    const val = (t: any, f: string) => (ISSUE_JOIN[f] === "space" ? spaceKey(t) : (f === "assignee" ? t.owner : t.requester)?.reference?.replace(/^Practitioner\//, ""))?.toLowerCase();
    const counts = rows.map((_, k) => tasks.filter((t) => joins.every((j, i) => perRow[i][k].some((v) => v.toLowerCase() === val(t, j.clause.field)))).length);
    return { counts, search: paths[0], truncated: got.some((g) => g.more) };
  }
  const def = LIST_KINDS[kind];
  // Responses are read without their answers unless the query asks about one (or a form's title).
  const lean = kind === "responses" && clausesOf(root).every((c) => def.fields.some((f) => f.name === c.field) && !(c.field === "form" && c.op === "~"));
  // One `row` clause with many rows: the rows' values in chunks, one search each, in parallel. A write
  // (a sign-up for one track) then changes one chunk's answer, so the server re-reads a few hundred
  // items, not every row's (the event page's Sign-ups: 782 responses in one search).
  const chunks = joins.length === 1 && union[0].length > COUNT_CHUNK
    ? Array.from({ length: Math.ceil(union[0].length / COUNT_CHUNK) }, (_, c) => union[0].slice(c * COUNT_CHUNK, (c + 1) * COUNT_CHUNK))
    : undefined;
  const parts = await mapLimit(chunks ?? [undefined], MAX_COUNT_CONCURRENCY, (chunk) =>
    fetchSources(kind, root, ctx, io, { preset: new Map<Clause, string[]>(joins.map((j, i) => [j.clause, chunk ?? union[i]])), max: MAX_COUNTED, lean }));
  const sources = parts.flatMap((p) => p.sources), resolved = parts[0].resolved, search = parts[0].search, more = parts.some((p) => p.more);
  let counts: number[];
  if (joins.every((j) => j.top && j.clause.op === "=")) {
    // The usual case: check the rest of the query once, then index the items by each `row` field's values.
    const rest = replaceClauses(root, new Map(joins.map((j) => [j.clause, null])));
    const pass = sources.filter((s) => check(rest, s, resolved));
    const index = joins.map((j) => {
      const m = new Map<string, Set<number>>();
      pass.forEach((s, n) => { for (const t of s.values(j.clause.field)?.tokens ?? []) { if (!m.has(t)) m.set(t, new Set()); m.get(t)!.add(n); } });
      return m;
    });
    counts = rows.map((_, k) => {
      let hit: Set<number> | undefined;
      joins.forEach((_j, i) => {
        const here = new Set<number>();
        for (const v of perRow[i][k]) for (const n of index[i].get(v.toLowerCase()) ?? []) here.add(n);
        hit = hit ? new Set([...hit].filter((n) => here.has(n))) : here;
      });
      return hit?.size ?? 0;
    });
  } else {
    counts = rows.map((_, k) => {
      const r = new Map(resolved);
      joins.forEach((j, i) => r.set(j.clause, perRow[i][k]));
      return sources.filter((s) => check(root, s, r)).length;
    });
  }
  return { counts, search, truncated: more };
}

/** Every count column of a list, in parallel; a mistake in one is a note, and its cells stay empty. */
async function countColumns(outer: EmbedKind, columns: Column[], rows: ((field?: string) => Ref[])[], ctx: ResolveCtx, io: IO) {
  const cols = columns.filter((c) => c.count);
  const done = await Promise.all(cols.map((c) => countOne(outer, c.count!, rows, ctx, io).catch((err: any) => String(err?.message ?? err))));
  const by = new Map<string, Counted>();
  const notes: string[] = [];
  cols.forEach((c, i) => {
    const d = done[i];
    if (typeof d === "string") notes.push(`${c.label}: ${d}`);
    else {
      by.set(c.id, d);
      if (d.truncated) notes.push(`${c.label}: counts stop at ${MAX_COUNTED} ${isEmbedKind(c.count!.kind) ? LIST_KINDS[c.count!.kind].plural : "items"}; narrow the count`);
    }
  });
  return {
    searches: [...by.values()].flatMap((d) => (d.search ? [d.search] : [])),
    notes,
    cell(c: Column, k: number): Cell { const n = by.get(c.id)?.counts[k]; return n == null ? none : cell(String(n), { kind: "count", sort: n }); },
  };
}

// ---------- issues ----------
async function issueQueryCtx(src: string, ctx: ResolveCtx, io: IO) {
  const person = personLookup(ctx.users, ctx.me);
  // Sprint names need the sprints; read them only when the query names one.
  let sprints: { id: string; name: string }[] = [];
  if (/\bsprint\b/i.test(src)) sprints = (await fetchAll(io, `Basic?code=${enc(`${CS_KIND}|sprint`)}&_elements=id,code&_count=500`, 500)).resources.map((b: any) => ({ id: b.id, name: b.code?.text ?? b.id }));
  return {
    nativeFilter: ctx.nativeFilter,
    homes: ctx.spaces,
    me: ctx.me ?? "", thisSpace: ctx.spaces.find((s) => s.id === ctx.page?.space)?.key, userByName: (s: string) => person(s),
    sprintByName: (s: string) => sprints.find((x) => x.name.toLowerCase() === s.toLowerCase())?.id,
    issueIdByKey: () => undefined,
    trackers: ctx.trackers,
    spaceIdByKey: (k: string) => ctx.spaces.find((s) => s.key.toLowerCase() === k.toLowerCase())?.id,
  };
}

async function resolveIssues(e: Embed, ctx: ResolveCtx, io: IO): Promise<Result> {
  const def = LIST_KINDS.issues;
  const src = [e.query, e.order].filter(Boolean).join(" ");
  const compiled = compileQuery(src, await issueQueryCtx(e.query, ctx, io));
  const path = issueSearchPath(compiled, 0, MAX_ROWS);
  const bundle = compiled.branches && io.union ? await io.union(compiled.branches, compiled.sort, MAX_ROWS) : await io.get(path);
  const issues: Issue[] = (bundle?.entry || []).filter(isSearchMatch).map((x: any) => taskToIssue(x.resource));
  const cf = columnsFor(e, def);
  const notes = [...cf.notes];
  // A column that is no issue field is a tracker's custom field (by key or name), or a mistake.
  const columns = cf.columns.filter((c) => {
    if (!c.id.startsWith("field:")) return true;
    const f = findField(ctx.trackers, c.label);
    if (f) { c.id = `field:${f.key}`; return true; }
    notes.push(`Unknown column “${c.label}”; try ${def.columns.map((x) => x.id).join(", ")}, or a tracker's field`);
    return false;
  });
  const trackerOf = (i: Issue) => ctx.trackers.find((t) => t.id === i.tracker);
  const spaceOfIssue = (i: Issue) => ctx.spaces.find((s) => s.id === i.space);
  const counted = await countColumns("issues", columns, issues.map((i) => (f?: string) => {
    switch (f?.toLowerCase()) {
      case undefined: return refs("issue", [i.id]);
      case "space": return refs("space", [i.space]);
      case "assignee": return refs("person", [i.assignee]);
      case "reporter": return refs("person", [i.reporter]);
      default: return [];
    }
  }), ctx, io);
  const rows: Row[] = issues.map((i, k) => {
    const done = i.done;
    const tr = trackerOf(i);
    const c = (col: Column): Cell => {
      if (col.count) return counted.cell(col, k);
      if (col.id.startsWith("field:")) { const vs = i.fields[col.id.slice(6)] ?? []; return vs.length ? cell(vs.join(", ")) : none; }
      switch (col.id) {
        case "key": return cell(i.key, { kind: "key", href: `/browse/${i.key}`, done, sort: `${i.key.split("-")[0]}-${String(i.key.split("-").pop()).padStart(8, "0")}` });
        case "summary": return cell(i.summary, { kind: "title", href: `/browse/${i.key}` });
        case "status": return cell(statusLabel(tr, i), { kind: "status", done, sort: `${["new", "indeterminate", "done"].indexOf(stateOf(tr, i.status)?.category ?? "new")}${String(tr?.states.findIndex((s) => s.code === i.status) ?? 0).padStart(3, "0")}` });
        case "tracker": return tr ? cell(tr.key, { href: `/t/${tr.key}` }) : none;
        case "assignee": return peopleCell(ctx, i.assignee ? [i.assignee] : []);
        case "reporter": return peopleCell(ctx, i.reporter ? [i.reporter] : []);
        case "priority": return cell(PRIORITIES.find((p) => p.id === i.priority)?.name ?? i.priority, { sort: PRIORITIES.findIndex((p) => p.id === i.priority) });
        case "type": return cell(typeName(tr, i.type));
        case "due": return dateCell(i.due);
        case "updated": return dateCell(i.updated);
        case "created": return dateCell(i.created);
        case "labels": return i.labels.length ? cell(i.labels.join(", ")) : none;
        case "resolution": return i.resolution ? cell(resolutionName(tr, i.resolution) ?? i.resolution) : none;
        case "responsible": {
          const unit = i.placement?.responsibleUnit;
          const homes = unit && ctx.spaces.filter(s => s.homeUnit === unit);
          return homes && homes.length === 1 ? cell(homes[0].name, { href: `/s/${homes[0].key}` }) : none;
        }
        case "space": { const s = spaceOfIssue(i); return s ? cell(s.key, { href: `/s/${s.key}` }) : none; }
        default: return none;
      }
    };
    return { id: i.id, ref: `Task/${i.id}`, href: `/browse/${i.key}`, cells: Object.fromEntries(columns.map((col) => [col.id, c(col)])) };
  });
  const lower = bundle?.extension?.find((e:any)=>e.url===EXT_TOTAL_AT_LEAST)?.valueInteger;
  const total = bundle?.total ?? lower ?? rows.length;
  const approximate = lower != null;
  if (approximate) notes.push("The total is a lower bound.");
  return {kind:"issues", columns, rows, total, approximate, truncated:approximate || total>rows.length,
    searches:[...counted.searches,path], notes:[...notes,...counted.notes]};

}

/** Resolve one live list. Never throws: an error in the query comes back as `error`. */
export async function resolveEmbed(e: Embed, ctx: ResolveCtx, io: IO): Promise<Result> {
  try {
    if (e.follow !== undefined) {
      if (e.kind !== "issues" || !validViewId(e.follow)) throw Error("Use one follow Basic/<id> line in an issues list.");
      const ref = "Basic/" + e.follow;
      const v = requireView(await io.get(ref), e.follow);
      const base = parts(v.q);
      const local = parts([e.query, e.order].filter(Boolean).join(" "));
      const query = join([...base.terms, ...local.terms], local.order.length ? local.order : base.order);
      const show = e.show || (v.columns.length ? v.columns.map((id) => id.replace(/^field:/, "")) : undefined);
      const result = await resolveIssues({ ...e, query, order: undefined, show }, ctx, io);
      result.searches.unshift(ref);
      result.followed = { id: v.id, title: v.title, version: v.version, query };
      return result;
    }
    return e.kind === "issues" ? await resolveIssues(e, ctx, io) : await resolveGeneric(e, ctx, io);
  } catch (err: any) {
    return { kind: e.kind, columns: [], rows: [], total: 0, truncated: false, searches: [], error: String(err?.message ?? err), notes: [] };
  }
}

/** A result as CSV (what the list shows: one line per row, each column's text). */
export function resultCsv(r: Result): string {
  const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [r.columns.map((c) => q(c.label)).join(","), ...r.rows.map((row) => r.columns.map((c) => q(row.cells[c.id]?.text === "—" ? "" : row.cells[c.id]?.text ?? "")).join(","))].join("\n") + "\n";
}

/** Spaces for a context built from raw Groups (the proxy). */
export const spacesFromGroups = (groups: any[]): ResolveSpace[] => groups.map((g) => ({ id: g.id, homeUnit: homeUnitOf(g), key: g.identifier?.find((i: any) => i.system === SYS_SPACE_KEY)?.value ?? g.id, name: g.name ?? g.id, raw: g }));
