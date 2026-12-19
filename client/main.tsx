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

const loadSpacesMod = () => import("./Spaces");
const AreaMenu = screen<{ space: Space }>(() => loadSpacesMod().then(m => m.AreaMenu), null);
const SpaceNav = screen<{ space: Space }>(() => loadSpacesMod().then(m => m.SpaceNav), null);
const SpaceMenu = screen(() => loadSpacesMod().then(m => m.SpaceMenu), null);
const SpaceTree = screen<{ space: Space }>(() => loadSpacesMod().then(m => m.SpaceTree), null);
const SpaceLanding = screen<{ space: Space }>(() => loadSpacesMod().then(m => m.SpaceLanding));
const Spaces = screen(() => loadSpacesMod().then(m => m.Spaces));
const Palette = screen(() => import("./Palette").then(m => m.Palette), null);

const Home = screen(() => import("./Home").then(m => m.Home));
const Issues = screen<{ scope?: string }>(() => import("./issues/Issues").then(m => m.default));

const Calendar = screen(() => import("./calendar/Calendar").then(m => m.default));
const Meetings = screen(() => import("./meetings/Meetings").then(m => m.default));
const Wiki = screen(() => import("./wiki/Wiki").then(m => m.default));
const Forms = screen(() => import("./forms/Forms").then(m => m.default));
const Ballots = screen(() => import("./process/Ballots").then(m => m.Ballots));
const WorkInbox = screen(() => import("./WorkInbox").then(m => m.WorkInbox));
const Reviews = screen(() => import("./process/Reviews").then(m => m.default));
const Auxiliary = screen(() => import("./Auxiliary").then(m => m.Auxiliary));
const IdentityAdmin = screen(() => import("./IdentityAdmin").then(m => m.default));
const ContactAdmin = screen(() => import("./ContactAdmin").then(m => m.default));
const SpaceAdmin = screen(() => import("./SpaceAdmin").then(m => m.default));
const Directory = screen(() => import("./Directory").then(m => m.Directory));
const Find = screen(() => import("./Find").then(m => m.Find));
const Analytics = screen(() => import("./Analytics").then(m => m.default));
const Guide = screen(() => import("./Guide").then(m => m.Guide));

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
    <nav aria-label="Workspace">{([["Home","/","home"],["Issues","/issues","issues t browse"],["Conference Calls","/calendar","calendar"],["Meetings","/meetings","meetings"],["Ballots","/ballots","ballots"],["Community","/community","community directory people"],["Forms","/forms","forms responses"],["Inbox","/inbox","inbox"],["Analytics","/analytics","analytics"]] as const).map(([label,path,parts])=>
      <Link key={path} to={path} aria-current={parts.split(" ").includes(selected)?"page":undefined}>{label}</Link>)}</nav>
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


  useEffect(()=>{if(useWorkspace.getState().loading)void useWorkspace.getState().reload()},[]);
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
  const content=failure?<div className="empty"><p>{failure}</p><button className="button" onClick={()=>useWorkspace.getState().reload()}>Try again</button></div>:loading?<PageLoading/>
    :(path==="/community"||path==="/directory"||path==="/people")?<Directory/>:ballots?<Ballots key={me}/>: (path==="/calendar"||path==="/calendar/"||calendarSpace)?<Calendar key={me+":"+calendarSpace} space={calendarSpace}/>:/^\/meetings(\/|$)/.test(path)?<Meetings key={me}/>:(path==="/analytics"||path==="/analytics/definitions")?<Analytics/>:path==="/find"?<Find key={me}/>:path==="/"?<Home key={me}/>:path==="/admin/identity"?<IdentityAdmin key={me}/>:path==="/admin/work-contacts"?<ContactAdmin key={me}/>:path==="/admin/spaces"?<SpaceAdmin key={me}/>:path==="/spaces"?<Spaces/>:isSpace&&space&&path==="/s/"+space.key+"/issues"?<Issues key={me+":"+space.key} scope={space.key}/>:isSpace&&space?<SpaceLanding key={space.id} space={space}/>:isWiki?<Wiki/>:/^\/(forms|responses)(\/|$)/.test(path)?<Forms/>
    :/^\/(issues|t|browse)(\/|$)/.test(path)?<Issues key={me}/>:path==="/inbox"?<WorkInbox key={me} me={me}/>:path==="/reviews"?<Reviews key={me}/>:(path==="/guide"||path==="/guide/"||path==="/help"||path==="/help/")?<Guide/>:<Auxiliary key={path+me}/>;
  return <>
    {publicSimulation?<PublicHeader compact={narrow&&inSpace}/>:<Masthead compact={narrow&&inSpace}/>}
    <div className="surface">
      {hasRail&&<aside className={"rail"+(collapsed?" mini":"")} style={{width:collapsed?40:width}}>
        <button className="icon-button collapse" aria-label={collapsed?"Show page tree":"Hide page tree"} title="Toggle page tree  [" onClick={toggleRail}><PanelLeft size={16}/></button>
        {collapsed&&<SpaceNav space={space}/>}
        {!collapsed&&<><SpaceTree key={space.id} space={space}/><div className="grip" role="separator" tabIndex={0} aria-label="Resize navigation" aria-orientation="vertical" aria-valuenow={width} aria-valuemin={216} aria-valuemax={460}
          onPointerDown={e=>{e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId)}} onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))resizeRail(e.clientX)}} onLostPointerCapture={saveRailWidth}
          onKeyDown={e=>{if(e.key==="ArrowLeft"||e.key==="ArrowRight")resizeRail(width+(e.key==="ArrowLeft"?-15:15));saveRailWidth()}}/></>}
      </aside>}
      <main>{content}</main>
    </div>
    {!loading && <SiteFooter/>}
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
delete rootEl.dataset.ssr;
createRoot(rootEl).render(<><App/><Trail/><Overlays/></>);
