import React, { useState } from "react";
import { ArrowDown, ArrowUp, Check, Columns3, Info, Keyboard, ListFilter, Search, X } from "lucide-react";
import { Modal, Popover } from "../ui";
import { Link } from "../router";
import { FhirMenu } from "./kit/PageHeader";
import type { Tracker } from "../model";

type Choice = {id:string; name:string};
export function RegisterColumns({all, shown, defaults, save}: {all:Choice[]; shown:Choice[]; defaults:string[]; save:(ids:string[])=>void}) {
  const [anchor,setAnchor]=useState<HTMLButtonElement>();
  const [ids,setIds]=useState<string[]>([]);
  const [term,setTerm]=useState("");
  function swap(i:number,d:number) {
    const next=ids.slice();
    next.splice(i+d,0,...next.splice(i,1));
    setIds(next);
  }
  const rest=all.filter(c=>!ids.includes(c.id) && c.name.toLowerCase().includes(term.trim().toLowerCase()));
  return <>
    <button className="reg-btn" aria-expanded={!!anchor} onClick={e=>{setIds(shown.map(c=>c.id));setTerm("");setAnchor(e.currentTarget)}}><Columns3/> Columns</button>
    {anchor && <Popover anchor={anchor} align="right" width={Math.min(window.innerWidth-16,342)} onClose={()=>setAnchor(undefined)}>
      <div className="reg-pop">
        <label className="reg-search"><Search/><input autoFocus type="search" value={term} onChange={e=>setTerm(e.target.value)} placeholder="Find a field" aria-label="Find a column"/></label>
        <div className="reg-col-list">
          {!term && <>
            <div className="reg-caption">Shown · {ids.length}</div>
            {ids.map((id,i)=><div key={id} className="reg-col">
              <Check className="reg-check"/><span className="grow">{all.find(c=>c.id===id)?.name||id}</span>
              <button title={"Move "+id+" up"} disabled={!i} onClick={()=>swap(i,-1)}><ArrowUp/></button>
              <button title={"Move "+id+" down"} disabled={i===ids.length-1} onClick={()=>swap(i,1)}><ArrowDown/></button>
              <button title={"Remove "+id} disabled={ids.length===1} onClick={()=>setIds(ids.filter(x=>x!==id))}><X/></button>
            </div>)}
          </>}
          <div className="reg-caption">Available · {rest.length}</div>
          {rest.map(c=><button key={c.id} className="reg-col" onClick={()=>{setIds([...ids,c.id]);setTerm("")}}><span className="reg-blank"/>{c.name}</button>)}
          {!rest.length && <div className="small muted">No more fields match.</div>}
        </div>
        <div className="row"><button className="link-btn small" onClick={()=>{setIds(defaults);setTerm("")}}>Restore defaults</button><span className="grow"/><button className="btn btn-primary" onClick={()=>{save(ids);setAnchor(undefined)}}>Apply columns</button></div>
      </div>
    </Popover>}
  </>
}

export function RegisterInfo({tracker:t}:{tracker?:Tracker}) {
  const [show,setShow]=useState(false);
  return <>
    <button className="reg-btn" aria-label={t?"Tracker information":"Keyboard and search help"} title={t?"Tracker information":"Keyboard and search help"} onClick={()=>setShow(true)}>{t?<Info/>:<Keyboard/>}</button>
    {show && <Modal label="About this view" width={540} onClose={()=>setShow(false)}>
      <div className="modal-head"><h2>{t?.name||"Issue search"}</h2><span className="grow"/><button className="icon-btn" aria-label="Close" onClick={()=>setShow(false)}><X size={16}/></button></div>
      <div className="modal-body">
        {t && <>
          <div className="row gap-sm"><strong>{t.key}</strong> · <Link to={"/workflows/"+t.workflowKey}>{t.workflowName}</Link><span className="grow"/><FhirMenu request={"Basic/"+t.id}/></div>
          {t.description&&<p>{t.description}</p>}
          <p><b>Issue types</b> · {t.types.map(x=>x.name).join(", ")}</p>
          {!!t.fields.length&&<p><b>Fields</b> · {t.fields.map(x=>x.name).join(", ")}</p>}
          {t.source&&<a href={t.source} target="_blank" rel="noreferrer">View original tracker ↗</a>}
        </>}
        <h3>Keyboard</h3>
        <p><kbd>J</kbd> / <kbd>K</kbd> Move between rows · <kbd>Enter</kbd> Open · <kbd>X</kbd> Select</p>
        <p><kbd>A</kbd> Assign to yourself · <kbd>Alt</kbd> + <kbd>↑</kbd> / <kbd>↓</kbd> Browse open results</p>
        <h3 className="row gap-sm"><ListFilter size={16}/> Sample searches</h3>
        {[
          ["Open and unassigned","assignee IS EMPTY AND done = false ORDER BY priority, updated DESC"],
          ["FHIR review queue",'tracker = FHIR AND workgroup = "FHIR Infrastructure" AND (status = Triaged OR status = "Waiting for Input") ORDER BY updated DESC'],
          ["Recent questions","type = Question AND updated >= -30d ORDER BY updated DESC"]
        ].map(([name,q])=><p key={q}><Link to={"/issues?q="+encodeURIComponent(q)} onClick={()=>setShow(false)}>{name}</Link><br/><code className="small">{q}</code></p>)}
      </div>
    </Modal>}
  </>
}
