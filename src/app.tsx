import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { searchAll } from "./fhir";
import { PRIORITIES, backlogState, startState, taskToIssue, typeName, type Issue, type Priority } from "./model";
import { Link, match, navigate, useLocation } from "./router";
import {
  closeAccountPrompt, createAccount, createIssue, dismissToast, findIssueByKey, requireAccount, getState, loadAuth, loadBase, loadSpace, pollSpace, setLive, setMe, spaceDataOf, spaceTrackers, toast, useStore,
} from "./store";
import { setLiveEnabled, setLiveIdentity, useLive, useLiveStatus } from "./live/client";
import { setPresenceIdentity, useHere } from "./live/presenceClient";
import { Avatar, Icon, Label, Modal, Picker, PriorityIcon, Spinner, TypeIcon, useUserOptions } from "./ui";
import { MenuButton, type MenuItem } from "./views/kit/Menu";
import { setShowFhir, showFhir, useShowFhir } from "./settings";
import { Board } from "./views/Board";
import { Backlog } from "./views/Backlog";
import { SearchView } from "./views/Search";
import { TrackerPage } from "./views/TrackerPage";
import { IssueModal, IssuePage } from "./views/Issue";
import { Reports } from "./views/Reports";
import { Home, Inbox } from "./views/Home";
import { SPACE_VIEWS, spaceHome, spaceUrl, type SpaceView } from "./views/common";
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
import { SpaceIssues } from "./views/SpaceIssues";
import { CREATE_KINDS, spacesInOrder, type CreateKind } from "./views/CreateMenu";
import logo from "./logo.svg";

// ---------- shell ----------
function App() {
  const { path, query } = useLocation();
  const loaded = useStore((s) => s.spacesLoaded);
  const [creating, setCreating] = useState<{ kind: CreateKind; space?: string } | null>(null);
  const [createMenu, setCreateMenu] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const accountPrompt = useStore((s) => s.accountPrompt);
  const openCreate = (kind: CreateKind, space?: string) => { requireAccount().then((ok) => ok && setCreating({ kind, space })); };
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent).detail; openCreate(d.kind, d.space); };
    window.addEventListener("stoke:create", on);
    return () => window.removeEventListener("stoke:create", on);
  }, []);

  useEffect(() => { loadAuth().then(loadBase).catch((e) => toast(`Could not reach ${showFhir() ? "the FHIR server" : "the server"}: ${e.message}`, "error")); }, []);

  // Space pages: /s/<KEY> (overview), /s/<KEY>/issues/<board|backlog|list> and /s/<KEY>/reports.
  const issuesView = match("/s/:key/issues/:view", path);
  const reports = match("/s/:key/reports", path);
  const spaceForms = match("/s/:key/forms", path);
  const spacePages = match("/s/:key/pages", path);
  const spaceIssues = match("/s/:key/issues", path);
  const overview = match("/s/:key", path);
  const proj = issuesView ?? reports ?? spaceForms ?? spacePages ?? spaceIssues ?? match("/s/:key/:app", path) ?? overview;
  // A form's fill page is what people are sent as a link: no sidebar, so it reads as a page of its own.
  const fillPage = match("/forms/:id/fill", path);
  // The page editor gets the whole frame (no sidebar), so Write and Preview fit side by side.
  const focused = Boolean(fillPage || match("/pages/:id/edit", path));
  const view: SpaceView | undefined = reports ? "reports" : (issuesView?.view as SpaceView | undefined);
  const spaceKey = proj?.key;
  // Old /p/<KEY>/… links and bare /s/<KEY> go to the matching page.
  const redirect = canonicalUrl(path);
  useEffect(() => { if (redirect) navigate(redirect + location.search, true); }, [redirect]);
  useEffect(() => setNavOpen(false), [path]);
  useEffect(() => { if (spaceKey && loaded) loadSpace(spaceKey); }, [spaceKey, loaded]);
  // Live updates for the space on screen; on an issue page or an open issue, that issue's space.
  const issueKey = match("/browse/:key", path)?.key ?? query.get("selectedIssue") ?? undefined;
  const issueSpaceKey = useStore((s) => { const i = issueKey ? findIssueByKey(issueKey) : undefined; return i ? s.spaces.find((p) => p.id === i.space)?.key : undefined; });
  const liveKey = spaceKey ?? issueSpaceKey;
  // Refetch on a live notification (src/live/client.ts), polling only while the stream is down.
  const me = useStore((s) => s.me);
  const liveOn = useStore((s) => s.live);
  useEffect(() => { setLiveIdentity(me); setLiveEnabled(liveOn); setPresenceIdentity(me, liveOn); }, [me, liveOn]);
  // Presence: on a space page the tab is "in" the space (its Group); object pages say more (DetailLayout).
  const spaceGroup = useStore((s) => (spaceKey ? s.spaces.find((p) => p.key === spaceKey)?.id : undefined));
  useHere(spaceGroup ? `Group/${spaceGroup}` : undefined, spaceKey, 0);
  const refetchSpace = (focus?: string[]) => { if (liveKey) pollSpace(liveKey, focus).catch(() => {}); };
  // The board shows issues and sprints: comments and form changes in the space need no refetch here. A
  // notice names what changed, so only those (and the space's newer issues) are read; a gap reads all since.
  useLive({ space: liveKey }, (n) => { if (n.slot === "gap") refetchSpace(); else if (n.focus.some((f) => /^(Task|Basic)\//.test(f))) refetchSpace(n.focus); }, () => refetchSpace());
  // Pages with global URLs (a form, a response) tell the shell which space they are in, for the sidebar.
  const pageSpace = useStore((s) => s.pageSpace);
  const sideKey = spaceKey ?? pageSpace;
  const spaceMissing = useStore((s) => Boolean(spaceKey && s.spacesLoaded && !s.spaces.some((p) => p.key === spaceKey)));
  const spaceError = useStore((s) => spaceDataOf(s, spaceKey)?.error);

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
      else if (spaceKey && e.key === "b") navigate(spaceUrl(spaceKey, "board"));
      else if (spaceKey && e.key === "l") navigate(spaceUrl(spaceKey, "backlog"));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [spaceKey]);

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
  else if (match("/t/:key", path)) page = <TrackerPage trackerKey={match("/t/:key", path)!.key} />;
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
  else if (spaceIssues) page = <SpaceIssues spaceKey={spaceIssues.key} />;
  else if (trackApp && trackSpace) page = <TrackParticipants space={trackSpace} />;
  else if (proj && view && SPACE_VIEWS.some((v) => v.id === view)) {
    page = view === "backlog" ? <Backlog spaceKey={proj.key} /> : view === "reports" ? <Reports spaceKey={proj.key} /> : <Board spaceKey={proj.key} />;
  } else page = <div className="empty-state"><h2>Page not found</h2><Link to="/">Go home</Link></div>;

  return (
    <div className="app">
      <TopBar onCreate={(k) => openCreate(k, sideKey)} createSignal={createMenu} onSearch={() => setPaletteOpen(true)} onHelp={() => setHelp(true)} onMenu={() => setNavOpen(true)} />
      <div className="body">
        {!focused && <Sidebar spaceKey={sideKey} path={path} />}
        <main className="main">{page}{!focused && <SiteFooter />}</main>
      </div>
      {navOpen && <NavDrawer spaceKey={sideKey} path={path} onClose={() => setNavOpen(false)} />}
      {selected && <IssueModal issueKey={selected} />}
      {creating && <CreateDialog kind={creating.kind} space={creating.space ?? sideKey} onClose={() => setCreating(null)} />}
      {paletteOpen && <Palette onClose={() => setPaletteOpen(false)} onCreate={() => { setPaletteOpen(false); openCreate("issue", sideKey); }} />}
      {help && <Shortcuts onClose={() => setHelp(false)} />}
      {accountPrompt && <AccountChooser />}
      <Toasts />
    </div>
  );
}

/** New issue / page / form, in the space you are in (each dialog has a space picker). */
function CreateDialog({ kind, space: key, onClose }: { kind: CreateKind; space?: string; onClose: () => void }) {
  const spaces = useStore((s) => s.spaces);
  const space = spaces.find((s) => s.key === key) ?? spacesInOrder(spaces)[0]?.space;
  if (kind === "issue" || !space) return <CreateIssue defaultSpace={space?.key} onClose={onClose} />;
  if (kind === "page") return <NewPageDialog space={space} onClose={onClose} />;
  return <NewFormDialog spaceId={space.id} onClose={onClose} />;
}

function TopBar({ onCreate, createSignal, onSearch, onHelp, onMenu }: { onCreate: (k: CreateKind) => void; createSignal: number; onSearch: () => void; onHelp: () => void; onMenu: () => void }) {
  return (
    <header className="topbar">
      <button className="icon-btn menu-btn" onClick={onMenu} aria-label="Open navigation" aria-haspopup="dialog"><Icon name="menu" size={20} /></button>
      <Link to="/" className="brand" title="Home">
        <img src={logo} width={28} height={28} alt="" />
        <span>Stoke</span>
      </Link>
      <button className="search-trigger" onClick={onSearch}><Icon name="search" /> <span>Search</span><kbd>⌘K</kbd></button>
      <MenuButton label="Create (c)" className="btn btn-primary create-btn" width={240} align="left" openSignal={createSignal}
        items={CREATE_KINDS.map((k) => ({ label: k.label, hint: k.hint, run: () => onCreate(k.id) }))}>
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

/** Where an old or partial URL should go: /p/<KEY>/<view> (before spaces), /s/<KEY>/issues, /fhir-console. */
function canonicalUrl(path: string): string | undefined {
  if (path === "/fhir-console") return "/fhir";
  const old = match("/p/:key/:view", path) ?? match("/p/:key", path);
  if (old) return spaceUrl(old.key, ({ backlog: "backlog", issues: "list", reports: "reports" } as Record<string, SpaceView>)[old.view] ?? "board");
  const list = match("/s/:key/issues/list", path);
  if (list) return `/s/${list.key}/issues`;
  // Form pages have short global URLs; /s/<KEY>/forms/<id> is an alias.
  const form = match("/s/:key/forms/:id", path);
  if (form) return `/forms/${encodeURIComponent(form.id)}`;
  // Pages too: /s/<KEY>/pages/<id> is an alias of /pages/<id>.
  const pg = match("/s/:key/pages/:id", path);
  if (pg) return `/pages/${encodeURIComponent(pg.id)}`;
}

/**
 * The sidebar, the same everywhere: Home, Inbox and Search, then the spaces, each event with its
 * tracks indented under it (the space on screen highlighted).
 */
function NavLinks({ spaceKey, path }: { spaceKey?: string; path: string }) {
  const spaces = useStore((s) => s.spaces);
  const item = (to: string, icon: string, label: string) => {
    const on = path === to;
    return <Link key={to} to={to} className={`side-item ${on ? "active" : ""}`} aria-current={on ? "page" : undefined}><Icon name={icon} /> {label}</Link>;
  };
  return (
    <>
      {item("/", "home", "Home")}
      {item("/inbox", "inbox", "Inbox")}
      {item("/issues", "search", "Search")}
      <div className="side-section">Spaces</div>
      <nav className="side-spaces" aria-label="Spaces">
        {spacesInOrder(spaces).map(({ space: x, depth }) => {
          const on = x.key === spaceKey;
          return (
            <Link key={x.id} to={spaceHome(x.key)} className={`side-item side-space d${depth} ${on ? "active" : ""}`} aria-current={on && path === spaceHome(x.key) ? "page" : undefined}>
              {depth === 0 && <span className="proj-avatar sm" style={{ background: x.color }}>{x.key.slice(0, 2)}</span>}<span>{x.name}</span>
            </Link>
          );
        })}
      </nav>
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
function Sidebar({ spaceKey, path }: { spaceKey?: string; path: string }) {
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
        <NavLinks spaceKey={spaceKey} path={path} />
      </aside>
      <div className="sidebar-resize" role="separator" aria-orientation="vertical" aria-label="Resize sidebar (double-click to fit)" aria-valuemin={SIDEBAR.min} aria-valuemax={SIDEBAR.max} aria-valuenow={state.width}
        tabIndex={0} title="Drag to resize · double-click to fit" onPointerDown={drag} onDoubleClick={fit} onKeyDown={key} />
      {toggle}
    </div>
  );
}

function NavDrawer({ spaceKey, path, onClose }: { spaceKey?: string; path: string; onClose: () => void }) {
  return (
    <Modal onClose={onClose} label="Navigation" drawer>
      <div className="drawer-head">
        <span className="brand-text"><img src={logo} width={24} height={24} alt="" /> Stoke</span>
        <div className="grow" />
        <button className="icon-btn" onClick={onClose} aria-label="Close navigation"><Icon name="close" /></button>
      </div>
      <nav className="drawer-nav" aria-label="Main">
        <NavLinks spaceKey={spaceKey} path={path} />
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
      <span className="row-inline"><Icon name="agent" size={12} /> <a href="/llms.txt">llms.txt</a> for agents</span> <span aria-hidden>·</span> Press <kbd>?</kbd> for keyboard shortcuts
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
function CreateIssue({ defaultSpace, onClose }: { defaultSpace?: string; onClose: () => void }) {
  const spaces = useStore((s) => s.spaces);
  const me = useStore((s) => s.me);
  const [space, setSpace] = useState(defaultSpace ?? spaces[0]?.key);
  const data = useStore((s) => spaceDataOf(s, space));
  // The tracker: the space's first writable one by default; any writable tracker may be chosen (mirrors take no new issues).
  const trackers = useStore((s) => s.trackers);
  const pr0 = spaces.find((p) => p.key === space);
  const writableTrackers = [...spaceTrackers(pr0), ...trackers.filter((t) => !pr0?.trackers.includes(t.id))].filter((t) => !t.readOnly);
  const [trackerId, setTrackerId] = useState<string | undefined>();
  const tr = writableTrackers.find((t) => t.id === trackerId) ?? writableTrackers[0];
  const pickable = tr?.types.filter((t) => t.pickable) ?? [];
  const [type0, setType] = useState<string>("task");
  const type = pickable.some((t) => t.code === type0) ? type0 : pickable[0]?.code ?? "";
  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  const [assignee, setAssignee] = useState<string | undefined>();
  const [priority, setPriority] = useState<Priority>("urgent");
  const [labels, setLabels] = useState<string[]>([]);
  const [sprint, setSprint] = useState<string | undefined>();
  const [parent, setParent] = useState<string | undefined>();
  const [points, setPoints] = useState("");
  const [another, setAnother] = useState(false);
  const [busy, setBusy] = useState(false);
  const userOptions = useUserOptions();
  useEffect(() => { loadSpace(space); }, [space]);
  const issues = data && tr ? [...data.issues.values()].filter((i) => i.tracker === tr.id) : [];
  const allLabels = [...new Set(issues.flatMap((i) => i.labels))].sort();
  // Sub-tasks hang off a standard issue; everything else (but epics) off an epic.
  const parents = issues.filter((i) => (type === "subtask" ? i.type !== "epic" && i.type !== "subtask" : i.type === "epic")).sort((a, b) => b.rank - a.rank);
  const sprints = (data?.sprints ?? []).filter((s) => s.state !== "closed");

  const submit = async () => {
    if (!summary.trim() || !tr) return;
    setBusy(true);
    try {
      const i = await createIssue(space, {
        type, summary: summary.trim(), description, assignee, priority, labels, sprint, parent,
        points: points ? Number(points) : undefined, status: sprint ? startState(tr) : backlogState(tr) ?? startState(tr),
      }, tr.id);
      if (i) {
        toast(`Created ${i.key}`, "success", { label: "View", run: () => navigate(`/browse/${i.key}`) });
        if (another) { setSummary(""); setDescription(""); } else onClose();
      }
    } finally { setBusy(false); }
  };
  const pr = spaces.find((p) => p.key === space);
  return (
    <Modal onClose={onClose} label="New issue" width={680}>
      <form className="create-form" onSubmit={(e) => { e.preventDefault(); submit(); }}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(); }}>
        <div className="modal-head"><h2>New issue</h2><button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
        <div className="modal-body">
          <div className="form-grid">
            <label>Space</label>
            <Picker options={spaces.map((p) => ({ value: p.key, label: `${p.name} (${p.key})`, icon: <span className="proj-avatar sm" style={{ background: p.color }}>{p.key.slice(0, 2)}</span> }))} value={space} onPick={(v) => { setSpace(v); setTrackerId(undefined); setSprint(undefined); setParent(undefined); }} className="field-btn">
              {pr && <span className="proj-avatar sm" style={{ background: pr.color }}>{pr.key.slice(0, 2)}</span>} {pr?.name}
            </Picker>
            <label>Tracker</label>
            {writableTrackers.length ? <Picker options={writableTrackers.map((t) => ({ value: t.id, label: t.name, hint: pr?.trackers.includes(t.id) ? `${t.key} · this space's` : t.key }))} value={tr?.id} onPick={(v: string) => { setTrackerId(v); setParent(undefined); }} search={writableTrackers.length > 8} className="field-btn">
              {tr?.name} <span className="muted mono small">{tr?.key}-…</span>
            </Picker> : <span className="muted">No tracker takes new issues here</span>}
            <label>Issue type</label>
            <Picker options={pickable.map((t) => ({ value: t.code, label: t.name, icon: <TypeIcon type={t.code} tracker={tr?.id} /> }))} value={type} onPick={(t: string) => { if ((t === "subtask") !== (type === "subtask")) setParent(undefined); setType(t); }} search={false} className="field-btn">
              <TypeIcon type={type} tracker={tr?.id} /> {typeName(tr, type)}
            </Picker>
            <label htmlFor="c-summary">Summary <span className="req">*</span></label>
            <input id="c-summary" autoFocus className="input" value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="What needs to be done?" />
            <label htmlFor="c-desc">Description</label>
            <MarkdownEditor id="c-desc" value={description} onChange={setDescription} space={space} minRows={5} onSubmit={submit} imageContext={pr ? `Group/${pr.id}` : undefined} />
            <label>Assignee</label>
            <div className="row gap">
              <Picker options={userOptions} value={assignee} onPick={setAssignee} className="field-btn" width={300}><Avatar id={assignee} size={20} /> {assignee ? getState().users.get(assignee)?.name : "Unassigned"}</Picker>
              {assignee !== me && <button type="button" className="link-btn" onClick={() => setAssignee(me)}>Assign to me</button>}
            </div>
            <label>Priority</label>
            <Picker options={PRIORITIES.map((p) => ({ value: p.id, label: p.name, icon: <PriorityIcon p={p.id} /> }))} value={priority} onPick={setPriority} search={false} className="field-btn">
              <PriorityIcon p={priority} /> {PRIORITIES.find((p) => p.id === priority)?.name}
            </Picker>
            <label>Labels</label>
            <div className="row wrap gap-sm">
              {labels.map((l) => <Label key={l} name={l} onRemove={() => setLabels(labels.filter((x) => x !== l))} />)}
              <Picker options={allLabels.map((l) => ({ value: l, label: l }))} value={labels} multi onPick={(l) => setLabels(labels.includes(l) ? labels.filter((x) => x !== l) : [...labels, l])} onCreate={(t) => setLabels([...labels, t.toLowerCase().replace(/\s+/g, "-")])} className="field-btn subtle">+ Label</Picker>
            </div>
            <label>Sprint</label>
            <Picker options={[{ value: undefined, label: "Backlog (no sprint)" }, ...sprints.map((s) => ({ value: s.id as string | undefined, label: s.name, hint: s.state === "active" ? "active" : undefined }))]} value={sprint} onPick={setSprint} className="field-btn">
              {sprints.find((s) => s.id === sprint)?.name ?? "Backlog (no sprint)"}
            </Picker>
            {type !== "epic" && <>
              <label>{type === "subtask" ? "Parent" : "Epic"}</label>
              <Picker options={[{ value: undefined, label: "None" }, ...parents.map((e) => ({ value: e.id as string | undefined, label: e.summary, hint: e.key, icon: <TypeIcon type={e.type} tracker={e.tracker} /> }))]} value={parent} onPick={setParent} className="field-btn">
                {parents.find((e) => e.id === parent)?.summary ?? "None"}
              </Picker>
            </>}
            <label htmlFor="c-points">Story points</label>
            <input id="c-points" className="input narrow" type="number" min="0" value={points} onChange={(e) => setPoints(e.target.value)} />
          </div>
        </div>
        <div className="modal-foot">
          <label className="check-label"><input type="checkbox" checked={another} onChange={(e) => setAnother(e.target.checked)} /> Create another</label>
          <div className="grow" />
          <span className="muted small">⌘↵ to create</span>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={!summary.trim() || busy}>{busy ? "Creating…" : "Create"}</button>
        </div>
      </form>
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
        { id: `b-${p.key}`, group: "Spaces", label: <><span className="proj-avatar sm" style={{ background: p.color }}>{p.key.slice(0, 2)}</span> {p.name} · Board</>, run: () => navigate(spaceUrl(p.key, "board")) },
        { id: `l-${p.key}`, group: "Spaces", label: <><span className="proj-avatar sm" style={{ background: p.color }}>{p.key.slice(0, 2)}</span> {p.name} · Backlog</>, run: () => navigate(spaceUrl(p.key, "backlog")) },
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
