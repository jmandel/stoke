// Review the actual SDC form for each selected issue. A vote, rationale or
// disposition is never broadcast from the first Task onto the rest of a block.
import React, { useEffect, useState } from "react";
import { FormFill } from "../forms/Fill";
import { stateName, transitionsFrom, type Issue, type Transition } from "../model";
import { getState, makeTransition, populateTransition, spaceById, trackerById, type Populated } from "../store";
import { Modal, Spinner, StatusLozenge } from "../ui";

export function commonMoves(issues:Issue[]):Transition[] {
  const first=issues[0] && trackerById(issues[0].tracker);
  if(!first)return [];
  return transitionsFrom(first, issues[0].status).filter(t=>issues.every(i=>{
    const tr=trackerById(i.tracker);
    return tr?.workflow===first.workflow && transitionsFrom(tr,i.status).some(m=>m.code===t.code && m.form===t.form);
  }));
}

interface Review {
  issue:Issue;
  form?:Populated;
  ready?:boolean;
  error?:string;
  saved?:Issue;
}
export function BulkTransition({issues,move,finish}:{
  issues:Issue[];move:Transition;finish:(saved:Issue[])=>void;
}){
  const [items,setItems]=useState<Review[]>(()=>issues.map(issue=>({issue})));
  const [busy,setBusy]=useState(false);
  const [editing,setEditing]=useState<number>();
  const [actor]=useState(()=>getState().me);
  const [started,setStarted]=useState(false);
  const current=editing==null?undefined:items[editing];
  const eligible=items.filter(r=>r.ready&&!r.saved&&!r.error);
  const saved=items.flatMap(i=>i.saved?[i.saved]:[]);
  const update=(index:number,patch:Partial<Review>)=>setItems(prev=>prev.map((r,i)=>i===index?{...r,...patch}:r));

  useEffect(()=>{
    if(!current||current.form||current.error||editing==null)return;
    let active=true;
    populateTransition(current.issue,move.code).then(form=>{
      if(active)update(editing,{form});
    },e=>{
      if(active){update(editing,{error:e.message});setEditing(undefined);}
    });
    return ()=>{active=false;};
  },[editing,current,move]);

  const commit=async()=>{
    setBusy(true);
    setStarted(true);
    try {
      for(const [index,row] of items.entries()){
        if(!row.form || !row.ready || row.error || row.saved)continue;
        if(getState().me!==actor) {update(index,{error:"Account changed. Reopen this batch."});continue;}
        try{
          const result=await makeTransition(row.issue,move.code,row.form.response);
          if("issue" in result)update(index,{saved:result.issue});
          else update(index,{error:result.errors.map(e=>e.message).join(" ")||"Not saved ("+result.status+")"});
        }catch(e:any){update(index,{error:"Could not confirm the write. Check history before retrying. "+e.message});}
      }
    }finally{setBusy(false);}
  };
  const close=()=>{if(!busy)finish(saved);};
  return <Modal label="Review transitions" width={720} className="transition-dialog" onClose={close}>
    <div className="modal-head"><h2>{move.name} · {current?.issue.key??items.length+" selected"}</h2></div>
    <div className="modal-body">
      {current && editing!=null ? <>
        <div className="row gap-sm"><StatusLozenge issue={current.issue}/> → {stateName(trackerById(current.issue.tracker),move.to)}</div>
        <p>{current.issue.summary}</p>
        {current.form ? <FormFill key={current.issue.id} questionnaire={current.form.questionnaire} initial={current.form.response}
          hideHeader allowDraft={false} launchContext={{issue:current.issue.raw,space:spaceById(current.issue.space)?.raw,user:{resourceType:"Practitioner",id:actor}}}
          submitLabel="Stage answers" onCancel={()=>setEditing(undefined)} onSubmitResponse={async(response)=>{
            update(editing,{form:{...current.form!,response},ready:true,error:undefined});
            const next=items.findIndex((x,i)=>i!==editing&&!x.ready&&!x.error&&!x.saved);
            setEditing(next===-1?undefined:next);
          }}/> : <Spinner/>}
      </> : <>
        <p>Check each prefilled form before applying. {move.who!=="anyone"&&"This step requires the owning space’s "+move.who+". "}The server checks each version and permission separately. A failed item leaves earlier successes in place.</p>
        <div role="status">{eligible.length} ready · {saved.length} saved · {items.filter(x=>x.error).length} need attention</div>
        {items.map(({issue,ready,error,saved},k)=>
          <div className="saved-search-row" key={issue.id}>
            <div className="row wrap gap-sm">
              <b>{issue.key}</b> <span className="muted small">v{issue.versionId} · {spaceById(issue.space)?.key}</span>
              <StatusLozenge issue={saved??issue}/>
              <span className="grow"/>
              {saved ? <span>Saved v{saved.versionId}</span> :
                <button className="btn btn-sm" disabled={busy} onClick={()=>{update(k,{error:undefined});setEditing(k);}}>{error?"Review again":ready?"Review answers":"Fill form"}</button>}
            </div>
            <div className="muted small">{issue.summary}</div>
            {error&&<p className="err small">{error}</p>}
          </div>)}
      </>}
    </div>
    {!current&&<div className="modal-foot">
      <button className="btn" disabled={busy} onClick={close}>{started?"Close":"Cancel"}</button>
      <span className="grow"/>
      {saved.length<items.length && <button className="btn btn-primary" disabled={busy||!eligible.length||items.some(x=>!x.saved&&!x.ready&&!x.error)} onClick={commit}>
        {busy?"Applying…":"Apply "+eligible.length+" ready"}
      </button>}
    </div>}
  </Modal>;
}
