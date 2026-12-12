import {ArrowUpRight, ArrowLeft, CircleCheck, Clock3, ChevronRight, FileText, ListFilter, Plus, RefreshCw, UserRound, Search, MessageSquare, FileStack, RotateCcw} from "lucide-react";
import { Modal, timeAgo } from "../ui";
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
const stage=(i:Issue)=>{
  const warn=["returned","disagreed","negative","refer"].includes(i.status);
  const Mark=warn?RotateCcw:i.done?CircleCheck:Clock3;
  return <span className={"rv-stage "+(warn?"rv-warn":i.done?"rv-done":"")}><Mark size={14}/>{stages[i.status]}</span>;
};
const titleOf=(i:Issue)=>i.summary.replace(/^[^·]+ · /,"");
const kindName=(i:Issue)=>types[i.type as Kind]||i.type;
const issueLink=(i:Issue)=><Link className="rv-id" to={"/browse/"+i.key}>{i.key}</Link>;
function RequestList({rows,me}:{rows:Issue[];me:string}){
  const [filter,setFilter]=useState("all"),[term,setTerm]=useState(""),[kind,setKind]=useState("");
  const roots=rows.filter(i=>!i.parent&&(!kind||kind===i.type)&&[i.summary,i.key,f(i,"sponsor"),stages[i.status]].join(" ").toLowerCase().includes(term.trim().toLowerCase()));
  const owed=(r:Issue)=>[r,...rows.filter(t=>t.parent===r.id)].some(t=>t.assignee===me&&(optionsFor(t).length||t.status==="poll"));
  const tabs=[
    {id:"all",label:"All",test:(_:Issue)=>true},
    {id:"open",label:"In review",test:(r:Issue)=>!r.done},
    {id:"mine",label:"My turn",test:owed},
    {id:"returned",label:"Changes requested",test:(r:Issue)=>r.status==="returned"},
    {id:"approved",label:"Approved",test:(r:Issue)=>["approved","published"].includes(r.status)},
  ];
  const visible=roots.filter(tabs.find(t=>t.id===filter)!.test).sort((a,b)=>Number(a.done)-Number(b.done));
  return <>
    <div className="rv-tabs">{tabs.map(t=><button key={t.id} aria-pressed={filter===t.id} onClick={()=>setFilter(t.id)}>{t.label} <span>{roots.filter(t.test).length}</span></button>)}</div>
    <div className="rv-filter">
      <label><Search size={16}/><input type="search" value={term} onChange={e=>setTerm(e.target.value)} placeholder="Filter by title, ID or sponsor" aria-label="Filter requests"/></label>
      <label><ListFilter size={16}/><select aria-label="Review process" value={kind} onChange={e=>setKind(e.target.value)}><option value="">All processes</option>
        {Object.entries(types).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
    </div>
    <div className="rv-grid rv-columns"><span>Reference</span><span>Request / Source page</span><span>Progress</span><span>Updated</span><span/></div>
    {visible.map(i=>{
      const roster=i.fields.roster;
      const received=rows.filter(t=>t.parent===i.id&&t.status!=="requested").length;
      return <Link key={i.id} to={reviewHref(i)} className="rv-grid rv-row">
        <span className="rv-id">{i.key}</span>
        <span className="rv-title"><strong>{titleOf(i)}</strong>
          <small>{kindName(i)} · v{f(i,"revision")} · Round {f(i,"round")}</small>
        </span>
        <span>{stage(i)}{roster&&<small>{received} of {roster.length} replies</small>}</span>
        <span className="rv-time">{timeAgo(i.updated)}</span>
        <ChevronRight size={15}/>
      </Link>;
    })}
    {!visible.length&&<div className="rv-empty"><FileStack size={24}/><b>{rows.length?"No matching requests":"Your review queue is empty"}</b>
      {rows.length?<button className="link-btn" onClick={()=>{setFilter("all");setKind("");setTerm("");}}>Clear filters</button>:<Link to={"/pages/"+practicePage}>Open the sample proposal</Link>}</div>}
  </>;
}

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
  const [creating,setCreating]=useState(false);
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
  const detail=Boolean(key||pageId);
  return <div className="page rv">
    <div className="rv-top">
      {detail?<Link className="rv-back" to="/reviews"><ArrowLeft size={16}/> Reviews</Link>:<h1>Reviews</h1>}
      <div className="rv-tools">
        {!github&&<label title="Changes your workspace account for the local exercise"><UserRound size={15}/>
          <select aria-label="Exercise account" disabled={busy} value={current||""} onChange={e=>{setMe(e.target.value);setMessage("");}}>
            <option value="" disabled>{users.get(me)?.name||"Choose a role"}</option>
            {accounts.map(([id,name])=><option key={id} value={id}>{name}</option>)}
          </select>
        </label>}
        <button className="btn btn-sm" aria-label="Refresh" title="Refresh" onClick={()=>{refresh();setLoad(x=>x+1);}}><RefreshCw size={15}/></button>
        {!detail&&<button className="btn btn-primary" onClick={()=>setCreating(true)}><Plus size={16}/>New request</button>}
      </div>
    </div>
    {(message||error)&&<p role="alert" className="error-text">{message||error}</p>}
    {pageId?source&&source.id===pageId?<RequestForm key={source.id} page={source} me={me} busy={busy} send={send}/>:<p>Loading published page…</p>:
      key?root?<RequestDetail key={root.id+me+root.versionId} root={root} childrenRows={related} me={me} busy={busy} send={send} source={source}/>:<p>Looking for {key} in the review queue…</p>:
      <RequestList me={me} rows={rows}/>}
    <div className="rv-foot"><span>Local exercise · Roles switch your account. Notices stay here.</span><Link to="/t/REVIEW">Issue tracker <ArrowUpRight size={14}/></Link></div>
    {creating&&<Modal label="New request" onClose={()=>setCreating(false)} width={490}>
      <div className="modal-head"><h2>New request</h2></div>
      <div className="modal-body rv"><p>Open a published page and choose <b>Request review</b>. Reviewers see a fixed copy while you continue writing.</p>
        <Link className="rv-destination" to={"/pages/"+practicePage} onClick={()=>setCreating(false)}><FileText size={17}/>Open the sample proposal<ChevronRight size={16}/></Link>
        <button className="rv-destination" disabled={busy||!me} onClick={()=>{setCreating(false);void start();}}><Plus size={17}/>Draft a new IG proposal<ChevronRight size={16}/></button>
        <Link className="rv-destination" to="/pages/cf-498537691" onClick={()=>setCreating(false)}><FileStack size={17}/>Choose a Connectathon track<ChevronRight size={16}/></Link>
        {!me&&<p>Choose an exercise account to start writing.</p>}
      </div>
    </Modal>}
  </div>;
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
  const next=r.status==="wg"||poll?waiting?.length?waiting.map(role).join(", "):"TSC · Ari":role(r.assignee);
  const evidence=r.type==="report"?[["artifacts","Artifacts"],["systems","Systems"],["results","Test results"],["evidence","Implementation evidence"],["answer","Decision"]]:
    [["release","Release"],["approval","WG approval"],["reconciliation","Reconciliation"],["management","FMG decision"],["answer","Decision"]];
  return <>
    <header className="rv-lead">
      <div className="rv-line">{issueLink(r)} <span>{kindName(r)}</span>{stage(r)}</div>
      <h1>{titleOf(r)}</h1>
      <p>{f(r,"question")}</p>
    </header>
    <div className="rv-layout">
      <section>
        {waiting&&<>
          <div className="rv-bar">
            <h2>{r.type==="pss"?"Work group replies":"TSC votes"}</h2>
            <div className="rv-line"><progress value={r.fields.roster.length-waiting.length} max={r.fields.roster.length}/>
              <strong>{r.fields.roster.length-waiting.length} / {r.fields.roster.length}</strong></div>
          </div>
          {r.type==="publication"&&<p>All three affirmative responses are required in this exercise. Close after the last response or on {asDate(f(r,"deadline"))}.</p>}
          {r.fields.roster.slice().sort((a,b)=>Number(waiting.includes(b))-Number(waiting.includes(a))).map(id=>{
            const t=childrenRows.find(t=>t.assignee===id);
            return <div key={id} className={"rv-reply"+(waiting.includes(id)?" rv-pending":"")}>
              <div><strong>{role(id)}</strong>{t&&f(t,"answer")&&<small>{f(t,"answer")}</small>}</div>
              {t?<>{stage(t)} {issueLink(t)}</>:<span>Missing request</span>}
            </div>;
          })}
        </>}
        {r.type==="report"&&<h2>Results · Target FMM {f(r,"target")}</h2>}
        {evidence.map(([k,name])=>f(r,k)&&<div key={k} className="rv-evidence"><div className="rv-label">{name}</div>{f(r,k)}</div>)}
        {canClose&&<button className="btn btn-primary" disabled={busy} onClick={()=>send({action:"close",root:r.id,target:r.id,version:r.versionId!,answer:"",evidence:childrenRows.map(t=>role(t.assignee)+" · "+stages[t.status]).join(", ")})}>Close TSC poll</button>}
        {changed&&<p className="rv-banner">The page changed after submission. This review covers v{f(r,"revision")} only.</p>}
        <details className="rv-fold" open={!waiting}>
          <summary><FileText size={16}/> Submitted text · v{f(r,"revision")}{changed?" / Compare with current":""}</summary>
          <div className="rv-compare"><div><pre>{r.description}</pre></div>{changed&&<div><b>Current</b><pre>{sectionsToMarkdown(source.sections)}</pre></div>}</div>
        </details>
        <details className="rv-fold"><summary><Clock3 size={16}/> Activity log</summary>
          {r.fields.notice?.map((n,i)=><div className="rv-event" key={i}><small>{asDate(n.split(" · ")[0])}</small>{n.split(" · ").slice(1).join(" · ")}</div>)}
        </details>
      </section>
      <section className="rv-sidebar">
        {!r.done&&<div className="rv-next"><div className="rv-label">Awaiting</div><strong>{next}</strong></div>}
        {candidates.map(t=><form key={t.id} onSubmit={e=>{
          e.preventDefault();
          const fd=new FormData(e.currentTarget);
          void send({action:"reply",root:r.id,version:r.versionId!,target:t.id,answer:String(fd.get("answer")),evidence:String(fd.get("note"))});
        }}>
          <h3>Respond as {role(me)}</h3>
          <label>Outcome<select name="answer" required defaultValue=""><option disabled value="">Choose…</option>{optionsFor(t).map(a=><option key={a} value={a}>{stages[a]}</option>)}</select></label>
          <label>Reason or evidence<textarea className="input" name="note" maxLength={4000} required/></label>
          <button className="btn btn-primary" disabled={busy}>Record response</button>
        </form>)}
        <dl>
          <dt>Sponsor</dt><dd>{f(r,"sponsor")}</dd>
          <dt>Round</dt><dd>{f(r,"round")}</dd>
          <dt>Submitted</dt><dd><Link to={sourceHref(r)+"?version="+f(r,"revision")}>Revision {f(r,"revision")}</Link></dd>
          <dt>Current</dt><dd><Link to={sourceHref(r)}>Page{source&&" v"+source.versionId} <ArrowUpRight size={14}/></Link></dd>
          {r.type==="ig"&&<><dt>Related PSS</dt><dd>{f(r,"psslink")?<Link to={"/browse/"+f(r,"psslink")}>{f(r,"psslink")}</Link>:"Not linked"}</dd></>}
        </dl>
        <Link className="rv-inline" to={"/browse/"+r.key}><MessageSquare size={15}/>Discussion and history</Link>
        {r.done&&(changed||r.type==="report"&&r.status==="returned")&&<p><Link to={"/reviews?page="+pageIdOf(r)+"&kind="+r.type}>{r.type==="report"&&r.status==="returned"?"Submit revised results":"Review current revision"}</Link></p>}
      </section>
    </div>
  </>;
}
const asDate=(s:string)=>new Date(s).toLocaleString();
