import {trackPage, trackAuthor} from "./track";
import React, { useEffect, useState } from "react";
import { fhir, searchAll } from "../fhir";
import { taskToIssue, type Issue } from "../model";
import { Link, navigate, useLocation } from "../router";
import { setMe, toast, useStore } from "../store";
import { getPage, createPage } from "../wiki/api";
import { sectionsToMarkdown, type Page } from "../wiki/model";
import {
  accounts, AUTHOR, f, optionsFor, pageIdOf, REVIEW, reviewSearch, role, stages, TSC, types, workingGroups,
  type ReviewCommand, type Kind,
} from "./model";

const reviewHref=(i:Issue)=>"/reviews?key="+i.key;
const sourceHref=(i:Issue)=>"/pages/"+pageIdOf(i);
const stage=(i:Issue)=><span className={"rv-stage "+(i.status==="returned"?"rv-warn":i.done?"rv-done":"")}>{stages[i.status]}</span>;
const practicePage="review-home-monitoring";
function useQueue(scope="") {
  const [rows,setRows]=useState<Issue[]>([]),[error,setError]=useState(""),[tick,setTick]=useState(0);
  const refresh=()=>setTick(v=>v+1);
  useEffect(()=>{
    let active=true;
    setError("");
    searchAll(reviewSearch+scope,true).then(list=>{
      if(active)setRows(list.map(taskToIssue).filter(r=>r.tracker===REVIEW).sort((a,b)=>b.updated.localeCompare(a.updated)));
    }).catch(e=>{if(active)setError(e.message);});
    window.addEventListener("focus",refresh);
    return ()=>{active=false;window.removeEventListener("focus",refresh);};
  },[tick,scope]);
  return {rows,refresh,error};
}

export function PageReview({page}:{page:Page}){
  const seeded=useStore(s=>s.trackers.some(t=>t.id===REVIEW));
  if(!seeded||page.draftOf||page.status==="preliminary")return null;
  return <PageRequests key={page.id} page={page}/>;
}
function PageRequests({page}:{page:Page}){
  const {rows,error}=useQueue("&focus=Composition/"+encodeURIComponent(page.id));
  const roots=rows.filter(i=>!i.parent&&pageIdOf(i)===page.id);
  return <div className="rv rv-line">
    {trackPage(page)?<>
      <Link to={"/reviews?page="+page.id+"&kind=track"}>Request track acceptance</Link>
      <Link to={"/reviews?page="+page.id+"&kind=report"}>Report results to FMG</Link>
    </>:<Link to={"/reviews?page="+page.id}>Request review</Link>}
    {roots.map(i=><Link key={i.id} to={reviewHref(i)}>{i.key} · {stages[i.status]} v{f(i,"revision")}{f(i,"revision")!==page.versionId?" · Page edited since":""}</Link>)}
    {error&&<small>Review status unavailable</small>}
  </div>;
}

export function Reviews(){
  const {query}=useLocation();
  const key=query.get("key"),pageId=query.get("page");
  const me=useStore(s=>s.me), github=useStore(s=>s.auth.githubEnabled), users=useStore(s=>s.users);
  const current=accounts.find(a=>a[0]===me)?.[0];
  const {rows,error,refresh}=useQueue();
  const [source,setSource]=useState<Page>(), [message,setMessage]=useState(""),[busy,setBusy]=useState(false);
  const [filter,setFilter]=useState("all");
  const selected=rows.find(i=>i.key===key);
  const root=selected?.parent?rows.find(i=>i.id===selected.parent):selected;
  const target=pageId||(root?pageIdOf(root):null);
  const related=root?rows.filter(i=>i.parent===root.id):[];
  const [load,setLoad]=useState(0);
  useEffect(()=>{
    let active=true;
    setSource(undefined);setMessage("");
    if(target&&/^[a-zA-Z0-9.-]{1,64}$/.test(target))getPage(target).then(p=>{if(active)setSource(p);}).catch(e=>{if(active)setMessage(e.message);});
    return ()=>{active=false;};
  },[target,load]);
  const send=async(c:ReviewCommand)=>{
    setBusy(true);setMessage("");
    try{
      const out=await fhir("POST","Task/$review",c);
      if(c.action==="submit"){
        const location=out.entry[0].response.location.split("/_history/")[0];
        const t=taskToIssue(await fhir("GET",location));
        navigate(reviewHref(t));
      }
      refresh();toast("Recorded in the local workspace","success");
    }catch(e){ setMessage((e as Error).message);refresh(); }
    finally{setBusy(false);}
  };
  const activeRoots=rows.filter(i=>!i.parent);
  const roots=activeRoots.filter(r=>filter==="all"||r.type===filter||(filter==="mine"&&[r,...rows.filter(t=>t.parent===r.id)].some(t=>t.assignee===me&&optionsFor(t).length)));
  const start=async()=>{
    setBusy(true);
    try{
      const sample=await getPage(practicePage);
      const p=await createPage({space:sample.space!,title:"New IG proposal",sections:[
        {title:"Scope",markdown:"Describe who needs this guide and what it covers."},
        {title:"Maintenance",markdown:"Name the group responsible for updates."},
      ]});
      navigate("/pages/"+p.id+"/edit");
    }catch(e){setMessage((e as Error).message);}
    finally{setBusy(false);}
  };
  return <main className="page rv">
    <div className="rv-bar">
      <h1>{key||pageId?<Link to="/reviews">Reviews</Link>:"Reviews"}</h1>
      <Link to="/t/REVIEW">Issue tracker</Link>
      <button className="link-btn" onClick={()=>{refresh();setLoad(x=>x+1);}}>Refresh</button>
    </div>
    <div className="rv-banner">
      {!github&&<label>Exercise account <select disabled={busy} value={current||""} onChange={e=>{setMe(e.target.value);setMessage("");}}>
        <option value="" disabled>{users.get(me)?.name||"Choose a role"}</option>
        {accounts.map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </select></label>}
      <small>Changing roles switches your workspace account. Sample rules only. Notices stay in the local activity log.</small>
    </div>
    {(message||error)&&<p role="alert" className="error-text">{message||error}</p>}
    {pageId?source&&source.id===pageId?<RequestForm key={source.id} page={source} me={me} busy={busy} send={send}/>:<p>Loading published page…</p>:
      key?root?<RequestDetail key={root.id+me+root.versionId} root={root} childrenRows={related} me={me} busy={busy} send={send} source={source}/>:<p>Looking for {key} in the review queue…</p>:
      <>
        <div className="rv-card">
          <h2>Start with a published page</h2>
          <p>Choose Project lead to try the editable example. You can also use <b>Request review</b> on a page you helped publish.</p>
          <div className="rv-bar"><Link className="btn" to={"/pages/"+practicePage}>Read the example</Link>
            <Link className="btn btn-primary" to={"/reviews?page="+practicePage}>Request an example review</Link>
            <button disabled={busy||!me} className="btn" onClick={start}>New IG proposal</button></div>
        </div>
        <div className="rv-bar">
          <h2>Requests</h2>
          <select aria-label="Filter requests" value={filter} onChange={e=>setFilter(e.target.value)}>
            <option value="all">All requests</option><option value="mine">Awaiting my reply</option>
            {Object.entries(types).map(([k,v])=><option key={k} value={k}>{v}</option>)}
          </select>
        </div>
        {roots.map(i=><div className="rv-line" key={i.id}><Link to={reviewHref(i)}>{i.key} · {i.summary}</Link>
          {stage(i)}<small>{f(i,"sponsor")} · v{f(i,"revision")} · Round {f(i,"round")}</small></div>)}
        {!roots.length&&<p className="muted">No requests in this view.</p>}
      </>}
  </main>;
}
interface Controls {me:string;busy:boolean;send:(cmd:ReviewCommand)=>Promise<void>}
function RequestForm({page,me,busy,send}:Controls&{page:Page}){
  const track=trackPage(page);
  const {query}=useLocation();
  const [kind,setKind]=useState<Kind>(track?query.get("kind")==="report"?"report":"track":"ig");
  const [level,setLevel]=useState("1");
  const allowed=track?trackAuthor(page,me):page.authors.includes(me)||page.publishedBy===me;
  return <form className="rv-card" onSubmit={e=>{
    e.preventDefault();
    const fd=new FormData(e.currentTarget);
    const get=(k:string)=>String(fd.get(k)||"").trim();
    void send({action:"submit",page:page.id,revision:page.versionId!,kind,question:get("question"),sponsor:get("sponsor"),
      ...(kind==="pss"?{groups:fd.getAll("group").map(String)}:kind==="ig"?{psslink:get("pss")}:kind==="report"?{report:{artifacts:get("artifacts"),systems:get("systems"),target:level,results:get("results"),evidence:get("evidence")}}:kind==="publication"?{release:get("release"),approval:get("approval"),reconciliation:get("reconciliation")}:{})});
  }}>
    <h2>Submit v{page.versionId} · <Link to={"/pages/"+page.id}>{page.title}</Link></h2>
    <p>Reviewers receive a fixed copy of the published text. References and embedded lists remain source text.</p>
    <label>Review process<select value={kind} onChange={e=>setKind(e.target.value as Kind)}>
      {Object.entries(types).filter(([k])=>["track","report"].includes(k)===track).map(([k,v])=><option key={k} value={k}>{v}</option>)}
    </select></label>
    <label>Sponsor<input className="input" required name="sponsor" maxLength={120} defaultValue={page.id===practicePage?"FHIR Infrastructure":""}/></label>
    <label>Question for reviewers<textarea className="input" name="question" required maxLength={4000} defaultValue="Do you approve this revision?"/></label>
    {kind==="ig"&&<label>Related PSS key (optional)<input className="input" name="pss" placeholder="PSS-…"/></label>}
    {kind==="pss"&&<fieldset><legend>Request an independent reply from each group</legend>
      {workingGroups.map(([id,g])=><label key={id}><input type="checkbox" name="group" value={id} defaultChecked/> {g}</label>)}
      <small>All replies are required. A disagreement or no agreements returns this round to the author.</small>
    </fieldset>}
    {kind==="publication"&&<>
      <label>Release<input className="input" name="release" required placeholder="1.0.0"/></label>
      <label>Work group approval for this release<textarea className="input" name="approval" required placeholder="Meeting date, evidence and outcome"/></label>
      <label>Ballot reconciliation<textarea className="input" name="reconciliation" required placeholder="Scope, results and supporting references"/></label>
    </>}
    {kind==="report"&&<>
      <p>Report actual test results separately from track acceptance and participant registration.</p>
      <label>Artifacts and versions tested<textarea name="artifacts" className="input" maxLength={4000} required/></label>
      <label>Systems that actually tested · one per line<textarea name="systems" className="input" maxLength={4000} required/></label>
      <label>Scenarios, outcomes and outstanding issues<textarea name="results" className="input" maxLength={4000} required/></label>
      <label>Target maturity level<select value={level} onChange={e=>setLevel(e.target.value)}>{[0,1,2,3,4,5].map(n=><option value={n} key={n}>FMM {n}</option>)}</select></label>
      {Number(level)>=2&&<label>Evidence for three independent systems<textarea required name="evidence" className="input" maxLength={4000}/></label>}
    </>}
    {!allowed&&<p className="muted">{track?"Use the account that created this track. For imported tracks, choose Project lead to practice.":page.authors.includes(AUTHOR)?"Choose Project lead to submit this example.":"Only an author or publisher of this revision can submit it."}</p>}
    <button className="btn btn-primary" disabled={!allowed||busy}>{busy?"Sending…":kind==="pss"?"Ask work groups":kind==="track"?"Submit to event staff":"Submit to FMG"}</button>
  </form>;
}

function RequestDetail({root:r,childrenRows,source,me,busy,send}:Controls&{root:Issue;childrenRows:Issue[];source?:Page}){
  const candidates=[r,...childrenRows].filter(t=>t.assignee===me&&optionsFor(t).length>0);
  const changed=source&&source.versionId!==f(r,"revision");
  const waiting=r.fields.roster?.filter(id=>!childrenRows.some(t=>t.assignee===id&&t.status!=="requested"));
  const poll=r.status==="poll";
  const canClose=poll&&me===TSC&&(!waiting?.length||Date.parse(f(r,"deadline"))<=Date.now());
  return <>
    <div className="rv-card">
      <div className="rv-bar">{stage(r)}<strong>{r.key} · {r.summary}</strong></div>
      <p>Round {f(r,"round")} · {f(r,"sponsor")} · <Link to={sourceHref(r)+"?version="+f(r,"revision")}>Submitted v{f(r,"revision")}</Link> · <Link to={sourceHref(r)}>Current page{source&&" v"+source.versionId}</Link></p>
      {changed&&<p className="rv-banner">The page changed after submission. This review covers v{f(r,"revision")} only.</p>}
      <details><summary>Read submitted text{changed?" and compare with current version":""}</summary>
        <div className="rv-compare"><div><b>Submitted</b><pre>{r.description}</pre></div>{changed&&<div><b>Current</b><pre>{sectionsToMarkdown(source.sections)}</pre></div>}</div>
      </details>
      <p><strong>{f(r,"question")}</strong></p>
      {r.type==="report"&&<div>
        <h3>Results · Target FMM {f(r,"target")}</h3>
        {["artifacts","systems","results","evidence"].map((k,i)=>f(r,k)&&<p key={k} style={{whiteSpace:"pre-wrap"}}><strong>{["Artifacts","Systems","Test results","Evidence"][i]}</strong> · {f(r,k)}</p>)}
      </div>}
      {r.type==="ig"&&(f(r,"psslink")?<Link to={"/browse/"+f(r,"psslink")}>{f(r,"psslink")}</Link>:<small>No PSS linked</small>)}
      {["release","approval","reconciliation","management","answer"].map((k,i)=>f(r,k)&&<p key={k}><b>{["Release","WG approval","Reconciliation","FMG decision","Decision evidence"][i]}</b> · {f(r,k)}</p>)}
      {waiting&&<>
        <h3>{r.type==="pss"?"Work group replies":"TSC votes"} · {r.fields.roster.length-waiting.length} of {r.fields.roster.length}</h3>
        {r.type==="publication"&&<p>All three affirmative responses are required in this simulation. Close after the last response or on {asDate(f(r,"deadline"))}.</p>}
        {r.fields.roster.map(id=>{
          const t=childrenRows.find(t=>t.assignee===id);
          return <div key={id} className="rv-line"><strong>{role(id)}</strong>{t?<>{stage(t)} {f(t,"answer")} <Link to={"/browse/"+t.key}>{t.key}</Link></>:<span>Missing request</span>}</div>;
        })}
      </>}
      {!r.done&&<p>Next · {r.status==="wg"||poll?waiting?.length?waiting.map(role).join(", "):"TSC · Ari":role(r.assignee)}</p>}
      {r.done&&<Link to={"/reviews?page="+pageIdOf(r)+"&kind="+r.type}>{r.type==="report"&&r.status==="returned"?"Submit revised results":"Request another review on a newer revision"}</Link>}
      <p><Link to={"/browse/"+r.key}>Discussion and history</Link></p>
    </div>
    {candidates.map(t=><form key={t.id} className="rv-card" onSubmit={e=>{
      e.preventDefault();
      const fd=new FormData(e.currentTarget);
      void send({action:"reply",root:r.id,version:r.versionId!,target:t.id,answer:String(fd.get("answer")),evidence:String(fd.get("note"))});
    }}>
      <h3>Respond as {role(me)}</h3>
      <label>Outcome<select name="answer" required defaultValue=""><option disabled value="">Choose…</option>{optionsFor(t).map(a=><option key={a} value={a}>{stages[a]}</option>)}</select></label>
      <label>Reason or evidence<textarea className="input" name="note" maxLength={4000} required/></label>
      <button className="btn btn-primary" disabled={busy}>Record response</button>
    </form>)}
    {canClose&&<button className="btn btn-primary" disabled={busy} onClick={()=>send({action:"close",root:r.id,target:r.id,version:r.versionId!,answer:"",evidence:childrenRows.map(t=>role(t.assignee)+" · "+stages[t.status]).join(", ")})}>Close TSC poll</button>}
    <details><summary>Local activity log</summary>{r.fields.notice?.map((n,i)=><p key={i}>{n}</p>)}</details>
  </>;
}
const asDate=(s:string)=>new Date(s).toLocaleString();
