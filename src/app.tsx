import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { searchAll } from "./fhir";
import { PRIORITIES, backlogState, startState, taskToIssue, typeName, type Issue, type Priority } from "./model";
import { Link, match, navigate, useLocation } from "./router";
import {
  closeAccountPrompt, createAccount, createFromForm, draftTask, populateCreate, dismissToast, findIssueByKey, requireAccount, getState, loadAuth, loadBase, loadScope, loadSpace, pollScope, scopeKey, setLive, setMe, spaceById, spaceByKey, spaceDataOf, spaceTrackers, toast, trackerByKey, trackerSpaces, useStore, type Scope,
} from "./store";
import { setLiveEnabled, setLiveIdentity, useLive, useLiveStatus } from "./live/client";
import { setPresenceIdentity, useHere } from "./live/presenceClient";
import { Avatar, Icon, Label, Modal, Picker, PriorityIcon, Spinner, TypeIcon, useUserOptions } from "./ui";
import { MenuButton, type MenuItem } from "./views/kit/Menu";
import { setShowFhir, showFhir, useShowFhir } from "./settings";
import { Board } from "./views/Board";
import { Backlog } from "./views/Backlog";
import { SearchView } from "./views/Search";
import { TrackerList } from "./views/TrackerList";
import { IssueModal, IssuePage } from "./views/Issue";
import { TransitionDialogHost } from "./views/TransitionDialog";
import { WorkflowPage, WorkflowsPage } from "./views/WorkflowPage";
import { FormFill } from "./forms/Fill";
import { Reports } from "./views/Reports";
import { Home, Inbox } from "./views/Home";
import { TRACKER_VIEWS, spaceHome, spaceSections, spaceTabUrl, trackerUrl, type TrackerView } from "./views/common";
import { PageTree } from "./wiki/PageTree";
import { FhirPage } from "./views/FhirPage";
import { About } from "./views/About";
import { HelpPages } from "./blocks/HelpPage";
import { SpaceOverview } from "./views/Overview";
import { MarkdownEditor } from "./views/MarkdownEditor";
import { TokensPage } from "./agent/TokensPage";
import { FormFillPage, FormPage, ResponsePage, SpaceForms, spaceFormsUrl } from "./forms/pages";
import { HIT_KINDS, HitRow, issueHit, useSiteSearch } from "./views/SiteSearch";
import { eventSpaceOf, kindOfSpace, tracksOfEvent } from "./connectathon/data";
import { isTrackApp } from "./connectathon/ui";
import { TrackParticipants } from "./connectathon/TrackViews";
import { NewPageDialog, PageEditor, PageView, SpacePages } from "./wiki/pages";
import { NewFormDialog } from "./forms/pages";
import { CREATE_KINDS, spacesInOrder, type CreateKind } from "./views/CreateMenu";
import logo from "./logo.svg";

// ---------- shell ----------
/**
 * Two modes, switched in the top bar: Pages (spaces, their pages and forms) and Issues (trackers and
 * their views). The URL decides the mode where it can (issues, trackers, boards, searches and workflows
 * are Issues; spaces, pages, forms and responses are Pages); Home, Inbox and the other site pages keep
 * the mode you were in. Each mode remembers where you were in it, for the switch back.
 */
type Mode = "pages" | "issues";
const MODE_KEY = "stoke.mode";
function modeOf(path: string): Mode | undefined {
  if (/^\/(browse|t|workflows)(\/|$)/.test(path) || path === "/issues") return "issues";
  if (/^\/(s|pages|forms|responses)\//.test(path)) return "pages";
}
const lastUrlKey = (m: Mode) => `stoke.last.${m}`;

function App() {
  const { path, query, href } = useLocation();
  const loaded = useStore((s) => s.spacesLoaded);
  const [creating, setCreating] = useState<{ kind: CreateKind; space?: string; tracker?: string } | null>(null);
  const [createMenu, setCreateMenu] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const accountPrompt = useStore((s) => s.accountPrompt);
  const openCreate = (kind: CreateKind, space?: string, tracker?: string) => { requireAccount().then((ok) => ok && setCreating({ kind, space, tracker })); };
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent).detail; openCreate(d.kind, d.space, d.tracker); };
    window.addEventListener("stoke:create", on);
    return () => window.removeEventListener("stoke:create", on);
  }, []);

  useEffect(() => { loadAuth().then(loadBase).catch((e) => toast(`Could not reach ${showFhir() ? "the FHIR server" : "the server"}: ${e.message}`, "error")); }, []);

  // Pages mode: /s/<KEY> (overview), /s/<KEY>/forms, /s/<KEY>/pages, /s/<KEY>/participants (tracks).
  const spaceForms = match("/s/:key/forms", path);
  const spacePages = match("/s/:key/pages", path);
  const overview = match("/s/:key", path);
  const proj = spaceForms ?? spacePages ?? match("/s/:key/:app", path) ?? overview;
  // Issues mode: /t/<KEY> (List), /t/<KEY>/board|backlog|reports, each with ?space=<KEY>.
  const trackerView = match("/t/:key/:view", path);
  const trackerHome = match("/t/:key", path);
  const trackerKey = (trackerView ?? trackerHome)?.key;
  const view: TrackerView | undefined = trackerHome ? "list" : TRACKER_VIEWS.find((v) => v.id === trackerView?.view && v.id !== "list")?.id;
  const spaceFilter = trackerKey ? query.get("space") ?? undefined : undefined;
  // A form's fill page is what people are sent as a link: no sidebar, so it reads as a page of its own.
  const fillPage = match("/forms/:id/fill", path);
  // The page editor gets the whole frame (no sidebar), so Write and Preview fit side by side.
  const focused = Boolean(fillPage || match("/pages/:id/edit", path));
  const spaceKey = proj?.key;
  // Old URLs (/p/<KEY>/…, a space's /issues views and /reports, aliases) go to the matching page.
  const redirect = useStore((s) => (s.spacesLoaded ? canonicalUrl(path, query) : undefined));
  useEffect(() => { if (redirect) navigate(redirect, true); }, [redirect]);
  useEffect(() => setNavOpen(false), [path]);
  useEffect(() => { if (spaceKey && loaded) loadSpace(spaceKey); }, [spaceKey, loaded]);

  // The mode: the URL's, else the one you were in.
  const urlMode = modeOf(path);
  const [stickyMode, setStickyMode] = useState<Mode>(() => (localStorage.getItem(MODE_KEY) as Mode) || "pages");
  useEffect(() => {
    if (!urlMode || redirect) return;
    setStickyMode(urlMode);
    localStorage.setItem(MODE_KEY, urlMode);
    sessionStorage.setItem(lastUrlKey(urlMode), href);
  }, [href, urlMode, redirect]);
  const mode = urlMode ?? stickyMode;

  // Pages with global URLs (a form, a response, a page, an issue) tell the shell which space (and tracker) they are in.
  const pageSpace = useStore((s) => s.pageSpace);
  const pageTracker = useStore((s) => s.pageTracker);
  const sideKey = spaceKey ?? pageSpace;
  const sideTracker = trackerKey ?? pageTracker;
  // The issues on screen: a tracker view's scope; on an issue page or an open issue, its space's; on a space page, the space's.
  const issueKey = match("/browse/:key", path)?.key ?? query.get("selectedIssue") ?? undefined;
  const issueSpaceId = useStore((s) => (issueKey ? findIssueByKey(issueKey)?.space : undefined));
  const trackerId = useStore((s) => (trackerKey ? trackerByKey(trackerKey, s)?.id : undefined));
  const filterSpaceId = useStore((s) => spaceByKey(spaceFilter, s)?.id);
  const onSpaceId = useStore((s) => spaceByKey(spaceKey, s)?.id) ?? issueSpaceId;
  const liveScope = useMemo<Scope | undefined>(() => (trackerKey ? (trackerId ? { tracker: trackerId, space: filterSpaceId } : undefined) : onSpaceId ? { space: onSpaceId } : undefined), [trackerKey, trackerId, filterSpaceId, onSpaceId]);
  const liveScopeKey = liveScope ? scopeKey(liveScope) : "";
  // The spaces whose activity that scope needs: its space, or every space using its tracker.
  const liveSpaces = useStore((s) => (liveScope?.space ? [spaceById(liveScope.space, s)?.key] : liveScope?.tracker ? trackerSpaces(liveScope.tracker, s).map((p) => p.key) : []).filter(Boolean).join(","));
  // Refetch on a live notification (src/live/client.ts), polling only while the stream is down.
  const me = useStore((s) => s.me);
  const liveOn = useStore((s) => s.live);
  useEffect(() => { setLiveIdentity(me); setLiveEnabled(liveOn); setPresenceIdentity(me, liveOn); }, [me, liveOn]);
  // Presence: on a space page the tab is "in" the space (its Group); object pages say more (DetailLayout).
  const spaceGroup = useStore((s) => (spaceKey ? s.spaces.find((p) => p.key === spaceKey)?.id : undefined));
  useHere(spaceGroup ? `Group/${spaceGroup}` : undefined, spaceKey, 0);
  const refetch = () => { if (liveScope) pollScope(liveScope).catch(() => {}); };
  // Boards and lists show issues and sprints: comments and form changes need no refetch here.
  useLive({ space: liveSpaces || undefined }, (n) => { if (n.slot === "gap" || n.focus.some((f) => /^(Task|Basic)\//.test(f))) refetch(); }, refetch);
  const spaceMissing = useStore((s) => Boolean(spaceKey && s.spacesLoaded && !s.spaces.some((p) => p.key === spaceKey)));
  const spaceError = useStore((s) => spaceDataOf(s, spaceKey)?.error);
  const trackerMissing = useStore((s) => Boolean(trackerKey && s.spacesLoaded && !trackerByKey(trackerKey, s)));
  const scopeError = useStore((s) => (trackerKey && liveScopeKey ? s.data[liveScopeKey]?.error : undefined));

  // Create follows the mode: Issues puts a new issue in the tracker (and space) on screen, Pages a new page in the space.
  const createTracker = mode === "issues" ? sideTracker : undefined;
  const createSpace = mode === "issues" ? spaceFilter ?? (issueKey ? pageSpace : undefined) : sideKey;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      const typing = el.closest("input, textarea, select, [contenteditable]");
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPaletteOpen((o) => !o); return; }
      if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector(".modal, .popover")) return;
      if (e.key === "c") { e.preventDefault(); setCreateMenu((n) => n + 1); }
      else if (e.key === "/") { e.preventDefault(); setPaletteOpen(true); }
      else if (e.key === "?") setHelp(true);
      else if (e.key === "[") window.dispatchEvent(new Event("stoke:toggle-sidebar"));
      else if (trackerKey && e.key === "b") navigate(trackerUrl(trackerKey, "board", spaceFilter));
      else if (trackerKey && e.key === "l") navigate(trackerUrl(trackerKey, "backlog", spaceFilter));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [trackerKey, spaceFilter]);

  /** The switch: back to where you were in that mode; the first time, somewhere that fits what is on screen. */
  const switchMode = (m: Mode) => {
    setStickyMode(m);
    localStorage.setItem(MODE_KEY, m);
    if (m === mode && urlMode === m) return;
    const s = getState();
    const last = sessionStorage.getItem(lastUrlKey(m));
    if (last) return navigate(last);
    if (m === "issues") {
      const sp = spaceByKey(sideKey, s);
      const t = (sp && spaceTrackers(sp, s)[0]) ?? s.trackers[0];
      if (t) navigate(trackerUrl(t.key, "list", sp && sp.trackers.includes(t.id) ? sp.key : undefined));
    } else {
      const sp = spaceFilter ?? pageSpace;
      navigate(sp ? spaceHome(sp) : "/");
    }
  };

  // A track space's own page: /s/<KEY>/participants.
  const appMatch = match("/s/:key/:app", path);
  const trackApp = appMatch && isTrackApp(appMatch.app) ? appMatch : null;
  const trackSpace = useStore((s) => (trackApp ? s.spaces.find((x) => x.key === trackApp.key && kindOfSpace(x) === "track") : undefined));
  const selected = query.get("selectedIssue");
  let page: React.ReactNode;
  if (!loaded || redirect) page = <div className="center-fill"><Spinner /></div>;
  else if (path === "/") page = <Home />;
  else if (path === "/inbox") page = <Inbox />;
  else if (match("/browse/:key", path)) page = <IssuePage issueKey={match("/browse/:key", path)!.key} />;
  else if (path === "/issues") page = <SearchView />;
  else if (trackerKey && trackerMissing) page = <div className="empty-state"><h2>No tracker {trackerKey}</h2><Link to="/">Go home</Link></div>;
  else if (trackerKey && scopeError) page = <div className="empty-state"><h2>Could not load {trackerKey}</h2><p className="muted">{scopeError}</p><button className="btn" onClick={() => liveScope && loadScope(liveScope, true)}>Try again</button></div>;
  else if (trackerKey && view === "list") page = <TrackerList trackerKey={trackerKey} spaceKey={spaceFilter} />;
  else if (trackerKey && view === "board") page = <Board trackerKey={trackerKey} spaceKey={spaceFilter} />;
  else if (trackerKey && view === "backlog") page = <Backlog trackerKey={trackerKey} spaceKey={spaceFilter} />;
  else if (trackerKey && view === "reports") page = <Reports trackerKey={trackerKey} spaceKey={spaceFilter} />;
  else if (path === "/workflows") page = <WorkflowsPage />;
  else if (match("/workflows/:key", path)) page = <WorkflowPage workflowKey={match("/workflows/:key", path)!.key} />;
  else if (path === "/fhir") page = <FhirPage />;
  else if (path === "/about") page = <About />;
  else if (path === "/help/pages") page = <HelpPages />;
  else if (path === "/settings/agent-tokens") page = <TokensPage />;
  else if (fillPage) page = <FormFillPage id={fillPage.id} />;
  else if (match("/forms/:id", path)) page = <FormPage id={match("/forms/:id", path)!.id} />;
  else if (match("/responses/:id", path)) page = <ResponsePage id={match("/responses/:id", path)!.id} />;
  else if (match("/pages/:id/edit", path)) page = <PageEditor id={match("/pages/:id/edit", path)!.id} />;
  else if (match("/pages/:id", path)) page = <PageView id={match("/pages/:id", path)!.id} />;
  else if (proj && spaceMissing) page = <div className="empty-state"><h2>Space {proj.key} not found</h2><p className="muted">No space has that key.</p><Link to="/">See all spaces</Link></div>;
  else if (proj && spaceError) page = <div className="empty-state"><h2>Could not load {proj.key}</h2><p className="muted">{spaceError}</p><button className="btn" onClick={() => loadSpace(proj.key, true)}>Try again</button></div>;
  else if (overview) page = <SpaceOverview spaceKey={overview.key} />;
  else if (spaceForms) page = <SpaceForms spaceKey={spaceForms.key} />;
  else if (spacePages) page = <SpacePages spaceKey={spacePages.key} />;
  else if (trackApp && trackSpace) page = <TrackParticipants space={trackSpace} />;
  else page = <div className="empty-state"><h2>Page not found</h2><Link to="/">Go home</Link></div>;

  const nav = { mode, path, spaceKey: sideKey, trackerKey: sideTracker, view, spaceFilter, pageId: match("/pages/:id", path)?.id };
  return (
    <div className="app">
      <TopBar mode={mode} onMode={switchMode} onCreate={(k) => openCreate(k, createSpace, createTracker)} createSignal={createMenu} onSearch={() => setPaletteOpen(true)} onHelp={() => setHelp(true)} onMenu={() => setNavOpen(true)} />
      <div className="body">
        {!focused && <Sidebar {...nav} />}
        <main className="main">{page}{!focused && <SiteFooter />}</main>
      </div>
      {navOpen && <NavDrawer {...nav} onMode={switchMode} onClose={() => setNavOpen(false)} />}
      {selected && <IssueModal issueKey={selected} />}
      {creating && <CreateDialog kind={creating.kind} space={creating.space} tracker={creating.tracker} onClose={() => setCreating(null)} />}
      {paletteOpen && <Palette onClose={() => setPaletteOpen(false)} onCreate={() => { setPaletteOpen(false); openCreate("issue", createSpace, createTracker); }} />}
      {help && <Shortcuts onClose={() => setHelp(false)} />}
      {accountPrompt && <AccountChooser />}
      <TransitionDialogHost />
      <Toasts />
    </div>
  );
}

/** New issue / page / form, in the space (and tracker) you are in (each dialog has pickers). */
function CreateDialog({ kind, space: key, tracker, onClose }: { kind: CreateKind; space?: string; tracker?: string; onClose: () => void }) {
  const spaces = useStore((s) => s.spaces);
  const space = spaces.find((s) => s.key === key) ?? spacesInOrder(spaces)[0]?.space;
  if (kind === "issue" || !space) return <CreateIssue defaultSpace={key} defaultTracker={tracker} onClose={onClose} />;
  if (kind === "page") return <NewPageDialog space={space} onClose={onClose} />;
  return <NewFormDialog spaceId={space.id} onClose={onClose} />;
}

/** Pages | Issues: one segmented control; the mode on is filled and bold, not only coloured. */
function ModeSwitch({ mode, onMode, className = "" }: { mode: Mode; onMode: (m: Mode) => void; className?: string }) {
  return (
    <div className={`mode-switch ${className}`} role="group" aria-label="Mode">
      {(["pages", "issues"] as Mode[]).map((m) => (
        <button key={m} className={mode === m ? "on" : ""} aria-pressed={mode === m} onClick={() => onMode(m)}>{m === "pages" ? "Pages" : "Issues"}</button>
      ))}
    </div>
  );
}

function TopBar({ mode, onMode, onCreate, createSignal, onSearch, onHelp, onMenu }: { mode: Mode; onMode: (m: Mode) => void; onCreate: (k: CreateKind) => void; createSignal: number; onSearch: () => void; onHelp: () => void; onMenu: () => void }) {
  // Create's first item is the mode's own kind.
  const kinds = mode === "issues" ? CREATE_KINDS : [...CREATE_KINDS.filter((k) => k.id !== "issue"), ...CREATE_KINDS.filter((k) => k.id === "issue")];
  return (
    <header className="topbar">
      <button className="icon-btn menu-btn" onClick={onMenu} aria-label="Open navigation" aria-haspopup="dialog"><Icon name="menu" size={20} /></button>
      <Link to="/" className="brand" title="Home">
        <img src={logo} width={28} height={28} alt="" />
        <span>Stoke</span>
      </Link>
      <ModeSwitch mode={mode} onMode={onMode} className="topbar-mode" />
      <button className="search-trigger" onClick={onSearch}><Icon name="search" /> <span>Search</span><kbd>⌘K</kbd></button>
      <MenuButton label="Create (c)" className="btn btn-primary create-btn" width={240} align="left" openSignal={createSignal}
        items={kinds.map((k) => ({ label: k.label, hint: k.hint, run: () => onCreate(k.id) }))}>
        <Icon name="plus" /> <span>Create</span>
      </MenuButton>
      <div className="grow" />
      <StreamNotice />
      <AccountMenu onHelp={onHelp} />
    </header>
  );
}

/** Online or offline, as the browser sees it. */
function useOnline() {
  return useSyncExternalStore((f) => { addEventListener("online", f); addEventListener("offline", f); return () => { removeEventListener("online", f); removeEventListener("offline", f); }; }, () => navigator.onLine);
}

/** Shown only when live updates are on but the stream is down; quiet otherwise. */
function StreamNotice() {
  const live = useStore((s) => s.live);
  const stream = useLiveStatus();
  const online = useOnline();
  if (!live) return null;
  if (!online) return <span className="stream-notice" role="status">Offline — changes may be stale</span>;
  if (stream === "polling") return <span className="stream-notice" role="status" title="The live stream is down; the page checks for changes every 7 s until it reconnects">Reconnecting…</span>;
  return null;
}
export const GithubMark = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z" /></svg>
);

/**
 * Where an old or partial URL should go: /p/<KEY>/<view> (before spaces) and a space's Issues views
 * (/s/<KEY>/issues/…, /s/<KEY>/reports, before Issues mode) go to its first tracker's view narrowed to
 * the space; /t/<KEY>/list to /t/<KEY>; form and page aliases to their short URLs; /fhir-console to /fhir.
 */
function canonicalUrl(path: string, query: URLSearchParams): string | undefined {
  const s = getState();
  if (path === "/fhir-console") return "/fhir";
  const toTracker = (key: string, view: TrackerView) => {
    const sp = spaceByKey(key, s);
    if (!sp) return spaceHome(key);
    const t = trackerByKey(query.get("tracker") ?? "", s) ?? spaceTrackers(sp, s)[0];
    return t ? trackerUrl(t.key, view, sp.key) : spaceHome(key);
  };
  const old = match("/p/:key/:view", path) ?? match("/p/:key", path);
  if (old) return toTracker(old.key, ({ backlog: "backlog", issues: "list", reports: "reports" } as Record<string, TrackerView>)[old.view] ?? "board");
  const issues = match("/s/:key/issues/:view", path) ?? match("/s/:key/issues", path);
  if (issues) return toTracker(issues.key, TRACKER_VIEWS.find((v) => v.id === issues.view)?.id ?? "list");
  const reports = match("/s/:key/reports", path);
  if (reports) return toTracker(reports.key, "reports");
  const list = match("/t/:key/list", path);
  if (list) return trackerUrl(list.key, "list", query.get("space") ?? undefined);
  // Form pages have short global URLs; /s/<KEY>/forms/<id> is an alias.
  const form = match("/s/:key/forms/:id", path);
  if (form) return `/forms/${encodeURIComponent(form.id)}`;
  // Pages too: /s/<KEY>/pages/<id> is an alias of /pages/<id>.
  const pg = match("/s/:key/pages/:id", path);
  if (pg) return `/pages/${encodeURIComponent(pg.id)}`;
}

interface NavProps { mode: Mode; path: string; spaceKey?: string; trackerKey?: string; view?: TrackerView; spaceFilter?: string; pageId?: string }

/**
 * The sidebar: Home and Inbox, then the mode's list. Pages: the spaces (each event with its tracks
 * under it); under the space you are in, its Participants (a track), Forms and Pages, with its page
 * tree. Issues: Search issues and the trackers; under the tracker you are in, Board, Backlog, List,
 * Reports (keeping the space filter) and its Workflow.
 */
function NavLinks({ mode, path, spaceKey, trackerKey, view, spaceFilter, pageId }: NavProps) {
  const spaces = useStore((s) => s.spaces);
  const trackers = useStore((s) => s.trackers);
  const item = (to: string, icon: string, label: string) => {
    const on = path === to;
    return <Link key={to} to={to} className={`side-item ${on ? "active" : ""}`} aria-current={on ? "page" : undefined}><Icon name={icon} /> {label}</Link>;
  };
  /** An item under the current space or tracker. */
  const sub = (to: string, label: string, on: boolean, icon: string) => (
    <Link key={to} to={to} className={`side-item side-sub ${on ? "active" : ""}`} aria-current={on ? "page" : undefined}><Icon name={icon} size={14} /> {label}</Link>
  );
  const current = spaces.find((x) => x.key === spaceKey);
  return (
    <>
      {item("/", "home", "Home")}
      {item("/inbox", "inbox", "Inbox")}
      {mode === "pages" ? <>
        <div className="side-section">Spaces</div>
        <nav className="side-spaces" aria-label="Spaces">
          {spacesInOrder(spaces).map(({ space: x, depth }) => {
            const on = x.key === spaceKey;
            return (
              <React.Fragment key={x.id}>
                <Link to={spaceHome(x.key)} className={`side-item side-space d${depth} ${on ? "active" : ""}`} aria-current={on && path === spaceHome(x.key) ? "page" : undefined}>
                  {depth === 0 && <span className="proj-avatar sm" style={{ background: x.color }}>{x.key.slice(0, 2)}</span>}<span>{x.name}</span>
                </Link>
                {on && current && <div className={`side-subs d${depth}`}>
                  {spaceSections(current).map((t) => sub(spaceTabUrl(current.key, t.id), t.name, path === spaceTabUrl(current.key, t.id), t.icon))}
                  <PageTree space={current} pageId={pageId} />
                </div>}
              </React.Fragment>
            );
          })}
        </nav>
      </> : <>
        {item("/issues", "search", "Search issues")}
        <div className="side-section">Trackers</div>
        <nav className="side-spaces" aria-label="Trackers">
          {trackers.map((t) => {
            const on = t.key === trackerKey;
            return (
              <React.Fragment key={t.id}>
                <Link to={trackerUrl(t.key)} className={`side-item side-space side-tracker d0 ${on ? "active" : ""}`} title={t.name}>
                  <span className="tracker-key">{t.key}</span><span>{t.name}</span>
                </Link>
                {on && <div className="side-subs d0">
                  {TRACKER_VIEWS.map((v) => sub(trackerUrl(t.key, v.id, spaceFilter), v.name, view === v.id, v.icon))}
                  {sub(`/workflows/${t.workflowKey}`, "Workflow", path === `/workflows/${t.workflowKey}`, "workflow")}
                </div>}
              </React.Fragment>
            );
          })}
        </nav>
      </>}
    </>
  );
}

const SIDEBAR = { min: 180, max: 480, initial: 240, key: "stoke.sidebar" };
const loadSidebar = (): { width: number; collapsed: boolean } => {
  try { const v = JSON.parse(localStorage.getItem(SIDEBAR.key) ?? "{}"); return { width: clampWidth(Number(v.width) || SIDEBAR.initial), collapsed: Boolean(v.collapsed) }; }
  catch { return { width: SIDEBAR.initial, collapsed: false }; }
};
const clampWidth = (w: number) => Math.round(Math.min(SIDEBAR.max, Math.max(SIDEBAR.min, w)));

/**
 * The desktop sidebar. Drag its edge to resize, double-click the edge to fit the longest name,
 * collapse with the button or "[". Width and collapsed state are remembered in this browser.
 */
function Sidebar(nav: NavProps) {
  const { spaceKey, path } = nav;
  const [state, setState] = useState(loadSidebar);
  const aside = useRef<HTMLElement>(null);
  const update = (next: Partial<typeof state>) => setState((s) => { const v = { ...s, ...next }; localStorage.setItem(SIDEBAR.key, JSON.stringify(v)); return v; });
  useEffect(() => {
    const toggle = () => setState((s) => { const v = { ...s, collapsed: !s.collapsed }; localStorage.setItem(SIDEBAR.key, JSON.stringify(v)); return v; });
    window.addEventListener("stoke:toggle-sidebar", toggle);
    return () => window.removeEventListener("stoke:toggle-sidebar", toggle);
  }, []);
  // Keep the space on screen visible in the list (a track far down the event's list).
  useEffect(() => { aside.current?.querySelector(".side-item.active")?.scrollIntoView({ block: "nearest" }); }, [spaceKey, path, state.collapsed]);
  const drag = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX, startW = state.width;
    const move = (m: PointerEvent) => update({ width: clampWidth(startW + m.clientX - startX) });
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); document.body.classList.remove("resizing-x"); };
    document.body.classList.add("resizing-x");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  // Fit: the width at which no item wraps (measured unwrapped), within the limits.
  const fit = () => {
    const el = aside.current;
    if (!el) return;
    el.classList.add("measuring");
    const w = el.scrollWidth;
    el.classList.remove("measuring");
    update({ width: clampWidth(w + 2) });
  };
  const key = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 40 : 10;
    if (e.key === "ArrowLeft") { e.preventDefault(); update({ width: clampWidth(state.width - step) }); }
    else if (e.key === "ArrowRight") { e.preventDefault(); update({ width: clampWidth(state.width + step) }); }
    else if (e.key === "Enter") { e.preventDefault(); fit(); }
  };
  // One toggle, in the same place either way: on the sidebar's edge near the top.
  const toggle = (
    <button className="sidebar-toggle" onClick={() => update({ collapsed: !state.collapsed })} aria-expanded={!state.collapsed}
      aria-label={state.collapsed ? "Expand sidebar" : "Collapse sidebar"} title={`${state.collapsed ? "Expand" : "Collapse"} sidebar ( [ )`}>
      <Icon name={state.collapsed ? "right" : "left"} size={14} />
    </button>
  );
  if (state.collapsed) return <div className="sidebar-wrap collapsed"><aside className="sidebar collapsed" />{toggle}</div>;
  return (
    <div className="sidebar-wrap" style={{ width: state.width }}>
      <aside className="sidebar" ref={aside}>
        <NavLinks {...nav} />
      </aside>
      <div className="sidebar-resize" role="separator" aria-orientation="vertical" aria-label="Resize sidebar (double-click to fit)" aria-valuemin={SIDEBAR.min} aria-valuemax={SIDEBAR.max} aria-valuenow={state.width}
        tabIndex={0} title="Drag to resize · double-click to fit" onPointerDown={drag} onDoubleClick={fit} onKeyDown={key} />
      {toggle}
    </div>
  );
}

/** The phone's navigation: the mode switch first, then the mode's list. */
function NavDrawer({ onMode, onClose, ...nav }: NavProps & { onMode: (m: Mode) => void; onClose: () => void }) {
  return (
    <Modal onClose={onClose} label="Navigation" drawer>
      <div className="drawer-head">
        <span className="brand-text"><img src={logo} width={24} height={24} alt="" /> Stoke</span>
        <div className="grow" />
        <button className="icon-btn" onClick={onClose} aria-label="Close navigation"><Icon name="close" /></button>
      </div>
      <nav className="drawer-nav" aria-label="Main">
        <ModeSwitch mode={nav.mode} onMode={onMode} className="drawer-mode" />
        <NavLinks {...nav} />
      </nav>
    </Modal>
  );
}

/** Under every page: where agents (and curious people) start. The FHIR links go with FHIR details. */
function SiteFooter() {
  const fhir = useShowFhir();
  return (
    <footer className="site-footer small muted">
      {fhir && <><Link to="/fhir" className="fhir-link"><Icon name="fhir" size={12} /> FHIR</Link> <span aria-hidden>·</span> <Link to="/about">How it works</Link> <span aria-hidden>·</span></>}
      <span className="row-inline"><Icon name="agent" size={12} /> <a href="/llms.txt">llms.txt</a> for agents</span> <span aria-hidden>·</span> <span>Press <kbd>?</kbd> for keyboard shortcuts</span>
    </footer>
  );
}

// ---------- accounts (Practitioner resources, no passwords) ----------
/**
 * Who you are. Signed out, the button opens the account chooser directly; signed in, it shows
 * your name and a menu about your account only (site pages live in the sidebar and footer).
 */
type Theme = "system" | "light" | "dark";
/** System / Light / Dark, remembered in this browser (stoke.theme); index.html applies it before first paint. */
function ThemeChoice() {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem("stoke.theme") as Theme) || "system");
  const pick = (t: Theme) => {
    setTheme(t);
    if (t === "system") localStorage.removeItem("stoke.theme"); else localStorage.setItem("stoke.theme", t);
    (window as any).stokeApplyTheme?.();
  };
  return (
    <div className="theme-choice">
      <span id="theme-label">Theme</span>
      <div className="seg" role="radiogroup" aria-labelledby="theme-label">
        {(["system", "light", "dark"] as Theme[]).map((t) => (
          <button key={t} role="radio" aria-checked={theme === t} className={theme === t ? "on" : ""} onClick={() => pick(t)}>{t[0].toUpperCase() + t.slice(1)}</button>
        ))}
      </div>
    </div>
  );
}

/** "Show FHIR details": the FHIR overlay on or off (src/settings.ts), next to the theme. */
function FhirChoice() {
  const on = useShowFhir();
  return (
    <label className="theme-choice setting-check">
      <span><Icon name="fhir" size={14} /> Show FHIR details</span>
      <input type="checkbox" role="switch" checked={on} onChange={(e) => setShowFhir(e.target.checked)} />
    </label>
  );
}
const Settings = () => <><ThemeChoice /><FhirChoice /></>;

function AccountMenu(_: { onHelp: () => void }) {
  const me = useStore((s) => s.me);
  const auth = useStore((s) => s.auth);
  const user = useStore((s) => s.users.get(s.me));
  const live = useStore((s) => s.live);
  const name = user?.name ?? me;
  if (!me) return (
    <MenuButton label="Choose account" items={[{ label: "Choose an account…", hint: "No password: pick who you are", run: () => requireAccount() }]} foot={<Settings />} width={260} className="btn btn-primary-subtle">
      <Icon name="user" /> <span>Choose account</span>
    </MenuButton>
  );
  const items: MenuItem[] = [
    { label: "My open issues", run: () => navigate(`/issues?q=${encodeURIComponent("assignee = currentUser() AND status != Done ORDER BY priority")}`) },
    { label: "Agent tokens", run: () => navigate("/settings/agent-tokens") },
    { label: `Live updates: ${live ? "on" : "off"}`, run: () => setLive(!live) },
    ...(auth.user ? [{ label: "Sign out", run: () => { location.href = "/auth/logout"; } }]
      : [{ label: "Switch account…", run: () => { setMe(""); requireAccount(); } }, { label: "Sign out", hint: "Browse without an account", run: () => { setMe(""); toast("Signed out: browsing without an account"); } }]),
  ];
  const head = <div className="acct-head"><Avatar id={me} size={36} /><div className="min0"><b className="ellipsis">{name}</b><div className="muted small">Everything you do here is recorded as {name}.</div></div></div>;
  return (
    <MenuButton label={`Account: ${name}`} items={items} head={head} foot={<Settings />} width={280} className="me-picker me-named">
      <Avatar id={me} size={28} title={false} /> <span className="me-name ellipsis">{name}</span>
    </MenuButton>
  );
}

function AccountChooser() {
  const users = useStore((s) => s.users);
  const auth = useStore((s) => s.auth);
  const [q, setQ] = useState("");
  const [mode, setMode] = useState<"pick" | "create">("pick");
  const [name, setName] = useState("");
  const [login, setLogin] = useState("");
  const [busy, setBusy] = useState(false);
  const [hi, setHi] = useState(0);
  const list = [...users.values()]
    .filter((u) => !q || u.name.toLowerCase().includes(q.toLowerCase()) || u.login?.toLowerCase().includes(q.toLowerCase().replace(/^@/, "")))
    .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 60);
  const pick = (id: string) => { setMe(id); closeAccountPrompt(true); toast(`Acting as ${users.get(id)?.name ?? id}`, "success"); };
  const cleanLogin = login.trim().replace(/^@/, "");
  const existing = cleanLogin && [...users.values()].find((u) => u.login?.toLowerCase() === cleanLogin.toLowerCase());
  const create = async () => {
    if (!name.trim()) return;
    if (existing) return pick(existing.id);
    setBusy(true);
    try { const u = await createAccount(name.trim(), cleanLogin || undefined); pick(u.id); }
    catch (e: any) { toast(`Could not create account: ${e.message}`, "error"); }
    finally { setBusy(false); }
  };
  return (
    <Modal onClose={() => closeAccountPrompt(false)} label="Choose an account" width={520}>
      <div className="modal-head"><h2>{mode === "pick" ? "Who are you?" : "Create an account"}</h2><button className="icon-btn" onClick={() => closeAccountPrompt(false)} aria-label="Close"><Icon name="close" /></button></div>
      <div className="modal-body">
        <p className="muted small acct-note">There are no passwords: pick anyone, and your edits are recorded as theirs. This browser remembers your choice.</p>
        {mode === "pick" ? (
          <>
            <input autoFocus className="input" placeholder="Search people by name or GitHub login" value={q} onChange={(e) => { setQ(e.target.value); setHi(0); }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(list.length - 1, h + 1)); }
                if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
                if (e.key === "Enter" && list[hi]) pick(list[hi].id);
              }} />
            <div className="acct-list" role="listbox">
              {list.map((u, ix) => (
                <div key={u.id} role="option" aria-selected={ix === hi} className={`acct-row ${ix === hi ? "hi" : ""}`} onMouseEnter={() => setHi(ix)} onClick={() => pick(u.id)}>
                  <Avatar id={u.id} size={32} title={false} />
                  <div className="min0 grow"><div className="ellipsis">{u.name}</div>{(u.login || showFhir()) && <div className="muted small">{u.login ? `@${u.login}` : `Practitioner/${u.id}`}</div>}</div>
                </div>
              ))}
              {!list.length && <div className="muted pad">Nobody matches “{q}”.</div>}
            </div>
          </>
        ) : (
          <div className="form-grid">
            <label htmlFor="a-name">Display name <span className="req">*</span></label>
            <input id="a-name" autoFocus className="input" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
            <label htmlFor="a-login">GitHub login</label>
            <div className="row gap-sm">
              <input id="a-login" className="input" placeholder="optional, for your avatar" value={login} onChange={(e) => setLogin(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
              {/^[A-Za-z0-9-]{1,39}$/.test(cleanLogin) && <img className="acct-preview" src={`https://avatars.githubusercontent.com/${cleanLogin}?s=64`} alt="" />}
            </div>
            {existing && <><span /><span className="small">@{cleanLogin} already has an account ({existing.name}); Create will use it.</span></>}
          </div>
        )}
      </div>
      <div className="modal-foot">
        {mode === "pick"
          ? <button className="btn" onClick={() => { setMode("create"); setName(q.startsWith("@") ? "" : q); setLogin(q.startsWith("@") ? q.slice(1) : ""); }}><Icon name="plus" /> Create new account</button>
          : <button className="btn" onClick={() => setMode("pick")}>← Pick an existing one</button>}
        <div className="grow" />
        {mode === "pick" && <button className="link-btn" onClick={() => { setMe(""); closeAccountPrompt(false); }}>Continue without an account</button>}
        {auth.githubEnabled && <a className="btn btn-github" href={`/auth/github?return=${encodeURIComponent(location.pathname + location.search)}`}><GithubMark /> Sign in with GitHub</a>}
        {mode === "create" && <button className="btn btn-primary" disabled={!name.trim() || busy} onClick={create}>{busy ? "Creating…" : "Create & continue"}</button>}
      </div>
    </Modal>
  );
}

// ---------- create issue ----------
/**
 * New issue: the space and tracker, then the tracker's Create transition form (pre-filled by the
 * server's $populate, checked as it is filled, the same rules the proxy runs), then what the form does
 * not ask (assignee, labels, sprint, parent, points), sent as the draft Task of POST Task/$create.
 */
function CreateIssue({ defaultSpace, defaultTracker, onClose }: { defaultSpace?: string; defaultTracker?: string; onClose: () => void }) {
  const spaces = useStore((s) => s.spaces);
  const me = useStore((s) => s.me);
  const trackers = useStore((s) => s.trackers);
  // From a tracker view: that tracker, in the space it is narrowed to (else the first space that uses it).
  const startTracker = trackers.find((t) => t.key === defaultTracker);
  const [space, setSpace] = useState(() => defaultSpace ?? (startTracker && spacesInOrder(spaces).find(({ space: x }) => x.trackers.includes(startTracker.id))?.space.key) ?? spacesInOrder(spaces)[0]?.space.key);
  const data = useStore((s) => spaceDataOf(s, space));
  // The tracker: the one on screen, else the space's first; any tracker may be chosen.
  const pr = spaces.find((p) => p.key === space);
  const choices = [...spaceTrackers(pr), ...trackers.filter((t) => !pr?.trackers.includes(t.id))];
  const [trackerId, setTrackerId] = useState<string | undefined>(startTracker?.id);
  const tr = choices.find((t) => t.id === trackerId) ?? choices[0];
  const [assignee, setAssignee] = useState<string | undefined>();
  const [labels, setLabels] = useState<string[]>([]);
  const [sprint, setSprint] = useState<string | undefined>();
  const [parent, setParent] = useState<string | undefined>();
  const [points, setPoints] = useState("");
  const [another, setAnother] = useState(false);
  const [form, setForm] = useState<{ key: string; questionnaire: any; response: any } | undefined>();
  const [formError, setFormError] = useState<string | undefined>();
  const [round, setRound] = useState(0);
  const userOptions = useUserOptions();
  useEffect(() => { loadSpace(space); }, [space]);
  useEffect(() => {
    if (!tr || !pr) return;
    const key = `${tr.id}|${pr.id}|${round}`;
    setFormError(undefined);
    populateCreate(tr, pr).then((p) => setForm({ key, ...p }), (e) => setFormError(e?.message ?? String(e)));
  }, [tr?.id, pr?.id, round]);
  const issues = data && tr ? [...data.issues.values()].filter((i) => i.tracker === tr.id) : [];
  const allLabels = [...new Set(issues.flatMap((i) => i.labels))].sort();
  const parents = issues.filter((i) => i.type !== "subtask").sort((a, b) => b.rank - a.rank);
  const sprints = (data?.sprints ?? []).filter((s) => s.state !== "closed");

  const submit = async (qr: any) => {
    if (!tr || !pr) return;
    const out = await createFromForm(tr, pr, qr, draftTask(tr, pr, { assignee, labels, sprint, parent, points: points ? Number(points) : undefined }));
    if ("errors" in out) {
      if (out.status === 422 || out.status === 400) return { errors: out.errors };
      throw new Error(out.errors.map((e) => e.message).join("; "));
    }
    const i = out.issue;
    toast(`Created ${i.key}`, "success", { label: "View", run: () => navigate(`/browse/${i.key}`) });
    if (another) setRound((n) => n + 1); else onClose();
  };
  const ready = form && tr && pr && form.key === `${tr.id}|${pr.id}|${round}`;
  return (
    <Modal onClose={onClose} label="New issue" width={680}>
      <div className="modal-head"><h2>New issue</h2><button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
      <div className="modal-body create-form">
        <div className="form-grid">
          <label>Space</label>
          <Picker options={spaces.map((p) => ({ value: p.key, label: `${p.name} (${p.key})`, icon: <span className="proj-avatar sm" style={{ background: p.color }}>{p.key.slice(0, 2)}</span> }))} value={space} onPick={(v) => { setSpace(v); setTrackerId(undefined); setSprint(undefined); setParent(undefined); }} className="field-btn">
            {pr && <span className="proj-avatar sm" style={{ background: pr.color }}>{pr.key.slice(0, 2)}</span>} {pr?.name}
          </Picker>
          <label>Tracker</label>
          {choices.length ? <Picker options={choices.map((t) => ({ value: t.id, label: t.name, hint: pr?.trackers.includes(t.id) ? `${t.key} · this space's` : t.key }))} value={tr?.id} onPick={(v: string) => { setTrackerId(v); setParent(undefined); }} search={choices.length > 8} className="field-btn">
            {tr?.name} <span className="muted mono small">{tr?.key}-…</span> <span className="muted small">· {tr?.workflowName}</span>
          </Picker> : <span className="muted">No tracker here</span>}
          <label>Assignee</label>
          <div className="row gap">
            <Picker options={userOptions} value={assignee} onPick={setAssignee} className="field-btn" width={300}><Avatar id={assignee} size={20} /> {assignee ? getState().users.get(assignee)?.name : "Unassigned"}</Picker>
            {assignee !== me && <button type="button" className="link-btn" onClick={() => setAssignee(me)}>Assign to me</button>}
          </div>
          <label>Labels</label>
          <div className="row wrap gap-sm">
            {labels.map((l) => <Label key={l} name={l} onRemove={() => setLabels(labels.filter((x) => x !== l))} />)}
            <Picker options={allLabels.map((l) => ({ value: l, label: l }))} value={labels} multi onPick={(l) => setLabels(labels.includes(l) ? labels.filter((x) => x !== l) : [...labels, l])} onCreate={(t) => setLabels([...labels, t.toLowerCase().replace(/\s+/g, "-")])} className="field-btn subtle">+ Label</Picker>
          </div>
          {sprints.length > 0 && <>
            <label>Sprint</label>
            <Picker options={[{ value: undefined, label: "Backlog (no sprint)" }, ...sprints.map((s) => ({ value: s.id as string | undefined, label: s.name, hint: s.state === "active" ? "active" : undefined }))]} value={sprint} onPick={setSprint} className="field-btn">
              {sprints.find((s) => s.id === sprint)?.name ?? "Backlog (no sprint)"}
            </Picker>
          </>}
          {parents.length > 0 && <>
            <label>Parent</label>
            <Picker options={[{ value: undefined, label: "None" }, ...parents.map((e) => ({ value: e.id as string | undefined, label: e.summary, hint: e.key, icon: <TypeIcon type={e.type} tracker={e.tracker} /> }))]} value={parent} onPick={setParent} className="field-btn" width={360}>
              {parents.find((e) => e.id === parent)?.summary ?? "None"}
            </Picker>
          </>}
          <label htmlFor="c-points">Story points</label>
          <input id="c-points" className="input narrow" type="number" min="0" value={points} onChange={(e) => setPoints(e.target.value)} />
        </div>
        <h3 className="section-h">{form?.questionnaire?.title ?? "Create"}</h3>
        {formError && <p className="ff-notice error" role="alert">Could not load the Create form: {formError}</p>}
        {!ready && !formError && <div className="center-fill pad"><Spinner /></div>}
        {ready && <FormFill key={form.key} questionnaire={form.questionnaire} initial={form.response} hideHeader allowDraft={false}
          launchContext={{ issue: { resourceType: "Task" }, space: pr?.raw, user: { resourceType: "Practitioner", id: me } }}
          submitLabel="Create" onCancel={onClose} onSubmitResponse={submit} />}
        <label className="check-label"><input type="checkbox" checked={another} onChange={(e) => setAnother(e.target.checked)} /> Create another</label>
      </div>
    </Modal>
  );
}

// ---------- command palette ----------
function Palette({ onClose, onCreate }: { onClose: () => void; onCreate: () => void }) {
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const [byKey, setByKey] = useState<Issue[]>([]);
  const spaces = useStore((s) => s.spaces);
  const data = useStore((s) => s.data);
  const key = q.trim().toUpperCase();
  const isKey = /^[A-Z][A-Z0-9]*-\d+$/.test(key);
  // Words: everything at once (src/views/SiteSearch.tsx). An issue key: straight to that issue.
  const hits = useSiteSearch(isKey ? "" : q, 5);
  useEffect(() => {
    if (!isKey) { setByKey([]); return; }
    let live = true;
    searchAll(`Task?identifier=${encodeURIComponent(key)}`, true).then((rs) => live && setByKey(rs.map(taskToIssue))).catch(() => {});
    return () => { live = false; };
  }, [key, isKey]);
  type Item = { id: string; label: React.ReactNode; hint?: string; run: () => void; group: string; hit?: boolean };
  const items: Item[] = useMemo(() => {
    const ql = q.trim().toLowerCase();
    // Issues already loaded in the browser whose key or summary matches, before the server's full-text hits.
    const local = Object.values(data).flatMap((d) => [...d.issues.values()])
      .filter((i) => ql && (i.key.toLowerCase().startsWith(ql) || i.summary.toLowerCase().includes(ql)))
      .slice(0, 5);
    const seen = new Set([...byKey, ...local].map((i) => `t-${i.id}`));
    const all = [...byKey.map((i) => issueHit(i, q)), ...local.map((i) => issueHit(i, q)), ...(hits ?? []).filter((h) => !seen.has(h.id))];
    const out: Item[] = HIT_KINDS.flatMap((k) => all.filter((h) => h.kind === k).slice(0, k === "Issues" ? 8 : 5))
      .map((h) => ({ id: h.id, group: h.kind, hit: true, label: <HitRow hit={h} q={q} />, run: () => navigate(h.href) }));
    // Connectathon events and tracks first: straight to their landing pages.
    const cat: Item[] = spaces.filter((p) => kindOfSpace(p)).map((p) => {
        const ev = kindOfSpace(p) === "track" ? eventSpaceOf(spaces, p) : undefined;
        return { id: `cat-${p.key} ${p.name} ${ev?.name ?? ""}`, group: kindOfSpace(p) === "event" ? "Events" : "Tracks", hint: p.key,
          label: <><span className="proj-avatar sm" style={{ background: p.color }}>{p.key.slice(0, 2)}</span> <span className="ellipsis">{p.name}{ev ? <span className="muted"> · {ev.name}</span> : null}</span></>, run: () => navigate(spaceHome(p.key)) };
      }).filter((x) => ql.length > 0 || x.group === "Events");
    out.unshift(...cat.filter((x) => !ql || x.id.toLowerCase().includes(ql)).slice(0, 8));
    const nav: Item[] = [
      { id: "create", group: "Actions", label: <><Icon name="plus" /> New issue</>, run: onCreate },
      { id: "filters", group: "Actions", label: <><Icon name="filter" /> Search & filters</>, run: () => navigate(`/issues${q ? `?q=${encodeURIComponent(`text ~ "${q.replace(/"/g, "")}" ORDER BY updated DESC`)}` : ""}`) },
      ...(showFhir() ? [{ id: "fhir", group: "Actions", label: <><Icon name="fhir" /> FHIR</>, run: () => navigate("/fhir") }] : []),
      ...spaces.filter((p) => kindOfSpace(p) !== "track").flatMap((p) => [
        { id: `f-${p.key}`, group: "Spaces", label: <><span className="proj-avatar sm" style={{ background: p.color }}>{p.key.slice(0, 2)}</span> {p.name} · Forms</>, run: () => navigate(spaceFormsUrl(p.key)) },
      ]),
    ].filter((x) => !ql || String(x.id + " " + (x.label as any)?.props?.children?.toString()).toLowerCase().includes(ql) || x.group === "Actions");
    return [...out, ...nav];
  }, [q, hits, byKey, data, spaces]);
  useEffect(() => setHi(0), [q]);
  const run = (i: Item) => { onClose(); i.run(); };
  let lastGroup = "";
  return (
    <Modal onClose={onClose} label="Search" width={640} className="palette">
      <div className="palette-input"><Icon name="search" />
        <input autoFocus placeholder="Search issues, pages, comments, forms, people…" aria-label="Search" value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(items.length - 1, h + 1)); }
            if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
            if (e.key === "Enter" && items[hi]) run(items[hi]);
          }} />
      </div>
      <div className="palette-list">
        {items.map((it, ix) => {
          const head = it.group !== lastGroup ? <div className="palette-group" key={"g" + it.group}>{it.group}</div> : null;
          lastGroup = it.group;
          return (
            <React.Fragment key={it.id}>
              {head}
              <div className={`palette-item ${it.hit ? "hit-item" : ""} ${ix === hi ? "hi" : ""}`} onMouseEnter={() => setHi(ix)} onClick={() => run(it)}>
                {it.label}{!it.hit && <><span className="grow" />{it.hint && <span className="muted small mono">{it.hint}</span>}</>}
              </div>
            </React.Fragment>
          );
        })}
      </div>
      <div className="palette-foot muted small">{hits === null ? "Searching…" : "↑↓ to move · ↵ to open"}</div>
    </Modal>
  );
}

function Shortcuts({ onClose }: { onClose: () => void }) {
  const groups: [string, [string, string][]][] = [
    ["Global", [["c", "Create: new issue, page or form"], ["/  or  ⌘K", "Search"], ["b", "Board (in a space)"], ["l", "Backlog (in a space)"], ["[", "Collapse / expand the sidebar"], ["?", "This help"], ["Esc", "Close the topmost dialog or menu"], ["⌘↵", "Submit forms / save description"]]],
    ["Board, backlog and search results", [["j  /  k", "Next / previous issue (also ↓ ↑)"], ["n  /  p", "Next / previous column on the board (also → ←)"], ["↵", "Open the focused issue"], ["a", "Assign the focused issue to me"], [".", "Actions menu: move, rank, assign, sprint"], ["⇧ ↑ ↓", "Move the focused issue up or down"], ["⇧ ← →", "Board: move the focused card to the previous / next column"], ["x", "Select for bulk change (backlog, search)"], ["⇧-click  ⌘-click", "Select a range / toggle one"]]],
  ];
  return (
    <Modal onClose={onClose} label="Keyboard shortcuts" width={560}>
      <div className="modal-head"><h2>Keyboard shortcuts</h2><button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
      <div className="modal-body">{groups.map(([g, rows]) => (
        <React.Fragment key={g}>
          <h3 className="kbd-group">{g}</h3>
          <table className="kbd-table"><tbody>{rows.map(([k, v]) => <tr key={k}><td><kbd>{k}</kbd></td><td>{v}</td></tr>)}</tbody></table>
        </React.Fragment>
      ))}</div>
    </Modal>
  );
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          <span>{t.text}</span>
          {t.action && <button className="link-btn" onClick={() => { t.action!.run(); dismissToast(t.id); }}>{t.action.label}</button>}
          <button className="icon-btn" onClick={() => dismissToast(t.id)} aria-label="Dismiss"><Icon name="close" size={14} /></button>
        </div>
      ))}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
