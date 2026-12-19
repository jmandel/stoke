import { markExternalLinks } from "./externalLinks";
import {useRail,resizeRail,saveRailWidth,toggleRail} from "./rail";
import {SpaceMark} from "./SpaceMark";
import {PageLoading} from "./PageLoading";
import {searchEngine} from "./api";
import {SiteFooter} from "./SiteFooter";
import {simulationHost, simulationNotice} from "../src/simulation";
import {Avatar,avatarInitials} from "./Avatar";
import React,{useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {ChevronDown,FlaskConical,Plus,PanelLeft,Search,Menu,Inbox,SquareTerminal,UserRound,X,Check,Ellipsis,CircleAlert,HelpCircle} from "lucide-react";
import {Link,useChrome,useWorkspace,layer,identify,go,notify} from "./workspace";
import { useTrail } from "./trail";
import {QuickFind,focusFind} from "./search/QuickFind";
import logo from "../src/logo.svg";

import {screen} from "./screen";
import type { Space } from "../src/model";
import {Palette} from "./Palette";
import Calendar from "./calendar/Calendar";
import {Directory} from "./Directory";
import {Find} from "./Find";
import {Guide} from "./Guide";

// Coarse route-level bundles (4 total) so every route loads at most 2–3 JS files in 1 wave
// while keeping the cold shell (<550 KB raw) lean and excluding yjs, agent prompts, and Issues.
const loadIssues = () => import("./routes/IssuesBundle");
const Home = screen(() => loadIssues().then(m => m.Home));
const Issues = screen<{ scope?: string }>(() => loadIssues().then(m => m.Issues));
const Ballots = screen(() => loadIssues().then(m => m.Ballots));
const WorkInbox = screen<{ me: string }>(() => loadIssues().then(m => m.WorkInbox));
const Reviews = screen(() => loadIssues().then(m => m.Reviews));

const Meetings = screen(() => import("./routes/MeetingsBundle").then(m => m.Meetings));

const loadWikiForms = () => import("./routes/WikiFormsBundle");
const AreaMenu = screen<{ space: Space }>(() => loadWikiForms().then(m => m.AreaMenu), null);
const SpaceNav = screen<{ space: Space }>(() => loadWikiForms().then(m => m.SpaceNav), null);
const SpaceMenu = screen(() => loadWikiForms().then(m => m.SpaceMenu), null);
const SpaceTree = screen<{ space: Space }>(() => loadWikiForms().then(m => m.SpaceTree), null);
const SpaceLanding = screen<{ space: Space }>(() => loadWikiForms().then(m => m.SpaceLanding));
const Spaces = screen(() => loadWikiForms().then(m => m.Spaces));
const Wiki = screen(() => loadWikiForms().then(m => m.Wiki));
const Forms = screen<{ spaceKey?: string }>(() => loadWikiForms().then(m => m.Forms));
const Auxiliary = screen(() => loadWikiForms().then(m => m.Auxiliary));
const IdentityAdmin = screen(() => loadWikiForms().then(m => m.IdentityAdmin));
const ContactAdmin = screen(() => loadWikiForms().then(m => m.ContactAdmin));
const SpaceAdmin = screen(() => loadWikiForms().then(m => m.SpaceAdmin));

const Analytics = screen(() => import("./Analytics").then(m => m.default));

const publicSimulation = location.hostname === simulationHost;

const noticeKey = "stoke.simulationDismissed";
function PublicHeader({compact}:{compact:boolean}){
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(noticeKey) === "1"; }
    catch { return false; }
  });
  function dismiss(){
    setDismissed(true);
    try { localStorage.setItem(noticeKey, "1"); }
    catch { /* Storage blocked. Keep it closed for this tab. */ }
  }
  const header = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(()=>{
    // The notice can wrap after fonts load, during zoom or on rotation.
    // Keep every sticky rail, popover and editor on the same boundary.
    const element = header.current!;
    const root = document.documentElement.style;
    const measure = () => root.setProperty("--topbar", element.getBoundingClientRect().height + "px");
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => { observer.disconnect(); root.removeProperty("--topbar"); };
  },[]);
  return <div className="public-header" ref={header}>
    {!dismissed && <div role="note" className="simulation-notice">
      <FlaskConical size={15} aria-hidden="true"/>
      <span><strong>Simulation</strong> {simulationNotice}</span>
      <button type="button" aria-label="Dismiss simulation notice" onClick={dismiss}><X size={17}/></button>
    </div>}
    <Masthead compact={compact}/>
  </div>;
}

// Keep cycle and submission deep links from before Ballots had its own route.
function isBallotPage({path, href}:{path:string;href:string}){
  if(path!=="/t/BALLOT") return path==="/ballots" || path==="/ballots/";
  const query=new URL(href,location.origin).searchParams;
  return query.has("cycle") || query.has("round");
}

const PRIMARY_NAV = [
  ["Home", "/", "home"],
  ["Issues", "/issues", "issues t browse"],
  ["Calls", "/calendar", "calendar"],
  ["Events", "/meetings", "meetings"],
  ["Ballots", "/ballots", "ballots"],
] as const;

const MORE_NAV = [
  ["Community", "/community", "community directory people", "People, organizations & leadership"],
  ["Forms & requests", "/forms", "forms responses", "Structured pages, collections & templates"],
  ["Inbox", "/inbox", "inbox", "Mentions & assigned items"],
  ["Analytics", "/analytics", "analytics", "Charts & workspace metrics"],
  ["Spaces directory", "/spaces", "spaces", "All work group & project spaces"],
] as const;

function MoreNavMenu({ selected }: { selected: string }) {
  const [open, setOpen] = useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  const path = useWorkspace(s => s.path);
  const active = MORE_NAV.some(([, , parts]) => parts.split(" ").includes(selected));

  useEffect(() => { setOpen(false); }, [path]);
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="nav-more" ref={ref}>
      <button
        type="button"
        className="nav-more-trigger"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-current={active ? "page" : undefined}
        onClick={() => setOpen(v => !v)}
      >
        <span>More</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="nav-more-panel" role="menu" aria-label="More workspace areas">
          {MORE_NAV.map(([label, to, parts, detail]) => (
            <Link
              key={to}
              to={to}
              role="menuitem"
              aria-current={parts.split(" ").includes(selected) ? "page" : undefined}
              onClick={() => setOpen(false)}
            >
              <span>{label}</span>
              <small>{detail}</small>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function Masthead({compact}:{compact:boolean}){
  const path=useWorkspace(s=>s.path), user=useWorkspace(s=>s.users.get(s.me));
  const current=useWorkspace(s=>s.spaces.find(x=>x.key===s.activeSpace));
  const selected=useWorkspace(isBallotPage)?"ballots":path.match(/^\/(\w+)/)?.[1]||"home";
  const initials=user && avatarInitials(user.name);
  return <header className="masthead">
    <button className="nav-trigger" aria-label="Navigation" onClick={()=>layer("navigation")}><Menu/></button>
    <Link to="/" className="wordmark" aria-label="Stoke home"><img src={logo} width="31" height="31" alt=""/></Link>
    <button className="space-trigger" title="Switch space" aria-haspopup="dialog" onClick={()=>layer("spaces")}>{current&&<SpaceMark code={current.key}/>}<span>{current?.name||"Spaces"}</span><span>{current?.key||"Spaces"}</span><ChevronDown size={15}/></button>
    {compact&&current&&<AreaMenu space={current}/>}
    <nav aria-label="Workspace">
      {PRIMARY_NAV.map(([label,to,parts])=>
        <Link key={to} to={to} aria-current={parts.split(" ").includes(selected)?"page":undefined}>{label}</Link>)}
      <MoreNavMenu selected={selected}/>
    </nav>
    <QuickFind/>
    <button className="create-trigger" aria-label="Create" onClick={()=>layer("create")}><Plus size={17}/><span>Create</span></button>
    <div className="utilities">
      {!publicSimulation&&<span className="demo" title="Local sandbox · all changes stay here">Demo{searchEngine === "native-postgres" ? " · PG" : searchEngine === "upstream" ? " · External" : ""}</span>}
      <Link to="/agents" title="Agent access" aria-label="Agent access" aria-current={selected === "agents" ? "page" : undefined}><SquareTerminal size={18}/></Link>
      <Link to="/guide" className="help-trigger" title="User guide & help" aria-label="User guide & help" aria-current={selected === "guide" || selected === "help" ? "page" : undefined}><HelpCircle size={18}/></Link>
      <button className="person-trigger" onClick={()=>layer(user?"profile":"account")} aria-label={user?initials+" · "+user.name+" · Account":"Choose account"}>
        {user?<Avatar user={user}/>:<><UserRound size={16}/><span>Choose account</span></>}
      </button>
    </div>
  </header>;
}
function App(){
  const [narrow,setNarrow]=useState(()=>matchMedia("(max-width:840px)").matches);
  useEffect(()=>{
    const q=matchMedia("(max-width:840px)");
    const update=()=>setNarrow(q.matches);
    update();
    q.addEventListener("change",update);
    return ()=>q.removeEventListener("change",update);
  },[]);
  const path=useWorkspace(s=>s.path), me=useWorkspace(s=>s.me), loading=useWorkspace(s=>s.loading), failure=useWorkspace(s=>s.failure), spaces=useWorkspace(s=>s.spaces), activeSpace=useWorkspace(s=>s.activeSpace);
  const isWiki=path.startsWith("/pages/"),isSpace=path.startsWith("/s/");
  const calendarSpace=path.match(/^\/(?:s|spaces)\/([^/]+)\/calendar\/?$/)?.[1];
  const space=spaces.find(s=>s.key===(isSpace?path.split("/")[2]:activeSpace));
  const {width,collapsed}=useRail();
  const inSpace=!!space&&(isSpace||isWiki)&&!path.endsWith("/edit")&&!path.endsWith("/new");
  const hasRail=!narrow&&inSpace;


  const isGuide = path === "/guide" || path === "/guide/" || path === "/help" || path === "/help/";
  const overlay = useChrome(s => s.layer);

  useEffect(() => {
    if (isGuide) return;
    const trackerKey = path.match(/^\/t\/([^/]+)/)?.[1];
    const browseKey = path.match(/^\/browse\/([^/]+)/)?.[1];
    const fallback =
      path === "/" ? "Home"
      : trackerKey ? `${useWorkspace.getState().trackers.find(t => t.key === trackerKey)?.name || trackerKey} · Issues`
      : browseKey ? browseKey
      : /^\/issues(\/|$)/.test(path) ? "Issues"
      : path === "/inbox" ? "Inbox"
      : path === "/reviews" ? "Reviews"
      : /^\/analytics(\/|$)/.test(path) ? "Analytics"
      : path === "/find" ? "Search"
      : path === "/agents" ? "Agent access"
      : path === "/spaces" ? "Spaces"
      : isSpace && space ? space.name
      : undefined;
    if (fallback) document.title = `${fallback} · Stoke`;
  }, [path, isGuide, isSpace, space]);

  useEffect(() => {
    const st = useWorkspace.getState();
    // Skip shell bootstrap on static /guide until the user navigates away or opens an overlay.
    if (isGuide && !overlay) return;
    if (st.loading || st.spaces.length === 0) void st.reload();
  }, [isGuide, overlay]);

  useEffect(() => {
    const st = useWorkspace.getState();
    const needsUsers =
      path === "/community" || path === "/directory" || path === "/people" ||
      /^\/(issues|t|browse|ballots|inbox|reviews|find|admin|person|pages)(\/|$)/.test(path) ||
      /^\/s\/[^/]+\/issues\/?$/.test(path) ||
      overlay === "account" || overlay === "create" || overlay === "profile";
    const needsTrackers =
      path === "/" ||
      /^\/(issues|t|browse|ballots|reviews|find|admin\/spaces)(\/|$)/.test(path) ||
      /^\/s\/[^/]+\/issues\/?$/.test(path) ||
      /^\/forms\/(new|[^/]+\/edit)/.test(path) ||
      /^\/pages\//.test(path) ||
      overlay === "create";
    if (needsUsers && !st.usersLoaded) void st.ensureUsers();
    if (needsTrackers && !st.trackersLoaded) void st.ensureTrackers();
  }, [path, overlay]);
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(e.defaultPrevented)return;
      if(document.querySelector("dialog[open],.modal-backdrop,[aria-modal=true]"))return;
      if(e.key.toLowerCase()==="k"&&(e.ctrlKey||e.metaKey)){e.preventDefault();focusFind();return}
      if((e.target as HTMLElement)?.closest("textarea,select,input,[contenteditable]")||e.ctrlKey||e.metaKey||e.altKey)return;
      if(e.key==="/"){e.preventDefault();focusFind()}
      if(e.key==="?")layer("help");
      if(e.key==="["&&hasRail&&!e.repeat)toggleRail();
      if(e.key==="c")layer("create");
    };
    document.addEventListener("keydown",key);return ()=>document.removeEventListener("keydown",key);
  },[hasRail]);
  const ballots=useWorkspace(isBallotPage);
  const isSpaceForms = isSpace && !!space && (path === "/s/" + space.key + "/forms" || path === "/s/" + space.key + "/forms/");
  const content=isGuide?<Guide/>:failure?<div className="empty"><p>{failure}</p><button className="button" onClick={()=>useWorkspace.getState().reload()}>Try again</button></div>:loading?<PageLoading/>
    :(path==="/community"||path==="/directory"||path==="/people")?<Directory/>:ballots?<Ballots key={me}/>: (path==="/calendar"||path==="/calendar/"||calendarSpace)?<Calendar key={me+":"+calendarSpace} space={calendarSpace}/>:/^\/meetings(\/|$)/.test(path)?<Meetings key={me}/>:(path==="/analytics"||path==="/analytics/definitions")?<Analytics/>:path==="/find"?<Find key={me}/>:path==="/"?<Home key={me}/>:path==="/admin/identity"?<IdentityAdmin key={me}/>:path==="/admin/work-contacts"?<ContactAdmin key={me}/>:path==="/admin/spaces"?<SpaceAdmin key={me}/>:path==="/spaces"?<Spaces/>:isSpace&&space&&path==="/s/"+space.key+"/issues"?<Issues key={me+":"+space.key} scope={space.key}/>:isSpaceForms?<Forms key={me+":"+space.key} spaceKey={space.key}/>:isSpace&&space?<SpaceLanding key={space.id} space={space}/>:isWiki?<Wiki/>:/^\/(forms|responses)(\/|$)/.test(path)?<Forms/>
    :/^\/(issues|t|browse)(\/|$)/.test(path)?<Issues key={me}/>:path==="/inbox"?<WorkInbox key={me} me={me}/>:path==="/reviews"?<Reviews key={me}/>:<Auxiliary key={path+me}/>;
  return <>
    {publicSimulation?<PublicHeader compact={narrow&&inSpace}/>:<Masthead compact={narrow&&inSpace}/>}
    <div className="surface">
      {hasRail&&<aside className={"rail"+(collapsed?" mini":"")} style={{width:collapsed?40:width}}>
        <div className="rail-bar">
          <button className="icon-button collapse" aria-label={collapsed?"Show page tree":"Hide page tree"} title="Toggle page tree  [" onClick={toggleRail}><PanelLeft size={16}/></button>
        </div>
        {collapsed&&<SpaceNav space={space}/>}
        {!collapsed&&<><SpaceTree key={space.id} space={space}/><div className="grip" role="separator" tabIndex={0} aria-label="Resize navigation" aria-orientation="vertical" aria-valuenow={width} aria-valuemin={216} aria-valuemax={460}
          onPointerDown={e=>{e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId)}} onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))resizeRail(e.clientX)}} onLostPointerCapture={saveRailWidth}
          onKeyDown={e=>{if(e.key==="ArrowLeft"||e.key==="ArrowRight")resizeRail(width+(e.key==="ArrowLeft"?-15:15));saveRailWidth()}}/></>}
      </aside>}
      <main>{content}</main>
    </div>
    {(!loading || isGuide) && <SiteFooter/>}
  </>;
}
function Trail(){useTrail();return null}
function Overlays(){
  const overlay=useChrome(s=>s.layer), notice=useChrome(s=>s.notice);
  return <>
    {overlay==="spaces"?<SpaceMenu/>:overlay&&<Palette key={overlay}/>}
    {notice&&<div role="status" className="toast">{notice.kind==="error"?<CircleAlert size={17}/>:<Check size={17}/>}{notice.message}<button aria-label="Dismiss" onClick={()=>useChrome.setState({notice:undefined})}><X size={16}/></button></div>}
  </>;
}
markExternalLinks(document.body);
const rootEl = document.getElementById("root")!;
const hadSsr = rootEl.dataset.ssr === "1";

function preloadSsrRoute(pathname: string): Promise<unknown> | undefined {
  if (/^\/meetings(\/|$)/.test(pathname)) return Meetings.preload();
  if (/^\/(forms|responses)(\/|$)/.test(pathname)) return Forms.preload();
  if (/^\/s\/[^/]+\/forms\/?$/.test(pathname)) return Forms.preload();
  if (/^\/s\/[^/]+\/issues\/?$/.test(pathname)) return Issues.preload();
  if (/^\/s\/[^/]+/.test(pathname)) return SpaceLanding.preload();
  if (/^\/pages\/[^/]+/.test(pathname)) return Wiki.preload();
  if (/^\/(issues|t|browse|ballots|inbox|reviews)(\/|$)/.test(pathname)) return loadIssues();
  return undefined;
}

function mountApp() {
  delete rootEl.dataset.ssr;
  createRoot(rootEl).render(<><App/><Trail/><Overlays/></>);
}

const ssrPreload = hadSsr ? preloadSsrRoute(location.pathname) : undefined;
if (ssrPreload) {
  void ssrPreload.catch(() => {}).then(mountApp);
} else {
  mountApp();
}
