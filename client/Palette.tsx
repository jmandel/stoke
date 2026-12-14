import {projectLinks} from "./SiteFooter";
import {pageUrl} from "../src/wiki/urls";
import {simulationHost, simulationNotice} from "../src/simulation";
import {findPath} from "./discovery";
import {archiveRoot} from "../src/wiki/archive";
import {Avatar} from "./Avatar";
import React,{useEffect,useState,useRef} from "react";
import {House,ChartNoAxesCombined,Inbox,Search,Plus,ArrowUpRight,ArrowRight,ArrowLeft,LogOut,FilePenLine,ClipboardCheck,ChevronRight,X,SquareTerminal,UserRound,Settings2,BookOpen,KeyRound,Layers,CalendarDays,FileText,ListChecks,HelpCircle,Moon,Sun} from "lucide-react";
import {useChrome,useWorkspace,go,layer,selectUser,dismiss,identify,Link} from "./workspace";
import {read} from "./api";
import {taskToIssue,type User} from "../src/model";
import {SpaceMark} from "./SpaceMark";
import {rankMatches,type Match} from "./rank";
import {currentOutline} from "./tree";
import {SpaceHeader} from "./Spaces";
type Entry=Match&{title:string;hint?:string;detail?:string;icon?:React.ReactNode;to?:string;run?:()=>void;external?:string};
const icon=<ArrowUpRight size={16}/>;
const item=(title:string,to:string,detail?:string,icon?:React.ReactNode)=>({title,to,detail,icon});
// A directory is replaced wholesale when the workspace reloads. Share the
// searchable strings across keystrokes and both account and navigation search.
function indexPeople(users:Map<string,User>){
  return [...users.values()].map(person=>({person,text:(person.name+" "+person.id+" "+(person.login||"")).toLowerCase()}));
}
const indexes=new WeakMap<Map<string,User>,ReturnType<typeof indexPeople>>();
function directory(users:Map<string,User>){
  const prior=indexes.get(users);
  if(prior)return prior;
  const index=indexPeople(users);
  indexes.set(users,index);
  return index;
}
async function find(q:string,signal:AbortSignal,suggest:(entries:Entry[])=>void,immediate:boolean,failed:Set<string>):Promise<Entry[]>{
  const {spaces,users,trackers,me,activeSpace,path}=useWorkspace.getState();
  const here=activeSpace||path.match(/^\/s\/([^/]+)/)?.[1];
  const term=q.toLowerCase();
  const includes=(s:string)=>s.toLowerCase().includes(term);

  const hits:Entry[]=[];
  const key=q.match(/^(?:https?:\/\/[^/]+\/browse\/)?([a-z][a-z0-9]*-\d+)(?:[?#].*)?$/i)?.[1]?.toUpperCase();
  if(key)hits.push(item(key,"/browse/"+key,"Open issue",<ListChecks/>));
  const id=q.match(/(?:\/pages\/|pageId=)(\d+)/)?.[1];
  if(id)hits.push(item("Confluence page "+id,"/pages/cf-"+id,"Imported page",<FileText/>));
  {
    for(const s of spaces)if(includes(s.name+" "+s.key))hits.push(item(s.name,"/s/"+s.key,s.key,<SpaceMark code={s.key}/>));
    for(const t of trackers)if(includes(t.name+" "+t.key))hits.push(item(t.name,"/t/"+t.key,t.key+" tracker",<ListChecks/>));
  }
  if(term.length<2)return hits;
  if(key||id)return hits;
  let recent:string[]=[];
  try{recent=JSON.parse(sessionStorage.getItem("recent."+me)||"[]").map((x:any)=>x.href.split("?")[0].replace(/\/edit$/,""))}catch{}
  const sorted=()=>rankMatches(hits,term,recent).slice(0,32);
  const space=spaces.find(s=>s.key===here);
  if(space){
    const matches=currentOutline(space.id)?.search(term)??[];
    for(const row of matches.slice(0,24)){
      hits.push({...item(row.title,pageUrl(row),space.key,<FileText/>),date:row.date,local:true});
    }
  }
  let people=0;
  for(const {person:u,text} of directory(users))if(text.includes(term)){
    const direct=u.login?.toLowerCase()===term;
    if(people++<24||direct)hits.push({...item(u.name,"/people/"+u.id,"Person",<Avatar user={u}/>),direct});
  }
  if(hits.length)suggest(sorted());
  if(!immediate)await new Promise<void>(done=>{
    const timer=setTimeout(done,100);
    signal.addEventListener("abort",()=>{clearTimeout(timer);done()},{once:true});
  });
  if(signal.aborted)return [];
  const v=encodeURIComponent(q);
  const fetchMatches=async(source:string,url:string,count=8)=>{
    try{
      const bundle=await read(url+"&_count="+count,signal);
      if(bundle.resourceType!=="Bundle")throw new Error("Expected a search result");
      return bundle.entry?.map((e:any)=>e.resource)??[];
    }catch{
      if(!signal.aborted)failed.add(source);
      return [];
    }
  };
  const pagesUrl="Composition?type=wiki-page&status=amended,final&category:not=archived&_elements=title,subject,date,author,attester&_sort=-date&";
  const issuesUrl="Task?_elements=identifier,description,lastModified,owner,requester&_sort=-modified&";
  const mine=(ref:any)=>!!me&&ref?.reference==="Practitioner/"+me;
  const addIssue=(t:any)=>{
    const i=taskToIssue(t);
    if(i.key)hits.push({...item(i.summary,"/browse/"+i.key,i.key,<ListChecks/>),date:t.lastModified,mine:mine(t.owner)||mine(t.requester)});
  };
  const addPage=(p:any)=>{
    const code=spaces.find(x=>"Group/"+x.id===p.subject?.reference)?.key;
    const byMe=p.author?.some(mine)||p.attester?.some((a:any)=>mine(a.party));
    hits.push({...item(p.title,pageUrl(p),code||"Page",<FileText/>),local:!!code&&code===here,date:p.date,mine:byMe});
  };
  // A slow issue search must not block pages, forms, or people. Coalesce
  // sources finishing in the same frame, and never repaint a cancelled search
  // (including when the user has frozen the order with the arrow keys).
  let frame=0;
  const append=async(rows:Promise<any[]>,add:(r:any,i:number,batch:any[])=>void)=>{
    const batch=await rows;
    if(signal.aborted||!batch.length)return;
    batch.forEach(add);
    if(!frame&&!immediate)frame=requestAnimationFrame(()=>{
      frame=0;
      if(!signal.aborted)suggest(sorted());
    });
  };
  await Promise.all([
    append(fetchMatches("issues",issuesUrl+"summary:contains="+v,16),addIssue),
    append(fetchMatches("pages",pagesUrl+"title:contains="+v,24),addPage),
    append(fetchMatches("forms","Questionnaire?status=active&title:contains="+v+"&_elements=title,date"),
      f=>hits.push({...item(f.title||f.id,"/forms/"+f.id,"Form",<FilePenLine/>),date:f.date})),
    ...(me?[append(fetchMatches("pages",pagesUrl+"title:contains="+v+"&author=Practitioner/"+me,5),addPage)]:[])
  ]);
  cancelAnimationFrame(frame);frame=0;
  if(signal.aborted)return [];
  const titles=sorted();
  if(titles.length>=8)return titles;
  if(titles.length)suggest(titles);
  const addComment=(c:any,_:number,comments:any[])=>{
    if(c.resourceType!=="Communication")return;
    const ref=c.partOf?.[0]?.reference;
    const target=comments.find((r:any)=>r.resourceType+"/"+r.id===ref);
    const url=target?.resourceType==="Composition"&&!archiveRoot(target)?pageUrl(target):target?.resourceType==="Task"?"/browse/"+taskToIssue(target).key:"";
    if(url)hits.push(item(c.payload?.[0]?.contentString?.slice(0,105)||"Comment",url+(target?.resourceType==="Composition"?"?comment=":"#")+c.id,"Comment",<FileText/>));
  };
  await Promise.all([
    append(fetchMatches("issues",issuesUrl+"_text="+v),addIssue),
    append(fetchMatches("pages",pagesUrl+"_text="+v),addPage),
    append(fetchMatches("comments","Communication?_content="+v+"&_sort=-sent&_include=Communication:part-of"),addComment),
  ]);
  cancelAnimationFrame(frame);
  return signal.aborted?[]:sorted();
}

export function Palette(){
  const me=useWorkspace(s=>s.me), users=useWorkspace(s=>s.users), spaces=useWorkspace(s=>s.spaces), trackers=useWorkspace(s=>s.trackers), activeSpace=useWorkspace(s=>s.activeSpace), path=useWorkspace(s=>s.path);
  const [q,type]=useState(""),[at,point]=useState(0);
  const mode=useChrome(s=>s.layer);
  const user=users.get(me);
  const ref=useRef<HTMLDialogElement>(null);
  const isSearch=mode==="account"||mode==="spaces";
  React.useLayoutEffect(()=>{
    const dlg=ref.current!;dlg.showModal();dlg.querySelector<HTMLElement>(".find-field input, .space-id a, .palette-option")?.focus();return ()=>dlg.close();
  },[]);
  const matches=(s:string)=>s.toLowerCase().includes(q.toLowerCase());
  const links=spaces.filter(s=>matches(s.name+" "+s.key)).map(s=>item(s.name,"/s/"+s.key,s.key,<SpaceMark code={s.key}/>));
  const s=spaces.find(x=>x.key===activeSpace);
  const arg=s?"?space="+s.key:"";
  const t=path.match(/^\/t\/([^/]+)/)?.[1];
  const signIn={title:"Choose account",icon:<UserRound/>,run:()=>layer("account")};
  const theme=document.documentElement.dataset.theme;
  const demoAdmin=spaces.some(s=>s.authority?.administrators.includes("u-you"));
  const people=React.useMemo(()=>mode==="account"?directory(users).filter(x=>x.text.includes(q.toLowerCase())||
    (demoAdmin&&x.person.id==="u-you"&&"issue administrator".includes(q.toLowerCase()))).map(x=>x.person).sort((a,b)=>{
    if(q.trim()){
      const rank=(u:typeof a)=>[u.login,u.id.replace(/^(cf|jira)-/,""),u.name].reduce((n,v)=>Math.min(n,!v?3:v.toLowerCase()===q.toLowerCase()?0:v.toLowerCase().startsWith(q.toLowerCase())?1:2),3);
      return rank(a)-rank(b)||Number(a.name.endsWith("-bot"))-Number(b.name.endsWith("-bot"))||a.name.localeCompare(b.name);
    }
    const order=(id:string)=>["u-you"].indexOf(id);
    return (order(a.id)+1||99)-(order(b.id)+1||99)||a.name.localeCompare(b.name);
  }).slice(0,25).map(u=>({title:u.name,...(u.id==="u-you"&&demoAdmin?{hint:"Issue administrator · Try the full FHIR workflow"}:{}),detail:u.login?"@"+u.login:u.id.replace(/^(cf|jira)-/,""),icon:<Avatar user={u}/>,run:()=>selectUser(u.id)})):
    [],[users,q,mode,demoAdmin]);
  const entries:Entry[]=mode==="account"?people:mode==="spaces"?links:
    mode==="create"?[
      item("Issue",t?"/issues/new?tracker="+t:"/issues/new"+arg,t||s?.key,<ListChecks/>),
      item("Page","/pages/new"+arg,s?.name,<FileText/>),
      item("Meeting minutes","/pages/new"+arg+(s?"&":"?")+"minutes",s?.name,<CalendarDays/>),
      item("Form","/forms/new"+arg,s?.name,<FilePenLine/>),
    ]:mode==="profile"?[
      ...(user?[item(user.name,"/people/"+me,"My profile",<UserRound/>),{...signIn,title:"Switch account"}]:[signIn]),
      item("Agent access","/agents",undefined,<KeyRound/>),
      {title:theme==="dark"?"Light appearance":"Dark appearance",icon:theme==="dark"?<Sun/>:<Moon/>,run:()=>{const next=theme==="dark"?"light":"dark";localStorage.setItem("stoke.theme",next);document.documentElement.dataset.theme=next;dismiss()}},
      {title:"Keyboard shortcuts",icon:<HelpCircle/>,run:()=>layer("help")},
      ...(me?[{title:"Sign out",icon:<LogOut/>,run:()=>selectUser("")}]:[]),
    ]:mode==="help"?[
      {title:"Find anything",detail:"Ctrl / ⌘ K",run:()=>{dismiss();requestAnimationFrame(focusFind)}},{title:"Create",detail:"C",run:()=>layer("create")},
      {title:"Toggle page tree",detail:"[",run:()=>{useWorkspace.setState(x=>({collapsed:!x.collapsed}));dismiss()}},
      {title:"Agent guide",external:"/llms.txt",icon:<SquareTerminal/>},item("Agent access","/agents",undefined,<KeyRound/>), ...projectLinks
    ]:[
      item("Home","/",undefined,<House/>),
      item("Spaces","/spaces",undefined,<Layers/>),
      item("Issues","/issues",undefined,<ListChecks/>),
      item("Calendar","/calendar",undefined,<CalendarDays/>),
      item("Inbox","/inbox",undefined,<Inbox/>),
      item("Analytics","/analytics",undefined,<ChartNoAxesCombined/>),
      item("Agent access","/agents",undefined,<KeyRound/>),
      ...projectLinks
    ];
  const pick=async(entry?:Entry)=>{
    if(!entry)return;
    if(entry.run)return entry.run();
    if(entry.external){window.open(entry.external,"_blank","noopener");dismiss();return}
    if(mode==="create"&&!await identify())return;
    if(entry.to)go(entry.to);
  };
  const title=({account:"Choose a demo account",find:"Find in Stoke",create:"Create",profile:"Account",spaces:"Switch space",help:"Shortcuts",navigation:"Navigate"} as const)[mode!];
  return <dialog aria-label={title} className="palette" data-mode={mode} ref={ref} onCancel={dismiss} onClick={e=>{if(e.target===e.currentTarget)dismiss()}} onKeyDown={e=>{
    const target=e.target as HTMLElement;
    if(!entries.length||e.nativeEvent.isComposing||!target.matches(".palette-option, .find-field input"))return;
    if(["ArrowDown","ArrowUp"].includes(e.key)){
      const n=(at+(e.key==="ArrowDown"?1:-1)+entries.length)%entries.length;
      const option=ref.current?.querySelectorAll<HTMLButtonElement>(".palette-option")[n];
      point(n);
      if(!isSearch)option?.focus({preventScroll:true});
      option?.scrollIntoView({block:"nearest"});e.preventDefault();
    }
    if(e.key==="Enter"&&(e.target as HTMLElement).tagName==="INPUT"){e.preventDefault();void pick(entries[at])}
  }}>
    <div className="palette-content">
      <header><h2>{title}</h2><button className="icon-button push" aria-label="Close" onClick={dismiss}><X size={17}/></button></header>
      {mode==="account"&&<p className="muted">{location.hostname === simulationHost ? simulationNotice : "Simulate a participant here. Changes stay in this local demo."}</p>}
      {isSearch&&<div className="find-field"><Search size={16}/><input autoFocus spellCheck={false} type="search" role="combobox" aria-label={title} aria-expanded="true" aria-autocomplete="list" aria-controls="palette-list" aria-activedescendant={entries[at]?"palette-"+at:undefined} placeholder={"Search by name"} value={q} onChange={e=>{type(e.target.value);point(0)}}/></div>}
      {mode==="navigation" && s && <><SpaceHeader space={s}/><span className="eyebrow nav-site">Workspace</span></>}
      <div className="palette-list">
      <div className="palette-choices" id="palette-list" role={isSearch?"listbox":undefined} aria-label={isSearch?title:undefined}>
        {entries.map((x,i)=><button key={i} className="palette-option" id={"palette-"+i}
          role={isSearch?"option":undefined} aria-selected={isSearch?at===i:undefined} tabIndex={isSearch?-1:0}
          data-active={isSearch&&at===i} onFocus={()=>point(i)} onMouseDown={e=>{if(isSearch)e.preventDefault()}}
          onMouseMove={()=>{if(isSearch)point(i)}} onClick={()=>pick(x)}>
        {x.icon||icon}{x.hint?<span className="account-hint"><strong>{x.title}</strong><span>{x.hint}</span></span>:<><span>{x.title}</span><small>{x.external?.startsWith("https://")?<ArrowUpRight className="outbound-icon" aria-hidden="true"/>:x.detail}</small></>}</button>)}
      </div>
      {!entries.length&&<p role="status" className="muted">No matches</p>}
      </div>

    </div>
  </dialog>
}

export function focusFind(){
  const el=document.querySelector<HTMLInputElement>("#global-find");
  el?.focus();el?.select();
}
export function QuickFind(){
  const input=useRef<HTMLInputElement>(null);
  const pending=useRef<AbortController|null>(null);
  const [open,show]=useState(false),[at,point]=useState(0);
  const [result,display]=useState<{q:string;hits:Entry[];failed?:string}>({q:"",hits:[]});
  const [busy,load]=useState(false);
  const href=useWorkspace(s=>s.href);
  const here=useWorkspace(s=>s.activeSpace);
  const results=(q:string,space?:string)=>findPath({q,space,mode:"pages"});
  const spaces=useWorkspace(s=>s.spaces),trackers=useWorkspace(s=>s.trackers);
  const shortcuts=React.useMemo(()=>[
    ...trackers.map(t=>item(t.name,"/t/"+t.key,t.key,<ListChecks/>)),
    ...spaces.map(s=>item(s.name,"/s/"+s.key,s.key,<SpaceMark code={s.key}/>))
  ].slice(0,12),[spaces,trackers]);
  const entries:Entry[]=result.q?result.hits:shortcuts;
  function close(){
    pending.current?.abort();show(false);input.current?.blur();
  }
  useEffect(()=>{close();if(input.current)input.current.value="";return ()=>pending.current?.abort()},[href]);
  function search(now=false){
    pending.current?.abort();
    const ctrl=pending.current=new AbortController();
    const q=input.current!.value.trim();
    point(0);load(!!q);display({q,hits:[]});
    if(!q)return;
    const timer=setTimeout(async()=>{
      const failed=new Set<string>();
      const hits=await find(q,ctrl.signal,partial=>{
        if(!ctrl.signal.aborted)display({q,hits:partial});
      },now,failed);
      if(ctrl.signal.aborted)return;
      if(now&&!failed.size){close();go(hits[0]?.to||results(q));return}
      display({q,hits,failed:[...failed].sort().join(", ")});load(false);
    },now?0:30);
    ctrl.signal.addEventListener("abort",()=>clearTimeout(timer),{once:true});
  }
  return <div className="find-trigger" onClick={()=>input.current?.focus()}>
    <Search size={16}/>
    <input id="global-find" ref={input} role="combobox" aria-label="Find in Stoke" type="search" autoComplete="off" spellCheck={false}
      placeholder="Search Stoke" aria-expanded={open} aria-controls="matches" aria-autocomplete="list"
      aria-activedescendant={open&&entries[at]?"find-match-"+at:undefined}
      onFocus={()=>{show(true);search()}} onBlur={close} onInput={()=>search()}
      onKeyDown={e=>{
        if(e.nativeEvent.isComposing)return;
        if(e.key==="Escape"){e.preventDefault();close()}
        if(e.key==="Enter"){
          e.preventDefault();
          const q=e.currentTarget.value.trim();
          if(q&&(e.ctrlKey||e.metaKey)){close();go(results(q));return}
          if(q&&!busy&&!entries.length){close();go(results(q));return}
          const key=q.match(/^(?:https?:\/\/[^/]+\/browse\/)?([a-z][a-z0-9]*-\d+)(?:[?#].*)?$/i)?.[1];
          if(key&&(busy||at===0)){close();go("/browse/"+key.toUpperCase());return}
          if((busy&&!entries.length)||result.q!==q){search(true);return}
          const to=entries[at]?.to;if(to){close();go(to)}
        }
        if(entries.length&&["ArrowUp","ArrowDown"].includes(e.key)){
          // Once the user starts navigating, keep the visible ordering fixed.
          pending.current?.abort();load(false);
          e.preventDefault();const n=(at+(e.key==="ArrowDown"?1:-1)+entries.length)%entries.length;
          point(n);document.getElementById("find-match-"+n)?.scrollIntoView({block:"nearest"});
        }
      }}/>
    <kbd>{navigator.platform.includes("Mac")?"⌘ K":"Ctrl K"}</kbd>
    {open&&<div className="jump-options" onMouseDown={e=>e.preventDefault()} onClick={e=>e.stopPropagation()}>
      {result.q&&<div className="jump-more">
        <Link to={results(result.q)} onClick={close}><Search size={14}/>Search all Stoke</Link>
        {here&&<Link to={results(result.q,here)} onClick={close}>In {here}</Link>}
        <kbd>{navigator.platform.includes("Mac")?"⌘":"Ctrl"} ↵</kbd>
      </div>}
      <div id="matches" role="listbox">
      {!entries.length&&!busy&&!result.failed?<p>No matches</p>:entries.map((x,i)=>
        <Link key={x.to} id={"find-match-"+i} role="option" aria-selected={at===i} className="palette-option" data-active={at===i} to={x.to!} onClick={close}>
          {x.icon}<span>{x.title}</span><small>{x.mine?"Yours · ":""}{x.detail}{x.date?" · "+x.date.slice(0,10):""}</small>
        </Link>)}
      </div>
      {result.failed&&<p role="status" className="jump-error">
        <span>Couldn’t search {result.failed}.</span>
        <button type="button" className="button" onClick={()=>search()}>Retry</button>
      </p>}
      {busy&&<p role="status">Searching…</p>}
    </div>}
  </div>
}
