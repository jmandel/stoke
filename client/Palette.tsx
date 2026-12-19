import {filingLink} from "./issues/filing";
import {useStewardAccess} from "./useContactAccess";
import {trackerCreateEnabled} from "./api";
import {useSpaceAdminAccess} from "./useSpaceAdminAccess";
import {ReadFailure} from "./ReadFailure";
import {toggleRail} from "./rail";
import {focusFind} from "./search/QuickFind";
import {projectLinks} from "./SiteFooter";
import {simulationHost, simulationNotice} from "../src/simulation";
import {localPath} from "../src/localPath";
import {Avatar} from "./Avatar";
import React,{useState,useRef} from "react";
import {House,Vote,ChartNoAxesCombined,Inbox,Search,Plus,ArrowUpRight,LogIn,LogOut,FilePenLine,X,SquareTerminal,UserRound,KeyRound,CalendarDays,Presentation,FileText,ListChecks,HelpCircle,BookOpen,Moon,Sun} from "lucide-react";
import {useChrome,useWorkspace,go,layer,selectUser,signOut,dismiss,identify,prepareAccount} from "./workspace";
import {directory} from "./discovery";
import type {User} from "../src/model";

type Entry={title:string;hint?:string;detail?:string;icon?:React.ReactNode;to?:string;run?:()=>void;external?:string};
const icon=<ArrowUpRight size={16}/>;
const item=(title:string,to:string,detail?:string,icon?:React.ReactNode)=>({title,to,detail,icon});
// The demo marker is descriptive. Menu actions still require their own server capabilities.
const adminHint = "Manage spaces and Community · Triage FHIR and CDA issues";
function accountOptions(users: Map<string, User>, query: string): Entry[] {
  const term = query.trim().toLowerCase();
  const hintMatches = term.length >= 3 && adminHint.toLowerCase().includes(term);
  function rank(user: User) {
    if (!term) return user.demoDefault ? 0 : user.demoAdmin ? 1 : 2;
    const names = [user.login, user.id.replace(/^(cf|jira)-/, ""), user.name].map(v => v?.toLowerCase());
    if (names.includes(term)) return 0;
    if (user.demoDefault && user.name.toLowerCase().startsWith(term)) return 1;
    if (user.demoAdmin) return 2;
    return names.some(v => v?.startsWith(term)) ? 3 : 4;
  }
  return directory(users)
    .filter(x => x.text.includes(term) || (x.person.demoAdmin && hintMatches))
    .map(({ person }) => ({ person, rank: rank(person) }))
    .sort((a, b) => a.rank - b.rank ||
      (term ? Number(a.person.name.endsWith("-bot")) - Number(b.person.name.endsWith("-bot")) : 0) ||
      a.person.name.localeCompare(b.person.name))
    .slice(0, 25)
    .map(({ person }) => ({
      title: person.name,
      hint: person.demoAdmin ? adminHint : undefined,
      detail: person.login ? "@" + person.login : person.id.replace(/^(cf|jira)-/, ""),
      icon: <Avatar user={person}/>,
      run: () => selectUser(person.id),
    }));
}
export function Palette(){
  const me=useWorkspace(s=>s.me), users=useWorkspace(s=>s.users), spaces=useWorkspace(s=>s.spaces), trackers=useWorkspace(s=>s.trackers), activeSpace=useWorkspace(s=>s.activeSpace), path=useWorkspace(s=>s.path);
  const [q,type]=useState(""),[at,point]=useState(0);
  const signedIn=useWorkspace(s=>s.signedIn), githubEnabled=useWorkspace(s=>s.githubEnabled), demoPicker=useWorkspace(s=>s.demoPicker);
  const canPick=demoPicker&&!signedIn;
  const requested=useChrome(s=>s.layer);
  const mode=requested==="account"&&!canPick?"profile":requested;
  const user=users.get(me);
  const steward=useStewardAccess(mode==="profile");
  const admin=useSpaceAdminAccess(mode==="profile");
  const ref=useRef<HTMLDialogElement>(null);
  const isSearch=mode==="account";
  React.useLayoutEffect(()=>{
    const dlg=ref.current!;dlg.showModal();dlg.querySelector<HTMLElement>(".find-field input, .palette-option")?.focus();return ()=>dlg.close();
  },[]);
  const s=spaces.find(x=>x.key===activeSpace);
  const destination=s?.restricted?undefined:s;
  const arg=destination?"?space="+destination.key:"";
  const t=path.match(/^\/t\/([^/]+)/)?.[1];
  const login=githubEnabled&&!signedIn?{
    title:"Sign in with GitHub",icon:<LogIn/>,run:()=>{
      if(!prepareAccount(null))return;
      const path=localPath(location.pathname+location.search+location.hash).replaceAll("|","%7C");
      location.assign("/auth/github?return="+encodeURIComponent(path));
    }
  }:undefined;
  const theme=document.documentElement.dataset.theme;
  const people=React.useMemo(()=>isSearch ? accountOptions(users, q) : [],[users,q,isSearch]);
  const filing=mode==="create" && trackerCreateEnabled();
  const target=filing && t && filingLink(trackers,t);
  const issue=filing ? target || filingLink(trackers) : t?"/issues/new?tracker="+t:"/issues/new"+arg;
  const issueHint=filing ? (target?t:"Choose tracker") : t||destination?.key||(s?.restricted?"Public spaces only":undefined);
  const entries:Entry[]=mode==="account"?people:
    mode==="create"?[
      ...(issue?[item("Issue",issue,issueHint,<ListChecks/>)] : []),
      ...(s?.restricted?[]:[
        item("Page","/pages/new"+arg,s?.name,<FileText/>),
        item("Meeting minutes","/pages/new"+arg+(s?"&":"?")+"minutes",s?.name,<CalendarDays/>),
      ]),
      item("Form template","/forms/new"+arg,destination?.name||(s?.restricted?"Public spaces only":undefined),<FilePenLine/>),
      item("Form collection","/forms/collections/new"+arg,destination?.name,<FilePenLine/>),
    ]:mode==="profile"?[
      ...(user||(signedIn&&me)?[item(user?.name||"My profile","/people/"+me,user?"My profile":undefined,<UserRound/>)]:[]),
      ...(login?[login]:[]),
      ...(canPick?[{title:user?"Switch account":"Choose account",icon:<UserRound/>,run:()=>layer("account")}]:[]),
      item("Agent access","/agents",undefined,<KeyRound/>),
      item("User guide","/guide",undefined,<BookOpen/>),
      {title:theme==="dark"?"Light appearance":"Dark appearance",icon:theme==="dark"?<Sun/>:<Moon/>,run:()=>{const next=theme==="dark"?"light":"dark";localStorage.setItem("stoke.theme",next);document.documentElement.dataset.theme=next;dismiss()}},
      {title:"Keyboard shortcuts",icon:<HelpCircle/>,run:()=>layer("help")},
      ...(signedIn||(canPick&&me)?[{title:"Sign out",icon:<LogOut/>,run:()=>signedIn?signOut():selectUser("")}]:[]),
      // Append capabilities as they arrive so existing choices stay under the pointer.
      ...(admin.spaces?[item("Manage spaces","/admin/spaces",undefined,<KeyRound/>)]:[]),
      ...(admin.trackerRules?[item("Tracker rules","/admin/spaces?view=rules",undefined,<ListChecks/>)]:[]),
      ...(steward?.identity?[item("Private work contacts","/admin/work-contacts","Identity stewards",<UserRound/>)]:[]),
      ...(steward?.cases?[item("Identity reviews","/admin/identity","Identity stewards",<UserRound/>)]:[]),
    ]:mode==="help"?[
      item("User guide","/guide","Full illustrated guide",<BookOpen/>),
      {title:"Find anything",detail:"Ctrl / ⌘ K",run:()=>{dismiss();requestAnimationFrame(focusFind)}},{title:"Create",detail:"C",run:()=>layer("create")},
      {title:"Toggle page tree",detail:"[",run:()=>{toggleRail();dismiss()}},
      {title:"Agent guide",external:"/llms.txt",icon:<SquareTerminal/>},item("Agent access","/agents",undefined,<KeyRound/>), ...projectLinks
    ]:[
      item("Home","/",undefined,<House/>),
      item("Issues","/issues",undefined,<ListChecks/>),
      item("Conference Calls","/calendar",undefined,<CalendarDays/>),
      item("Meetings","/meetings","WGMs, Connectathons and DevDays",<Presentation/>),
      item("Ballots","/ballots",undefined,<Vote/>),
      item("Community","/community","People, organizations, membership and leadership",<UserRound/>),
      item("Forms","/forms","Structured pages, collections and templates",<FilePenLine/>),
      item("Inbox","/inbox",undefined,<Inbox/>),
      item("Analytics","/analytics",undefined,<ChartNoAxesCombined/>),
      item("User guide","/guide","Help and workflows",<BookOpen/>),
      item("Agent access","/agents",undefined,<KeyRound/>),
      ...projectLinks
    ];
  const pick=(entry?:Entry)=>{
    if(!entry)return;
    if(entry.run)return entry.run();
    if(entry.external){window.open(entry.external,"_blank","noopener");dismiss();return}
    // Scoped workspaces reload after choosing an identity. Navigate to
    // the guarded destination first so the requested action survives.
    if(entry.to)go(entry.to);
    if(mode==="create"&&!me)void identify();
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
      {isSearch&&login&&<button className="button primary" onClick={login.run}>{login.icon}{login.title}</button>}
      {mode==="profile"&&signedIn&&<p className="muted">Signed in with GitHub</p>}
      {mode==="profile"&&!canPick&&!githubEnabled&&!signedIn&&<p className="muted">Sign-in is unavailable.</p>}
      {mode==="account"&&<p className="muted">{location.hostname === simulationHost ? simulationNotice : "Simulate a participant here. Changes stay in this local demo."}</p>}
      {isSearch&&<div className="find-field"><Search size={16}/><input autoFocus spellCheck={false} type="search" role="combobox" aria-label={title} aria-expanded="true" aria-autocomplete="list" aria-controls="palette-list" aria-activedescendant={entries[at]?"palette-"+at:undefined} placeholder="Search demo accounts" value={q} onChange={e=>{type(e.target.value);point(0)}}/></div>}
      <div className="palette-list">
      <div className="palette-choices" id="palette-list" role={isSearch?"listbox":undefined} aria-label={isSearch?title:undefined}>
        {entries.map((x,i)=><button key={isSearch?i:x.to||x.title} className="palette-option" id={"palette-"+i}
          role={isSearch?"option":undefined} aria-selected={isSearch?at===i:undefined} tabIndex={isSearch?-1:0}
          data-active={isSearch&&at===i} onFocus={()=>point(i)} onMouseDown={e=>{if(isSearch)e.preventDefault()}}
          onMouseMove={()=>{if(isSearch)point(i)}} onClick={()=>pick(x)}>
        {x.icon||icon}{x.hint?<span className="account-hint"><strong>{x.title}</strong><span>{x.hint}</span></span>:<><span>{x.title}</span><small>{x.external?.startsWith("https://")?<ArrowUpRight className="outbound-icon" aria-hidden="true"/>:x.detail}</small></>}</button>)}
      </div>
      {!entries.length&&<p role="status" className="muted">No matches</p>}
      {mode==="profile"&&admin.error&&<ReadFailure retry={admin.retry}>Couldn’t check admin access.</ReadFailure>}
      </div>

    </div>
  </dialog>
}
