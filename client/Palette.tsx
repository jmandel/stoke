import {Avatar} from "./Avatar";
import React,{useEffect,useState,useRef} from "react";
import {Search,Plus,ArrowUpRight,ArrowRight,ArrowLeft,LogOut,FilePenLine,ClipboardCheck,ChevronRight,X,SquareTerminal,UserRound,Settings2,BookOpen,KeyRound,Layers,CalendarDays,FileText,ListChecks,HelpCircle,Moon,Sun} from "lucide-react";
import {useWorkspace,go,layer,selectUser,dismiss,identify,Link} from "./workspace";
import {read} from "./api";
import {taskToIssue} from "../src/model";
import {SpaceMark} from "./SpaceMark";
import {loadTree} from "./tree";
import {SpaceTree} from "./Spaces";
type Entry={title:string;detail?:string;icon?:React.ReactNode;to?:string;run?:()=>void;external?:string};
const icon=<ArrowUpRight size={16}/>;
const item=(title:string,to:string,detail?:string,icon?:React.ReactNode)=>({title,to,detail,icon});
async function find(q:string,signal:AbortSignal,scope:string):Promise<Entry[]>{
  const {spaces,users,trackers}=useWorkspace.getState();
  const term=q.toLowerCase();
  const includes=(s:string)=>s.toLowerCase().includes(term);
  const space=spaces.find(x=>x.key===scope);
  const hits:Entry[]=[];
  const key=q.match(/^(?:https?:\/\/[^/]+\/browse\/)?([a-z][a-z0-9]*-\d+)(?:[?#].*)?$/i)?.[1]?.toUpperCase();
  if(key)hits.push(item(key,"/browse/"+key,"Open issue",<ListChecks/>));
  const id=q.match(/(?:\/pages\/|pageId=)(\d+)/)?.[1];
  if(id)hits.push(item("Confluence page "+id,"/pages/cf-"+id,"Imported page",<FileText/>));
  if(!space){
    for(const s of spaces)if(includes(s.name+" "+s.key))hits.push(item(s.name,"/s/"+s.key,s.key,<SpaceMark code={s.key}/>));
    for(const t of trackers)if(includes(t.name+" "+t.key))hits.push(item(t.name,"/t/"+t.key,t.key+" tracker",<ListChecks/>));
  }
  if(term.length<2)return hits;
  const v=encodeURIComponent(q);
  const fetchMatches=async(url:string)=>{try{return (await read(url+"&_count=6",signal)).entry?.map((e:any)=>e.resource)??[]}catch{return []}};
  const [issues,pages,forms,comments]=await Promise.all([
    fetchMatches("Task?_text="+v+(space?"&space=Group/"+space.id:"")),
    fetchMatches("Composition?_text="+v+"&status=amended,final&_elements=title,subject"+(space?"&subject=Group/"+space.id:"")),
    space?[]:fetchMatches("Questionnaire?status=active&title:contains="+v),
    space?[]:fetchMatches("Communication?_content="+v+"&_include=Communication:part-of"),
  ]);
  for(const t of issues){const i=taskToIssue(t);if(i.key&&i.key!==key)hits.push(item(i.summary,"/browse/"+i.key,i.key,<ListChecks/>))}
  for(const p of pages)hits.push(item(p.title,"/pages/"+p.id,spaces.find(x=>"Group/"+x.id===p.subject?.reference)?.key||"Page",<FileText/>));
  for(const f of forms)hits.push(item(f.title||f.id,"/forms/"+f.id,"Form",<FilePenLine/>));
  for(const c of comments.filter((r:any)=>r.resourceType==="Communication")){
    const ref=c.partOf?.[0]?.reference;
    const target=comments.find((r:any)=>r.resourceType+"/"+r.id===ref);
    const url=ref?.startsWith("Composition/")?"/pages/"+ref.slice(12):target?.resourceType==="Task"?"/browse/"+taskToIssue(target).key:"";
    if(url)hits.push(item(c.payload?.[0]?.contentString?.slice(0,105)||"Comment",url+"#"+c.id,"Comment",<FileText/>));
  }
  if(!space)for(const u of [...users.values()].filter(u=>includes(u.name+" "+u.id+" "+(u.login||""))).slice(0,5))hits.push(item(u.name,"/people/"+u.id,"Person",<Avatar user={u}/>));
  return hits;
}

export function Palette(){
  const {me,users,spaces,trackers,layer:mode,activeSpace,path}=useWorkspace();
  const [q,type]=useState(""),[at,point]=useState(0),[hits,setHits]=useState<Entry[]>([]),[busy,load]=useState(false);
  const [scope,narrow]=useState(activeSpace);
  const user=users.get(me);
  const ref=useRef<HTMLDialogElement>(null);
  const isSearch=mode==="find"||mode==="account"||mode==="spaces";
  useEffect(()=>{
    const dlg=ref.current!;dlg.showModal();return ()=>dlg.close();
  },[]);
  useEffect(()=>{
    point(0);setHits([]);
    if(mode!=="find"||!q.trim()){load(false);return}
    load(true);const ctrl=new AbortController();
    const timer=setTimeout(()=>find(q.trim(),ctrl.signal,scope).then(r=>{if(!ctrl.signal.aborted){setHits(r);load(false)}}),140);
    return ()=>{clearTimeout(timer);ctrl.abort()};
  },[q,mode,scope]);
  const matches=(s:string)=>s.toLowerCase().includes(q.toLowerCase());
  const links=spaces.filter(s=>matches(s.name+" "+s.key)).map(s=>item(s.name,"/s/"+s.key,s.key,<SpaceMark code={s.key}/>));
  const s=spaces.find(x=>x.key===activeSpace);
  const arg=s?"?space="+s.key:"";
  const t=path.match(/^\/t\/([^/]+)/)?.[1];
  const signIn={title:"Choose account",icon:<UserRound/>,run:()=>layer("account")};
  const theme=document.documentElement.dataset.theme;
  const entries:Entry[]=mode==="account"?[...users.values()].filter(u=>matches(u.name+" "+u.id+" "+(u.login||""))).sort((a,b)=>{
    if(q.trim()){
      const rank=(u:typeof a)=>[u.login,u.id.replace(/^(cf|jira)-/,""),u.name].reduce((n,v)=>Math.min(n,!v?3:v.toLowerCase()===q.toLowerCase()?0:v.toLowerCase().startsWith(q.toLowerCase())?1:2),3);
      return rank(a)-rank(b)||Number(a.name.endsWith("-bot"))-Number(b.name.endsWith("-bot"))||a.name.localeCompare(b.name);
    }
    const order=(id:string)=>["u-you","ballot-chair","ballot-alex","ballot-sam","ballot-maya"].indexOf(id);
    return (order(a.id)+1||99)-(order(b.id)+1||99)||a.name.localeCompare(b.name);
  }).slice(0,60).map(u=>({title:u.name,detail:u.login?"@"+u.login:u.id.replace(/^(cf|jira)-/,""),icon:<Avatar user={u}/>,run:()=>selectUser(u.id)})):
    mode==="spaces"?links:
    mode==="find"?q.trim()?hits:[...links,...trackers.map(t=>item(t.name,"/t/"+t.key,t.key,<ListChecks/>))]:
    mode==="create"?[
      item("Issue",t?"/issues/new?tracker="+t:"/issues/new"+arg,t||s?.key,<ListChecks/>),
      item("Page","/pages/new"+arg,s?.name,<FileText/>),
      item("Meeting minutes","/pages/new"+arg+(s?"&":"?")+"minutes",s?.name,<CalendarDays/>),
      item("Form","/forms/new"+arg,s?.name,<FilePenLine/>),
      item("Review request","/reviews",undefined,<ClipboardCheck/>),
    ]:mode==="profile"?[
      ...(user?[item(user.name,"/people/"+me,"My profile",<UserRound/>),{...signIn,title:"Switch account"}]:[signIn]),
      item("Agent access","/agents",undefined,<KeyRound/>),
      {title:theme==="dark"?"Light appearance":"Dark appearance",icon:theme==="dark"?<Sun/>:<Moon/>,run:()=>{const next=theme==="dark"?"light":"dark";localStorage.setItem("stoke.theme",next);document.documentElement.dataset.theme=next;dismiss()}},
      {title:"Keyboard shortcuts",icon:<HelpCircle/>,run:()=>layer("help")},
      ...(me?[{title:"Sign out",icon:<LogOut/>,run:()=>selectUser("")}]:[]),
    ]:mode==="help"?[
      {title:"Find anything",detail:"Ctrl / ⌘ K",run:()=>layer("find")},{title:"Create",detail:"C",run:()=>layer("create")},
      {title:"Toggle page tree",detail:"[",run:()=>{useWorkspace.setState(x=>({collapsed:!x.collapsed}));dismiss()}},
      {title:"Agent guide",external:"/llms.txt",icon:<SquareTerminal/>},item("Agent access","/agents",undefined,<KeyRound/>)
    ]:[item("Home","/"),item("Spaces","/spaces"),item("Issues","/issues"),item("Reviews","/reviews"),item("Agent access","/agents")];
  const pick=async(entry?:Entry)=>{
    if(!entry)return;
    if(entry.run)return entry.run();
    if(entry.external){window.open(entry.external,"_blank","noopener");dismiss();return}
    if(mode==="create"&&!await identify())return;
    if(entry.to)go(entry.to);
  };
  const title=({account:"Choose a demo account",find:"Find in Stoke",create:"Create",profile:"Account",spaces:"Switch space",help:"Shortcuts",navigation:"Navigate"} as const)[mode!];
  return <dialog aria-label={title} className="palette" ref={ref} onCancel={dismiss} onClick={e=>{if(e.target===e.currentTarget)dismiss()}} onKeyDown={e=>{
    if(!entries.length)return;
    if(["ArrowDown","ArrowUp"].includes(e.key)){
      const n=(at+(e.key==="ArrowDown"?1:-1)+entries.length)%entries.length;
      point(n);ref.current?.querySelectorAll(".palette-option")[n]?.scrollIntoView({block:"nearest"});e.preventDefault();
    }
    if(e.key==="Enter"&&(e.target as HTMLElement).tagName==="INPUT"){e.preventDefault();void pick(entries[at])}
  }}>
    <div className="palette-content">
      <header><h2>{title}</h2><button className="icon-button push" aria-label="Close" onClick={dismiss}><X size={17}/></button></header>
      {mode==="account"&&<p className="muted">Simulate a participant here. Changes stay in this local demo.</p>}
      {isSearch&&<div className="find-field"><Search size={16}/><input autoFocus spellCheck={false} type="search" placeholder={mode==="find"?"Issue key, phrase, person or legacy URL":"Search by name"} value={q} onChange={e=>type(e.target.value)}/>{busy&&<span className="spinner"/>}</div>}
      {mode==="find"&&scope&&<button className="button small" onClick={()=>narrow("")}>Within {scope} <X size={14}/></button>}
      <div className="palette-list">{entries.map((x,i)=><button key={i} className="palette-option" data-active={at===i} onMouseMove={()=>point(i)} onClick={()=>pick(x)}>
        {x.icon||icon}<span>{x.title}</span><small>{x.detail}</small></button>)}
        {!busy&&!entries.length&&<p className="muted">No matches</p>}</div>
      {mode==="navigation"&&s&&<SpaceTree space={s}/>}
    </div>
  </dialog>
}
