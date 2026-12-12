import React,{useState,useEffect} from "react";
import {Link,go,identify,notify,useWorkspace} from "./workspace";
import {read,write,request} from "./api";
import {AgentButton} from "./Agent";
import {aboutTarget,formTarget,responseTarget} from "../src/agent/targets";
import {scopeSummary} from "../src/agent/model";
import {KeyRound,BookOpen,ExternalLink,SquareTerminal,ClipboardCheck} from "lucide-react";
import {IssueRows} from "./issues/Issues";
import {Form} from "./issues/Form";
import {Markdown} from "./Markdown";
import {answerText} from "../src/forms/model";

function Tokens(){
  const me=useWorkspace(s=>s.me);
  const [list,set]=useState<any[]>([]);
  const load=()=>request("GET","/auth/agent-tokens").then(b=>set(b.tokens)).catch(e=>notify(e.message,"error"));
  useEffect(()=>{if(me)void load()},[me]);
  return <article className="landing narrow">
    <div className="eyebrow">Workspace tools</div>
    <div className="heading"><h1>Agent access</h1><AgentButton target={aboutTarget()}/></div>
    <p>Open <strong>Agent</strong> on a page, an issue or a search to describe a task and choose what your agent can change. Copy the instructions to the tool you use.</p>
    <div className="flex"><a className="button" href="/llms.txt"><BookOpen size={16}/>Read llms.txt</a><a href="/llms-full.txt" className="button"><SquareTerminal size={16}/>FHIR operations</a></div>
    <div className="heading"><h2>Your tokens</h2></div>
    {!me?<button className="button" onClick={identify}>Choose account</button>:!list.length?<p className="muted">No tokens created.</p>:list.map(t=><div className="paper-row" key={t.id}>
      <KeyRound size={16}/><span><strong>{t.label}</strong><small>{scopeSummary(t.scope)} · {t.state==="active"?"Expires "+t.expires.slice(0,10):t.state}</small></span>
      {t.state==="active"&&<button className="button small" onClick={async()=>{try{await request("POST","/auth/agent-tokens/"+t.id+"/revoke");await load()}catch(e:any){notify(e.message,"error")}}}>Revoke</button>}
    </div>)}
  </article>
}
export function Auxiliary(){
  const path=useWorkspace(s=>s.path);
  const [,kind,id]=path.split("/");
  const user=useWorkspace(s=>s.users.get(id));
  if(kind==="agents")return <Tokens/>;
  if(kind==="people"&&user)return <article className="landing"><div className="eyebrow">Participant</div><h1>{user.name}</h1><h2>Assigned issues</h2><IssueRows query={'assignee = "'+(user.login||user.id)+'" ORDER BY updated DESC'} limit={20}/></article>;

  return <article className="landing"><h1>Page unavailable</h1><Link to="/">Return home</Link></article>
}
