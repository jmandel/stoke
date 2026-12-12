import { EVENT } from "../review/track";
import { navigate } from "../router";
import { Modal } from "../ui";
import { useStore } from "../store";
import { f, pageIdOf, REVIEW, reviewSearch, stages } from "../review/model";
import { taskToIssue } from "../model";
import React, { useState } from "react";
import type { Page } from "../wiki/model";
import { Link } from "../router";
import { useLoader } from "./data";
import { eventPageOf, participantFromResponse } from "./model";
import { participationId, participationUrl } from "./questionnaires";
import { Participants } from "./TrackViews";
import { searchAll, fhir } from "../fhir";
import { Spinner } from "../ui";

export function ConnectathonPanel({page}:{page:Page}) {
  if(page.id===EVENT)return <EventWork/>;
  const event = eventPageOf(page.raw);
  if (!event?.startsWith("Composition/")) return null;
  return <TrackRegistration key={page.id} page={page} eventId={event.slice(12)}/>;
}

function TrackRegistration({page,eventId}:{page:Page; eventId:string}) {
  const [open,setOpen] = useState(false);
  const {data,error,reload} = useLoader(page.id+"-"+page.versionId,async()=>{
    const [q,responses] = await Promise.all([
      fhir("GET","Questionnaire/"+participationId(page.id)),
      searchAll("QuestionnaireResponse?subject=Composition/"+page.id+"&_count=200",true),
    ]);
    const participationQrs = responses.filter(r=>r.questionnaire?.split("|")[0]===participationUrl(page.id) && !["stopped","entered-in-error"].includes(r.status));
    return {page, forms:{participation:q}, participationQrs, participants:participationQrs.map(participantFromResponse)};
  });
  return <section className="track-roster">
    <div className="row-inline">
      <Link to={"/pages/"+eventId}>← Event index</Link>
      {page.id==="smart-imaging-2027-01-track" && <Link to="/t/SIA">Track issues</Link>}
      <button className="btn" aria-expanded={open} onClick={()=>setOpen(!open)}>
        {open ? "Hide participants" : "Participants & sign-up"} {data && "("+data.participants.length+" systems)"}
      </button>
    </div>
    {open && (error ? <button className="btn" onClick={reload}>Retry loading sign-ups</button> : data ? <Participants t={data} reload={reload}/> : <Spinner/>)}
  </section>;
}

function EventWork(){
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const me=useStore(s=>s.me);
  const seeded=useStore(s=>s.trackers.some(t=>t.id===REVIEW));
  const {data}=useLoader("event-"+EVENT,async()=>{
    const tasks=(await searchAll(reviewSearch,true)).map(taskToIssue)
      .filter(i=>i.type==="track"||i.type==="report").sort((a,b)=>b.updated.localeCompare(a.updated));
    return tasks.filter((r,i)=>tasks.findIndex(t=>t.type===r.type&&pageIdOf(t)===pageIdOf(r))===i);
  });
  if(!seeded)return null;
  async function create(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();
    const fields=Object.fromEntries(new FormData(e.currentTarget));
    setBusy(true);setMessage("");
    try{
      const result=await fhir("POST","Task/$review",{...fields,action:"track"});
      const id=result.entry[0].response.location.split("/")[1];
      setOpen(false);
      navigate("/pages/"+id);
    }catch(e){setMessage((e as Error).message);}
    finally{setBusy(false);}
  }
  return <div className="rv track-roster">
    <div className="rv-bar"><button className="btn btn-primary" disabled={!me} onClick={()=>setOpen(true)}>Propose a track</button>
    <small>{!me?"Choose an account to create a track.":"Create a track page, then request staff review."} Event registration is separate.</small></div>
    {!!data?.length&&<details><summary>Track and report reviews · {data.length}</summary>{data.map(r=>
      <div className="rv-line" key={r.id}><Link to={"/pages/"+pageIdOf(r)}>{r.summary}</Link>
      <Link to={"/reviews?key="+r.key}>{stages[r.status]}</Link>
      {f(r,"target")&&"Target FMM "+f(r,"target")}</div>)}</details>}
    {open&&<Modal label="Propose a track" onClose={()=>{if(!busy)setOpen(false)}} width={550}>
      <div className="modal-head"><h2>Propose a track</h2></div>
      <div className="modal-body rv"><form onSubmit={create}>
        <p>This creates an editable page under Connectathon 44 and a system sign-up form. You will be the lead.</p>
        {["title","sponsor","spec","kickoff","scenario"].map((n,i)=><label key={n}>{["Track title","Sponsoring work group","Specification","Kickoff date, time and zone","Scenario name"][i]}
          <input className="input" required name={n} maxLength={200}/></label>)}
        <label>What should systems test?<textarea className="input" name="goal" required maxLength={4000}/></label>
        <label>Roles · one per line<textarea name="roles" className="input" required maxLength={1000}/></label>
        {message&&<p role="alert" className="error-text">{message}</p>}
        <div className="rv-bar"><button type="button" className="btn" onClick={()=>setOpen(false)} disabled={busy}>Cancel</button>
        <button className="btn btn-primary" disabled={busy}>Create track page</button></div>
      </form></div>
    </Modal>}
  </div>;
}
