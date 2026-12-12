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
