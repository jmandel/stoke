import {SpaceMark} from "./SpaceMark";
import Calendar from "./calendar/Calendar";
import {SiteFooter} from "./SiteFooter";
import Analytics from "./Analytics";
import {simulationHost, simulationNotice} from "../src/simulation";
import {Find} from "./Find";
import {Avatar,avatarInitials} from "./Avatar";
import Forms from "./forms/Forms";
import React,{useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {ChevronDown,FlaskConical,Plus,PanelLeft,Search,Menu,Inbox,SquareTerminal,UserRound,X,Check,Ellipsis,CircleAlert} from "lucide-react";
import {Link,useChrome,useWorkspace,layer,identify,go,notify} from "./workspace";
import {AreaMenu,SpaceNav,SpaceMenu,SpaceTree,SpaceLanding,Spaces} from "./Spaces";
import {Home,useTrail} from "./Home";
import {Palette,QuickFind,focusFind} from "./Palette";
import {Auxiliary} from "./Auxiliary";
import Issues from "./issues/Issues";
import Wiki from "./wiki/Wiki";
import {WorkInbox} from "./WorkInbox";
import Reviews from "./process/Reviews";
import logo from "../src/logo.svg";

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

function Masthead({compact}:{compact:boolean}){
  const path=useWorkspace(s=>s.path), user=useWorkspace(s=>s.users.get(s.me));
  const current=useWorkspace(s=>s.spaces.find(x=>x.key===s.activeSpace));
  const selected=path.match(/^\/(\w+)/)?.[1]||"home";
  const initials=user && avatarInitials(user.name);
  return <header className="masthead">
    <button className="nav-trigger" aria-label="Navigation" onClick={()=>layer("navigation")}><Menu/></button>
    <Link to="/" className="wordmark" aria-label="Stoke home"><img src={logo} width="31" height="31" alt=""/></Link>
    <button className="space-trigger" title="Switch space" aria-haspopup="dialog" onClick={()=>layer("spaces")}>{current&&<SpaceMark code={current.key}/>}<span>{current?.name||"Spaces"}</span><span>{current?.key||"Spaces"}</span><ChevronDown size={15}/></button>
    {compact&&current&&<AreaMenu space={current}/>}
    <nav aria-label="Workspace">{([["Home","/","home"],["Issues","/issues","issues t browse"],["Calendar","/calendar","calendar"],["Inbox","/inbox","inbox"],["Analytics","/analytics","analytics"]] as const).map(([label,path,parts])=>
      <Link key={path} to={path} aria-current={parts.split(" ").includes(selected)?"page":undefined}>{label}</Link>)}</nav>
    <QuickFind/>
    <button className="create-trigger" aria-label="Create" onClick={()=>layer("create")}><Plus size={17}/><span>Create</span></button>
    <div className="utilities">
      {!publicSimulation&&<span className="demo" title="Local sandbox · all changes stay here">Demo</span>}
      <Link to="/agents" title="Agent access" aria-label="Agent access"><SquareTerminal size={18}/></Link>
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
  const path=useWorkspace(s=>s.path), me=useWorkspace(s=>s.me), loading=useWorkspace(s=>s.loading), failure=useWorkspace(s=>s.failure), spaces=useWorkspace(s=>s.spaces), activeSpace=useWorkspace(s=>s.activeSpace), collapsed=useWorkspace(s=>s.collapsed);
  const isWiki=path.startsWith("/pages/"),isSpace=path.startsWith("/s/");
  const calendarSpace=path.match(/^\/(?:s|spaces)\/([^/]+)\/calendar\/?$/)?.[1];
  const space=spaces.find(s=>s.key===(isSpace?path.split("/")[2]:activeSpace));
  const [width,resize]=useState(Number(localStorage.getItem("stoke.rail"))||277);
  const inSpace=!!space&&(isSpace||isWiki)&&!path.endsWith("/edit")&&!path.endsWith("/new");
  const hasRail=!narrow&&inSpace;
  const toggle=()=>useWorkspace.setState(s=>({collapsed:!s.collapsed}));

  useEffect(()=>{void useWorkspace.getState().reload()},[]);
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(e.defaultPrevented)return;
      if(document.querySelector("dialog[open],.modal-backdrop,[aria-modal=true]"))return;
      if(e.key.toLowerCase()==="k"&&(e.ctrlKey||e.metaKey)){e.preventDefault();focusFind();return}
      if((e.target as HTMLElement)?.closest("textarea,select,input,[contenteditable]")||e.ctrlKey||e.metaKey||e.altKey)return;
      if(e.key==="/"){e.preventDefault();focusFind()}
      if(e.key==="?")layer("help");
      if(e.key==="[")toggle();
      if(e.key==="c")layer("create");
    };
    document.addEventListener("keydown",key);return ()=>document.removeEventListener("keydown",key);
  },[]);
  const change=(n:number)=>{const w=Math.max(216,Math.min(460,n));resize(w);localStorage.setItem("stoke.rail",String(w))};
  const content=failure?<div className="empty"><p>{failure}</p><button className="button" onClick={()=>useWorkspace.getState().reload()}>Try again</button></div>:loading?<div className="empty"><span className="spinner"/></div>
    :(path==="/calendar"||path==="/calendar/"||calendarSpace)?<Calendar key={me+":"+calendarSpace} space={calendarSpace}/>:(path==="/analytics"||path==="/analytics/definitions")?<Analytics/>:path==="/find"?<Find key={me}/>:path==="/"?<Home key={me}/>:path==="/spaces"?<Spaces/>:isSpace&&space&&path==="/s/"+space.key+"/issues"?<Issues key={me+":"+space.key} scope={space.key}/>:isSpace&&space?<SpaceLanding key={space.id} space={space}/>:isWiki?<Wiki/>:/^\/(forms|responses)(\/|$)/.test(path)?<Forms/>
    :/^\/(issues|t|browse)(\/|$)/.test(path)?<Issues key={me}/>:path==="/inbox"?<WorkInbox key={me} me={me}/>:path==="/reviews"?<Reviews key={me}/>:<Auxiliary key={path+me}/>;
  return <>
    {publicSimulation?<PublicHeader compact={narrow&&inSpace}/>:<Masthead compact={narrow&&inSpace}/>}
    <div className="surface">
      {hasRail&&<aside className={"rail"+(collapsed?" mini":"")} style={{width:collapsed?40:width}}>
        <button className="icon-button collapse" aria-label={collapsed?"Show page tree":"Hide page tree"} title="Toggle page tree  [" onClick={toggle}><PanelLeft size={16}/></button>
        {collapsed&&<SpaceNav space={space}/>}
        {!collapsed&&<><SpaceTree key={space.id} space={space}/><div className="grip" role="separator" tabIndex={0} aria-label="Resize navigation" aria-orientation="vertical" aria-valuenow={width} aria-valuemin={216} aria-valuemax={460}
          onPointerDown={e=>{e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId)}} onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))change(e.clientX)}}
          onKeyDown={e=>{if(e.key==="ArrowLeft"||e.key==="ArrowRight")change(width+(e.key==="ArrowLeft"?-15:15))}}/></>}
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
createRoot(document.getElementById("root")!).render(<><App/><Trail/><Overlays/></>);
