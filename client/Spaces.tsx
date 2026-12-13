import {SpaceArchive} from "./wiki/Archive";
import React,{useState,useEffect,useMemo,useRef} from "react";
import {ArrowUpRight,CalendarDays,ChevronDown,ChevronRight,ChevronsUpDown,FileText,Folder,Layers,ListChecks,Plus,Search,SquareArrowOutUpRight,Star,X,PanelLeftClose} from "lucide-react";
import {useWorkspace,Link,go,layer,pin} from "./workspace";
import type {Space} from "../src/model";
import {useTree,type Row} from "./tree";
import {SpaceMark} from "./SpaceMark";
import {AgentButton} from "./Agent";
import {spaceTarget} from "../src/agent/targets";
import {useHere} from "../src/live/presenceClient";
import {IssueRows} from "./issues/Issues";

export const issueUrl=(s:Space)=>"/issues?q="+encodeURIComponent('space = "'+s.key+'" ORDER BY updated DESC');
export function Pin({id,label}:{id:string;label:string}){
  const pinned=useWorkspace(s=>s.pins.includes(id));
  return <button className="icon-button" aria-pressed={pinned} title={(pinned?"Unpin ":"Pin ")+label} onClick={()=>pin(id)}><Star size={16} fill={pinned?"currentColor":"none"}/></button>
}
function SpaceRow({space:s}:{space:Space}){
  const tree=useTree(s.id);
  return <div className="space-row">
    <Link to={"/s/"+s.key}><SpaceMark code={s.key}/><b>{s.name}</b></Link>
    <span className="mono">{s.key}</span>
    <span>{tree?.byId.size.toLocaleString()??"…"}</span>
    <Link to={issueUrl(s)} className="space-jump">Issues <ArrowUpRight size={14}/></Link>
    <Pin id={"space:"+s.id} label={s.name}/>
  </div>
}
export function Spaces(){
  const spaces=useWorkspace(s=>s.spaces),pins=useWorkspace(s=>s.pins);
  const [q,set]=useState(""),[starred,toggle]=useState(false);
  const list=spaces.filter(x=>(!starred||pins.includes("space:"+x.id))&&(x.name+" "+x.key).toLowerCase().includes(q.toLowerCase()));
  return <article className="landing">
    <div className="heading"><h1>Spaces</h1><div className="find-field"><Search size={15}/><input type="search" placeholder="Filter spaces" value={q} onChange={e=>set(e.target.value)}/></div></div>
    <div className="tabs"><button aria-selected={!starred} onClick={()=>toggle(false)}>All spaces</button><button aria-selected={starred} onClick={()=>toggle(true)}>Pinned</button></div>
    <div className="space-row eyebrow"><span>Name</span><span>Key</span><span>Pages</span><span>Work</span></div>
    {list.map(s=><SpaceRow key={s.id} space={s}/>)}
    {!list.length&&<p className="muted">{starred?"Star a space to pin it to Home.":"No matching spaces."}</p>}
  </article>
}

export const pageIcon=(r:Row)=>r.meeting||r.labels?.includes("meeting-notes")?<CalendarDays size={15}/>:<FileText size={15}/>;
export function SpaceTree({space}:{space:Space}){
  const tree=useTree(space.id), path=useWorkspace(s=>s.path);
  const active=path.match(/^\/pages\/([^/]+)/)?.[1];
  const [open,expand]=useState<Set<string>>(()=>new Set(JSON.parse(sessionStorage.getItem("branches."+space.id)??"[]")));
  const [query,setQuery]=useState("");
  const [selected,select]=useState(-1);
  const [scroll,offset]=useState(0);
  const filter=(value:string)=>{
    setQuery(value);select(-1);offset(0);
    if(ref.current)ref.current.scrollTop=0;
  };
  const [search,setSearch]=useState(false);
  const ref=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!tree)return;
    const ancestors=active?tree.path(active).slice(0,-1):[];
    if(ancestors.length)expand(p=>new Set([...p,...ancestors.map(x=>x.id)]));
  },[active,tree]);
  useEffect(()=>sessionStorage.setItem("branches."+space.id,JSON.stringify([...open])),[open,space.id]);
  useEffect(()=>{
    const frame=requestAnimationFrame(()=>{
      const el=ref.current?.querySelector<HTMLElement>('[aria-current="page"]');
      if(el&&ref.current){
        const box=el.getBoundingClientRect(),outer=ref.current.getBoundingClientRect();
        if(box.bottom>outer.bottom||box.top<outer.top)ref.current.scrollTop+=box.top-outer.top-outer.height*.35;
      }
    });return ()=>cancelAnimationFrame(frame);
  },[active,tree]);
  const toggle=(id:string)=>expand(p=>{const next=new Set(p);if(next.has(id))next.delete(id);else next.add(id);return next});
  const shown=useMemo(()=>{
    if(!tree)return [];
    const result:{r:Row;depth:number;branch:boolean}[]=[];
    if(query.trim())return tree.search(query).map(r=>({r,depth:0,branch:false}));
    function walk(parent:string,depth:number){
      for(const r of tree!.children.get(parent)??[]){
        if(r.home){walk(r.id,depth);continue}
        const branch=tree!.children.has(r.id);
        result.push({r,depth,branch});
        if(branch&&open.has(r.id))walk(r.id,depth+1);
      }
    }
    walk("",0);return result;
  },[tree,query,open]);
  // Filtering a year can match almost the whole archive on the first keystroke.
  // Only matching rows have a fixed height. Leave expanded branches free to wrap.
  const filtering=Boolean(query.trim()), height=52;
  const [viewport,measure]=useState(800);
  useEffect(()=>{
    if(!ref.current)return;
    const observer=new ResizeObserver(([entry])=>measure(entry.contentRect.height));
    observer.observe(ref.current);return ()=>observer.disconnect();
  },[]);
  const start=filtering?Math.max(0,Math.floor(scroll/height)-3):0;
  const end=filtering?Math.min(shown.length,Math.ceil((scroll+viewport)/height)+3):shown.length;
  function move(i:number){
    const el=ref.current;
    if(!el||!shown.length)return;
    const next=Math.max(0,Math.min(shown.length-1,i));
    select(next);
    if(next*height<el.scrollTop)el.scrollTop=next*height;
    else if((next+1)*height>el.scrollTop+el.clientHeight)el.scrollTop=(next+1)*height-el.clientHeight;
    offset(el.scrollTop);
  }

  const create="/pages/new?space="+space.key+(active?"&parent="+active:"");
  return <div className="space-context">
    <div className="space-id"><Link to={"/s/"+space.key} title={space.name+" home"}><SpaceMark code={space.key}/><b>{space.name}</b></Link><button className="icon-button" onClick={()=>layer("spaces")} title="Switch space"><ChevronsUpDown size={16}/></button></div>
    <Link className="tree-issues" to={issueUrl(space)}><ListChecks size={16}/>Issues in {space.key}<ArrowUpRight size={14}/></Link>
    <div className="tree-head"><span className="eyebrow">Pages</span>
      <button className="icon-button push" title="Find in these pages" aria-pressed={search} onClick={()=>{setSearch(!search);filter("")}}><Search size={15}/></button>
      <Link className="icon-button" title={active?"New child page":"New page"} to={create}><Plus size={17}/></Link>
    </div>
    {search&&<input autoFocus type="search" className="input tree-filter" value={query} placeholder="Title or label" onChange={e=>filter(e.target.value)} onKeyDown={e=>{if(e.key==="Escape"){filter("");setSearch(false);return}
      if(!filtering)return;
      if(e.key==="Enter"&&shown.length){go("/pages/"+shown[Math.max(0,selected)].r.id);return}
      const delta=({ArrowDown:1,ArrowUp:-1,PageUp:-Math.max(1,Math.floor(viewport/height)),PageDown:Math.max(1,Math.floor(viewport/height))} as Record<string,number>)[e.key];
      if(delta){e.preventDefault();move(selected+delta)}
}}/>}
    {search&&<div className="match-count" role="status">{shown.length.toLocaleString()} {shown.length===1?"match":"matches"}</div>}
    <div ref={ref} id="page-matches" className={"branches"+(filtering?" matching":"")} onScroll={e=>{if(filtering)offset(e.currentTarget.scrollTop)}} role="tree" aria-label={space.name+" pages"} onKeyDown={e=>{
      const el=(e.target as Element).closest<HTMLElement>("[data-node]");
      if(!el)return;
      const i=Number(el.dataset.node),node=shown[i],id=node.r.id;
      if(filtering&&["ArrowDown","ArrowUp"].includes(e.key)){
        e.preventDefault();move(i+(e.key==="ArrowDown"?1:-1));ref.current?.parentElement?.querySelector<HTMLInputElement>(".tree-filter")?.focus({preventScroll:true});return;
      }
      const focus=(n:number)=>ref.current?.querySelector<HTMLElement>('[data-node="'+n+'"] a')?.focus();
      switch(e.key){
        case "ArrowDown":focus(i+1);break;
        case "ArrowUp":focus(i-1);break;
        case "ArrowRight":if(node.branch&&!open.has(id))toggle(id);else focus(i+1);break;
        case "ArrowLeft":if(node.branch&&open.has(id))toggle(id);else focus(shown.findIndex(x=>x.r.id===node.r.parent));break;
        default:return;
      }
      e.preventDefault();
    }}>
    {filtering&&<div aria-hidden style={{height:start*height}}/>}
    {shown.slice(start,end).map(({r,depth,branch},index)=>{const i=start+index;return <div role="treeitem" id={"match-"+i} aria-selected={filtering?i===selected:undefined} aria-setsize={filtering?shown.length:undefined} aria-posinset={filtering?i+1:undefined} aria-level={depth+1} aria-expanded={branch?open.has(r.id):undefined} data-node={i} key={r.id} className="branch" style={{paddingLeft:Math.min(depth,7)*13+3}}>
      {branch?<button aria-label={(open.has(r.id)?"Collapse ":"Expand ")+r.title} onClick={()=>toggle(r.id)}>{open.has(r.id)?<ChevronDown size={14}/>:<ChevronRight size={14}/>}</button>:<span/>}
      <Link to={"/pages/"+r.id} aria-current={active===r.id?"page":undefined} title={tree?.path(r.id).map(x=>x.title).join(" / ")}>
        {branch?<Folder size={15}/>:pageIcon(r)}<span>{r.title}{query&&r.parent&&<small>{tree?.byId.get(r.parent)?.title}</small>}</span>
      </Link>
    </div>})}
    {filtering&&<div aria-hidden style={{height:(shown.length-end)*height}}/>}
    {!tree?<span className="spinner"/>:!filtering&&!shown.length&&<p className="muted">No pages yet</p>}
    </div>
    {!!space.shortcuts?.length&&<details className="space-links"><summary>Shortcuts</summary>{space.shortcuts.map((x,i)=>x.url.startsWith("/")?<Link key={i} to={x.url}>{x.title}</Link>:<a key={i} href={x.url} target="_blank" rel="noreferrer">{x.title}<ArrowUpRight size={12}/></a>)}</details>}
  </div>
}

export function SpaceLanding({space}:{space:Space}) {
  const tree=useTree(space.id);
  useHere("Group/"+space.id,space.key);
  const [collection,show]=useState("");
  const groups=useMemo(()=>{
    const counts=new Map<string,number>();
    tree?.latest.forEach(p=>p.labels?.forEach(x=>counts.set(x,(counts.get(x)||0)+1)));
    return [...counts].sort((a,b)=>b[1]-a[1]).filter(([_,n])=>n>1).slice(0,5);
  },[tree]);
  if(!tree)return <div className="spinner"/>;
  const pages=tree.latest.filter(r=>!collection||r.labels?.includes(collection));
  return <article className="space-hub">
    <div className="flex"><Link to="/spaces" className="muted">Spaces</Link><ChevronRight size={14}/><span className="mono">{space.key}</span></div>
    <div className="heading"><h1>{space.name}</h1><Pin id={"space:"+space.id} label={space.name}/>
      <div className="push flex"><AgentButton target={spaceTarget({group:space.raw,name:space.name,key:space.key,state:[tree.byId.size+" published pages"]})}/><Link className="button primary" to={"/pages/new?space="+space.key}><Plus size={15}/>New page</Link></div></div>
    <SpaceArchive space={space.id}/>
    {tree.home&&<Link className="space-intro" to={"/pages/"+tree.home.id}><FileText size={16}/>{tree.home.title}<ArrowUpRight size={15}/></Link>}
    <div className="hub-split"><section>
      <div className="heading"><h2>Recently edited</h2>{!!groups.length&&<select aria-label="Filter by label" value={collection} onChange={e=>show(e.target.value)}><option value="">All labels</option>{groups.map(([l,n])=><option key={l} value={l}>{l} ({n})</option>)}</select>}</div>
      {pages.slice(0,8).map(r=><Link className="paper-row" key={r.id} to={"/pages/"+r.id}>{pageIcon(r)}<span>{r.title}</span><time>{r.date?.slice(0,10)}</time></Link>)}
    </section>
    <section><h2>Templates</h2>{tree.templates.map(r=><Link className="paper-row" key={r.id} to={"/pages/new?space="+space.key+"&template="+r.id}><Plus size={15}/>{r.title}</Link>)}{!tree.templates.length&&<Link className="paper-row" to={"/pages/new?space="+space.key+"&type=wiki-template"}><Plus size={14}/>New template</Link>}</section>
    </div>
    <div className="heading"><h2>Open issues</h2></div>
    <IssueRows space={space.key} query="done = false ORDER BY updated DESC" limit={7}/>
  </article>
}
