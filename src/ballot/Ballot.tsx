import React, { useEffect, useState } from "react";
import { fhir } from "../fhir";
import { Link } from "../router";
import { setMe, toast, useStore } from "../store";
import { Modal } from "../ui";
import type { Issue } from "../model";
import {
  actions, baseChoices, CHAIR, currentVote, eligible, FEEDBACK, focusOf, inWindow, loadBallot,
  MEMBERS, overall, person, resolved, SPEC, stateNames, voteChoices, type Action, type Command, type Round,
} from "./model";

type Request = Omit<Command,"version"|"round">;
const feedbackLink = (i: Issue) => <Link to={"/browse/"+i.key}>{i.key} · {i.summary}</Link>;
const asDate = (s: string) => new Date(s).toLocaleString();
const nextAction: Record<string, Action> = {dormant:"start",registration:"open",open:"close",closed:"finalize",final:"next"};
const explain: Record<string,string> = {
  start:"The three exercise members can sign up until you open voting.",
  open:"Registration ends. Registered members can now vote for up to seven days. You can close early in this example.",
  close:"This preserves everyone's original positions and the feedback text. Voters can review responses after close.",
  finalize:"This locks the exercise, including any remaining negatives. No more withdrawals will be possible.",
  next:"Keep this round and prepare a new one. Existing feedback and work group decisions stay unchanged.",
};

export function BallotOverlay({issue}:{issue:Issue}) {
  const me=useStore(s=>s.me);
  if (!FEEDBACK.includes(issue.id) || !MEMBERS.some(m=>m.id===me)) return null;
  return <BallotSession key={issue.id+issue.versionId+me} issue={issue}/>;
}
export function BallotPanel() { return <BallotSession/>; }

function BallotSession({issue}:{issue?:Issue}) {
  const me=useStore(s=>s.me);
  const github=useStore(s=>s.auth.githubEnabled);
  const [round,setRound]=useState<Round>();
  const [history,setHistory]=useState<string>();
  const [error,setError]=useState("");
  const [refresh,setRefresh]=useState(0);
  const [request,setRequest]=useState<Request>();
  const [reason,setReason]=useState("");
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    let active=true;
    async function load(){
      try {
        const current=await loadBallot(path=>fhir("GET",path),history);
        if(active) setRound(current);
      } catch(e) { if(active) setError((e as Error).message); }
    }
    void load();
    const onFocus=()=>{ if(!request) setRefresh(n=>n+1); };
    window.addEventListener("focus",onFocus);
    return ()=>{active=false;window.removeEventListener("focus",onFocus);};
  },[history,refresh]);
  const reload=()=>{setError("");setRefresh(n=>n+1);};
  const warning=error&&<div role="alert" className="bal-warning">{error} <button className="link-btn" onClick={reload}>Reload</button></div>;
  if(!round) return warning||(!issue?<p className="muted">Loading ballot…</p>:null);

  const {def,submissions,votes,feedback}=round;
  const phase=def.status, frozen=phase==="closed"||phase==="final";
  const registered=round.submission(me);
  const member=MEMBERS.some(m=>m.id===me);
  const chair=me===CHAIR;
  const selected=issue&&feedback.find(i=>i.id===issue.id);
  const vote=selected&&round.vote(me,selected.id);
  const canVote=registered&&selected&&eligible(selected)&&inWindow(def,Date.now());
  const canWithdraw=selected&&phase==="closed"&&vote?.status==="negative"&&resolved(selected);
  const choices=round.positions(me);
  const pending=votes.filter(v=>v.status==="negative");
  const past=round.definitions[0].id!==def.id;

  async function submit(){
    if(!request||busy) return;
    setBusy(true);setError("");
    try {
      await fhir("POST","Task/$ballot",{...request,version:def.versionId,round:def.id,
        ...(request.action==="withdraw"?{reason}:{}),
        ...(selected?{feedback:selected.id,feedbackVersion:selected.versionId}:{})});
      toast(actions[request.action]+" · Recorded in the local exercise","success");
      setHistory(undefined);
    } catch(e) { setError((e as Error).message); }
    finally {setBusy(false);setRequest(undefined);setReason("");setRefresh(n=>n+1);}
  }
  const ask=(action:Action,label:string,choice?:string,primary=false)=>
    <button className={"btn btn-sm"+(primary?" btn-primary":"")} disabled={busy} onClick={()=>setRequest({action,choice})}>{label}</button>;
  const preview=request?.action==="withdraw"
    ? (choices.some(v=>v.status==="negative"&&v.id!==vote?.id)?"negative":"withdrawn")
    : overall(request?.action==="position"?request.choice:registered?.fields.explicit?.[0],
        [...choices.filter(v=>!selected||focusOf(v)!==selected.id).map(v=>v.status),...(selected&&request?.choice?[request.choice]:[])]);
  const cancel=()=>{if(!busy){setRequest(undefined);setReason("");}};
  const confirm=request&&<Modal label={actions[request.action]} width={490} onClose={cancel}>
    <div className="modal-head"><h2>{actions[request.action]}</h2></div>
    <form className="modal-body bal" onSubmit={e=>{e.preventDefault();void submit();}}>
      <strong>{def.summary}</strong>
      <p>{person(me)} · Local exercise only</p>
      {selected&&<p>{selected.key} · {selected.summary}</p>}
      {request.choice&&<p>Your choice · {stateNames[request.choice]}</p>}
      {request.action==="withdraw"&&<>
        <p>{selected?.fields.resolutiondescription?.[0]||selected?.resolution}</p>
        <label>Why are you withdrawing this negative?<textarea required maxLength={2000} className="input" value={reason} onChange={e=>setReason(e.target.value)}/></label>
        <p>Your vote at close will remain unchanged.</p>
      </>}
      {["position","vote","withdraw"].includes(request.action)&&<p>Overall position after this action · <strong>{stateNames[preview]}</strong></p>}
      {explain[request.action]&&<p>{explain[request.action]}</p>}
      <div className="bal-bar"><button className="btn" type="button" disabled={busy} onClick={cancel}>Cancel</button>
        <button className="btn btn-primary" disabled={busy||(request.action==="withdraw"&&!reason.trim())}>{busy?"Saving…":"Confirm"}</button>
      </div>
    </form>
  </Modal>;

  if(issue){
    if(!selected||!registered||(!canVote&&!(frozen&&vote&&vote.status!=="unvoted")))return warning||null;
    return <section className="bal bal-overlay">
      <div className="bal-bar"><strong>My ballot · Local exercise</strong><Link to="/t/BALLOT">{def.key} · {SPEC}</Link></div>
      <p>{person(me)} · {vote?stateNames[vote.status]:"No vote on this issue"} · Overall {stateNames[registered.status].toLowerCase()}</p>
      {canVote&&<div className="bal-bar">{voteChoices.filter(c=>c!==(vote?.status||"unvoted")).map(c=>
        <React.Fragment key={c}>{ask("vote",c==="unvoted"?"Unvote":stateNames[c],c)}</React.Fragment>)}</div>}
      {canWithdraw&&ask("withdraw","Withdraw my negative")}
      {phase==="closed"&&vote?.status==="negative"&&!canWithdraw&&<p className="muted">Awaiting the work group’s response.</p>}
      {warning}{confirm}
    </section>;
  }
  return <section className="bal bal-panel">
    <div className="bal-bar">
      <strong>{SPEC} · Round {def.fields.round[0]}</strong>
      <span className="bal-phase">{stateNames[phase]}</span>
      <button className="link-btn" onClick={reload}>Refresh</button>
      {round.definitions.length>1&&<select aria-label="Round" value={def.id} onChange={e=>{setRound(undefined);setHistory(e.target.value===round.definitions[0].id?undefined:e.target.value);}}>
        {round.definitions.map(d=><option value={d.id} key={d.id}>Round {d.fields.round[0]} · {stateNames[d.status]}</option>)}
      </select>}
    </div>
    {warning}
    {!past&&<div className="bal-tools">
      {!github&&<label>Exercise account <select value={member||chair?me:""} onChange={e=>setMe(e.target.value)}>
        <option disabled value="">Select an account</option>
        <option value={CHAIR}>{person(CHAIR)} · Coordinator</option>
        {MEMBERS.map(m=><option value={m.id} key={m.id}>{m.name} · Member</option>)}
      </select></label>}
      {chair?ask(nextAction[phase],actions[nextAction[phase]],undefined,true)
        :member&&phase==="registration"&&!registered?ask("register","Register for this round",undefined,true)
        :<span className="muted">{registered?"Registered · "+registered.key:"Choose the coordinator to advance the period."}</span>}
      {!github&&<small>Switching changes your account across this workspace.</small>}
    </div>}
    {phase==="dormant"&&<p>Select Casey to begin registration. Try registering Alex and Sam, then open voting as Casey. Return as a member to vote on the feedback below.</p>}
    {phase==="open"&&<p>Voting deadline · {asDate(def.fields.deadline[0])}</p>}
    {frozen&&<p>Closed {asDate(def.fields.closed[0])} {phase==="final"?" · Locked "+asDate(def.fields.locked[0]):" · The group resolves feedback on the original issues."}</p>}
    {registered&&inWindow(def,Date.now())&&<div>
      <p>Open a feedback item to vote. A negative on any item sets your overall position to negative. Otherwise, an affirmative item takes priority over your personal choice.</p>
      <details><summary>Personal choice · {stateNames[registered.fields.explicit?.[0]||"pending"]}</summary>
        <div className="bal-bar">{baseChoices.map(c=><React.Fragment key={c}>{ask("position",stateNames[c],c)}</React.Fragment>)}</div>
      </details>
    </div>}
    <div className="bal-stats">
      <div><b>{submissions.length} / {MEMBERS.length}</b>Registered</div>
      <div><b>{feedback.length}</b>Feedback items</div>
      <div><b>{votes.filter(v=>frozen?v.fields.atclose?.[0]!=="unvoted":currentVote(v)).length}</b>Comment votes{frozen?" at close":""}</div>
      <div><b>{pending.length}</b>Open negatives</div>
    </div>
    <h3>Feedback</h3>
    {feedback.map(i=>{
      const linked=votes.filter(v=>focusOf(v)===i.id&&v.status!=="unvoted");
      return <div key={i.id} className="bal-line">
        <div className="bal-bar">{feedbackLink(i)}<span className="muted">{i.raw.businessStatus?.text||i.status}</span></div>
        {resolved(i)&&<p>{i.fields.resolutiondescription?.[0]}</p>}
        {linked.map(v=><div key={v.id} className="bal-bar small">
          {person(v.assignee)} · {stateNames[v.status]} · <Link to={"/browse/"+v.key}>{v.key}</Link>{v.fields.reason?.[0]&&" · "+v.fields.reason[0]}
        </div>)}
        {frozen&&linked[0]&&<details><summary>Feedback at close</summary><p style={{whiteSpace:"pre-wrap"}}>{linked[0].fields.original?.[0]}</p>{linked[0].fields.atlock?.[0]&&<p>Response at lock · {linked[0].fields.atlock[0]}</p>}</details>}
      </div>;
    })}
    <h3>Voter roster</h3>
    {MEMBERS.map(m=>{
      const sub=round.submission(m.id);
      return <div key={m.id} className="bal-line bal-bar"><strong>{m.name}</strong>
        {sub?<><Link to={"/browse/"+sub.key}>{sub.key}</Link>
          {frozen&&<span>At close · {stateNames[sub.fields.atclose[0]]}</span>}<span>{frozen?"Current · ":""}{stateNames[sub.status]}</span></>:"Unregistered"}
      </div>;
    })}
    {confirm}
  </section>;
}
