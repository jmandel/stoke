import React, { useEffect, useState } from "react";
import { ArrowRight, CalendarDays, File, LayoutTemplate } from "lucide-react";
import { fromTemplate, getPage, startPage } from "../../src/wiki/api";
import { compositionToPage, markdownToSections } from "../../src/wiki/model";
import { dayAt, meetingId, minutesText, seriesKey, agendaReferences, issueAgenda } from "../../src/wiki/minutes";
import { useTree } from "../tree";
import { all } from "../api";
import { go, identify, Link, useWorkspace } from "../workspace";

const choices = [
  {label:"Blank page", icon:File},
  {label:"Meeting minutes", icon:CalendarDays},
  {label:"From a template", icon:LayoutTemplate},
];
export function NewPage({query}:{query:URLSearchParams}) {
  const spaces=useWorkspace(s=>s.spaces);
  const [key, setKey]=useState(query.get("space") || useWorkspace.getState().activeSpace || spaces[0]?.key);
  const space=spaces.find(s=>s.key===key);
  const [tpl, select]=useState(query.get("template") || "");
  const templateMode=query.get("type")==="wiki-template";
  const [choice, choose]=useState(tpl ? 2 : query.has("minutes") || query.get("type")==="minutes" ? 1 : 0);
  const tree=useTree(space?.id);
  const templates=tree?.templates || [];
  const [title, name]=useState(query.get("series") || "");
  const [day, date]=useState(()=>query.get("day") || dayAt(Intl.DateTimeFormat().resolvedOptions().timeZone));
  const [agenda, setAgenda]=useState("");
  const [live, setLive]=useState(false);
  const [busy, wait]=useState(false);
  const [problem, fail]=useState("");
  const parent=query.get("parent") || undefined;
  const minutes=choice===1;
  const zone=query.get("zone") || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const prior=minutes && tree?.latest.filter(row=>row.meeting && seriesKey(row.meeting.series)===seriesKey(title) && row.meeting.day<day)
    .sort((a,b)=>b.meeting!.day.localeCompare(a.meeting!.day))[0];
  useEffect(()=>{
    if (space) useWorkspace.getState().focusSpace(space.key);
  },[space?.key]);
  const save=async(e:React.FormEvent)=>{
    e.preventDefault();
    if (!space || busy || !title.trim()) return;
    const me=await identify(); if (!me) return;
    wait(true); fail("");
    try {
      if (minutes) dayAt(zone);
      const meeting=minutes ? {series:title.trim(),day,zone} : undefined;
      const id=meeting && meetingId(space.id, meeting);
      if (id && meeting) {
        const existing=await all("Composition?_id="+id);
        if (existing.length) {
          const old=compositionToPage(existing[0]);
          if(old.space!==space.id || old.meeting?.day!==day || seriesKey(old.meeting.series)!==seriesKey(title)) throw Error("Another page uses this meeting id.");
          go("/pages/"+old.id+"/edit"); return;
        }
      }
      const previous=prior ? await getPage(prior.id) : undefined;
      const source=choice===2 ? await getPage(tpl) : undefined;
      if(source && (source.type!=="wiki-template" || source.status==="preliminary")) throw Error("Choose a published template.");
      const initial = meeting ? minutesText(meeting,[agendaReferences(agenda),live ? issueAgenda : ""].filter(Boolean).join("\n\n"),previous) : "";
      const page=await startPage({
        title:meeting ? day+" · "+meeting.series : title.trim(), space:space.id, author:me, parent, id, meeting,
        type:templateMode ? "wiki-template":"wiki-page",
        ...(source ? fromTemplate(source) : {sections:markdownToSections(initial)}),
      });
      useWorkspace.getState().refresh();
      go("/pages/"+page.id+"/edit",true);
    } catch(e){fail((e as Error).message);} finally {wait(false);}
  };
  return <div className="folio">
    <form className="folio-new" onSubmit={save}>
      <span className="eyebrow">Shared draft</span>
      <h1>{templateMode ? "Create a template" : "Start a page"}</h1>
      {!templateMode && <div className="folio-choices">{choices.map(({label,icon:Icon},i)=><button key={label} type="button" onClick={()=>choose(i)} aria-pressed={choice===i}><Icon/>{label}</button>)}</div>}
      <label>Space<select className="input" disabled={!!parent} value={key} onChange={e=>{setKey(e.target.value);select("");}}>
        {spaces.map(s=><option value={s.key} key={s.id}>{s.name}</option>)}
      </select></label>
      {parent && <Link to={"/pages/"+parent}>Under the parent page</Link>}
      {choice===2 && <label>Template<select className="input" required value={tpl} onChange={e=>select(e.target.value)}>
        <option value="">Choose a template</option>
        {templates.map(t=><option key={t.id} value={t.id}>{t.title}</option>)}
        {tpl && !templates.some(t=>t.id===tpl) && <option value={tpl}>{tpl}</option>}
      </select></label>}
      <label>{minutes ? "Meeting series":"Title"}<input className="input" placeholder={minutes ? "Weekly work group call":"Give the page a name"} list={minutes?"folio-series":undefined} autoFocus required value={title} onChange={e=>name(e.target.value)}/></label>
      {minutes && <>
        <datalist id="folio-series">{[...new Set(tree?.latest.flatMap(r=>r.meeting ? [r.meeting.series] : []))].map(series=><option key={series} value={series}/>)}</datalist>
        <label>Meeting date · {zone}<input type="date" required className="input" value={day} onChange={e=>date(e.target.value)}/></label>
        {prior && <small>Includes the published version of <Link to={"/pages/"+prior.id}>{prior.title}</Link> for approval.</small>}
        <label>Agenda<textarea className="input" rows={3} placeholder="Paste topics or issue links, one per line" value={agenda} onChange={e=>setAgenda(e.target.value)}/></label>
        <label><input type="checkbox" checked={live} onChange={e=>setLive(e.target.checked)}/> Include open FHIR issues for this space</label>
      </>}
      {problem && <p role="alert">{problem}</p>}
      <footer><Link to={space ? "/s/"+space.key+"/pages":"/"}>Cancel</Link>
        <button className="button primary" disabled={busy || !space || !title.trim()}>{minutes ? "Start or join minutes" : "Create draft"}<ArrowRight/></button>
      </footer>
    </form>
  </div>;
}
