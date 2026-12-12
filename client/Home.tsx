import React,{useState,useEffect} from "react";
import {CalendarDays,ArrowUpRight,ChevronRight,FilePenLine,History,Bookmark,Globe2,FileText,Inbox,Star,PanelsTopLeft,ClipboardCheck,SquareTerminal} from "lucide-react";
import {CS_KIND,EXT,NS} from "../src/model";
import {EXT_PAGE} from "../src/wiki/model";
import {useWorkspace,Link,layer} from "./workspace";
import {read,all} from "./api";
import {SpaceMark} from "./SpaceMark";
import {IssueRows} from "./issues/Issues";
import {useTree} from "./tree";
import {pageIcon} from "./Spaces";
import {AgentButton} from "./Agent";
import {aboutTarget} from "../src/agent/targets";

type Item={title:string;href:string;detail:string;at?:string};
function visits(me:string):Item[]{
  try{return JSON.parse(sessionStorage.getItem("recent."+me)||"[]")}catch{return []}
}
export function useTrail(){
  const {href,path,me,spaces}=useWorkspace();
  useEffect(()=>{
    if(!/^\/(s|t|pages|browse|forms|issues)\//.test(path)||path.endsWith("/new"))return;
    const record=()=>{
      const heading=document.querySelector("main h1")?.textContent?.trim();
      const name=spaces.find(x=>"/s/"+x.key===path)?.name||heading;
      if(!name||name==="Loading…"||href!==location.pathname+location.search)return false;
      const detail=path.startsWith("/browse/")?path.slice(8):path.startsWith("/pages/")?"Page":path.startsWith("/s/")?"Space":"Issues";
      const list=[{title:name,href,detail,at:new Date().toISOString()},...visits(me).filter(x=>x.href!==href)].slice(0,15);
      try{sessionStorage.setItem("recent."+me,JSON.stringify(list))}catch{}
      return true;
    };
    const observer=new MutationObserver(()=>{if(record())observer.disconnect()});
    const timer=setTimeout(()=>{if(!record())observer.observe(document.querySelector("main")!,{childList:true,subtree:true})},350);
    return ()=>{observer.disconnect();clearTimeout(timer)};
  },[href,me,spaces]);
}
const day=(date?:string)=>date?new Date(date).toLocaleDateString("en",{month:"short",day:"numeric"}):"";
function Journal({title,items,icon}:{title:string;items:Item[];icon:React.ReactNode}){
  if(!items.length)return null;
  return <section className="journal"><h2>{title}</h2>{items.map(item=><Link className="paper-row" key={item.href} to={item.href}>{icon}<span>{item.title}<small>{item.detail}</small></span>{item.at&&<time>{day(item.at)}</time>}</Link>)}</section>
}
function Signal({id,name,code}:{id:string;name:string;code:string}){
  const tree=useTree(id);
  return <Link to={"/s/"+code} className="home-space"><SpaceMark code={code}/><span>{name}<small>{tree?tree.byId.size.toLocaleString()+" pages":code}</small></span><ChevronRight size={15}/></Link>
}
export function Home(){
  const {me,pins,spaces,trackers,users}=useWorkspace();
  const [rows,setRows]=useState<Item[]>([]);
  const [saved,setSaved]=useState<Item[]>([]);
  const [drafts,setDrafts]=useState<Item[]>([]);
  const [mode,setMode]=useState("Recent activity");
  const recent=visits(me);
  const favorites=spaces.filter(x=>pins.includes("space:"+x.id));
  const pinnedTrackers=trackers.filter(x=>pins.includes("tracker:"+x.id));
  const account=users.get(me);
  const views:Record<string,string>={"Recent activity":"ORDER BY updated DESC",...(me?{"Assigned to me":"assignee = currentUser() AND done = false ORDER BY updated DESC","Reported by me":"reporter = currentUser() ORDER BY updated DESC"}:{})};
  useEffect(()=>{
    const ac=new AbortController(), signal=ac.signal;
    read("Composition?status=amended,final&_sort=-date&_count=9&_elements=id,title,subject,date",signal).then(b=>setRows((b.entry||[]).map(({resource:r}:any)=>({title:r.title,href:"/pages/"+r.id,detail:spaces.find(s=>r.subject?.reference==="Group/"+s.id)?.name||"Page",at:r.date})))).catch(()=>{});
    if(!me)return ()=>ac.abort();
    read("Composition?status=preliminary&author=Practitioner/"+me+"&_sort=-_lastUpdated&_count=80&_elements=title,meta,extension",signal).then(b=>{
      const items=new Map<string,Item>();
      for(const {resource:r} of b.entry||[]){
        const id=r.extension?.find((x:any)=>x.url===EXT_PAGE.draftOf)?.valueReference?.reference?.split("/")[1]||r.id;
        if(!items.has(id))items.set(id,{title:r.title||"Untitled",at:r.meta.lastUpdated,href:"/pages/"+id+"/edit",detail:"Shared draft"});
      }
      setDrafts([...items.values()]);
    }).catch(()=>{});
    all("Basic?code="+encodeURIComponent(CS_KIND+"|filter")+"&_count=100",signal).then(rs=>setSaved(rs.filter(r=>r.author?.reference==="Practitioner/"+me||pins.includes("filter:"+r.id)).map(r=>{
      const q=r.extension?.find((x:any)=>x.url===EXT.query)?.valueString??"";
      const cols=r.extension?.filter((x:any)=>x.url===NS+"/StructureDefinition/filter-column").map((x:any)=>x.valueString).join(",");
      return {title:r.code.text,href:"/issues?q="+encodeURIComponent(q)+(cols?"&cols="+encodeURIComponent(cols):""),detail:q};
    }))).catch(()=>{});
    return ()=>ac.abort();
  },[me,pins,spaces]);
  return <article className="landing home">
    <header className="heading"><div><div className="eyebrow">{Intl.DateTimeFormat("en-US",{weekday:"long",month:"long",day:"numeric"}).format(new Date())}</div>
      <h1>{account?"My work":"HL7 workspace"}</h1></div>
      <div className="push flex"><Link to="/reviews" className="button"><ClipboardCheck size={16}/>Reviews</Link><AgentButton target={aboutTarget()}/></div>
    </header>
    <div className="home-grid">
      <div>
        {recent.length>0&&<Journal title="Pick up where you left off" items={recent.slice(0,4)} icon={<History size={16}/>}/>}
        <section className="pulse">
          <div className="heading"><h2>Issues</h2><Link to="/issues" className="text-link">Open navigator <ArrowUpRight size={14}/></Link></div>
          <div className="tabs">{Object.keys(views).map(x=><button key={x} onClick={()=>setMode(x)} aria-selected={x===mode}>{x}</button>)}</div>
          <IssueRows query={views[mode]} columns={["key","summary","status","updated"]} limit={8}/>
        </section>
        <Journal title="Recently published" items={rows.slice(0,6)} icon={<FileText size={16}/>}/>
      </div>
      <aside>
        <Journal title="Drafts" items={drafts} icon={<FilePenLine size={16}/>}/>
        <section>
          <div className="heading"><h2>{favorites.length?"Pinned spaces":"Spaces"}</h2><Link className="text-link" to="/spaces">Browse <ArrowUpRight size={14}/></Link></div>
          {(favorites.length?favorites:spaces.filter(s=>s.id!=="jira-other").slice(0,5)).map(s=><Signal key={s.id} id={s.id} name={s.name} code={s.key}/>)}
        </section>
        <Journal title="Saved searches" icon={<Bookmark size={15}/>} items={saved}/>
        <section>
          <div className="heading"><h2>{pinnedTrackers.length?"Pinned trackers":"Trackers"}</h2><Link className="text-link" to="/issues">All issues <ArrowUpRight size={14}/></Link></div>
          {(pinnedTrackers.length?pinnedTrackers:trackers).map(t=><Link className="home-tracker" to={"/t/"+t.key} key={t.id}><span className="mono">{t.key}</span><span>{t.name}</span></Link>)}
        </section>
      </aside>
    </div>
  </article>
}
