import React,{useState} from "react";
import {SquareTerminal,Copy,KeyRound,X,ExternalLink} from "lucide-react";
import {createPortal} from "react-dom";
import {type AgentTarget} from "../src/agent/targets";
import {scopeSummary} from "../src/agent/model";
import {useWorkspace,identify,notify,Link} from "./workspace";
import {request} from "./api";

export function AgentButton({target,disabled,label="Agent"}:{target:AgentTarget;disabled?:boolean;label?:string}){
  const [open,set]=useState(false);
  return <><button className="button small agent-launch" aria-label={label} title={label} disabled={disabled} onClick={()=>set(true)}><SquareTerminal size={15}/>{label}</button>
    {open && createPortal(<Handoff target={target} close={()=>set(false)}/>,document.body)}</>;
}
function Handoff({target,close}:{target:AgentTarget;close:()=>void}){
  const [task,setTask]=useState(""),[scope,setScope]=useState(""),[busy,setBusy]=useState(false);
  const [days,ttl]=useState(1),[preview,expand]=useState(false);
  const dialog=React.useRef<HTMLDialogElement>(null);
  React.useLayoutEffect(()=>{
    const el=dialog.current!;
    el.showModal();el.querySelector("textarea")?.focus();
    return ()=>el.close();
  },[]);
  const me=useWorkspace(s=>s.me), owner=useWorkspace(s=>s.users.get(me)?.name);
  const spaces=useWorkspace(s=>s.spaces);
  const label=("Agent · "+target.title).slice(0,60);
  const build=(token?:string)=>target.prompt({origin:location.origin,ownerName:owner,task,scope:scope||undefined,label,token,expires:new Date(Date.now()+days*86400000).toISOString()});
  async function copy(){
    setBusy(true);
    let grant:any;
    try{
      if(scope&&!me){await identify();return}
      if(scope)grant=await request("POST","/auth/agent-tokens",{label,scope,expiresInDays:days});
      const prompt=build(grant?.token);
      if(grant && !prompt.includes(grant.token))throw new Error("This prompt supports read access only");
      await navigator.clipboard.writeText(prompt);
      notify(grant?"Copied prompt with a private token. Revoke it under Agent access.":"Copied agent instructions");close();
    }catch(e:any){
      if(grant) await request("POST","/auth/agent-tokens/"+grant.id+"/revoke").catch(()=>notify("Check your agent tokens","error"));
      notify(e.message,"error");
    }finally{setBusy(false)}
  }
  return <dialog ref={dialog} onCancel={close} className="dialog handoff" aria-label="Agent instructions">
      <div className="flex"><SquareTerminal size={19}/><h2>Bring your agent</h2><button className="icon-button push" onClick={close} aria-label="Close"><X/></button></div>
      <div className="handoff-body">
      <p className="muted">Copy instructions for your own agent to work with {target.what}. Nothing is sent to an AI service.</p>
      {target.suggestions&&<div className="agent-tasks">{target.suggestions.map(x=><button key={x.label} type="button" className="button small" onClick={()=>{setTask(x.task);dialog.current?.querySelector("textarea")?.focus()}}>{x.label}</button>)}</div>}
      <label>Task<textarea className="input" autoFocus rows={3} placeholder="What would you like help with?" value={task} onChange={e=>setTask(e.target.value)}/></label>
      <label>Access<select className="input" value={scope} onChange={e=>setScope(e.target.value)}>
        <option value="">Read only · no token</option>
        {target.scopes.map(x=><option key={x.value} value={x.value}>{x.name}</option>)}
        {target.section!=="analytics"&&!target.scopes.length&&spaces.map(s=><option key={s.id} value={"space:"+s.id}>Write in {s.name} ({s.key})</option>)}
        <option value="account">Write with my full account</option>
      </select></label>
      {scope&&<>{target.section==="query"&&!/^issues?:/.test(scope)&&<p>Search filters do not limit write access. The grant covers {scope==="account"?"your entire account":"the entire selected space"}.</p>}<p>{owner||"An account"} will authorize the agent to {scopeSummary(scope)}. Only share the copied token with a trusted agent.</p>
        <label>Expires after<select className="input" value={days} onChange={e=>ttl(+e.target.value)}>{[1,7,30].map(n=><option key={n} value={n}>{n} day{n>1?"s":""}</option>)}</select></label></>}
      <details onToggle={e=>expand(e.currentTarget.open)}><summary>Read the instructions</summary>{preview&&<pre>{build(scope?"[token created when copied]":undefined)}</pre>}</details>
      </div>
      <div className="flex"><Link to="/agents" onClick={close}><KeyRound size={14}/> Agent access</Link><a href="/llms.txt" target="_blank" rel="noreferrer">Guide <ExternalLink size={12}/></a>
        <button className="button primary push" onClick={copy} disabled={busy}><Copy size={15}/>{scope?me?"Create token & copy":"Choose account":"Copy prompt"}</button></div>
  </dialog>
}
