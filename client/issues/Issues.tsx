import { WorkflowEdit } from "./WorkflowEdit";
import { activeViews, filterSearch, namedPath, requireView, retireView, validViewId, viewResource, type Saved } from "../../src/views";
import { useData } from "../useData";
import { Ballots } from "../process/Ballots";
import { useShallow } from "zustand/react/shallow";
import { useDirectory } from "./useDirectory";
import { memo, useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Bookmark,
  BookmarkPlus,
  ChartNoAxesColumn,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Clock,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Copy,
  Download,
  FileCode2,
  Inbox,
  Link2,
  ListFilter,
  PanelLeft,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Archive,
  UserRound,
  X,
} from "lucide-react";
import { NS, taskToIssue, type Issue } from "../../src/model";
import { queryFields, type Compiled } from "../../src/query";
import { searchTarget } from "../../src/agent/targets";
import { onNotice, watchKind } from "../../src/live/client";
import { Avatar } from "../Avatar";
import { AgentButton } from "../Agent";
import { go, Link, useWorkspace, notify, identify, pin } from "../workspace";
import { all, read, write } from "../api";
import { inSpace, spaceFilter, compile, csv, revisionTable, defaultFields, field, join, names, openQuery, parts, requestPath, scoped, viewPath } from "./query";
import { Columns, Filters, Sheet } from "./tools";
import { Detail, CreateIssue, Bulk } from "./work";

const pageSizes = [25,50,100,200,500];
const pageSizeKey = "stoke.issuePageSize";
function pageSize(params: URLSearchParams) {
  const requested = Number(params.get("rows") || localStorage.getItem(pageSizeKey));
  return pageSizes.includes(requested) ? requested : 50;
}
const pssColumns = ["key", "summary", "type", "status", "updated"];
const dates = [
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }),
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }),
];
const thisYear = String(new Date().getFullYear());
type Page = { rows: Issue[]; total: number; approx: boolean; c: Compiled; path: string };
async function fetchPage(c: Compiled, start: number, count: number, signal?: AbortSignal): Promise<Page> {
  const path = requestPath(c, start, count);
  const data = await read(path, signal);
  const rows = (data.entry || []).map((e: any) => taskToIssue(e.resource));
  const total =
    data.total ?? data.extension?.find((e: any) => e.url === NS + "/StructureDefinition/total-at-least")?.valueInteger ?? rows.length;
  return { rows, total, approx: data.total == null, c, path };
}
function usePage(q: string, start: number, count: number, held = false, accurate = false) {
  const { me, revision, loading, trackers } = useWorkspace(
    useShallow(({ me, revision, loading, trackers }) => ({ me, revision, loading, trackers })),
  );
  const [data, set] = useState<Page>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(true);
  const [fresh, renew] = useState(0);
  useEffect(() => {
    let timer: number;
    const off = watchKind("issue");
    const stop = onNotice((n) => {
      if (n.slot !== "gap" && !(n.slot === "kind" && n.refs.some((r) => r.startsWith("Task/")))) return;
      clearTimeout(timer);
      timer = window.setTimeout(() => renew((n) => n + 1), 600);
    });
    return () => {
      clearTimeout(timer);
      stop();
      off();
    };
  }, []);
  // Holding a selection delays live refreshes. Clearing it does not re-fetch
  // an identical page unless an update arrived while it was frozen.
  const fetched = useRef("");
  // Stepping off the edge of the preview needs the adjacent page to get
  // its first/last key. Hand that same response to the list exactly once.
  // A new query, identity, live notification or revision invalidates it.
  const incoming = useRef<{signature:string; page:Page} | null>(null);
  const signatureAt = (offset:number) => JSON.stringify([q, offset, count, me, revision, fresh, accurate]);
  const signature = signatureAt(start);
  const adjacent = incoming.current?.signature === signature ? incoming.current.page : undefined;
  const adopt = (offset:number, page:Page) => { incoming.current = {signature:signatureAt(offset),page}; };
  const token = held ? null : signature;
  useEffect(() => {
    incoming.current = null;
    if (adjacent && !loading) {
      fetched.current = signature;
      set(adjacent);
      fail("");
      wait(false);
      return;
    }
    if (loading || held || token === fetched.current) {
      if (!held && token === fetched.current) fail("");
      if (held || fetched.current === token) wait(false);
      return;
    }
    const ctl = new AbortController();
    wait(true);
    fail("");
    Promise.resolve()
      .then(() => fetchPage({...compile(q, useWorkspace.getState()),accurate}, start, count, ctl.signal))
      .then(
        (data) => {
          if (!ctl.signal.aborted) {
            fetched.current = signature;
            set(data);
          }
        },
        (e) => {
          if (!ctl.signal.aborted) fail(e.message);
        },
      )
      .finally(() => {
        if (!ctl.signal.aborted) wait(false);
      });
    return () => ctl.abort();
  }, [token, loading, trackers]);
  return { data:adjacent ?? data, error, busy, adopt };
}
export function IssueRows({ query, space, columns, limit = 8, heading }: { heading?: string; query: string; space?: string; columns?: string[]; limit?: number }) {
  const directory = useDirectory();
  let q = query;
  try {
    q = scoped(query, undefined, space);
  } catch {}
  const { data, error } = usePage(q, 0, limit);
  const ids = columns?.length ? columns : ["key", "summary", "status"];
  if (error) return <p role="alert">{error}</p>;
  if (!data) return heading ? null : <div className="spinner" />;
  if (heading && !data.rows.length) return null;
  return (
    <div className="iq-embed">
      {heading && <strong>{heading}</strong>}
      {data.rows.length ? (
        data.rows.map((i) => (
          <Link key={i.id} className="iq-compact" to={"/browse/" + i.key}>
            {ids.map((k) => (
              <Cell key={k} i={i} k={k} d={directory} />
            ))}
          </Link>
        ))
      ) : (
        <p className="muted">No matches.</p>
      )}
      {data.total > 0 && (
        <Link className="iq-more" to={viewPath(q, ids)}>
          Open all {data.total.toLocaleString()}
          {data.approx ? "+" : ""} <ArrowUpRight />
        </Link>
      )}
    </div>
  );
}
export function State({ i, label }: { i: Issue; label?: string }) {
  const directory = useDirectory();
  return <Status i={i} text={label ?? field(i, "status", directory)} />;
}
function Status({ i, text }: { i: Issue; text: string }) {
  const Mark = i.done
    ? CircleCheck
    : /waiting|defer/i.test(text)
      ? Clock
      : /triaged/i.test(text)
        ? CircleDashed
        : /submitted|new/i.test(text)
          ? Circle
          : CircleDot;
  return (
    <span className={"iq-state " + (i.done ? "finished" : Mark === Clock ? "waiting" : Mark === Circle ? "new" : "")} title={text}>
      <Mark />
      {text}
    </span>
  );
}
const Cell = memo(function Cell({ i, k, d }: { i: Issue; k: string; d: ReturnType<typeof useDirectory> }) {
  const text = field(i, k, d);
  if (k === "status") return <Status i={i} text={text} />;
  if (k === "assignee" || k === "reporter")
    return (
      <span className="iq-person" title={text}>
        {i[k] ? <Avatar id={i[k]} size={21} /> : <UserRound />}
        <span>{text}</span>
      </span>
    );
  if (["updated", "created", "resolved", "due"].includes(k) && text && Number.isFinite(Date.parse(text)))
    return <time title={text}>{dates[text.startsWith(thisYear) ? 0 : 1].format(new Date(text))}</time>;
  if (k === "priority")
    return (
      <span className={"iq-priority " + i.priority} title={text}>
        <i />
        <i />
        <i />
        <i />
        <span>{text}</span>
      </span>
    );
  return (
    <span className={"iq-value iq-" + k} title={text === "N/A" ? "Unavailable on this tracker" : text}>
      {text || "—"}
    </span>
  );
});

function useSaved() {
  const { revision, me } = useWorkspace(useShallow(({ me, revision }) => ({ me, revision })));
  const [views, set] = useState<Saved[]>([]);
  useEffect(() => {
    const abort = new AbortController();
    all(filterSearch, abort.signal)
      .then((rows) => {
        if (!abort.signal.aborted) set(activeViews(rows));
      })
      .catch((e) => {
        if (!abort.signal.aborted) notify(e.message, "error");
      });
    return () => abort.abort();
  }, [revision, me]);
  return views;
}

async function copy(path: string) {
  try {
    await navigator.clipboard.writeText(location.origin + path);
    notify("Link copied");
  } catch {
    notify("Could not copy link", "error");
  }
}

export function Issues({scope}: {scope?:string} = {}) {
  const { path, href, me, loading } = useWorkspace(useShallow(({ path, href, me, loading }) => ({ path, href, me, loading })));
  const group = useWorkspace(s=>scope?s.spaces.find(g=>g.key===scope):undefined);
  const params = new URL(href, location.origin).searchParams;
  const id = path === "/issues" ? params.get("view") : null;
  const view = useData(id === null ? "" : "filter:" + id, async (signal) => {
    if (!id || !validViewId(id)) throw Error("Invalid saved view link.");
    return requireView(await read("Basic/" + id, signal), id);
  });
  if (id !== null && view.error) return <div className="iq-empty"><p role="alert">{view.error}</p><Link to="/issues">Back to issues</Link></div>;
  if (loading || (id !== null && !view.data)) return <div className="spinner" />;
  const workflow = path.match(/^\/issues\/workflows\/([a-zA-Z0-9.-]{1,64})$/);
  if (workflow) return <WorkflowEdit key={workflow[1]} id={workflow[1]} />;
  if (path === "/t/BALLOT") return <Ballots/>;
  if (path.startsWith("/browse/")) {
    const revision = new URL(href, location.origin).searchParams.get("revision");
    // Tabs and comment anchors are navigation within the same working copy.
    return <Detail key={JSON.stringify([path, me, revision])} code={path.slice(8)} revision={revision} />;
  }
  if (path === "/issues/new") return <CreateIssue key={me + href} />;
  const tracker = path.startsWith("/t/") ? path.slice(3) : undefined;
  const space = view.data ? undefined : scope || params.get("space") || undefined;
  let q = view.data?.q ?? params.get("q") ?? (scope ? "ORDER BY updated DESC" : openQuery);
  try {
    q = group ? inSpace(q,spaceFilter(group)) : scoped(q, tracker, space);
  } catch {
    if (scope) return <p role="alert">Invalid search. <Link to={path}>Reset {scope} issues</Link></p>;
  }
  const offset = Number(params.get("offset"));
  return <Navigator scope={scope} key={me} currentView={view.data} tracker={tracker} q={q} offset={Number.isSafeInteger(offset) && offset > 0 ? offset : 0} params={params} />;
}
export default Issues;
function Navigator({ scope, currentView, q, offset, tracker, params }: { scope?: string; currentView?: Saved; q: string; offset: number; tracker?: string; params: URLSearchParams }) {
  const d = useWorkspace(
    useShallow(({ me, trackers, users, spaces, pins, href, path, refresh }) => ({ me, trackers, users, spaces, pins, href, path, refresh })),
  );
  const directory = useDirectory();
  const { me, trackers, pins } = d;
  const [panel, show] = useState(""),
    [narrow, collapse] = useState(false),
    [advanced, toggle] = useState(false);
  const [selected, select] = useState<Issue[]>([]),
    [anchor, setAnchor] = useState<number>();
  const [title, setTitle] = useState(""),
    [filter, setFilter] = useState("");
  const [exporting, exportingNow] = useState(false);
  const active = params.get("selectedIssue");
  const saved = useSaved();
  const savedOrder = useMemo(() => [...saved].sort(
    (a, b) => Number(pins.includes("filter:" + b.id)) - Number(pins.includes("filter:" + a.id)) || a.title.localeCompare(b.title),
  ), [saved, pins]);
  const stable = useRef("");
  const accurate = params.get("total")==="accurate";
  const limit = pageSize(params);
  const signature = JSON.stringify([q, offset, limit, accurate]);
  const { data, busy, error, adopt } = usePage(q, offset, limit, !!selected.length || (!!active && stable.current === signature), accurate);
  useEffect(() => {
    if (!busy && !error && data) stable.current = signature;
  }, [busy, error, data]);
  const table = useRef<HTMLDivElement>(null);
  const labels = useMemo(
    () => ({ ...names, ...Object.fromEntries([...queryFields(trackers)].map(([k, v]) => ["field:" + k, v.name])) }),
    [trackers],
  );
  const rawColumns = currentView?.columns.join(",") ?? params.get("cols");
  const defaults = tracker === "PSS" ? pssColumns : defaultFields;
  const columns = useMemo(() => {
    const chosen = [...new Set((rawColumns?.split(",") || []).map((k) => (labels[k] ? k : "field:" + k)).filter((k) => labels[k]))];
    return chosen.length ? chosen : defaults;
  }, [rawColumns, labels, defaults]);
  const rows = data?.rows || [];
  const total = data?.total || 0;
  const max = data?.approx && data.c.branches ? Math.min(1000, total) : total;
  const capped = max < total || data?.approx;
  const index = rows.findIndex((i) => i.key === active);
  const views = [
    { title: "Open issues", q: openQuery, Icon: Inbox },
    { title: "All issues", q: "", Icon: ListFilter },
    ...(me
      ? [
          { title: "Assigned to me", q: "assignee = currentUser() AND done = false ORDER BY updated DESC", Icon: UserRound },
          { title: "Reported by me", q: "reporter = currentUser() ORDER BY updated DESC", Icon: Bookmark },
        ]
      : []),
  ];
  const sourceId = currentView?.id || params.get("fromView");
  const sourceVersion = currentView?.version || params.get("base");
  const source = currentView || saved.find((v) => v.id === sourceId);
  const [editingView, editView] = useState<Saved>();
  const [saving, setSaving] = useState(false);
  const canUpdate = !!me && source?.owner === me && !!sourceVersion && source.version === sourceVersion;
  let clauses: ReturnType<typeof parts> = { terms: [], order: [] };
  try {
    clauses = parts(q);
  } catch {}
  const exact = (field: string) => clauses.terms.flatMap((n) => (n.kind === "clause" && n.field === field && n.op === "=" ? n.values : []))[0];
  const tr = trackers.find((t) => t.key === (tracker || exact("tracker"))?.toUpperCase());
  const header = scope ? scope+" issues" : currentView?.title || (source && source.title + " · Modified") || views.find((v) => v.q === q)?.title || tr?.name || "Custom search";
  const close = () => show("");
  const focusedTarget = selected.length
    ? searchTarget({
        query: "key IN (" + selected.map((i) => i.key).join(", ") + ")",
        compiled: compile("key IN (" + selected.map((i) => i.key).join(", ") + ")", d),
        total: selected.length,
      })
    : undefined;
  const change = (values: Record<string, string>, replace = false) => {
    const search = new URLSearchParams(params);
    for (const [k, v] of Object.entries(values)) v ? search.set(k, v) : search.delete(k);
    go(d.path + "?" + search, replace);
  };
  const origin = sourceId && sourceVersion ? "&" + new URLSearchParams({ fromView: sourceId, base: sourceVersion }) : "";
  // The URL owns the fixed space constraint. Only the remaining terms are editable.
  const fixedField = scope && clauses.terms[0]?.kind==="clause" ? clauses.terms[0].field : undefined;
  const editable = scope ? join(clauses.terms.slice(1), clauses.order) : q;
  const searchPath = useCallback((query:string) => {
    const url = viewPath(query.trim(), columns);
    return scope ? d.path + url.slice(url.indexOf("?")) : url;
  }, [scope, d.path, columns]);
  const run = useCallback((query: string) => go(searchPath(query) + origin + "&rows=" + limit), [searchPath, origin, limit]);
  const refine = (query:string) => {
    if (!scope) return run(query);
    const {terms, order} = parts(query);
    run(join(terms.slice(1), order));
  };
  const switchMode = useCallback(() => toggle((v) => !v), []);
  const open = (key: string) => {
    const source = active ? history.state?.issueList : d.href;
    change({ selectedIssue: key }, !!active);
    history.replaceState({ ...history.state, issueList: source }, "");
  };
  const crossing = useRef<AbortController | null>(null);
  useEffect(() => () => {
    crossing.current?.abort();
    crossing.current = null;
  }, [d.href]);
  const step = async (delta: number) => {
    if (!data || index < 0 || busy) return;
    const relative = index + delta;
    if (rows[relative]) {
      open(rows[relative].key);
      return;
    }
    const absolute = offset + relative;
    if (absolute < 0 || absolute >= max || selected.length) return;
    // Locate the adjacent issue using the same stable page order as the table.
    const nextOffset = Math.floor(absolute / limit) * limit;
    if (crossing.current) return;
    const request = crossing.current = new AbortController();
    try {
      const next = await fetchPage(data.c, nextOffset, limit, request.signal);
      if (request.signal.aborted || d.href !== useWorkspace.getState().href) return;
      const nextIssue = next.rows[absolute - nextOffset];
      if (!nextIssue) throw Error("Results changed. Refresh the list to continue.");
      adopt(nextOffset, next);
      change({ offset: String(nextOffset), selectedIssue: nextIssue.key }, true);
    } catch (e: any) {
      if (!request.signal.aborted) notify(e.message, "error");
    } finally {
      if (crossing.current === request) crossing.current = null;
    }
  };
  useEffect(() => {
    if (active && index >= 0) {
      const row = table.current?.querySelector<HTMLElement>('[data-key="' + CSS.escape(active) + '"]');
      if (!row || !matchMedia("(min-width:981px)").matches) return;
      // Avoid forcing layout of the entire register during pane reflow.
      const observer = new IntersectionObserver(
        ([entry]) => {
          observer.disconnect();
          if (entry.intersectionRatio < 0.95) row.scrollIntoView({ block: "nearest" });
        },
        { root: table.current, rootMargin: "-36px 0px 0px 0px", threshold: 0.95 },
      );
      observer.observe(row);
      return () => observer.disconnect();
    }
  }, [index, active]);
  // Keep preview controls mounted so a keyboard user can step repeatedly.
  // Browser Back, Escape and the visible back button share one return target.
  const preview = useRef<HTMLElement>(null);
  const returnRow = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (active && preview.current) {
      const pane = preview.current;
      if (active !== returnRow.current) {
        pane.scrollTop = 0;
        if (!pane.contains(document.activeElement) || document.activeElement?.matches(":disabled"))
          pane.querySelector("button")?.focus({ preventScroll: true });
      }
      returnRow.current = active;
    } else if (returnRow.current && !busy) {
      const key = CSS.escape(returnRow.current);
      returnRow.current = null;
      const row = table.current?.querySelector<HTMLElement>(`[data-key="${key}"]`);
      if (row && document.activeElement === document.body) {
        row.focus({ preventScroll: true });
        row.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }
  }, [active, busy]);
  const back = () => {
    if (history.state?.issueList) history.back();
    else change({ selectedIssue: "" }, true);
  };
  const mark = (i: Issue, n: number, range = false) => {
    if (busy || error) return;
    const items = range && anchor != null ? rows.slice(Math.min(n, anchor), Math.max(n, anchor) + 1) : [i];
    select(selected.some((x) => x.id === i.id) ? selected.filter((x) => !items.includes(x)) : [...new Set([...selected, ...items])]);
    setAnchor(n);
  };
  useEffect(() => {
    select([]);
    setAnchor(undefined);
    close();
    if (matchMedia("(max-width:980px)").matches) collapse(false);
    table.current?.scrollTo(0, 0);
    table.current?.closest(".iq-center")?.scrollTo(0, 0);
  }, [q, offset, limit]);
  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (
        e.ctrlKey ||
        e.metaKey ||
        panel ||
        (e.target as Element)?.closest("input,textarea,select,[contenteditable]") ||
        document.querySelector("dialog[open], .modal-backdrop, [aria-modal=true]")
      )
        return;
      if (active) {
        if (e.key === "Escape") back();
        if (e.altKey && ["ArrowDown", "ArrowUp"].includes(e.key)) {
          e.preventDefault();
          step(e.key === "ArrowUp" ? -1 : 1);
        }
        return;
      }
      if ((e.key === "j" || e.key === "k") && !table.current?.contains(document.activeElement))
        table.current?.querySelector<HTMLElement>("tr[data-key]")?.focus();
    }
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  });
  async function save() {
    if (!title.trim() || saving || !(await identify())) return;
    setSaving(true);
    try {
      const body = viewResource(title, q, columns, editingView);
      const result = editingView
        ? await write("PUT", "Basic/" + editingView.id, body, { "If-Match": 'W/"' + editingView.version + '"' })
        : await write("POST", "Basic", body);
      d.refresh();
      close();
      go(namedPath(result.id));
      notify("Saved " + title.trim());
    } catch (e: any) {
      notify(e.message, "error");
    } finally {
      setSaving(false);
    }
  }
  async function copyRevisions() {
    try {
      await navigator.clipboard.writeText(revisionTable(selected, columns, d, labels));
      notify("Copied fixed revisions. Paste the table into a page.");
    } catch (e) {
      notify(e instanceof Error ? e.message : "Could not copy revisions", "error");
    }
  }
  async function download(which: "all" | "page" | "selected") {
    if (!data || exporting) return;
    exportingNow(true);
    try {
      let result = which === "selected" ? selected : rows;
      if (which === "all" && total !== rows.length) {
        result = [];
        while (result.length < total) {
          const page = await fetchPage(data.c, result.length, 500);
          if (!page.rows.length || page.total !== total || page.approx) throw Error("Matches changed during export. Run the search again.");
          result.push(...page.rows);
        }
        if (result.length !== total || new Set(result.map((i) => i.id)).size !== total)
          throw Error("Could not confirm the entire set. Please refresh.");
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([csv(result, columns, d, labels)], { type: "text/csv;charset=utf-8" }));
      a.download = "issues-" + which + "-" + result.length + ".csv";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      close();
    } catch (e: any) {
      notify(e.message, "error");
    } finally {
      exportingNow(false);
    }
  }
  // Row handlers use the latest selection and navigation context without
  // forcing all visible rows through React on every checkbox or menu interaction.
  const actions = useRef({ open, mark });
  useLayoutEffect(() => {
    actions.current = { open, mark };
  });
  const left = (
    <nav className="iq-rail" aria-label="Issue navigation">
      <div className="iq-rail-title">
        <span className="eyebrow">Views</span>
        <button className="icon-button" title="Hide navigation" onClick={() => collapse(!narrow)}>
          <PanelLeft />
        </button>
      </div>
      {views.map((v) => (
        <Link key={v.title} to={viewPath(v.q)} aria-current={!currentView && v.q === q ? "page" : undefined}>
          <v.Icon />
          {v.title}
        </Link>
      ))}
      <Link to="/analytics#dashboard=agenda"><ChartNoAxesColumn/>FHIR dashboards</Link>
      <p className="eyebrow">Trackers</p>
      <Link to="/t/BALLOT"><b>BALLOT</b><span>Balloting</span></Link>
      {[...trackers]
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((t) => (
          <Link key={t.id} to={"/t/" + t.key} aria-current={tr?.id === t.id ? "page" : undefined} title={t.name}>
            <b>{t.key}</b>
            <span>
              {{
                FHIR: "Specification feedback",
                HTA: "Terminology Authority",
                SIA: "Imaging Access",
                PSS: "Scope statements",
                UP: "UTG proposals",
              }[t.key] || t.name}
            </span>
          </Link>
        ))}
      <p className="eyebrow">
        Saved views{" "}
        <button className="icon-button" title="Browse views" onClick={() => show("views")}>
          <Search />
        </button>
      </p>
      {savedOrder.map((v) => (
        <Link key={v.id} to={namedPath(v.id)} aria-current={currentView?.id === v.id ? "page" : undefined}>
          {pins.includes("filter:" + v.id) ? <Pin /> : <Bookmark />}
          <span>{v.title}</span>
        </Link>
      ))}
      {!saved.length && <small className="muted">Save your filters and columns for next time.</small>}
    </nav>
  );
  const list = (
    <div className="iq-center">
      <header className="iq-head">
        {!scope && <button className="icon-button iq-rail-toggle" title="Show issue navigation" onClick={() => collapse(!narrow)}>
          <PanelLeft />
        </button>}
        <div className="iq-heading">
          <h1>{header}</h1>
        </div>
        {scope && <Link className="iq-global" title="Open in Issues" to={viewPath(q, columns)}>Workbench <ArrowUpRight/></Link>}
        {tr && (
          <button
            className="icon-button"
            aria-pressed={pins.includes("tracker:" + tr.key)}
            title={pins.includes("tracker:" + tr.key) ? "Unpin tracker" : "Pin tracker"}
            onClick={() => pin("tracker:" + tr.key)}
          >
            <Pin />
          </button>
        )}
        <button className="icon-button" title={currentView ? "Copy link to saved view" : "Copy search link"} onClick={() => copy((currentView ? namedPath(currentView.id) : searchPath(editable)) + (accurate ? "&total=accurate" : ""))}>
          <Link2 />
        </button>
        <div className="iq-head-actions">
          <button
            className="button quiet"
            onClick={() => {
              if (!me) {
                identify();
                return;
              }
              editView(canUpdate ? source : undefined);
              setTitle(source ? source.title + (canUpdate ? "" : " (copy)") : "");
              show("save");
            }}
          >
            <BookmarkPlus />
            {canUpdate ? "Save changes" : source ? "Save a copy" : "Save view"}
          </button>
          {data && <AgentButton disabled={busy || !!error} target={searchTarget({ query: q, compiled: data.c, total: data.approx ? undefined : total })} />}
          <Link className="button primary" to={"/issues/new?" + new URLSearchParams({ tracker: tr?.key || "", space: scope || exact("space") || "" })}>
            <Plus />
            New issue
          </Link>
        </div>
      </header>

      <Filters fixedField={fixedField} query={editable} key={q} rows={rows} run={run} advanced={advanced} toggle={switchMode} />
      {error && (
        <p role="alert">
          {error} {data ? "Showing your last successful search." : ""}
        </p>
      )}
      <div className="iq-tools">
        <span role="status">
          {data ? (
            <>
              <strong>
                {data.approx ? "≥" : ""}
                {total.toLocaleString()}
              </strong>{" "}
              {total === 1 ? "issue" : "issues"}
            </>
          ) : busy ? (
            "Searching…"
          ) : (
            "No results"
          )}
        </span>
        <button className="button small quiet" disabled={busy || !!error} onClick={() => show("status")}>
          <ChartNoAxesColumn />
          By status
        </button>
        <button className="icon-button" title="Refresh" disabled={busy || !!selected.length} onClick={d.refresh}>
          <RefreshCw />
        </button>
        <span className="iq-spacer" />
        <button className="button small quiet" onClick={() => show("columns")}>
          <Columns3 />
          Columns
        </button>
        <button className="button small quiet" disabled={!rows.length || !!error} onClick={() => show("export")}>
          <Download />
          Export
        </button>
        <button className="icon-button" title="Inspect FHIR search" onClick={() => show("plan")}>
          <FileCode2 />
        </button>
        {data && (
          <div className="iq-page">
            <select aria-label="Issues per page" title="Issues per page" value={limit} disabled={busy || !!selected.length}
              onChange={e=>{
                const size=Number(e.target.value);
                localStorage.setItem(pageSizeKey,String(size));
                const start=Math.floor(offset/size)*size;
                change({rows:String(size), offset:start?String(start):"", selectedIssue:""});
              }}>
              {pageSizes.map(size=><option key={size} value={size}>{size} rows</option>)}
            </select>
            <span>{rows.length ? (offset + 1)+"–"+(offset + rows.length) : "0"}</span>
            <button
              className="icon-button"
              title="Previous page"
              disabled={!offset || busy}
              onClick={() => change({ offset: String(Math.max(0, offset - limit)), rows: String(limit), selectedIssue:"" })}
            >
              <ChevronLeft />
            </button>
            <button
              className="icon-button"
              title="Next page"
              disabled={offset + rows.length >= max || busy}
              onClick={() => change({ offset: String(offset + rows.length), rows: String(limit), selectedIssue:"" })}
            >
              <ChevronRight />
            </button>
          </div>
        )}
      </div>
      {capped && <div className="iq-line">
        <small>Preview · up to 1,000 issues. Count all matches for complete paging and export.</small>
        <button className="button small" disabled={busy||!!selected.length} onClick={()=>change({total:"accurate",offset:""})}>
          {busy&&accurate?"Counting matches…":"Count all matches"}
        </button>
      </div>}
      <div className="iq-scroll" ref={table} aria-busy={busy}>
        <table className="iq-table">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="Select visible issues"
                  disabled={busy || !!error}
                  checked={!!selected.length && selected.length === rows.length}
                  onChange={(e) => select(e.target.checked ? rows.slice() : [])}
                />
              </th>
              {columns.map((k) => {
                const sortable = ["key", "priority", "status", "summary", "created", "updated", "type", "due"].includes(k);
                const direction = clauses.order[0] || { field: "updated", dir: "desc" };
                const dir = direction.field === k ? direction.dir : null;
                return (
                  <th key={k} aria-sort={dir ? (dir === "asc" ? "ascending" : "descending") : undefined}>
                    {sortable ? (
                      <button
                        onClick={() =>
                          refine(
                            join(clauses.terms, [
                              { field: k, dir: dir === "asc" || (!dir && ["created", "updated"].includes(k)) ? "desc" : "asc" },
                            ]),
                          )
                        }
                      >
                        {labels[k]}
                        {dir && (dir === "asc" ? <ArrowUp /> : <ArrowDown />)}
                      </button>
                    ) : (
                      labels[k]
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((i, n) => (
              <IssueRow
                key={i.id}
                i={i}
                n={n}
                active={active === i.key}
                selected={selected.includes(i)}
                columns={columns}
                actions={actions}
                directory={directory}
              />
            ))}
          </tbody>
        </table>
        {!busy && !rows.length && !error && (
          <div className="iq-empty">
            <Search />
            <h2>No issues match</h2>
            <button className="button" onClick={() => run("")}>
              See all issues
            </button>
          </div>
        )}
      </div>
      {selected.length ? (
        <div className="iq-picked">
          <b>{selected.length} selected</b>
          {focusedTarget && (
            <AgentButton
              label="Agent for selection"
              target={{
                ...focusedTarget,
                title: "Selected issues",
                what: selected.length === 1 ? "issue " + selected[0].key : selected.length + " selected issues",
                scopes: [{
                  value: selected.length === 1 ? "issue:"+selected[0].id : "issues:"+selected.map(i=>i.id).join(","),
                  name: selected.length === 1 ? "Only "+selected[0].key : "Only these "+selected.length+" issues",
                }],
                prompt: (ctx) =>
                  focusedTarget.prompt(ctx) +
                  "\nLimit any work to these selected revisions. Check for newer versions before editing.\n" +
                  selected.map((i) => i.key + " · Task/" + i.id + "/_history/" + i.versionId).join("\n"),
              }}
            />
          )}
          <button
            className="button small"
            onClick={async () => {
              if (await identify()) show("bulk");
            }}
          >
            Review &amp; edit
          </button>
          <button className="button small" title="Copy a Markdown table of these columns with fixed issue revisions for a page" onClick={copyRevisions}>
            <Copy /> Copy snapshot
          </button>
          <button className="button quiet small" onClick={() => download("selected")}>
            Export revisions
          </button>
          <button className="icon-button" title="Clear selection" onClick={() => select([])}>
            <X />
          </button>
        </div>
      ) : (
        <div className="iq-keys">
          <kbd>J</kbd>
          <kbd>K</kbd> Move <kbd>Enter</kbd> Open <kbd>X</kbd> Select <span className="iq-spacer" />
          {busy ? "Refreshing…" : "Shift-click for a range"}
        </div>
      )}
    </div>
  );
  return (
    <div className={"iq-desk" + (narrow ? " iq-narrow" : "") + (active ? " iq-split" : "")}>
      {!scope && left}
      {list}
      {active && (
        <aside ref={preview} aria-label={"Issue " + active} className="iq-preview">
          <div className="iq-preview-bar">
            <button className="button quiet small" onClick={back}>
              <ChevronLeft />
              Back to results
            </button>
            {index >= 0 && (
              <>
                <small aria-live="polite" aria-atomic="true">
                  {offset + index + 1} of {total.toLocaleString()}
                </small>
                <button
                  className="icon-button"
                  disabled={!index && (!offset || !!selected.length)}
                  onClick={() => step(-1)}
                  title="Previous result"
                >
                  <ArrowUp />
                </button>
                <button
                  className="icon-button"
                  disabled={!rows[index + 1] && (offset + index + 1 >= max || !!selected.length)}
                  onClick={() => step(1)}
                  title="Next result"
                >
                  <ArrowDown />
                </button>
              </>
            )}
            <a className="icon-button" href={"/browse/" + active} target="_blank" rel="noreferrer" title="Open in new tab">
              <ArrowUpRight />
            </a>
          </div>
          <Detail code={active} key={active} compact snapshot={index >= 0 ? rows[index] : undefined} />
        </aside>
      )}
      {panel === "columns" && (
        <Columns
          labels={labels}
          initial={columns}
          defaults={defaults}
          save={(ids) => {
            close();
            if (currentView) go(viewPath(q, ids) + origin);
            else change({ cols: ids.join(",") }, true);
          }}
          close={close}
        />
      )}
      {panel === "plan" && data && (
        <Sheet close={close} title="FHIR search">
          <code>{q || "All issues"}</code>
          <p className="mono">{data.path}</p>
          <a href={"/fhir/" + data.path} target="_blank" rel="noreferrer">
            Open FHIR response ↗
          </a>
        </Sheet>
      )}
      {panel === "status" && <StatusCounts q={q} tracker={tr?.id} close={close} run={refine} />}
      {panel === "bulk" && (
        <Bulk
          items={selected}
          close={close}
          finish={() => {
            select([]);
            close();
            d.refresh();
          }}
        />
      )}
      {panel === "export" && (
        <Sheet title="Export CSV" close={close}>
          <p>Include the displayed columns and the key and version of every issue.</p>
          {(["selected", "page", "all"] as const).map((v, k) => (
            <button
              className="iq-option"
              disabled={exporting || ![selected.length, rows.length, total][k] || (v === "all" && !!capped)}
              key={v}
              onClick={() => download(v)}
            >
              <Download />
              {["Selection", "Visible page", "All matches"][k]}
              <small>{[selected.length, rows.length, total][k]}</small>
            </button>
          ))}
          {exporting && <p>Preparing file…</p>}
        </Sheet>
      )}
      {panel === "save" && (
        <Sheet title={editingView ? "Update shared view" : "Save view"} close={close}>
          <form
            className="iq-editor"
            onSubmit={(e) => {
              e.preventDefault();
              save();
            }}
          >
            {canUpdate && source && <label>
              Save as
              <select className="input" value={editingView ? "update" : "copy"} onChange={(e) => {
                const update = e.target.value === "update";
                editView(update ? source : undefined);
                setTitle(source.title + (update ? "" : " (copy)"));
              }}>
                <option value="update">Update {source.title}</option>
                <option value="copy">Create a separate copy</option>
              </select>
            </label>}
            <input
              data-initial-focus
              className="input"
              required
              aria-label="View name"
              placeholder="Name your view"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <code>{q || "All issues"}</code>
            <small>{columns.map((k) => labels[k]).join(" · ")}</small>
            <p>Everyone in Stoke can open this view. Filters for the current user follow the viewer.</p>
            {editingView && <p role="note">Updating changes every link and page following this view. Copied queries and snapshots stay unchanged.</p>}
            {source && source.version !== sourceVersion && <p role="alert">The shared view changed. Save a copy or reopen the latest version.</p>}
            <button className="button primary" disabled={saving || !title.trim()}>
              {editingView ? "Update shared view" : "Save view"}
            </button>
          </form>
        </Sheet>
      )}
      {panel === "views" && (
        <Sheet className="iq-filter-sheet" title="Saved views" close={close} width={620}>
          <input
            className="input"
            type="search"
            data-initial-focus
            placeholder="Search by name or query"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {savedOrder
            .filter((v) => (v.q + " " + v.title).toLowerCase().includes(filter.toLowerCase()))
            .map((v) => {
              const key = "filter:" + v.id,
                path = namedPath(v.id);
              return (
                <section className="iq-saved" key={v.id}>
                  <div className="iq-line">
                    <Link to={path} onClick={close}>
                      {v.title}
                    </Link>
                    <small>{d.users.get(v.owner)?.name || v.owner}</small>
                    <span className="iq-spacer" />
                    <button
                      className="icon-button"
                      onClick={() => {
                        if (!me) close();
                        pin(key);
                      }}
                      title={pins.includes(key) ? "Unpin" : "Pin"}
                    >
                      {pins.includes(key) ? <PinOff /> : <Pin />}
                    </button>
                    <button className="icon-button" title="Copy link" onClick={() => copy(path)}>
                      <Copy />
                    </button>
                    {v.owner === me && (
                      <button
                        className="icon-button"
                        title="Retire shared view"
                        onClick={async () => {
                          if (confirm("Retire “" + v.title + "” for everyone? Links and pages following it will show a retirement notice."))
                            try {
                              await write("PUT", "Basic/" + v.id, retireView(v), { "If-Match": 'W/"' + v.version + '"' });
                              if (currentView?.id === v.id) go("/issues");
                              d.refresh();
                            } catch (e: any) {
                              notify(e.message, "error");
                            }
                        }}
                      >
                        <Archive />
                      </button>
                    )}
                  </div>
                  <code>{v.q}</code>
                </section>
              );
            })}
        </Sheet>
      )}
    </div>
  );
}
type RowActions = { open: (key: string) => void; mark: (i: Issue, n: number, range: boolean) => void };
const IssueRow = memo(function IssueRow({
  i,
  n,
  active,
  selected,
  columns,
  actions,
  directory,
}: {
  directory: ReturnType<typeof useDirectory>;
  i: Issue;
  n: number;
  active: boolean;
  selected: boolean;
  columns: string[];
  actions: React.RefObject<RowActions>;
}) {
  return (
    <tr
      key={i.id}
      tabIndex={0}
      aria-selected={selected}
      data-key={i.key}
      className={active ? "iq-current" : ""}
      onClick={(e) => (e.shiftKey || e.ctrlKey || e.metaKey ? actions.current.mark(i, n, e.shiftKey) : actions.current.open(i.key))}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
        if (["ArrowDown", "ArrowUp", "j", "k", "x", "Enter", " "].includes(e.key)) e.preventDefault();
        if (e.key === "Enter") actions.current.open(i.key);
        if (e.key === "x" || e.key === " ") actions.current.mark(i, n, e.shiftKey);
        if (["j", "ArrowDown"].includes(e.key)) (e.currentTarget.nextElementSibling as HTMLElement)?.focus();
        if (["k", "ArrowUp"].includes(e.key)) (e.currentTarget.previousElementSibling as HTMLElement)?.focus();
      }}
    >
      <td>
        <input
          type="checkbox"
          checked={selected}
          aria-label={"Select " + i.key}
          onChange={() => {}}
          onClick={(e) => {
            e.stopPropagation();
            actions.current.mark(i, n, e.shiftKey);
          }}
        />
      </td>
      {columns.map((k) => (
        <td key={k} data-col={k}>
          {k === "key" ? (
            <a href={"/browse/" + i.key} onClick={(e) => (e.metaKey || e.ctrlKey || e.shiftKey ? e.stopPropagation() : e.preventDefault())}>
              <Cell i={i} k={k} d={directory} />
            </a>
          ) : (
            <Cell i={i} k={k} d={directory} />
          )}
        </td>
      ))}
    </tr>
  );
});
function StatusCounts({ q, tracker, run, close }: { q: string; tracker?: string; run: (q: string) => void; close: () => void }) {
  const d = useDirectory();
  const t = d.trackers.find((t) => t.id === tracker);
  const [results, set] = useState<{ name: string; n: number; query: string }[]>();
  useEffect(() => {
    const ctrl = new AbortController();
    const choices = t
      ? t.states.map((s) => ({ name: s.name, field: "status", v: s.name }))
      : [
          { name: "Open", field: "done", v: "false" },
          { name: "Done", field: "done", v: "true" },
        ];
    const { terms, order } = parts(q);
    const base = terms.filter((n) => n.kind !== "clause" || !["status", "done"].includes(n.field));
    Promise.all(
      choices.map(async (c) => {
        const query = join([...base, { kind: "clause", field: c.field, op: "=", values: [c.v] }], order);
        const compiled = compile(query, d);
        const b = await read(
          compiled.branches ? requestPath(compiled, 0, 1) : compiled.query.replace(/_sort=.*/, "_summary=count"),
          ctrl.signal,
        );
        return { name: c.name, n: b.total ?? -1, query };
      }),
    )
      .then((rows) => {
        if (!ctrl.signal.aborted) set(rows);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) {
          notify(e.message, "error");
          set([]);
        }
      });
    return () => ctrl.abort();
  }, [q, tracker]);
  return (
    <Sheet className="iq-filter-sheet" title="By status" close={close}>
      <p>Counts keep your other filters. Choose a status to replace the current status filter.</p>
      {!results ? (
        <div className="spinner" />
      ) : (
        results.map((r) => (
          <button
            className="iq-option"
            key={r.name}
            onClick={() => {
              close();
              run(r.query);
            }}
          >
            {r.name}
            <small>{r.n < 0 ? "Unknown" : r.n.toLocaleString()}</small>
          </button>
        ))
      )}
    </Sheet>
  );
}
