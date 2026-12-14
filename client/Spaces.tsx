import {pageUrl} from "../src/wiki/urls";
import {TreeTail,TREE_BATCH} from "./TreeTail";
import {PageHierarchy} from "./PageHierarchy";
import {Members} from "./wiki/Membership";
import {SpaceArchive} from "./wiki/Archive";
import React,{useState,useEffect,useMemo,useRef} from "react";
import {ArrowUpRight,CalendarDays,ChevronDown,ChevronRight,FileText,Folder,Layers,ListChecks,Plus,Search,SquareArrowOutUpRight,Star,X,PanelLeftClose} from "lucide-react";
import {useWorkspace,Link,go,layer,pin} from "./workspace";
import type {Space} from "../src/model";
import {useTree,loadTree,type Tree,type Row} from "./tree";
import {SpaceMark} from "./SpaceMark";
import {AgentButton} from "./Agent";
import {spaceTarget} from "../src/agent/targets";
import {useHere} from "../src/live/presenceClient";



export function Pin({id,label}:{id:string;label:string}){
  const pinned=useWorkspace(s=>s.pins.includes(id));
  return <button className="icon-button" aria-pressed={pinned} title={(pinned?"Unpin ":"Pin ")+label} onClick={()=>pin(id)}><Star size={16} fill={pinned?"currentColor":"none"}/></button>
}
const areas=[
  {label:"Pages",slug:"pages",Icon:FileText},
  {label:"Issues",slug:"issues",Icon:ListChecks},
  {label:"Calendar",slug:"calendar",Icon:CalendarDays},
];
const areaFor=(path:string)=>areas.find(a=>path.endsWith("/"+a.slug))??areas[0];
export function SpaceNav({space}:{space:Space}){
  const current=useWorkspace(s=>areaFor(s.path));
  return <nav className="space-nav" aria-label={space.name+" navigation"}>
    {areas.map(({label,slug,Icon})=><Link key={slug} to={"/s/"+space.key+"/"+slug}
      title={label+" in "+space.name} aria-label={label+" in "+space.key}
      aria-current={current.slug===slug?"page":undefined}>
      <Icon size={16} aria-hidden="true"/><span>{label}</span>
    </Link>)}
  </nav>
}
export function AreaMenu({space}:{space:Space}){
  const current=useWorkspace(s=>areaFor(s.path));
  const dialog=useRef<HTMLDialogElement>(null);
  return <>
    <button className="area-trigger" aria-haspopup="dialog" title="Switch area" onClick={e=>{
      const el=dialog.current!;
      el.style.left="min("+e.currentTarget.getBoundingClientRect().left+"px, 100vw - var(--w) - 8px)";
      el.showModal();
      el.querySelector<HTMLElement>("[aria-current]")?.focus({preventScroll:true});
    }}><current.Icon size={16}/> {current.label}<ChevronDown size={15}/></button>
    <dialog className="area-menu" aria-label={"Explore "+space.name} ref={dialog}
      onClick={e=>{if(e.target===e.currentTarget||(e.target as Element).closest("a"))e.currentTarget.close()}}
      onKeyDown={e=>{
        if(!["ArrowUp","ArrowDown"].includes(e.key))return;
        e.preventDefault();
        const links=Array.from(e.currentTarget.querySelectorAll("a"));
        links[(links.indexOf(document.activeElement as HTMLAnchorElement)+(e.key==="ArrowDown"?1:-1)+links.length)%links.length].focus();
      }}>
      <SpaceNav space={space}/>
    </dialog>
  </>
}
export function SpaceMenu(){
  const spaces=useWorkspace(s=>s.spaces),active=useWorkspace(s=>s.activeSpace);
  const [filter,setFilter]=useState("");
  const path=useWorkspace(s=>s.path);
  const params=new URLSearchParams(useWorkspace(s=>s.href).split("?")[1]);
  const date=new URLSearchParams();
  for(const name of ["date","view"])if(params.has(name))date.set(name,params.get(name)!);
  const destination=(space:Space)=>{
    const base="/s/"+space.key;
    if(path.endsWith("/calendar"))return base+"/calendar"+(date.size?"?"+date:"");
    if(path.endsWith("/issues"))return base+"/issues";
    return base+(path.endsWith("/pages")?"/pages":"");
  };
  const dialog=useRef<HTMLDialogElement>(null);
  React.useLayoutEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    if(matchMedia("(pointer:fine)").matches)el.querySelector("input")?.focus();
    return ()=>el.close();
  },[]);
  const list=spaces.filter(x=>(x.name+" "+x.key).toLowerCase().includes(filter.trim().toLowerCase()));
  const close=()=>layer();
  return <dialog className="space-menu" ref={dialog} aria-label="Spaces" onCancel={close}
    onClick={e=>{if(e.target===e.currentTarget)close()}}>
    <section>
      <header>
        <strong>Switch space</strong>
        <button className="icon-button" aria-label="Close" onClick={close}><X size={17}/></button>
      </header>
      <div className="find-field"><Search size={15}/><input type="search" placeholder="Find a space" aria-label="Filter spaces"
        value={filter} onChange={e=>setFilter(e.target.value)}
        onKeyDown={e=>{
          if(e.key==="ArrowDown"){e.preventDefault();dialog.current?.querySelector<HTMLElement>(".space-options a")?.focus()}
          if(e.key==="Enter"&&!e.nativeEvent.isComposing&&list.length===1){e.preventDefault();go(destination(list[0]));}
        }}/></div>
      <div className="space-options" onKeyDown={e=>{
        if(!["ArrowDown","ArrowUp"].includes(e.key))return;
        e.preventDefault();
        const row=e.target as HTMLElement;
        const next=e.key==="ArrowDown"?row.nextElementSibling:row.previousElementSibling;
        if(next instanceof HTMLElement)next.focus();
        else if(e.key==="ArrowUp")dialog.current?.querySelector("input")?.focus();
      }}>
        {list.map(space=><Link key={space.id} to={destination(space)} aria-current={active===space.key?"true":undefined}>
          <SpaceMark code={space.key}/><span>{space.name}</span><small>{space.key}</small>
        </Link>)}
        {!list.length&&<p role="status">No matching spaces</p>}
      </div>
      <Link className="directory-link" to="/spaces">Space directory <ChevronRight size={15}/></Link>
    </section>
  </dialog>
}
function SpaceRow({space:s}:{space:Space}){
  return <div className="space-row">
    <Link to={"/s/"+s.key}><SpaceMark code={s.key}/><b>{s.name}</b></Link>
    <span className="mono">{s.key}</span>

    <Pin id={"space:"+s.id} label={s.name}/>
  </div>
}
export function Spaces(){
  const spaces=useWorkspace(s=>s.spaces),pins=useWorkspace(s=>s.pins);
  const [q,set]=useState(""),[starred,toggle]=useState(false);
  const list=spaces.filter(x=>(!starred||pins.includes("space:"+x.id))&&(x.name+" "+x.key).toLowerCase().includes(q.toLowerCase()));
  return <article className="landing">
    <div className="heading"><h1>Spaces</h1><div className="find-field"><Search size={15}/><input type="search" placeholder="Filter spaces" value={q} onChange={e=>set(e.target.value)}/></div></div>
    <div className="tabs"><button aria-pressed={!starred} onClick={()=>toggle(false)}>All spaces</button><button aria-pressed={starred} onClick={()=>toggle(true)}>Pinned</button></div>
    <div className="space-row eyebrow"><span>Name</span><span>Key</span></div>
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
  const [limit,reveal]=useState(TREE_BATCH);
  const filter=(value:string)=>{
    setQuery(value);select(-1);offset(0);reveal(TREE_BATCH);
    if(ref.current)ref.current.scrollTop=0;
  };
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
  // A direct link may land far down a remembered branch. Its row and
  // following siblings must be present when the scroll-to-active effect runs.
  const end=filtering?Math.min(shown.length,Math.ceil((scroll+viewport)/height)+3):Math.max(limit,shown.findIndex(x=>x.r.id===active)+TREE_BATCH);
  const extend=()=>reveal(end+TREE_BATCH);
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
    <div className="space-id"><Link to={"/s/"+space.key} title={space.name+" home"}><SpaceMark code={space.key}/><b>{space.name}</b></Link></div>
    <SpaceNav space={space}/>
    <div className="tree-head">
      <input type="search" className="input tree-filter" title="Find in these pages" aria-label="Find in these pages" value={query} placeholder="Find a page or label" onChange={e=>filter(e.target.value)} onKeyDown={e=>{if(e.key==="Escape"){filter("");return}
      if(!filtering)return;
      if(e.key==="Enter"&&shown.length){go(pageUrl(shown[Math.max(0,selected)].r));return}
      const delta=({ArrowDown:1,ArrowUp:-1,PageUp:-Math.max(1,Math.floor(viewport/height)),PageDown:Math.max(1,Math.floor(viewport/height))} as Record<string,number>)[e.key];
      if(delta){e.preventDefault();move(selected+delta)}
}}/>
      <Link className="icon-button" title={active?"New child page":"New page"} to={create}><Plus size={17}/></Link>
    </div>
    <span className="tree-count" role="status">{filtering&&shown.length.toLocaleString()+" matches"}</span>
    <div ref={ref} id="page-matches" className={"branches"+(filtering?" matching":"")} onScroll={e=>{if(filtering)offset(e.currentTarget.scrollTop)}} role="tree" aria-label={space.name+" pages"} onKeyDown={e=>{
      const el=(e.target as Element).closest<HTMLElement>("[data-node]");
      if(!el)return;
      const i=Number(el.dataset.node),node=shown[i],id=node.r.id;
      if(filtering&&["ArrowDown","ArrowUp"].includes(e.key)){
        e.preventDefault();move(i+(e.key==="ArrowDown"?1:-1));ref.current?.parentElement?.querySelector<HTMLInputElement>(".tree-filter")?.focus({preventScroll:true});return;
      }
      const focus=(n:number)=>{
        const link=()=>ref.current?.querySelector<HTMLElement>('[data-node="'+n+'"] a')?.focus();
        if(!filtering&&n>=end&&n<shown.length){extend();requestAnimationFrame(link)}
        else link();
      };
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
      <Link to={r.home?"/s/"+space.key:pageUrl(r)} aria-current={active===r.id?"page":undefined} title={tree?.path(r.id).map(x=>x.title).join(" / ")}>
        {branch?<Folder size={15}/>:pageIcon(r)}<span>{r.title}{query&&r.parent&&<small>{tree?.byId.get(r.parent)?.title}</small>}</span>
      </Link>
    </div>})}
    {filtering&&<div aria-hidden style={{height:(shown.length-end)*height}}/>}
    {!filtering&&end<shown.length&&<TreeTail sidebar extend={extend}/>}
    {!tree?<span className="spinner"/>:!filtering&&!shown.length&&<p className="muted">No pages yet</p>}
    </div>
    {!!space.shortcuts?.length&&<details className="space-links"><summary>Shortcuts</summary>{space.shortcuts.map((x,i)=>x.url.startsWith("/")?<Link key={i} to={x.url}>{x.title}</Link>:<a key={i} href={x.url} target="_blank" rel="noreferrer">{x.title}<ArrowUpRight size={12}/></a>)}</details>}
  </div>
}

export function SpaceLanding({space}:{space:Space}){
 const path=useWorkspace(s=>s.path);
 const tree=useTree(space.id);
 const [failed,fail]=useState(false);
 const [attempt,retry]=useState(0);
 useEffect(()=>{
   if(tree)return;
   let disposed=false;
   loadTree(space.id).catch(()=>{if(!disposed)fail(true)});
   return ()=>{disposed=true};
 },[tree,space.id,attempt]);
 const root="/s/"+space.key;
 const index=path===root+"/pages"||path===root+"/templates";
 useEffect(()=>{
   if(!tree||index)return;
   if(path!==root&&path!==root+"/")return;
   if(!tree.home){go(root+"/pages"+location.search+location.hash,true);return}
   // Resolve the space alias without navigating away from its public URL.
   const pagePath="/pages/"+tree.home.id;
   if(useWorkspace.getState().path===path)useWorkspace.setState({path:pagePath,href:pagePath+location.search});
 },[path,tree,index,root]);
 if(!tree&&failed)return <p className="empty" role="alert">Couldn’t load the pages in {space.key}. <button className="button" onClick={()=>{fail(false);retry(n=>n+1)}}>Retry</button></p>;
 if(!tree)return <div className="spinner"/>;
 if(!index)return path===root||path===root+"/"?<div className="spinner"/>:<p className="empty">Unknown space link. <Link to={root}>Open {space.key}</Link></p>;
 return <PageDirectory key={path+location.search} space={space} tree={tree} templates={path.endsWith("/templates")}/>;
}

// Keep the large label selector, hierarchy and result list out of the input event.
function DirectorySearch({templates, initial, apply}: {templates:boolean; initial:string; apply:(value:string)=>void}) {
 const [text, setText] = useState(initial);
 const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
 useEffect(() => () => clearTimeout(timer.current), []);
 function update(value:string, immediate=false) {
   clearTimeout(timer.current);
   if(immediate || !value) apply(value);
   else timer.current = setTimeout(() => apply(value), 150);
 }
 return <div className="find-field">
  <Search size={16}/>
  <input type="search" aria-label={templates?"Search templates":"Search pages"}
   placeholder={templates?"Template title":"Page title or label"} value={text}
   onChange={e=>{setText(e.target.value); update(e.target.value)}}
   onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing)update(e.currentTarget.value,true)}}/>
 </div>
}

function PageDirectory({space,tree,templates}:{space:Space;tree:Tree;templates:boolean}){
 useHere("Group/"+space.id,space.key);
 const [query,search]=useState(()=>new URLSearchParams(location.search).get("q")||"");
 const [label,filter]=useState("");
 const [order,sort]=useState(templates?"title":"tree");
 const browsing=order==="tree"&&!query.trim()&&!label;
 const [start,offset]=useState(0);
 const labels=useMemo(()=>Array.from(new Set(tree.latest.flatMap(p=>p.labels??[]))).sort(),[tree]);
 const items=useMemo(()=>{
   if(browsing)return tree.latest;
   const q=query.trim().toLowerCase();
   const rows=templates?tree.templates.filter(t=>t.title.toLowerCase().includes(q)):tree.search(q).filter(r=>!label||r.labels?.includes(label));
   return order==="title"?rows.sort((a,b)=>a.title.localeCompare(b.title)):rows.sort((a,b)=>(b.date||"").localeCompare(a.date||""));
 },[query,label,order,tree,templates,browsing]);
 const base="/s/"+space.key;
 const limit=50;
 const first=Math.min(start,Math.max(0,Math.floor((items.length-1)/limit)*limit));
 const home=tree.home?base:base+"/pages";
 const add="/pages/new?space="+space.key+(templates?"&type=wiki-template":tree.home?"&parent="+tree.home.id:"");
 return <article className="space-hub page-index">
  <div className="flex"><Link to="/spaces">Spaces</Link><ChevronRight size={14}/><Link to={home}>{space.name}</Link><Pin id={"space:"+space.id} label={space.name}/></div>
  <div className="heading"><h1>{templates?"Templates":"Pages"}</h1>
   <div className="push flex"><Members space={space.id}/><AgentButton target={spaceTarget({group:space.raw,name:space.name,key:space.key,state:[tree.byId.size+" published pages"]})}/>
    <Link className="button primary" to={add}><Plus size={15}/>{templates?"New template":"New page"}</Link></div>
  </div>
  <div className="flex page-browse">
   <DirectorySearch templates={templates} initial={query} apply={value=>{search(value);offset(0)}}/>
   {!templates&&labels.length>0&&<select className="input" aria-label="Filter by label" value={label} onChange={e=>{filter(e.target.value);offset(0)}}><option value="">All labels</option>{labels.map(l=><option key={l}>{l}</option>)}</select>}
   <select className="input" aria-label="Page view" value={order} onChange={e=>{sort(e.target.value);offset(0)}}>{!templates&&<option value="tree">{query.trim()||label?"Matches":"Page tree"}</option>}<option value="date">Recently edited</option><option value="title">Title A–Z</option></select>
  </div>
  <div className="flex page-jump">
    <span className="muted" role="status">{!browsing&&items.length>limit?(first+1)+"–"+Math.min(first+limit,items.length)+" of ":""}{items.length.toLocaleString()} {templates?"templates":"pages"}</span>
    <Link className="push" to={base+(templates?"/pages":"/templates")}>{templates?"All pages":"Templates"}</Link>
    {!templates&&<SpaceArchive space={space.id}/>}
  </div>
  {browsing?<PageHierarchy tree={tree} space={space.id} spaceKey={space.key}/>:items.slice(first,first+limit).map(r=><div key={r.id} className="index-entry">
   <Link className="paper-row" to={r.home?"/s/"+space.key:pageUrl(r)}>{pageIcon(r)}<span>{r.title}
    {r.home?<small>Space home</small>:r.parent&&tree.byId.has(r.parent)?<small>{tree.path(r.parent).map(p=>p.title).join(" / ")}</small>:null}
   </span><time>{r.date?.slice(0,10)}</time></Link>
   {templates&&<Link className="button small" to={"/pages/new?space="+space.key+"&template="+r.id}>Use template</Link>}
  </div>)}
  {!items.length&&<p className="muted">{query||label?"No matches in this space.":templates?"No templates yet.":"No published pages yet."}</p>}
  {!browsing&&items.length>limit&&<nav className="flex page-jump" aria-label="Page directory results">{[-1,1].map(n=><button className="button" key={n} disabled={first+n*limit<0||first+n*limit>=items.length} onClick={()=>{offset(first+n*limit);window.scrollTo(0,0)}}>{n<0?"Previous":"Next"}</button>)}</nav>}
 </article>
}
