import { ArrowUpRight, Check, UserRound, RotateCcw, ChevronRight, RefreshCw, Clock3, CircleCheck, CircleMinus, Circle } from "lucide-react";
import { setQuery, useLocation } from "../router";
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
export function BallotPanel({children}:{children?:React.ReactNode}) {
  return <BallotSession>{children}</BallotSession>;
}

function BallotSession({issue,children}:{issue?:Issue;children?:React.ReactNode}) {
  const {query}=useLocation();
  const tab=query.get("view") || (query.has("q")?"records":"feedback");
  const me=useStore(s=>s.me);
  const github=useStore(s=>s.auth.githubEnabled);
  const [round,setRound]=useState<Round>();
  const history=issue?undefined:query.get("round")||undefined;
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
    const onFocus=()=>{ if(!busy) setRefresh(n=>n+1); };
    window.addEventListener("focus",onFocus);
    return ()=>{active=false;window.removeEventListener("focus",onFocus);};
  },[history,refresh]);
  const reload=()=>{setError("");setRefresh(n=>n+1);};
  const warning=error&&<div role="alert" className="bal-warning">{error} <button className="link-btn" onClick={reload}>Reload</button></div>;
  if(!round) return warning?<>{warning}{children}</>:(!issue?<p className="muted">Loading ballot…</p>:null);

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
      if(history)setQuery("round",undefined);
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
      <div className="bal-between"><div>
        <Link to="/t/BALLOT">Home Monitoring IG · Round {def.fields.round[0]} <ArrowUpRight size={14}/></Link>
        <p>{person(me)} · {vote?stateNames[vote.status]:"No vote on this issue"} · Overall {stateNames[registered.status].toLowerCase()}</p>
      </div>
      {canVote&&<div className="bal-bar">{voteChoices.filter(c=>c!==(vote?.status||"unvoted")).map(c=>
        <React.Fragment key={c}>{ask("vote",c==="unvoted"?"Unvote":stateNames[c],c)}</React.Fragment>)}</div>}
      {canWithdraw&&ask("withdraw","Withdraw my negative")}
      {phase==="closed"&&vote?.status==="negative"&&!canWithdraw&&<small>Awaiting the group’s response</small>}
      </div>
      {warning}{confirm}
    </section>;
  }
  const periods=["dormant","registration","open","closed","final"];
  const count=votes.filter(v=>frozen?v.fields.atclose?.[0]!=="unvoted":currentVote(v)).length;
  const displayDate=phase==="open"?def.fields.deadline:phase==="final"?def.fields.locked:def.fields.closed;
  const phaseHint=phase==="dormant"?chair?"Start the registration period to invite the three exercise members.":"The coordinator opens registration. Select Casey Morgan to begin.":
    phase==="registration"?registered?"You are registered. Voting begins when registration closes.":member?"Register to include feedback in your ballot.":"Members can register until voting opens.":
    phase==="open"?registered?"Open a feedback issue to include it in your ballot.":"Only members who registered can vote on feedback.":
    phase==="closed"?"Work groups resolve feedback on each issue. Voters can then review the response.":"Review the original positions and the outcomes at lock.";
  const tabs=[["feedback","Feedback",feedback.length],["voters","Voters",MEMBERS.length],...(children?[["records","Tracker records",null]]:[])];
  return <>
    <section className="bal bal-panel">
      <header className="bal-between">
        <div>
          <div className="bal-label">BALLOT / Local exercise</div>
          <h1>Home Monitoring IG</h1>
        </div>
        <div className="bal-bar">
          <label>
            <RotateCcw size={15}/>
            <select aria-label="Round" value={def.id} onChange={e=>{setRound(undefined);setQuery("round",e.target.value===round.definitions[0].id?undefined:e.target.value);}}>
              {round.definitions.map(d=><option value={d.id} key={d.id}>Round {d.fields.round[0]} · {stateNames[d.status]}</option>)}
            </select>
          </label>
          <button className="btn btn-sm" aria-label="Refresh ballot" title="Refresh ballot" onClick={reload}><RefreshCw size={15}/></button>
        </div>
      </header>
      {warning}
      <ol className="bal-path" aria-label="Ballot cycle">{periods.map((p,i)=>{
        const complete=periods.indexOf(phase)>i;
        return <li key={p} aria-current={p===phase?"step":undefined} className={complete?"is-done":""}>
          <span>{complete?<Check size={14}/>:i+1}</span>{["Preparation","Registration","Voting","Reconciliation","Final"][i]}
        </li>;
      })}</ol>
      <div className="bal-brief bal-between">
        <div>
          <strong>{stateNames[phase]}</strong>
          {!!displayDate&&<small> · {phase==="open"?"Until ":phase==="final"?"Locked ":"Closed "}{asDate(displayDate[0])}</small>}
          <p>{phaseHint}</p>
        </div>
        {!past&&<div className="bal-bar">
          {!github&&<label title="Switch your workspace account"><UserRound size={15}/>
            <select aria-label="Exercise account" value={member||chair?me:""} onChange={e=>setMe(e.target.value)}>
              <option disabled value="">Choose a role</option>
              <option value={CHAIR}>{person(CHAIR)} · Coordinator</option>
              {MEMBERS.map(m=><option value={m.id} key={m.id}>{m.name} · Member</option>)}
            </select></label>}
          {chair?ask(nextAction[phase],actions[nextAction[phase]],undefined,true):member&&phase==="registration"&&!registered?ask("register","Register",undefined,true):null}
        </div>}
      </div>
      {registered&&inWindow(def,Date.now())&&<details className="bal-choice">
        <summary>My overall vote · {stateNames[registered.status]}</summary>
        <p>A negative on any item sets your overall position to negative. Otherwise, an affirmative item takes priority over your personal choice.</p>
        <div className="bal-bar">Personal choice · {stateNames[registered.fields.explicit?.[0]||"pending"]}
          {baseChoices.map(c=><React.Fragment key={c}>{ask("position",stateNames[c],c)}</React.Fragment>)}
        </div>
      </details>}
      <div className="bal-stats">
        <div><b>{submissions.length}<small> / {MEMBERS.length}</small></b> Registered</div>
        <div><b>{feedback.length}</b> Feedback items</div>
        <div><b>{count}</b> Comment votes{frozen?" at close":""}</div>
        <div><b className={pending.length?"bal-negative":""}>{pending.length}</b> Open negatives</div>
      </div>
      <div className="bal-tabs">{tabs.map(([id,label,n])=><button key={id} aria-pressed={tab===id} onClick={()=>setQuery("view",String(id))}>{label} {n!=null&&<span>{n}</span>}</button>)}</div>
      {tab==="feedback"&&<>
        <div className="bal-issue bal-label"><span>Key</span><span>Feedback</span><span>Work group</span><span>Negatives</span><span/></div>
        {feedback.map(i=>{
          const linked=votes.filter(v=>focusOf(v)===i.id&&v.status!=="unvoted");
          const neg=linked.filter(v=>v.status==="negative").length;
          return <article key={i.id} className="bal-entry">
            <Link className="bal-issue" to={"/browse/"+i.key}>
              <span className="bal-key">{i.key}</span><strong>{i.summary}</strong>
              <span className="bal-bar">{resolved(i)?<CircleCheck size={14}/>:<CircleDashedIcon/>}{i.raw.businessStatus?.text||i.status}</span>
              <span className={neg?"bal-negative":""}>{neg} open</span><ChevronRight size={15}/>
            </Link>
            {!!linked.length&&<details open={frozen}><summary>{linked.length} comment vote{linked.length===1?"":"s"}</summary>
              {linked.map(v=><div key={v.id} className="bal-row">
                <span>{person(v.assignee)}</span>
                <BallotStatus value={v.status}/><Link className="bal-key" to={"/browse/"+v.key}>{v.key}</Link>
                {v.fields.reason?.[0]&&<small>{v.fields.reason[0]}</small>}
              </div>)}
              {frozen&&<details className="bal-evidence"><summary>Supporting text at close</summary>
                <p>{linked[0].fields.original?.[0]}</p>
                {linked[0].fields.atlock?.[0]&&<p>Response at lock · {linked[0].fields.atlock[0]}</p>}
              </details>}
            </details>}
          </article>;
        })}
      </>}
      {tab==="voters"&&<>
        <div className="bal-voter bal-label"><span>Member</span><span>Submission</span><span>{frozen?"At close":"Votes"}</span><span>Current</span></div>
        {MEMBERS.map(m=>{
          const sub=round.submission(m.id);
          return <div key={m.id} className="bal-voter"><strong>{m.name}</strong>
            {sub?<><Link className="bal-key" to={"/browse/"+sub.key}>{sub.key}</Link>
              {frozen?<BallotStatus value={sub.fields.atclose[0]}/>:<span>{round.positions(m.id).filter(currentVote).length}</span>}
              <BallotStatus value={sub.status}/></>:<small>Unregistered</small>}
          </div>;
        })}
      </>}
      {tab!=="records"&&<footer>Fictional roster · Changing roles switches your workspace account. No votes leave this workspace.</footer>}
      {confirm}
    </section>
    {tab==="records"&&children}
  </>;
}
function CircleDashedIcon(){return <Clock3 size={14}/>;}
function BallotStatus({value}:{value:string}){
  const Icon=value==="negative"?CircleMinus:value==="affirmative"?CircleCheck:value==="withdrawn"?RotateCcw:Circle;
  return <span className={"bal-status bal-"+value}><Icon size={14}/>{stateNames[value]}</span>;
}
