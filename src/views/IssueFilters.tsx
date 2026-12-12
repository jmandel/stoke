import { SlidersHorizontal, SquareTerminal, Plus, Search } from "lucide-react";
import React, { useEffect, useMemo, useState } from "react";
import { compileQuery, queryFields, type Clause, type Node } from "../query";
import { issueFields } from "../querySuggest";
import { PRIORITIES, type Issue, type Tracker } from "../model";
import { queryContext, useStore } from "../store";
import { Icon, Popover } from "../ui";
import { QueryEditor } from "./QueryEditor";
import { changeFacet, clauses, combine, conjunction, expression, literal, splitOrder, withOrder } from "./issueQuery";

type Props = {
  scope: string; terms: string; rows: Issue[]; onRun: (q: string) => void;
  onScope: (q: string) => void; tracker?: Tracker;
};
const fieldNames: Record<string, string> = {
  text: "Text", key: "Key", tracker: "Tracker", space: "Space", status: "Status", type: "Type", priority: "Priority",
  resolution: "Disposition", done: "Progress", parent: "Parent", assignee: "Assignee", reporter: "Reporter",
  involves: "Involves", labels: "Labels", mentioned: "Mentioned", commenter: "Commenter", created: "Created",
  updated: "Updated", resolved: "Resolved", due: "Due", summary: "Summary",
};
const opNames: Record<string, string> = {
  "=": "is", "!=": "is not", "~": "contains", in: "is any of", "not in": "is none of",
  "is empty": "is empty", "is not empty": "has a value", ">=": "on or after", "<=": "on or before", ">": "after", "<": "before",
};
const dates = new Set(["created", "updated", "resolved", "due"]);
const people = new Set(["assignee", "reporter", "involves", "mentioned", "commenter"]);

function validation(text: string) {
  try { compileQuery(text, queryContext()); return ""; }
  catch (e: any) {
    const msg: string = e.message;
    if (msg==="Missing )") return "Missing ). Close the group before ORDER BY or the end of the query.";
    if (/Expected an operator/.test(msg)) return msg + '. Try text ~ "your words" for a phrase.';
    if (/Expected AND/.test(msg)) return msg + ". Put quotes around values with spaces.";
    if (/Expected a value/.test(msg)) return msg + ". Choose a suggestion or enter a value.";
    return msg;
  }
}

export function IssueFilters({ scope, terms, rows, onRun, onScope, tracker }: Props) {
  const trackers = useStore((s) => s.trackers);
  const names = useMemo(() => ({ ...fieldNames, ...Object.fromEntries([...queryFields(trackers)].map(([k, f]) => [k, f.name])) }), [trackers]);
  const [advanced, setAdvanced] = useState(false);
  const [draft, setDraft] = useState(terms);
  const [error, setError] = useState("");
  const [phrase, setPhrase] = useState("");
  const [popover, setPopover] = useState<{ anchor: HTMLElement; field?: string; index?: number }>();
  const [where, order] = splitOrder(terms);
  const fixed = clauses(scope);
  const chips = useMemo(() => {
    try { return conjunction(where); } catch { return null; }
  }, [where]);
  useEffect(() => { setDraft(terms); setError(""); setPhrase(""); setPopover(undefined); }, [terms, scope]);
  const edit = advanced || !chips;
  const apply = (q: string) => {
    const problem = validation(combine(scope, q));
    setError(problem);
    if (problem) return;
    setPopover(undefined);
    setPhrase("");
    setDraft(q);
    onRun(q);
  };
  const applyFacet = (clause: string, index?: number) => {
    // Picking a workflow status replaces the default "Open" filter so that
    // selecting a completed status never quietly returns zero results.
    if (index == null && (clause.startsWith("status ") || clause.startsWith("key = ")) && chips) {
      const done = chips.findIndex((c) => c.kind === "clause" && c.field === "done");
      if (done >= 0) index = done;
    }
    apply(changeFacet(terms, clause, index));
  };
  const fields = issueFields(trackers);
  const chipText = (n: Node) => {
    if (n.kind !== "clause" || !names[n.field]) return expression(n);
    if (n.field === "done" && n.op === "=") return n.values[0].toLowerCase() === "true" ? "Done" : "Open";
    return [names[n.field], ["=", "in"].includes(n.op) ? "·" : opNames[n.op], n.values.map((x) => x === "currentUser()" ? "Me" : x).join(", ")].join(" ");
  };
  const search = () => {
    const v = phrase.trim();
    if (!v) return;
    const match = v.match(/^(?:https?:\/\/[^/]+\/browse\/)?([a-z][\w-]*-\d+)$/i);
    applyFacet(match ? "key = " + match[1].toUpperCase() : "text ~ " + literal(v));
  };
  const draftError = edit && draft !== terms ? validation(combine(scope, draft)) : "";
  const changeMode = () => {
    if (edit && draft !== terms) {
      if (draftError) return;
      apply(draft);
    }
    if (!edit && phrase.trim()) search();
    setAdvanced(!edit);
  };
  const facetButton = (anchor: HTMLElement, field?: string, index?: number) => setPopover({ anchor, field, index });
  const fixedChips = fixed.map((text, i) => <span key={i} className="if-chip fixed">
    <span>{text.replace(/^(\w+) = /, (_, key) => (names[key] || key) + " · ")}</span>
    <button type="button" title="Open without this restriction" aria-label={"Remove " + text} onClick={() => onScope(combine(fixed.filter((_, j) => i !== j).join(" AND "), terms))}><Icon name="close" size={12} /></button>
  </span>);
  return <div className="issue-filters">
    <div className="if-tools">
      <div className="if-toggle">
        <button aria-pressed={!edit} onClick={() => edit && changeMode()}><SlidersHorizontal/> Filters</button>
        <button aria-pressed={edit} onClick={() => !edit && changeMode()}><SquareTerminal/> Query</button>
      </div>
      {edit ? <>
        <div className="grow">
          {!!fixed.length && <div className="if-chips">{fixedChips}</div>}
          <QueryEditor value={draft} onChange={v => { setDraft(v); setError(""); }} onSubmit={() => apply(draft)} invalid={!!draftError} />
        </div>
        <button className="btn btn-primary" disabled={!!draftError} onClick={() => apply(draft)}>Search</button>
      </> : <>
        <form className="if-text" onSubmit={e => { e.preventDefault(); search(); }}>
          <Search/>
          <input type="search" aria-label="Search summary, description or key" placeholder="Search text or issue key…" value={phrase} onChange={e => setPhrase(e.target.value)} />
          {phrase && <button className="link-btn">Search</button>}
        </form>
        {["tracker","space","status","assignee"].filter(key => !fixed.some(c=>c.startsWith(key+" =")) && !chips?.some(n=>n.kind==="clause"&&n.field===key)).map(k=>
          <button className="reg-btn if-field" key={k} onClick={e => facetButton(e.currentTarget,k)}>{names[k]} <Icon name="chevron" size={12} /></button>)}
        <button className="reg-btn if-add" onClick={e => facetButton(e.currentTarget)}><Plus/> Add filter</button>
      </>}
    </div>
    {edit && draft !== terms && <div className="if-feedback">
      <span className="muted">Showing the last search until you run this query.</span>
      <button className="link-btn" onClick={() => { setDraft(terms); setError(""); }}>Discard edits</button>
    </div>}
    {(draftError || error) && <div role="alert" className="banner-error">{draftError || error}</div>}
    {!edit && <div className="if-chips">{fixedChips}
      {chips?.map((n, i) => {
        const simple = n.kind === "clause" && fields.some(f => f.name === n.field);
        const title = expression(n);
        return <span key={i} className={"if-chip" + (simple ? "" : " complex")}>
          <button title={title} onClick={e=>simple && n.kind === "clause" ? facetButton(e.currentTarget,n.field,i) : setAdvanced(true)}>{chipText(n)}</button>
          <button title="Remove filter" aria-label={"Remove "+title} onClick={()=>applyFacet("",i)}><Icon name="close" size={12}/></button>
        </span>;
      })}
      {!!chips?.length && <button className="link-btn small" onClick={()=>apply(withOrder([],order))}>Clear filters</button>}
    </div>}
    {popover && <Popover width={Math.min(window.innerWidth-16,330)} anchor={popover.anchor} onClose={()=>setPopover(undefined)}>
      {popover.field ? <FacetEditor key={popover.field} field={popover.field} label={names[popover.field]} rows={rows} tracker={tracker}
        existing={popover.index!=null ? chips?.[popover.index] as Clause : undefined}
        submit={c=>applyFacet(c,popover.index)} close={()=>setPopover(undefined)} /> :
      <FieldList names={names} fields={fields.map(f=>f.name)} pick={field=>setPopover({...popover,field})} />}
    </Popover>}
  </div>;
}

function FieldList({ names, fields, pick }: { names: Record<string,string>; fields:string[]; pick:(key:string)=>void }) {
  const [input,setInput]=useState("");
  const filtered=fields.filter(k=>(k+" "+names[k]).toLowerCase().includes(input.trim().toLowerCase()));
  return <>
    <input className="pop-search" aria-label="Find a filter" autoFocus placeholder="Find a filter…" value={input} onChange={e=>setInput(e.target.value)}
      onKeyDown={e=>{ if(e.key==="Enter" && filtered[0])pick(filtered[0]); }} />
    <div className="pop-list">
      {filtered.map(k=><button className="if-option" key={k} onClick={()=>pick(k)}>{names[k]??k}<Icon name="right" size={12}/></button>)}
      {!filtered.length && <div className="opt-empty">No fields match.</div>}
    </div>
  </>;
}

function FacetEditor({field, label, existing, rows, tracker, close, submit}: {
  field:string; label:string; existing?:Clause; rows:Issue[]; tracker?:Tracker; close:()=>void; submit:(clause:string)=>void;
}) {
  const trackers = useStore(s=>s.trackers);
  const spaces = useStore(s=>s.spaces);
  const users = useStore(s=>s.users);
  const def = queryFields(trackers).get(field);
  const date=dates.has(field), free=date||field==="text"||field==="summary"||def?.type==="date";
  const ops = date ? [">=","<=","=",">","<","is empty","is not empty"] : (issueFields(trackers).find(f=>f.name===field)?.ops??["="]).map(o=>o.toLowerCase()).filter(o=>!o.endsWith("in"));
  const [op,setOp]=useState(existing?.op==="in" ? "=" : existing?.op==="not in" ? "!=" : existing?.op??ops[0]);
  const [values,setValues]=useState<string[]>(existing?.values??[]);
  const [input,setInput]=useState(free?values[0]??"":"");
  const noValue=op.endsWith("empty"), measured=!!def || ["labels","key","parent"].includes(field);
  const vocab=useMemo(()=>{
    const options=new Map<string,string>();
    const add=(v:string,l=v)=>options.set(v,l);
    const trs=tracker?[tracker]:trackers;
    if (field==="tracker")trackers.forEach(t=>add(t.key,t.key+" · "+t.name));
    else if(field==="space")spaces.forEach(s=>add(s.key,s.key+" · "+s.name));
    else if(field==="priority")PRIORITIES.forEach(p=>add(p.name));
    else if(field==="done"){add("false","Open");add("true","Done");}
    else if(field==="status")trs.forEach(t=>t.states.forEach(s=>add(s.name)));
    else if(field==="resolution")trs.forEach(t=>t.resolutions.forEach(r=>add(r.name)));
    else if(field==="type")trs.forEach(t=>t.types.forEach(r=>add(r.name)));
    else if(people.has(field)) {
      add("currentUser()", "Me · current viewer");
      users.forEach(u=>add(u.login||u.id,u.name));
    } else if (measured) {
      def?.options?.forEach(v=>add(v));
      rows.forEach(i=>(field==="labels"?i.labels:field==="key"||field==="parent"?[i.key]:i.fields[field]??[]).filter(Boolean).forEach(v=>add(v)));
    }
    existing?.values.forEach(v=>{if(!options.has(v))add(v);});
    return options;
  },[tracker,trackers,spaces,users,field,rows,existing]);
  const needle=input.trim().toLowerCase();
  const matches=[...vocab].filter(([v,l])=>!needle||(l+" "+v).toLowerCase().includes(needle));
  const typed=measured&&input.trim()&&!matches.some(([v])=>v.toLowerCase()===needle);
  const select=(v:string)=>{
    setValues(field==="done"?[v]:values.includes(v)?values.filter(x=>x!==v):[...values,v]);
    setInput("");
  };
  const selected=free?(needle?[input.trim()]:[]):values;
  const clause=noValue?field+" "+op.toUpperCase():field+(selected.length>1?(op==="!="?" NOT IN (":" IN (")+selected.map(literal).join(", ")+")":" "+op+" "+literal(selected[0]??""));
  const ready=noValue || !!selected.length;
  const error=ready?validation(clause):"";
  return <form className="if-picker" onSubmit={e=>{e.preventDefault(); if(ready&&!error)submit(clause);}}>
    <div className="if-picker-head"><b>{label}</b><select aria-label="Operator" value={op} onChange={e=>setOp(e.target.value)}>
      {[...new Set([...ops,op])].map(o=><option key={o} value={o}>{opNames[o]??o}</option>)}
    </select></div>
    {!noValue&&<>
      {field!=="done" && <input className="input" aria-label={label+" value"} autoFocus placeholder={date?"YYYY-MM-DD or -30d":free?"Enter text":measured?"Find or enter an exact value":"Find a value…"} value={input}
        onChange={e=>setInput(e.target.value)} onKeyDown={e=>{ if(e.key==="Enter"&&!free&&needle) {
          e.preventDefault(); const found=matches[0]?.[0]??(typed?input.trim():""); if(found)select(found);
        }}} />}
      {!free&&<div className="if-options">
        {typed&&<button type="button" className="if-option" onClick={()=>select(input.trim())}>Use “{input.trim()}”</button>}
        {matches.slice(0,80).map(([v,l])=><label className="if-choice" key={v}>
          <input type={field==="done"?"radio":"checkbox"} checked={values.includes(v)} onChange={()=>select(v)}/>
          <span>{l}{people.has(field)&&l!==v&&v!=="currentUser()"&&<small> {v}</small>}</span>
        </label>)}
        {matches.length>80&&<div className="muted small">Type to narrow {matches.length.toLocaleString()} choices</div>}
        {!matches.length&&!typed&&<div className="muted small">{measured?"Type a value to add it.":"No matches"}</div>}
      </div>}
      {measured&&!free&&<small className="muted">Suggestions from the field and visible rows</small>}
    </>}
    {error&&<span role="alert" className="err small">{error}</span>}
    <div className="if-picker-foot">
      <button type="button" className="btn btn-sm" onClick={close}>Cancel</button>
      <button className="btn btn-sm btn-primary" disabled={!ready||!!error}>Apply{!noValue&&selected.length>1?" ("+selected.length+")":""}</button>
    </div>
  </form>;
}
