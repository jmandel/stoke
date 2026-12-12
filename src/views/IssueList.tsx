// The one issue list (docs/ux-audit.md): every list of issues is this component, with a different
// fixed scope and different surroundings. The scope (`tracker = FHIR`, `space = FHIRI`,
// `assignee = currentUser()`) shows as chips in front of the query; you add your own terms after them
// in the query language. Then the rows, one server page at a time (sortable headers, a column chooser,
// CSV, bulk edit, Save search), and, after the rows have drawn, a count per status of the scope's
// tracker (click one to narrow to it). A compact list (Inbox, a page's `issues` block, a space's home)
// has no query bar: a heading, its rows and "All N →" to the full list.
import React, { useEffect, useMemo, useState } from "react";
import { fhir, searchAll } from "../fhir";
import { compileQuery, findField, runCompiled, type Compiled, type QueryContext } from "../query";
import { CS_KIND, EXT, PRIORITIES, statusLabel, taskToIssue, typeName, type Issue, type Space, type Tracker } from "../model";
import { Link, navigate, setQuery, useLocation } from "../router";
import { attempt, canWrite, findIssueById, getState, queryContext, spaceById, toast, trackerById, trackerByKey, useStore } from "../store";
import { Avatar, Icon, Label, Modal, MoreRows, Picker, PriorityIcon, Spinner, StatusLozenge, TypeIcon, UserName, fmtDate, timeAgo } from "../ui";
import { QueryEditor } from "./QueryEditor";
import { BulkBar, commonIssueKeys, useListEntryKeys, useSelection } from "./IssueActions";
import { ColumnChooser, ListView, type Column } from "./kit/ListView";
import { FhirOnly, useShowFhir } from "../settings";
import { useLive } from "../live/client";
import { EXT_TOTAL_AT_LEAST, MAX_WINDOW } from "../orSearch";

export const DEFAULT_TERMS = "done = false ORDER BY updated DESC";
const ORDER_RE = /\s*\bORDER\s+BY\s+([\s\S]*)$/i;
/** "a AND b ORDER BY x" -> ["a AND b", "x"]. */
export function splitOrder(q: string): [string, string] {
  const m = q.match(ORDER_RE);
  return [q.replace(ORDER_RE, "").trim(), m?.[1].trim() ?? ""];
}
/** The scope's clauses joined with the person's terms (each part kept whole when it has an OR). */
export function combine(scope: string, terms: string): string {
  const [where, order] = splitOrder(terms);
  const parts = [scope.trim(), where].filter(Boolean).map((p) => (/\bOR\b/i.test(p) ? `(${p})` : p));
  return `${parts.join(" AND ")}${order ? ` ORDER BY ${order}` : ""}`.trim();
}
/** A scope's clauses, for its chips: split on the top-level ANDs (outside quotes and parentheses). */
export function clauses(scope: string): string[] {
  const out: string[] = [];
  let depth = 0, quoted = false, cur = "";
  const words = scope.split(/(\s+AND\s+)/i);
  for (const w of words) {
    if (/^\s+AND\s+$/i.test(w) && !depth && !quoted) { if (cur.trim()) out.push(cur.trim()); cur = ""; continue; }
    for (const ch of w) { if (ch === '"') quoted = !quoted; else if (!quoted && ch === "(") depth++; else if (!quoted && ch === ")") depth--; }
    cur += w;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
/** The full list of a query: Search. */
export const searchUrl = (q: string) => `/issues?q=${encodeURIComponent(q)}`;
/** The tracker whose states the counts show: the one the scope names (`tracker = X`), or the only one its space (`space = X`) uses. */
function scopeTracker(scope: string): Tracker | undefined {
  const m = scope.match(/\btracker\s*=\s*"?([\w-]+)"?/i);
  if (m) return trackerByKey(m[1]);
  const sp = scope.match(/\bspace\s*=\s*"?([\w-]+)"?/i);
  const space = sp ? getState().spaces.find((x) => x.key.toLowerCase() === sp[1].toLowerCase()) : undefined;
  return space?.trackers.length === 1 ? trackerById(space.trackers[0]) : undefined;
}

// ---------- columns ----------
function SpaceKey({ id }: { id: string }) {
  const s = useStore((st) => st.spaces.find((p) => p.id === id));
  return <>{s?.key ?? ""}</>;
}
const td = (cls: string, x: React.ReactNode, title?: string) => <td className={cls} title={title}>{x}</td>;
export const COLS: Column<Issue>[] = [
  { id: "type", label: "T", name: "Type", sort: "type", cell: (i) => td("", <TypeIcon type={i.type} tracker={i.tracker} />) },
  { id: "key", label: "Key", name: "Key", sort: "key", cell: (i) => td("mono nowrap", <span className={i.done ? "struck" : ""}>{i.key}</span>) },
  { id: "summary", label: "Summary", name: "Summary", sort: "summary", cell: (i) => td("summary-cell", i.summary) },
  { id: "space", label: "Space", name: "Space", cell: (i) => td("nowrap muted small", <SpaceKey id={i.space} />) },
  { id: "tracker", label: "Tracker", name: "Tracker", cell: (i) => td("nowrap muted small mono", trackerById(i.tracker)?.key ?? "") },
  { id: "assignee", label: "Assignee", name: "Assignee", cell: (i) => td("nowrap", <span className="row gap-sm"><Avatar id={i.assignee} size={20} /> <span className="hide-sm"><UserName id={i.assignee} /></span></span>) },
  { id: "reporter", label: "Reporter", name: "Reporter", cell: (i) => td("nowrap muted", <UserName id={i.reporter} />) },
  { id: "priority", label: "P", name: "Priority", sort: "priority", cell: (i) => td("", <PriorityIcon p={i.priority} />) },
  { id: "status", label: "Status", name: "Status", sort: "status", cell: (i) => td("", <StatusLozenge issue={i} />) },
  { id: "labels", label: "Labels", name: "Labels", cell: (i) => td("", <span className="row wrap gap-sm">{i.labels.slice(0, 3).map((l) => <Label key={l} name={l} />)}</span>) },
  { id: "due", label: "Due", name: "Due date", sort: "due", cell: (i) => td("nowrap muted small", i.due ? fmtDate(i.due) : "") },
  { id: "created", label: "Created", name: "Created", sort: "created", cell: (i) => td("nowrap muted small", fmtDate(i.created)) },
  { id: "updated", label: "Updated", name: "Updated", sort: "updated", cell: (i) => td("nowrap muted small", timeAgo(i.updated), i.updated) },
];
const DEFAULT_COLS = ["type", "key", "summary", "assignee", "priority", "status", "labels", "updated"];
const COMPACT_COLS = ["type", "key", "summary", "status", "assignee", "updated"];
/** A column by id, or a tracker's custom field (`field:<key>`, or a field's name as a page block writes it). */
function columnFor(id: string, trackers: Tracker[]): Column<Issue> | undefined {
  const known = COLS.find((c) => c.id === id.toLowerCase());
  if (known) return known;
  const f = findField(trackers, id.replace(/^field:/, ""));
  if (!f) return;
  return { id: `field:${f.key}`, label: f.name, name: f.name, cell: (i) => td("small", (i.fields[f.key] ?? []).join(", ")) };
}

// ---------- the list ----------
export interface IssueListProps {
  /** The fixed scope, as query clauses joined by AND (shown as chips; "" for none). */
  scope?: string;
  /** The person's terms to start with, with ORDER BY (default: open ones, most recently changed first). */
  terms?: string;
  /** Keep the terms in this URL parameter (a list that is the page itself), so a link reproduces it. */
  urlKey?: string;
  /** A short list inside another page: a heading, `size` rows, "All N →"; `more`: an inline "Show N more" (page blocks). */
  compact?: { title?: React.ReactNode; size?: number; empty?: string; hideEmpty?: boolean; more?: boolean };
  /** Column ids (compact lists and page blocks choose theirs). */
  columns?: string[];
  /** Page-relative names for the query ("in this space" on a page). */
  ctx?: Partial<QueryContext>;
  /** Space keys whose changes refresh the list (live). */
  live?: string[];
}

export function IssueList({ scope = "", terms: start = DEFAULT_TERMS, urlKey, compact, columns, ctx, live }: IssueListProps) {
  const { query } = useLocation();
  const [localTerms, setLocalTerms] = useState(start);
  useEffect(() => setLocalTerms(start), [start]);
  const terms = (urlKey ? query.get(urlKey) : null) ?? localTerms;
  const setTerms = (t: string) => (urlKey ? setQuery(urlKey, t.trim() === start ? undefined : t.trim(), false) : setLocalTerms(t));
  const full = combine(scope, terms);
  const size = compact?.size ?? 50;
  const spacesLoaded = useStore((s) => s.spacesLoaded);
  const trackers = useStore((s) => s.trackers);
  const writable = useStore(canWrite) && !compact;
  const [compiled, setCompiled] = useState<Compiled | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<{ rows: Issue[]; total?: number; atLeast?: number; next?: string; prev?: string; at: number; firstNext?: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const selection = useSelection(page?.rows.map((i) => i.id) ?? []);
  // The newest copy of each row: edits made here (bulk, the issue dialog) land in the store first.
  useStore((s) => s.data);
  const latest = (i: Issue) => { const l = findIssueById(i.id); return l && Number(l.versionId) >= Number(i.versionId) ? l : i; };
  const ctxKey = JSON.stringify(ctx ?? {});
  if (!compact) useListEntryKeys(".results-table tbody tr");
  useLive({ space: live?.length ? live.join(",") : undefined }, () => setTick((x) => x + 1));

  const load = async (path?: string) => {
    setLoading(true);
    try {
      let bundle: any;
      if (path) bundle = await fhir("GET", path);
      else {
        const c = compileQuery(full, queryContext(ctx));
        setCompiled(c); setError(null);
        bundle = (await runCompiled(c, { get: (p) => fhir("GET", p), all: (p) => searchAll(p), search: (t, p) => fhir("POST", `${t}/_search`, new URLSearchParams(p)), or: true }, size)).bundle;
      }
      const link = (rel: string) => bundle.link?.find((l: any) => l.relation === rel)?.url?.replace(/^.*?\/fhir\/?/, "");
      const at = path ? Number(/_(?:getpages)?offset=(\d+)/.exec(path)?.[1] ?? 0) : 0;
      // An OR query over very many issues knows only a lower bound of its total (src/orSearch.ts).
      const atLeast = bundle.extension?.find((e: any) => e.url === EXT_TOTAL_AT_LEAST)?.valueInteger;
      const prev = path && at > 0 ? (link("previous") ?? (/_offset=/.test(path) ? path.replace(/_offset=\d+/, `_offset=${Math.max(0, at - size)}`) : undefined)) : undefined;
      setPage({ rows: (bundle.entry || []).map((e: any) => taskToIssue(e.resource)), total: bundle.total ?? (atLeast ? undefined : page?.total), atLeast, next: link("next"), prev, at, firstNext: path ? page?.firstNext : link("next") });
    } catch (e: any) { if (!getState().users.size && /No user/.test(e.message)) return; setError(e.message); setPage(null); }
    finally { setLoading(false); }
  };
  // A compact list's "Show N more": the next page appended (its own next link), "Show fewer" back to the first.
  const loadMore = async () => {
    if (!page?.next) return;
    setLoading(true);
    try {
      const bundle = await fhir("GET", page.next);
      const next = bundle.link?.find((l: any) => l.relation === "next")?.url?.replace(/^.*?\/fhir\/?/, "");
      setPage((p) => p && { ...p, rows: [...p.rows, ...(bundle.entry || []).map((e: any) => taskToIssue(e.resource))], next });
    } catch (e: any) { setError(e.message); }
    finally { setLoading(false); }
  };
  // Names of people resolve once the directory is in (it loads beside the page): a query naming someone waits for it.
  const usersIn = useStore((s) => s.users.size > 0);
  useEffect(() => { if (spacesLoaded) load(); }, [full, spacesLoaded, ctxKey, size, tick, usersIn]);

  const [cols, setCols] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem("stoke.columns") ?? "") ?? DEFAULT_COLS; } catch { return DEFAULT_COLS; } });
  const chosen = columns ?? (compact ? COMPACT_COLS : cols);
  const shown = chosen.map((id) => columnFor(id, trackers)).filter((c): c is Column<Issue> => Boolean(c));
  const [where, order] = splitOrder(terms);
  const sort = currentOrder(order);
  const onSort = (field: string, dir: "asc" | "desc" | null) => {
    const next = dir ? (dir === "asc" ? "DESC" : "ASC") : ["created", "updated", "due"].includes(field) ? "DESC" : "ASC";
    setTerms(`${where} ORDER BY ${field} ${next}`.trim());
  };
  const open = (i: Issue) => setQuery("selectedIssue", i.key, false);
  const total = page?.total ?? page?.atLeast;
  const approx = page?.total == null && page?.atLeast != null;

  if (compact?.hideEmpty && page && !page.rows.length) return null;
  if (compact) return (
    <section className="issue-list compact" aria-label={typeof compact.title === "string" ? compact.title : "Issues"}>
      <div className="issue-list-head">
        {compact.title && <h3 className="issue-list-title">{compact.title}</h3>}
        {total != null && <span className="muted small">{total.toLocaleString()}</span>}
        <span className="grow" />
        {total != null && total > (page?.rows.length ?? 0) && <Link className="small" to={searchUrl(full)}>All {approx ? "" : total.toLocaleString()} →</Link>}
        {total != null && total <= (page?.rows.length ?? 0) && total > 0 && <Link className="small muted" to={searchUrl(full)}>Open as a list</Link>}
      </div>
      {error ? <p className="banner-error small">{error}</p>
        : !page ? <div className="issue-list-loading"><Spinner /></div>
        : !page.rows.length ? <p className="muted small">{compact.empty ?? "None."}</p>
        : <ListView className="results-table compact-table" rows={page.rows.map(latest)} columns={shown} rowId={(i) => i.id} rowLabel={(i) => i.key} onOpen={open} />}
      {compact.more && page && <MoreRows step={size} rest={total != null ? Math.max(0, total - page.rows.length) : page.next ? undefined : 0} plus={approx} busy={loading} onMore={page.next ? loadMore : undefined}
        onFewer={page.rows.length > size ? () => setPage((p) => p && { ...p, rows: p.rows.slice(0, size), next: p.firstNext }) : undefined} />}
    </section>
  );

  return (
    <section className="issue-list" aria-label="Issues">
      <div className="query-bar">
        {clauses(scope).map((c, k) => (
          <span key={k} className="scope-chip mono" title="Part of this list's scope">{c}
            <button aria-label={`Remove ${c}: open the list without it`} title="Remove: open in Search without it" onClick={() => navigate(searchUrl(combine(clauses(scope).filter((_, j) => j !== k).join(" AND "), terms)))}><Icon name="close" size={12} /></button>
          </span>
        ))}
        <Terms value={terms} onRun={setTerms} scope={scope} />
      </div>
      {compiled && <FhirOnly><CompiledQuery c={compiled} /></FhirOnly>}
      {error && <div className="banner-error">{error}</div>}
      <div className="results-head">
        {loading && !page ? <Spinner /> : page && <span><b>{approx ? "More than " : ""}{(total ?? page.rows.length).toLocaleString()}</b> issue{total === 1 ? "" : "s"}{total != null && total > page.rows.length ? <span className="muted">, {page.at + 1}–{page.at + page.rows.length}</span> : null}{approx && !page.next ? <span className="muted small"> · the first {MAX_WINDOW.toLocaleString()} can be paged; narrow the search for the rest</span> : null}</span>}
        {page && !loading && <StatusCounts scope={scope} where={where} order={order} ctx={ctx} onPick={(name) => setTerms(combine("", `${[withoutStatus(where), `status = "${name}"`].filter(Boolean).join(" AND ")}${order ? ` ORDER BY ${order}` : ""}`))} key={full + "|" + tick} />}
        <div className="grow" />
        {writable && <SaveSearch q={full} />}
        {page && page.rows.length > 0 && compiled && <ExportMenu compiled={compiled} q={full} />}
        {page && page.rows.length > 0 && !columns && <ColumnChooser all={COLS} cols={cols} setCols={setCols} storageKey="stoke.columns" />}
      </div>
      {page && page.rows.length > 0 && (
        <ListView className="results-table" rows={page.rows.map(latest)} columns={shown} rowId={(i) => i.id} rowLabel={(i) => i.key}
          onOpen={open} sort={sort} onSort={onSort} selection={writable ? selection : undefined} onRowKey={(e, i) => commonIssueKeys(e, i, () => open(i))} />
      )}
      {page && !page.rows.length && !loading && !error && <div className="empty-state"><h3>No issues match</h3></div>}
      {(page?.prev || page?.next) && (
        <div className="pager">
          <button className="btn btn-sm" disabled={!page?.prev || loading} onClick={() => page?.prev && load(page.prev)}>← Previous</button>
          <button className="btn btn-sm" disabled={!page?.next || loading} onClick={() => page?.next && load(page.next)}>Next {size} →</button>
        </div>
      )}
      {writable && page && <BulkBar issues={page.rows.map(latest).filter((i) => selection.sel.has(i.id))} onClear={selection.clear}
        onSaved={(saved) => { const by = new Map(saved.map((x) => [x.id, x])); setPage((p) => p && { ...p, rows: p.rows.map((x) => by.get(x.id) ?? x) }); }} />}
    </section>
  );
}

/** The person's terms: the query editor (typeahead) with Enter to run. */
function Terms({ value, onRun, scope }: { value: string; onRun: (q: string) => void; scope: string }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const err = useMemo(() => { try { compileQuery(combine(scope, draft), queryContext()); return null; } catch (e: any) { return e.message as string; } }, [draft, scope]);
  return (
    <form className="terms" onSubmit={(e) => { e.preventDefault(); if (!err) onRun(draft); }}>
      <QueryEditor value={draft} onChange={setDraft} invalid={Boolean(err)} onSubmit={() => { if (!err) onRun(draft); }} />
      {err && draft !== value && <div className="query-hint"><span className="err">⚠ {err}</span></div>}
    </form>
  );
}

/** The terms without their status or done clauses (what the status counts count within). */
function withoutStatus(where: string): string {
  return clauses(where).filter((c) => !/^(status|done)\b/i.test(c)).join(" AND ");
}

function currentOrder(order: string): { field: string; dir: "asc" | "desc" } {
  const m = order.match(/^(\w+)(?:\s+(asc|desc))?/i);
  return m ? { field: m[1].toLowerCase(), dir: (m[2]?.toLowerCase() as any) ?? "asc" } : { field: "updated", dir: "desc" };
}

/**
 * How many of the list's issues are in each state of the scope's tracker (one count search per state,
 * in parallel, after the rows have drawn); a list across trackers counts open and done instead.
 */
function StatusCounts({ scope, where, order: _o, ctx, onPick }: { scope: string; where: string; order: string; ctx?: Partial<QueryContext>; onPick: (state: string) => void }) {
  const tr = scopeTracker(scope);
  const [counts, setCounts] = useState<{ name: string; n: number; done: boolean }[] | null>(null);
  useEffect(() => {
    let live = true;
    const base = withoutStatus(where);
    const groups = tr ? tr.states.map((s) => ({ name: s.name, clause: `status = "${s.name}"`, done: s.category === "done" })) : [{ name: "Open", clause: "done = false", done: false }, { name: "Done", clause: "done = true", done: true }];
    Promise.all(groups.map(async (g) => {
      try {
        const c = compileQuery(combine(scope, [base, g.clause].filter(Boolean).join(" AND ")), queryContext(ctx));
        if (c.branches) return null;
        const b = await fhir("GET", `${c.query.replace(/&_sort=[^&]*/, "")}&_summary=count`, undefined, {}, true);
        return { name: g.name, n: b.total ?? 0, done: g.done };
      } catch { return null; }
    })).then((xs) => live && setCounts(xs.filter((x): x is { name: string; n: number; done: boolean } => Boolean(x))));
    return () => { live = false; };
  }, [scope, where]);
  if (!counts) return null;
  const shown = counts.filter((c) => c.n > 0);
  if (!shown.length) return null;
  return (
    <span className="status-counts" aria-label="Issues by status">
      {shown.map((c) => (
        <button key={c.name} className={`count-chip ${c.done ? "done" : ""}`} onClick={() => (tr ? onPick(c.name) : undefined)} disabled={!tr} title={tr ? `Only ${c.name}` : undefined}>
          {c.name} <b>{c.n.toLocaleString()}</b>
        </button>
      ))}
    </span>
  );
}

/** Shows what a query compiles to, including the multi-search plan used for OR. */
function CompiledQuery({ c }: { c: Compiled }) {
  if (!c.branches) return (
    <div className="compiled">
      <a className="compiled-q mono" href={`/fhir/${c.query}`} target="_blank" rel="noreferrer"><Icon name="fhir" size={12} /> GET /fhir/{decodeURIComponent(c.query)}</a>
    </div>
  );
  return (
    <div className="compiled">
      <div className="compiled-h" title="Each OR branch is a plain search (tens of ms on HAPI); the same query as one _filter search takes seconds">
        <Icon name="fhir" size={14} /> {c.branches.length} FHIR searches, run in parallel and merged in the browser
      </div>
      {c.branches.map((b, k) => <a key={k} className="compiled-q mono" href={`/fhir/${b}`} target="_blank" rel="noreferrer">{k + 1}. GET /fhir/{decodeURIComponent(b)}</a>)}
    </div>
  );
}

// ---------- saved searches ----------
export interface SavedSearch { id: string; name: string; query: string; owner?: string }
const toSaved = (b: any): SavedSearch => ({ id: b.id, name: b.code?.text ?? "Search", query: b.extension?.find((e: any) => e.url === EXT.query)?.valueString ?? "", owner: b.author?.reference?.replace("Practitioner/", "") });
let savedCache: Promise<SavedSearch[]> | null = null;
const savedListeners = new Set<() => void>();
export function loadSavedSearches(force = false): Promise<SavedSearch[]> {
  if (!savedCache || force) savedCache = searchAll(`Basic?code=${encodeURIComponent(CS_KIND + "|filter")}&_count=100&_elements=code,author,extension`, true).then((rs) => rs.map(toSaved)).catch(() => []);
  return savedCache;
}
export function useSavedSearches(): SavedSearch[] {
  const [list, setList] = useState<SavedSearch[]>([]);
  useEffect(() => {
    const f = () => loadSavedSearches().then(setList);
    f(); savedListeners.add(f);
    return () => { savedListeners.delete(f); };
  }, []);
  return list;
}
export async function deleteSavedSearch(id: string) {
  if (await attempt("Could not delete the search", () => fhir("DELETE", `Basic/${id}`).then(() => true))) { await loadSavedSearches(true); savedListeners.forEach((f) => f()); }
}

function SaveSearch({ q }: { q: string }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const me = useStore((s) => s.me);
  const save = async () => {
    setOpen(false);
    const r = await attempt("Could not save the search", () => fhir("POST", "Basic", {
      resourceType: "Basic", code: { coding: [{ system: CS_KIND, code: "filter" }], text: name.trim() },
      author: { reference: `Practitioner/${me}` }, extension: [{ url: EXT.query, valueString: q }],
    }));
    if (!r) return;
    await loadSavedSearches(true); savedListeners.forEach((f) => f());
    toast(`Saved “${name.trim()}”; it is in the sidebar`, "success");
  };
  return <>
    <button className="btn btn-sm" onClick={() => { setName(""); setOpen(true); }}>Save search</button>
    {open && (
      <Modal onClose={() => setOpen(false)} label="Save search" width={520}>
        <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) save(); }}>
          <div className="modal-head"><h2>Save search</h2></div>
          <div className="modal-body form-grid">
            <label htmlFor="f-name">Name</label>
            <input id="f-name" autoFocus className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. FHIR-I: waiting for input" />
            <label>Query</label>
            <code className="filter-query">{q}</code>
          </div>
          <div className="modal-foot"><FhirOnly><span className="muted small">Stored as a FHIR Basic resource (code = filter)</span></FhirOnly><div className="grow" />
            <button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button>
            <button className="btn btn-primary" disabled={!name.trim()}>Save</button>
          </div>
        </form>
      </Modal>
    )}
  </>;
}

/** Download every result (all pages) as CSV, or as the FHIR Bundle of Tasks. */
function ExportMenu({ compiled, q }: { compiled: Compiled; q: string }) {
  const [busy, setBusy] = useState(false);
  const fhirOn = useShowFhir();
  const users = useStore((s) => s.users);
  const fetchAll = async () => {
    const r = await runCompiled(compiled, { get: (p) => fhir("GET", p), all: (p) => searchAll(p), search: (t, p) => fhir("POST", `${t}/_search`, new URLSearchParams(p)), or: true }, 500);
    const tasks = (r.bundle.entry || []).map((e: any) => e.resource);
    let next = r.bundle.link?.find((l: any) => l.relation === "next")?.url;
    while (next) {
      const b = await fhir("GET", next.replace(/^.*?\/fhir\//, ""));
      tasks.push(...(b.entry || []).map((e: any) => e.resource));
      next = b.link?.find((l: any) => l.relation === "next")?.url;
    }
    return tasks;
  };
  const download = (name: string, type: string, text: string) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const go = async (kind: string) => {
    setBusy(true);
    try {
      const tasks = await fetchAll();
      const stamp = new Date().toISOString().slice(0, 10);
      if (kind === "bundle") {
        download(`stoke-${stamp}.json`, "application/fhir+json", JSON.stringify({ resourceType: "Bundle", type: "searchset", total: tasks.length, link: [{ relation: "self", url: `${location.origin}${searchUrl(q)}` }], entry: tasks.map((t: any) => ({ fullUrl: `${location.origin}/fhir/Task/${t.id}`, resource: t })) }, null, 2));
      } else {
        const user = (id?: string) => (id ? users.get(id)?.name ?? id : "");
        const csv = (v: any) => (/[",\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ""));
        const rows = tasks.map(taskToIssue).map((i: Issue) => [
          i.key, i.summary, typeName(trackerById(i.tracker), i.type), statusLabel(trackerById(i.tracker), i), PRIORITIES.find((p) => p.id === i.priority)?.name,
          user(i.assignee), user(i.reporter), i.labels.join(" "), spaceById(i.space)?.key ?? "", i.points, i.created, i.updated, i.resolved, i.due, `${location.origin}/browse/${i.key}`,
        ]);
        const head = ["Key", "Summary", "Type", "Status", "Priority", "Assignee", "Reporter", "Labels", "Space", "Story points", "Created", "Updated", "Resolved", "Due", "URL"];
        download(`stoke-${stamp}.csv`, "text/csv", [head, ...rows].map((r) => r.map(csv).join(",")).join("\r\n"));
      }
    } catch (e: any) {
      toast(`Export failed: ${e.message}`, "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Picker options={[{ value: "csv", label: "CSV (all results)" }, ...(fhirOn ? [{ value: "bundle", label: "FHIR Bundle (JSON)" }] : [])]} search={false} onPick={go} className="btn btn-sm">
      {busy ? "Exporting…" : "CSV"} <Icon name="chevron" size={12} />
    </Picker>
  );
}

/**
 * A quiet way from a space's home to its issues: the one list scoped to `space = KEY` (Issues mode).
 * A space's home is its pages; a home page that wants issues on it uses an `issues` block.
 */
export function SpaceIssuesLink({ space }: { space: Space }) {
  if (!space.trackers.length) return null;
  return <Link className="space-issues-link" to={searchUrl(`space = ${space.key} AND done = false ORDER BY updated DESC`)}>Issues in this space</Link>;
}
