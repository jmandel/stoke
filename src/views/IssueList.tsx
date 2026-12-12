import { Bookmark, BookmarkPlus, ChevronDown, ChevronLeft, ChevronRight, Circle, CircleCheck, CircleDashed, CircleDot, Clock3, Link2, Download, ChartNoAxesColumn } from "lucide-react";
import { RegisterColumns, RegisterInfo } from "./Register";
// The one issue list (docs/ux-audit.md): every list of issues is this component, with a different
// fixed scope and different surroundings. The scope (`tracker = FHIR`, `space = FHIRI`,
// `assignee = currentUser()`) shows as chips in front of the query; you add your own terms after them
// in the query language. Then the rows, one server page at a time (sortable headers, a column chooser,
// CSV, bulk edit, Save search), and, after the rows have drawn, a count per status of the scope's
// tracker (click one to narrow to it). A compact list (Inbox, a page's `issues` block, a space's home)
// has no query bar: a heading, its rows and "All N →" to the full list.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { fhir, searchAll } from "../fhir";
import { compileQuery, findField, orPath, queryFields, type Compiled, type QueryContext } from "../query";
import { CS_KIND, EXT, NS, PRIORITIES, resolutionName, statusLabel, taskToIssue, typeName, type Issue, type Space, type Tracker } from "../model";
import { Link, navigate, useLocation } from "../router";
import { attempt, canWrite, findIssueById, getState, queryContext, spaceById, toast, trackerById, trackerByKey, useStore } from "../store";
import { Avatar, Icon, Label, Modal, MoreRows, Picker, PriorityIcon, Spinner, StatusLozenge, TypeIcon, UserName, fmtDate, timeAgo } from "../ui";
import { IssueFilters } from "./IssueFilters";
import { combine, conjunction, csvCell, literal, resolvePageQuery, splitOrder, statusBase, withOrder } from "./issueQuery";
import { openResult } from "./ResultStepper";
import { AgentMenu, searchTarget } from "../agent/AgentMenu";
import { copyText } from "../agent/client";
import { togglePin, usePreferences } from "../preferences";
export { clauses, combine, splitOrder } from "./issueQuery";
import { BulkBar, commonIssueKeys, useListEntryKeys, useSelection } from "./IssueActions";
import { ListView, type Column } from "./kit/ListView";
import { FhirOnly, useShowFhir } from "../settings";
import { useLive } from "../live/client";
import { EXT_TOTAL_AT_LEAST, MAX_WINDOW } from "../orSearch";

export const DEFAULT_TERMS = "done = false ORDER BY updated DESC";
export const searchUrl = (q: string, columns?: string[]) => "/issues?q=" + encodeURIComponent(q) + (columns?.length ? "&cols=" + encodeURIComponent(columns.join(",")) : "");
function scopeTracker(scope: string): Tracker | undefined {
  let nodes;
  try { nodes = conjunction(scope); } catch { return; }
  const value = (field: string) => {
    const node = nodes.find(n => n.kind === "clause" && n.field === field && n.op === "=");
    return node?.kind === "clause" ? node.values[0] : undefined;
  };
  const tr = value("tracker");
  if (tr) return trackerByKey(tr);
  const key = value("space");
  const space = getState().spaces.find(s => s.key.toLowerCase() === key?.toLowerCase());
  return space?.trackers.length === 1 ? trackerById(space.trackers[0]) : undefined;
}

// ---------- columns ----------
function SpaceKey({ id }: { id: string }) {
  const s = useStore((st) => st.spaces.find((p) => p.id === id));
  return <>{s?.key ?? ""}</>;
}
const td = (cls: string, x: React.ReactNode, title?: string) => <td className={cls} title={title}>{x}</td>;
export function StateMark({issue:i}:{issue:Issue}) {
  const tr=trackerById(i.tracker);
  const name=statusLabel(tr,i);
  const Mark=i.done?CircleCheck:/waiting|deferred/i.test(name)?Clock3:/resolved/i.test(name)?CircleDot:/triaged/i.test(name)?CircleDashed:Circle;
  return <span className={"reg-state "+(i.done?"closed":Mark===Clock3?"waiting":Mark===Circle?"fresh":"")} title={name}><Mark/>{name}</span>
}
export const COLS: Column<Issue>[] = [
  { id: "type", label: "Type", name: "Type", sort: "type", cell: (i) => td("", <TypeIcon type={i.type} tracker={i.tracker} />) },
  { id: "key", label: "Key", name: "Key", sort: "key", cell: (i) => td("mono nowrap", <a className="result-key" onClick={e=>{if(e.metaKey||e.ctrlKey||e.shiftKey)e.stopPropagation();else e.preventDefault();}} href={"/browse/"+i.key}>{i.key}</a>) },
  { id: "summary", label: "Summary", name: "Summary", sort: "summary", cell: (i) => td("summary-cell", <span>{i.summary}</span>,i.summary) },
  { id: "space", label: "Space", name: "Space", cell: (i) => td("nowrap muted small", <SpaceKey id={i.space} />) },
  { id: "tracker", label: "Tracker", name: "Tracker", cell: (i) => td("nowrap muted small mono", trackerById(i.tracker)?.key ?? "") },
  { id: "assignee", label: "Assignee", name: "Assignee", cell: (i) => td("nowrap",i.assignee?<span className="reg-person"><Avatar id={i.assignee} size={19} /><span className="ellipsis"><UserName id={i.assignee} /></span></span>:<span className="muted small">Unassigned</span>) },
  { id: "reporter", label: "Reporter", name: "Reporter", cell: (i) => td("nowrap muted", <UserName id={i.reporter} />) },
  { id: "priority", label: "Pri", name: "Priority", sort: "priority", cell: (i) => td("", <PriorityIcon p={i.priority} />) },
  { id: "status", label: "Status", name: "Status", sort: "status", cell: (i) => td("", <StateMark issue={i} />) },
  { id: "resolution", label: "Disposition", name: "Disposition", cell: (i) => td("small", resolutionName(trackerById(i.tracker),i.resolution)??"—") },
  { id: "resolved", label: "Resolved", name: "Resolved date", cell: (i) => td("nowrap muted small", i.resolved ? fmtDate(i.resolved) : "—") },
  { id: "labels", label: "Labels", name: "Labels", cell: (i) => td("", <span className="row wrap gap-sm">{i.labels.slice(0, 3).map((l) => <Label key={l} name={l} />)}</span>) },
  { id: "due", label: "Due", name: "Due date", sort: "due", cell: (i) => td("nowrap muted small", i.due ? fmtDate(i.due) : "") },
  { id: "created", label: "Created", name: "Created", sort: "created", cell: (i) => td("nowrap muted small", fmtDate(i.created)) },
  { id: "updated", label: "Updated", name: "Updated", sort: "updated", cell: (i) => td("nowrap muted small", timeAgo(i.updated), i.updated) },
];
const DEFAULT_COLS = ["key", "summary", "status", "assignee", "priority", "updated"];
const COMPACT_COLS = ["type", "key", "summary", "status", "assignee", "updated"];
/** A column by id, or a tracker's custom field (`field:<key>`, or a field's name as a page block writes it). */
function columnFor(id: string, trackers: Tracker[]): Column<Issue> | undefined {
  const known = COLS.find((c) => c.id === id.toLowerCase());
  if (known) return known;
  const f = findField(trackers, id.replace(/^field:/, ""));
  if (!f) return;
  return { id: `field:${f.key}`, label: f.name, name: f.name, cell: (i) => {
    const v = i.fields[f.key]?.join(", ");
    const has = trackerById(i.tracker)?.fields.some(x=>x.key===f.key);
    return td("small", <span className="if-custom">{v || (has ? "—" : "N/A")}</span>, v || (has ? "Empty" : "Field unavailable in this tracker"));
  } };
}

// ---------- the list ----------
export interface IssueListProps {
  heading?:string; trackerInfo?:Tracker;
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

// HAPI's cached page links can expire or run out on large searches. Repeat a
// stable, version-independent sort with an explicit offset for reproducible URLs.
function fetchResults(c: Compiled, size: number, offset: number, quiet = false) {
  const path = c.branches ? orPath(c, size, offset)
    : c.query + ",_id&_total=accurate&_count=" + size + (offset ? "&_offset=" + offset : "");
  return fhir("GET", path, undefined, {}, quiet);
}
type Page = { rows: Issue[]; total?: number; atLeast?: number; next: boolean; firstNext: boolean; compiled: Compiled };

export function IssueList({ heading, trackerInfo, scope = "", terms: start = DEFAULT_TERMS, urlKey, compact, columns, ctx, live }: IssueListProps) {
  const { path, query } = useLocation();
  const [localTerms, setLocalTerms] = useState(start);
  useEffect(() => setLocalTerms(start), [start]);
  const terms = (urlKey ? query.get(urlKey) : null) ?? localTerms;
  const offset = urlKey && /^\d{1,7}$/.test(query.get("offset") ?? "") ? Number(query.get("offset")) : 0;
  const setTerms = (t: string) => {
    if (!urlKey) { setLocalTerms(t); return; }
    query.set(urlKey, t.trim()); // ?q= means all issues, even if the default is open only.
    query.delete("offset");
    navigate(path + "?" + query.toString());
  };
  const pageTo = (at: number) => {
    if (at) query.set("offset", String(at)); else query.delete("offset");
    navigate(path + "?" + query.toString());
  };
  const full = combine(scope, terms);
  const [where, order] = splitOrder(terms);
  const size = compact?.size ?? 50;
  const spacesLoaded = useStore(s=>s.spacesLoaded);
  const trackers = useStore(s=>s.trackers);
  const me = useStore(s=>s.me);
  const scopedTracker = scopeTracker(splitOrder(full)[0]);
  const writable = useStore(canWrite) && !compact;
  const canEdit = writable && !["BALLOT","REVIEW"].includes(scopedTracker?.key??"");
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const selection = useSelection(page?.rows.map(i => i.id) ?? []);
  useEffect(()=>selection.clear(), [full, offset, me]);
  useStore(s=>s.data);
  const latest = (i: Issue) => {
    const l = findIssueById(i.id);
    return l && Number(l.versionId) >= Number(i.versionId) ? l : i;
  };
  const ctxKey = JSON.stringify(ctx ?? {});
  useListEntryKeys(compact ? ".no-issue-entry" : ".issue-navigator .results-table tbody tr");
  const activeSpaces = useStore(s=>s.spaces);
  const subscriptions = live?.length ? live.join(",") : !compact ? activeSpaces.map(s=>s.key).join(",") : undefined;
  const refreshTimer = useRef<number>(0);
  // Hold the working set steady while a batch or its preview is open. The
  // transaction still checks every selected version against the server.
  const [deferred,setDeferred]=useState(false);
  const held = !!selection.sel.size || query.has("selectedIssue");
  const refresh = () => {
    if(held){ setDeferred(true); return; }
    clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(()=>setTick(x=>x+1), 350);
  };
  useEffect(()=>{
    if(held)clearTimeout(refreshTimer.current);
    else if(deferred){setDeferred(false);refresh();}
  },[held,deferred]);
  useEffect(()=>()=>clearTimeout(refreshTimer.current),[]);
  useLive({ space: subscriptions }, refresh, compact ? undefined : refresh, 30000);
  const request = useRef(0);
  async function load(append = false) {
    const id = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const c = compileQuery(full, queryContext(ctx));
      const at = append && page ? page.rows.length : offset;
      const bundle = await fetchResults(c, size, at);
      if(id!==request.current) return;
      const atLeast = bundle.extension?.find((e: any) => e.url === EXT_TOTAL_AT_LEAST)?.valueInteger;
      const next = !!bundle.link?.some((l: any) => l.relation === "next") || (bundle.total ?? atLeast ?? 0)>at+size;
      const result: Issue[] = (bundle.entry || []).map((e: any) => taskToIssue(e.resource));
      const more = next && !!result.length && (!c.branches || at+size<MAX_WINDOW);
      setPage({
        rows: append && page ? [...page.rows, ...result] : result,
        total: bundle.total, atLeast, next:more, firstNext: append && page ? page.firstNext : more, compiled:c,
      });
    } catch (e: any) {
      if(id!==request.current || (!getState().users.size && /No user/.test(e.message))) return;
      setError(e.message);
    } finally { if(id===request.current)setLoading(false); }
  }
  const usersIn = useStore(s=>s.users.size>0);
  useEffect(() => { setPage(null); }, [full,offset,ctxKey,me]);
  useEffect(() => {
    if (spacesLoaded) load();
    return () => { request.current++; };
  }, [full, offset, me, spacesLoaded, ctxKey, size, tick, usersIn]);

  const [cols, setCols] = useState<string[]>(() => {
    try { const c=JSON.parse(localStorage.getItem("stoke.columns")??""); if(Array.isArray(c) && c.every(x=>typeof x==="string")) return c; } catch {}
    return DEFAULT_COLS;
  });
  const allColumns = useMemo(()=>[...COLS,...[...queryFields(trackers).values()].map(f=>columnFor("field:"+f.key,trackers)!)], [trackers]);
  const fromUrl = urlKey ? query.get("cols")?.split(",") : undefined;
  const chosen = [...new Set(columns ?? (compact ? COMPACT_COLS : fromUrl ?? cols))];
  const choose = (next:string[]) => {
    if(!next.length)return;
    setCols(next);
    if(urlKey) {
      query.set("cols",next.join(","));
      navigate(path+"?"+query.toString(), true);
    }
    localStorage.setItem("stoke.columns",JSON.stringify(next));
  };
  const shown = chosen.map(id=>columnFor(id,trackers)).filter((c):c is Column<Issue>=>!!c);
  if(!shown.length) shown.push(...COLS.filter(c=>DEFAULT_COLS.includes(c.id)));
  const sort = currentOrder(order);
  const onSort = (field: string, dir: "asc" | "desc" | null) => {
    const next = dir ? (dir === "asc" ? "DESC" : "ASC") : ["created", "updated", "due"].includes(field) ? "DESC" : "ASC";
    setTerms(withOrder([where],field+" "+next));
  };
  const rows = page?.rows.map(latest) ?? [];
  const changed = page?.rows.some((r,j)=>r.versionId!==rows[j].versionId);
  useEffect(()=>{if(changed&& !compact)refresh();},[changed]);
  const selected = rows.filter(i=>selection.sel.has(i.id));
  const open = (i: Issue) => openResult(i,rows,offset,page?.total);
  const openAll = searchUrl(resolvePageQuery(full,ctx?.thisSpace),shown.map(c=>c.id));
  const total = page?.total ?? page?.atLeast;
  const approx = page?.total == null && page?.atLeast != null;
  if (compact?.hideEmpty && page && !rows.length) return null;
  if (compact) return (
    <section className="issue-list compact" aria-label={typeof compact.title === "string" ? compact.title : "Issues"}>
      <div className="issue-list-head">
        {compact.title && <h3 className="issue-list-title">{compact.title}</h3>}
        {total != null && <span className="muted small">{total.toLocaleString()}{approx?"+":""}</span>}
        <span className="grow" />
        {page && <Link className="small" to={openAll}>{page.next?"Open all →":"Open as a list"}</Link>}
      </div>
      {error ? <p className="banner-error small">{error}</p>
        : !page ? <div className="issue-list-loading"><Spinner /></div>
        : !rows.length ? <p className="muted small">{compact.empty ?? "None."}</p>
        : <ListView className="results-table compact-table" rows={rows} columns={shown} rowId={i=>i.id} rowLabel={i=>i.key} onOpen={open} />}
      {compact.more && page && <MoreRows step={size} rest={total != null ? Math.max(0,total-rows.length) : page.next ? undefined : 0} plus={approx} busy={loading} onMore={page.next ? ()=>load(true) : undefined}
        onFewer={rows.length > size ? () => setPage(p=>p && {...p,rows:p.rows.slice(0,size),next:p.firstNext}) : undefined} />}
    </section>
  );

  const ids=shown.map(c=>c.id);
  const compiled=page?.compiled;
  const views = [["Open",DEFAULT_TERMS],["All issues",""],...(me?[["Assigned to me","assignee = currentUser() AND done = false ORDER BY updated DESC"],["Reported by me","reporter = currentUser() ORDER BY updated DESC"]]:[])];
  const activeView=views.find(([_,q])=>q===terms);
  const viewURL=(q:string)=>{
    const u=new URLSearchParams(query);
    u.set("q",q);u.delete("offset");
    return path+"?"+u;
  };
  const capped = compiled?.branches && (approx || (total??0)>MAX_WINDOW);
  const pager = (offset>0||page?.next) && <>
    <button className="btn btn-sm" disabled={!offset||loading} onClick={()=>pageTo(Math.max(0,offset-size))} aria-label="Previous page"><ChevronLeft/></button>
    <button className="btn btn-sm" disabled={!page?.next||loading} onClick={()=>pageTo(offset+size)} aria-label="Next page"><ChevronRight/></button>
  </>;
  return (
    <section className="issue-list issue-navigator" aria-label="Issues">
      <header className="reg-title">
        {trackerInfo && <span className="reg-code">{trackerInfo.key}</span>}
        <h1>{heading||"Issues"}</h1>
        <RegisterInfo tracker={trackerInfo}/>
        <span className="grow"/>
        <button className="reg-btn" title="Copy a link to these filters and columns" onClick={()=>copyText(location.origin+openAll).then(()=>toast("View link copied","success"),()=>toast("Could not copy link","error"))}><Link2/>Copy link</button>
        {compiled && <AgentMenu target={searchTarget({query:full,compiled,total:page?.total})}/>}
      </header>
      <div className="reg-view">
        <nav aria-label="Issue views">{views.map(([name,q])=><Link key={name} to={viewURL(q)} aria-current={activeView?.[0]===name?"page":undefined}>{name}</Link>)}
          {!activeView&&<span aria-current="page">Custom</span>}
        </nav>
        <span className="grow"/>
        <SavedMenu q={full} writable={writable} columns={ids}/>
      </div>
      <IssueFilters scope={scope} terms={terms} rows={rows} tracker={scopedTracker} onRun={setTerms}
        onScope={q=>navigate(searchUrl(q,ids))} />
      {error && <div role="alert" className="banner-error">{error} {page&&"Showing the last successful refresh."} <button className="link-btn" onClick={()=>setTerms(start)}>Reset search</button></div>}
      <div className="reg-results">
        {loading && <Spinner />}
        {page && <span role="status"><b>{approx?"≥":""}{(total??rows.length).toLocaleString()}</b> {total===1?"issue":"issues"}</span>}
        {page && <StatusCounts tracker={scopedTracker} scope={scope} where={where} ctx={ctx}
          onPick={(clause)=>setTerms(withOrder([statusBase(where),clause],order))} key={full+"|"+tick} />}
        <span className="grow" />
        {!columns&&<RegisterColumns all={allColumns} shown={shown} defaults={DEFAULT_COLS} save={choose}/>}
        {page && !!rows.length && compiled && <ExportMenu compiled={compiled} q={full} rows={rows} selected={selected} columns={shown} capped={!!capped}/>}
        {pager&&<div className="reg-pager"><span>{offset+1}–{offset+rows.length}</span>{pager}</div>}
      </div>
      {compiled && <FhirOnly><details className="reg-plan"><summary className="small muted">FHIR search plan</summary><CompiledQuery c={compiled} /></details></FhirOnly>}
      {deferred && <p className="muted small">Changes arrived. Results refresh after you close the issue or clear the selection.</p>}
      {capped && <div className="muted small">Only the first {MAX_WINDOW.toLocaleString()} matches of this OR query are available. Narrow the query for a complete export.</div>}
      {page && !!rows.length && (
        <ListView className="results-table" rows={rows} columns={shown} rowId={(i) => i.id} rowLabel={(i) => i.key}
          onOpen={open} sort={sort} onSort={onSort} selection={canEdit ? selection : undefined} onRowKey={(e, i) => commonIssueKeys(e, i, () => open(i))} />
      )}
      {page && !rows.length && !loading && !error && <div className="empty-state"><h3>{offset?"No more results":"No issues match"}</h3>
        <button className="link-btn" onClick={()=>offset?pageTo(0):setTerms("")}>{offset?"Return to the first page":"Clear filters"}</button></div>}
      {pager && <div className="pager"><span className="muted small">Page {Math.floor(offset/size)+1}</span>{pager}</div>}
      {canEdit && page && !!selected.length && <BulkBar issues={selected} onClear={selection.clear}
        onSaved={(saved) => { const by = new Map(saved.map((x) => [x.id, x])); setPage((p) => p && { ...p, rows: p.rows.map((x) => by.get(x.id) ?? x) }); refresh(); }} />}
    </section>
  );
}
function currentOrder(order: string): { field: string; dir: "asc" | "desc" } {
  const m = order.match(/^(\w+)(?:\s+(asc|desc))?/i);
  return m ? { field: m[1].toLowerCase(), dir: (m[2]?.toLowerCase() as any) ?? "asc" } : { field: "updated", dir: "desc" };
}

/**
 * How many of the list's issues are in each state of the scope's tracker (one count search per state,
 * in parallel, after the rows have drawn); a list across trackers counts open and done instead.
 */
function StatusCounts({ tracker: tr, scope, where, ctx, onPick }: { tracker?: Tracker; scope: string; where: string; ctx?: Partial<QueryContext>; onPick: (state: string) => void }) {

  const [expanded,setExpanded]=useState(false);
  const [counts, setCounts] = useState<{ name: string; n: number; done: boolean }[] | null>(null);
  useEffect(() => {
    let live = true;
    if(!expanded)return;
    const base = statusBase(where);
    const groups = tr ? tr.states.map((s) => ({ name: s.name, clause: `status = "${s.name}"`, done: s.category === "done" })) : [{ name: "Open", clause: "done = false", done: false }, { name: "Done", clause: "done = true", done: true }];
    Promise.all(groups.map(async (g) => {
      try {
        const c = compileQuery(combine(scope, [base, g.clause].filter(Boolean).join(" AND ")), queryContext(ctx));
        if (c.branches && c.branches.length>4) return null;
        const b = c.branches ? await fetchResults(c,1,0,true) : await fhir("GET", `${c.query.replace(/&_sort=[^&]*/, "")}&_summary=count`, undefined, {}, true);
        return b.total==null?null:{ name: g.name, n: b.total, done: g.done };
      } catch { return null; }
    })).then((xs) => live && setCounts(xs.filter((x): x is { name: string; n: number; done: boolean } => Boolean(x))));
    return () => { live = false; };
  }, [scope, where, tr,expanded]);
  const shown = counts?.filter(c=>c.n>0)??[];
  return <>
    <button className="reg-btn" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}><ChartNoAxesColumn/>By status<ChevronDown/></button>
    {expanded&&<span className="status-counts" aria-label="Issues by status">
      {!counts?<Spinner/>:!shown.length?<span className="small muted">No counts available</span>:<span className="reg-caption">Across statuses</span>}
      {shown.map((c) => (
        <button key={c.name} className={`count-chip ${c.done ? "done" : ""}`} onClick={() => onPick(tr ? "status = " + literal(c.name) : "done = " + c.done)} title={"Only " + c.name}>
          {c.name} <b>{c.n.toLocaleString()}</b>
        </button>
      ))}
    </span>}
  </>;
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
        <Icon name="fhir" size={14} /> {c.branches.length} FHIR searches merged by the proxy
      </div>
      {c.branches.map((b, k) => <a key={k} className="compiled-q mono" href={`/fhir/${b}`} target="_blank" rel="noreferrer">{k + 1}. GET /fhir/{decodeURIComponent(b)}</a>)}
    </div>
  );
}

// ---------- saved searches ----------
const columnUrl=NS+"/StructureDefinition/filter-column";
export interface SavedSearch { columns?:string[]; id: string; name: string; query: string; owner?: string }
const toSaved = (b: any): SavedSearch => ({ columns:b.extension?.filter((e:any)=>e.url===columnUrl).map((e:any)=>e.valueString),id: b.id, name: b.code?.text ?? "Search", query: b.extension?.find((e: any) => e.url === EXT.query)?.valueString ?? "", owner: b.author?.reference?.replace("Practitioner/", "") });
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
  const {pins}=usePreferences();
  return useMemo(()=>[...list].sort((a,b)=>Number(pins.includes("filter:"+b.id))-Number(pins.includes("filter:"+a.id))),[list,pins]);
}
export async function deleteSavedSearch(id: string) {
  if (await attempt("Could not delete the search", () => fhir("DELETE", `Basic/${id}`).then(() => true))) { await loadSavedSearches(true); savedListeners.forEach((f) => f()); }
}

function SavedMenu({ q, writable,columns }: { columns:string[]; q:string; writable:boolean }) {
  const saved=useSavedSearches();
  const me=useStore(s=>s.me);
  const { pins }=usePreferences();
  const [mode,setMode]=useState<"browse"|"save"|null>(null);
  const [source,setSource]=useState<SavedSearch>();
  const [name,setName]=useState("");
  const [filter,setFilter]=useState("");
  const [busy,setBusy]=useState(false);
  const start=(copy?:SavedSearch)=>{
    setSource(copy); setName(copy?copy.name+" (copy)":""); setMode("save");
  };
  const save=async()=>{
    if(!name.trim()||busy)return;
    setBusy(true);
    try {
      const r=await attempt("Could not save the search",()=>fhir("POST","Basic",{
        resourceType:"Basic",code:{coding:[{system:CS_KIND,code:"filter"}],text:name.trim()},
        author:{reference:"Practitioner/"+me},extension:[{url:EXT.query,valueString:source?.query||q||"ORDER BY updated DESC"},...(source?.columns?.length?source.columns:columns).map(valueString=>({url:columnUrl,valueString}))],
      }));
      if(!r)return;
      await loadSavedSearches(true);
      savedListeners.forEach(f=>f());
      setMode(null);
      toast("Saved “"+name.trim()+"”","success");
    } finally { setBusy(false); }
  };
  const filtered=saved.filter(f=>(f.name+" "+f.query).toLowerCase().includes(filter.trim().toLowerCase()));
  return <>
    <button className="reg-btn" onClick={()=>{setMode("browse");setFilter("");}}><Bookmark/>Saved<ChevronDown/></button>
    {writable && <button className="reg-btn reg-save" onClick={()=>start()}><BookmarkPlus/>Save view</button>}
    {mode==="browse"&&<Modal onClose={()=>setMode(null)} label="Saved searches" width={760}>
      <div className="modal-head"><h2>Saved searches</h2><span className="grow"/><button className="icon-btn" aria-label="Close" onClick={()=>setMode(null)}><Icon name="close"/></button></div>
      <div className="modal-body">
        <input className="input" autoFocus placeholder="Find by name or query" aria-label="Find saved search" value={filter} onChange={e=>setFilter(e.target.value)}/>
        {filtered.map(f=>{
          const id="filter:"+f.id;
          const pinned=pins.includes(id);
          return <div key={f.id} className="saved-search-row">
            <div className="row wrap gap-sm">
              <Link className="strong" to={searchUrl(f.query,f.columns)} onClick={()=>setMode(null)}>{f.name}</Link>
              {f.owner&&<span className="muted small"><UserName id={f.owner}/></span>}
              <span className="grow"/>
              {writable&&<button className="link-btn small" aria-pressed={pinned} onClick={()=>togglePin(id)}>{pinned?"Unpin":"Pin"}</button>}
              <button className="link-btn small" onClick={()=>copyText(location.origin+searchUrl(f.query,f.columns)).then(()=>toast("Live search link copied","success"),()=>toast("Could not copy the link","error"))}>Copy link</button>
              {writable&&<button className="link-btn small" onClick={()=>start(f)}>Duplicate</button>}
              {writable&&me===f.owner&&<button className="link-btn small" onClick={()=>{if(window.confirm("Delete “"+f.name+"” for everyone? Links to copies of the query will still work."))deleteSavedSearch(f.id);}}>Delete</button>}
            </div>
            <code className="filter-query muted small">{f.query}</code>
          </div>;
        })}
        {!filtered.length&&<p className="muted">{saved.length?"No matching searches.":"No saved searches yet."}</p>}
      </div>
    </Modal>}
    {mode==="save"&&<Modal onClose={()=>setMode(null)} label="Save search" width={540}>
      <form onSubmit={e=>{e.preventDefault();save();}}>
        <div className="modal-head"><h2>Save search</h2></div>
        <div className="modal-body">
          <label htmlFor="f-name">Name</label>
          <input id="f-name" autoFocus required className="input" value={name} onChange={e=>setName(e.target.value)} placeholder="FHIR-I · Waiting for input"/>
          <code className="filter-query">{source?.query||q||"All issues"}</code>
          <p className="muted small">Includes the query, sort and displayed columns. Visible to everyone in this workspace. Each viewer sees live results. Current-user filters follow the viewer.</p>
        </div>
        <div className="modal-foot"><span className="grow"/>
          <button type="button" className="btn" onClick={()=>setMode(null)}>Cancel</button>
          <button className="btn btn-primary" disabled={!name.trim()||busy}>{busy?"Saving…":"Save"}</button>
        </div>
      </form>
    </Modal>}
  </>;
}

function ExportMenu({compiled,q,rows,selected,columns,capped}: {
  compiled:Compiled;q:string;rows:Issue[];selected:Issue[];columns:Column<Issue>[];capped:boolean;
}) {
  const [busy,setBusy]=useState(false);
  const fhirOn=useShowFhir();
  const users=useStore(s=>s.users);
  const user=(id?:string)=>id?users.get(id)?.name??id:"";
  const toValue=(i:Issue,k:string)=>{
    const tr=trackerById(i.tracker);
    switch(k) {
      case "status":return statusLabel(tr,i);
      case "type":return typeName(tr,i.type);
      case "priority":return PRIORITIES.find(p=>p.id===i.priority)?.name;
      case "assignee":return user(i.assignee);
      case "reporter":return user(i.reporter);
      case "resolution":return resolutionName(tr,i.resolution);
      case "labels":return i.labels.join(" ");
      case "space":return spaceById(i.space)?.key;
      case "tracker":return tr?.key;
      default:return k.startsWith("field:")?i.fields[k.slice(6)]?.join(", "):i[k as keyof Issue];
    }
  };
  const go=async(kind:string)=>{
    if(busy)return;
    setBusy(true);
    try {
      const bundle=kind==="bundle";
      const header=columns.some(c=>c.id==="key")?columns:[COLS[1],...columns];
      const line=(cells:unknown[])=>cells.map(csvCell).join(",")+"\r\n";
      const chunks:string[]=[line([...header.map(c=>c.name),"Version","URL"])];
      const tasks:any[]=[];
      const seen=new Set<string>();
      function append(issues:Issue[]){
        for(const i of issues) {
          if(seen.has(i.id))throw Error("The results changed during export. Refresh and retry.");
          seen.add(i.id);
          if(bundle) tasks.push({fullUrl:location.origin+"/fhir/Task/"+i.id,resource:i.raw});
          else chunks.push(line([...header.map(c=>toValue(i,c.id)),i.versionId,location.origin+"/browse/"+i.key]));
        }
      }
      if(kind==="selected")append(selected);
      else if(kind==="page")append(rows);
      else {
        let total:number|undefined;
        for(;;) {
          const b=await fetchResults(compiled,500,seen.size,true);
          total??=b.total;
          if(total==null||total!==b.total)throw Error("Could not confirm the full result count. Narrow the query or export this page.");
          const results=(b.entry??[]).map((e:any)=>taskToIssue(e.resource));
          append(results);
          if(seen.size===total)break;
          if(!results.length||seen.size>total)throw Error("Not all matches were returned. No partial file was downloaded.");
        }
      }
      const blob=bundle ? new Blob([JSON.stringify({resourceType:"Bundle",type:"searchset",total:seen.size,link:[{relation:"self",url:location.origin+searchUrl(q)}],entry:tasks})],{type:"application/fhir+json"}) : new Blob(chunks,{type:"text/csv;charset=utf-8"});
      const a=document.createElement("a");
      a.href=URL.createObjectURL(blob);
      a.download=["stoke",kind,seen.size,new Date().toISOString().slice(0,10)].join("-")+(bundle?".json":".csv");
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),1500);
      toast("Exported "+seen.size.toLocaleString()+" issues · "+(kind==="bundle"?"all":kind),"success");
    }catch(e:any){toast("Export failed · "+e.message,"error");}
    finally{setBusy(false);}
  };
  return <Picker options={[
    ...(!capped?[{value:"all",label:"CSV · all matches"}]:[]),
    {value:"page",label:"CSV · this page ("+rows.length+")"},
    ...(selected.length?[{value:"selected",label:"CSV · selected ("+selected.length+")"}]:[]),
    ...(fhirOn&&!capped?[{value:"bundle",label:"FHIR Bundle · all matches"}]:[]),
  ]} onPick={go} className="reg-btn" placeholder="Export…">
    <Download/>{busy?"Exporting…":"Export"}
  </Picker>;
}
/**
 * A quiet way from a space's home to its issues: the one list scoped to `space = KEY` (Issues mode).
 * A space's home is its pages; a home page that wants issues on it uses an `issues` block.
 */
export function SpaceIssuesLink({ space }: { space: Space }) {
  if (!space.trackers.length) return null;
  return <Link className="space-issues-link" to={searchUrl(`space = ${space.key} AND done = false ORDER BY updated DESC`)}>Issues in this space</Link>;
}
