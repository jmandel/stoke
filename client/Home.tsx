import {pageUrl} from "../src/wiki/urls";
import React from "react";
import {useSnapshot} from "./useData";
import {ReadFailure} from "./ReadFailure";
import {CalendarDays,ArrowUpRight,ChevronRight,FilePenLine,History,Bookmark,Globe2,FileText,Inbox,Star,PanelsTopLeft,ClipboardCheck,SquareTerminal} from "lucide-react";
import {activeViews, namedPath, filterSearch} from "../src/views";
import { replaceFilters } from "./useListFilters";
import {EXT_PAGE} from "../src/wiki/model";
import {useWorkspace,Link,layer} from "./workspace";
import {read,all,boundedSearch} from "./api";
import {SpaceMark} from "./SpaceMark";
import {IssueRows} from "./issues/Issues";
import {AgentButton} from "./Agent";
import {PageHeader} from "./ui/PageHeader";
import {Tabs} from "./ui/Tabs";
import { visits, recentPaths, useTrail, type TrailItem as Item } from "./trail";
export { visits, recentPaths, useTrail };
const day=(date?:string)=>date?new Date(date).toLocaleDateString("en",{month:"short",day:"numeric"}):"";
function Journal({title,items,icon,read}:{title:string;items:Item[];icon:React.ReactNode;read?:{error?:string;retry:()=>void}}){
  if(read?.error)return <section className="journal"><ReadFailure retry={read.retry}>Couldn’t load {title.toLowerCase()}.</ReadFailure></section>;
  if(!items.length)return null;
  return <section className="journal"><h2>{title}</h2>{items.map(item=><Link className="paper-row" key={item.href} to={item.address||item.href}>{icon}<span>{item.title}<small>{item.detail}</small></span>{item.at&&<time>{day(item.at)}</time>}</Link>)}</section>
}
function SpaceShortcut({name,code}:{name:string;code:string}){
  return <Link to={"/s/"+code} className="home-space"><SpaceMark code={code}/><span>{name}<small>{code}</small></span><ChevronRight size={15}/></Link>
}
export function Home(){
  const me=useWorkspace(s=>s.me), pins=useWorkspace(s=>s.pins), spaces=useWorkspace(s=>s.spaces), trackers=useWorkspace(s=>s.trackers), users=useWorkspace(s=>s.users);
  const tab = new URL(useWorkspace(s=>s.href),location.origin).searchParams.get("issues");
  const mode = me && (tab === "assigned" || tab === "reported") ? tab : "";
  const recent=visits(me);
  const favorites=spaces.filter(x=>pins.includes("space:"+x.id));
  const pinnedTrackers=trackers.filter(x=>pins.includes("tracker:"+x.id));
  const account=users.get(me);
  const views = {
    "": { label:"Recent activity", query:"ORDER BY updated DESC" },
    assigned: { label:"Assigned to me", query:"assignee = currentUser() AND done = false ORDER BY updated DESC" },
    reported: { label:"Reported by me", query:"reporter = currentUser() ORDER BY updated DESC" },
  };
  const pages=useSnapshot("published",async signal=>{
    const b=await read("Composition?type=wiki-page&status=amended,final&category:not=archived&_sort=-date&_count=9&_elements=id,title,subject,date"+(boundedSearch?"&_total=none&_maxresults=9":""),signal);
    return (b.entry||[]).slice(0,6).map(({resource:r}:any)=>({title:r.title,href:pageUrl(r),detail:spaces.find(s=>r.subject?.reference==="Group/"+s.id)?.name||"Page",at:r.date}));
  });
  const drafts=useSnapshot(me?"drafts":"",async signal=>{
    const b=await read("Composition?status=preliminary&author=Practitioner/"+me+"&_sort=-_lastUpdated&_count=80&_elements=title,meta,extension",signal);
    const items=new Map<string,Item>();
    for(const {resource:r} of b.entry||[]){
      const id=r.extension?.find((x:any)=>x.url===EXT_PAGE.draftOf)?.valueReference?.reference?.split("/")[1]||r.id;
      if(!items.has(id))items.set(id,{title:r.title||"Untitled",at:r.meta.lastUpdated,href:pageUrl({id,title:r.title})+"/edit",detail:"Shared draft"});
    }
    return [...items.values()];
  });
  const filters=useSnapshot(me?filterSearch:"",async signal=>activeViews(await all(filterSearch,signal)));
  const saved=(filters.data||[])
    .filter(v=>v.owner===me||pins.includes("filter:"+v.id))
    .map(v=>({title:v.title,href:namedPath(v.id),detail:v.q}));
  return <article className="landing home">
    <PageHeader
      eyebrow={Intl.DateTimeFormat("en-US",{weekday:"long",month:"long",day:"numeric"}).format(new Date())}
      title={account?"My work":"HL7 workspace"}
      documentTitle={account?"My work · Stoke":"Home · Stoke"}
      description={!account?"Track HL7 specification issues, work group calls, events, ballots, and pages in one workspace.":undefined}
      actions={<>{me&&<Link className="button small quiet" to="/inbox?view=mentions"><Inbox size={15}/> Mentions</Link>}<AgentButton target={() => import("../src/agent/targets").then((m) => m.aboutTarget())}/></>}
    />
    <div className="home-grid">
      <div>
        {recent.length>0&&<Journal title="Pick up where you left off" items={recent.slice(0,4)} icon={<History size={16}/>}/>}
        <section className="pulse">
          <div className="heading"><h2>Issues</h2><Link to="/issues" className="text-link">Open issues <ArrowUpRight size={14}/></Link></div>
          {me&&<Tabs ariaLabel="Issue activity">{Object.entries(views).map(([id,view])=><button key={id} onClick={()=>replaceFilters({issues:id})} aria-pressed={id===mode}>{view.label}</button>)}</Tabs>}
          <IssueRows query={views[mode].query} columns={["key","summary","status","updated"]} limit={8}/>
        </section>
        <Journal title="Recently published" read={pages} items={pages.data??[]} icon={<FileText size={16}/>}/>
      </div>
      <aside>
        <Journal title="Drafts" read={drafts} items={drafts.data??[]} icon={<FilePenLine size={16}/>}/>
        <section>
          <div className="heading"><h2>{favorites.length?"Pinned spaces":"Spaces"}</h2><Link className="text-link" to="/spaces">Browse <ArrowUpRight size={14}/></Link></div>
          {(favorites.length?favorites:spaces.filter(s=>s.id!=="jira-other").slice(0,5)).map(s=><SpaceShortcut key={s.id} name={s.name} code={s.key}/>)}
        </section>
        <Journal title="Saved searches" icon={<Bookmark size={15}/>} read={filters} items={saved}/>
        <section>
          <div className="heading"><h2>{pinnedTrackers.length?"Pinned trackers":"Trackers"}</h2></div>
          {(pinnedTrackers.length?pinnedTrackers:trackers).map(t=><Link className="home-tracker" to={"/t/"+t.key} key={t.id}><span className="mono">{t.key}</span><span>{t.name}</span></Link>)}
        </section>
      </aside>
    </div>
  </article>
}
