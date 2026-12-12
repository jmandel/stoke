// Keyboard and touch alternatives to drag and drop: a "…" actions menu on cards and rows,
// j/k navigation, and the bulk-edit bar for multi-selected issues.
import React, { useEffect, useRef, useState } from "react";
import { BulkTransition, commonMoves } from "./BulkTransition";
import { PRIORITIES, type Transition, type Issue } from "../model";
import { bulkUpdate, canWrite, queryContext, getState, requireAccount, saveIssue, toast, trackerById, useStore } from "../store";
import { Modal, Avatar, Icon, Picker, Popover, PriorityIcon, useUserOptions } from "../ui";
import { AgentMenu, searchTarget } from "../agent/AgentMenu";
import { compileQuery } from "../query";
import { FhirOnly } from "../settings";
// Generic list helpers live in the kit; re-exported for the issue views that already use them.
export { SelectBox, moveFocus, useListEntryKeys, useSelection } from "./kit/ListView";

export interface MenuAction { label: string; group: string; run: () => void; disabled?: boolean; hint?: string }

/** The "…" button and its menu. Opened by click, or by "." on the focused card or row. */
export function ActionMenu({ label, actions }: { label: string; actions: () => MenuAction[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={ref} type="button" className={`icon-btn row-menu-btn ${open ? "open" : ""}`} aria-haspopup="menu" aria-expanded={open} aria-label={label} title="Actions (.)"
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }} onKeyDown={(e) => e.stopPropagation()}>
        <Icon name="dots" />
      </button>
      {open && (
        <Popover anchor={ref.current} onClose={() => setOpen(false)} width={250} align="right">
          <Menu label={label} items={actions()} onDone={() => setOpen(false)} />
        </Popover>
      )}
    </>
  );
}

function Menu({ label, items, onDone }: { label: string; items: MenuAction[]; onDone: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const enabled = () => [...ref.current!.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')];
  useEffect(() => { enabled()[0]?.focus(); }, []);
  let last = "";
  return (
    <div ref={ref} role="menu" aria-label={label} className="action-menu"
      onKeyDown={(e) => {
        const list = enabled();
        const ix = list.indexOf(document.activeElement as HTMLElement);
        const go = (n: number) => { e.preventDefault(); list[(n + list.length) % list.length]?.focus(); };
        if (e.key === "ArrowDown" || e.key === "j") go(ix + 1);
        else if (e.key === "ArrowUp" || e.key === "k") go(ix - 1);
        else if (e.key === "Home") go(0);
        else if (e.key === "End") go(list.length - 1);
        else if (e.key === "Tab") { e.preventDefault(); onDone(); }
      }}>
      {items.map((a) => {
        const head = a.group !== last ? <div className="menu-group" role="presentation">{a.group}</div> : null;
        last = a.group;
        return (
          <React.Fragment key={a.group + a.label}>
            {head}
            <button type="button" role="menuitem" className="menu-item" disabled={a.disabled} onClick={() => { onDone(); a.run(); }}>
              <span className="grow">{a.label}</span>{a.hint && <kbd>{a.hint}</kbd>}
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
}

/** Run a write only once an account is chosen. */
export const withAccount = (fn: () => void) => { if (canWrite(getState())) fn(); else requireAccount().then((ok) => ok && fn()); };

/** After a move re-renders the list, put keyboard focus back on the issue that moved. */
export function focusIssueSoon(id: string) {
  requestAnimationFrame(() => setTimeout(() => document.querySelector<HTMLElement>(`[data-issue-id="${CSS.escape(id)}"]`)?.focus(), 0));
}

/** Keys shared by board cards, backlog rows and result rows. Returns true if handled. */
export function commonIssueKeys(e: React.KeyboardEvent, i: Issue, open: () => void) {
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  if (e.key === "Enter" || (e.key === " " && !e.shiftKey)) { e.preventDefault(); open(); return true; }
  if (e.key === "a" && !e.shiftKey) {
    e.preventDefault();
    if (["REVIEW","BALLOT"].includes(trackerById(i.tracker)?.key??"")) return true;
    withAccount(() => {
      if (i.assignee === getState().me) return toast(`${i.key} is already assigned to you`);
      saveIssue(i, { assignee: getState().me }).then((r) => r && toast(`Assigned ${i.key} to you`, "success"));
    });
    return true;
  }
  if (e.key === ".") {
    e.preventDefault();
    (e.currentTarget.parentElement?.querySelector(".row-menu-btn") as HTMLElement | null)?.click();
    return true;
  }
  return false;
}

/** Bulk-change bar: every change is one FHIR transaction across the selected Tasks. */
export function BulkBar({ issues, onClear, onSaved }: { issues: Issue[]; onClear: () => void; onSaved?: (saved: Issue[]) => void }) {
  const data = useStore((s) => s.data);
  const me = useStore((s) => s.me);
  const userOptions = useUserOptions();
  const [inspect,setInspect]=useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [batch,setBatch]=useState<{items:Issue[];move:Transition}>();
  const [preview,setPreview]=useState<{what:string;items:Issue[];change:(i:Issue)=>Partial<Issue>; actor:string}>();
  const [failed,setFailed]=useState(false);
  if (!issues.length) return null;
  const protectedIssues=issues.filter(i=>["REVIEW","BALLOT"].includes(trackerById(i.tracker)?.key??""));
  if(protectedIssues.length)return <div className="bulk-bar"><span>{protectedIssues.length} selected items use their own review or ballot process. Deselect those before editing.</span><button className="btn" onClick={onClear}>Clear</button></div>;
  const moves=commonMoves(issues);
  const labelsInSel = [...new Set(issues.flatMap((i) => i.labels))].sort();
  const allLabels = [...new Set([...labelsInSel,...Object.values(data).flatMap((d) => [...d.issues.values()].flatMap((i) => i.labels))])].sort();
  const n = issues.length;
  const fixed = "key IN (" + issues.map(i=>i.key).join(", ") + ")";
  const target = searchTarget({query:fixed,compiled:compileQuery(fixed,queryContext()),total:n});
  const versions = issues.map(i=>i.key+" · Task/"+i.id+"/_history/"+i.versionId).join("\n");
  const run = (what: string, change: (i: Issue) => Partial<Issue>) => {
    setFailed(false);
    setPreview({what,change,items:issues,actor:me});
  };
  const apply = async () => {
    if(!preview||busy||me!==preview.actor)return;
    setBusy(preview.what);
    try {
      const saved=await bulkUpdate(preview.items,preview.change);
      if (!saved) {setFailed(true);return;}
      toast("Saved "+saved.length+" issues · "+preview.what,"success");
      onSaved?.(saved);
      setPreview(undefined);
      onClear();
    } catch(e:any){setFailed(true);toast(e.message,"error");}
    finally {setBusy(null);}
  };
  const changed = preview?.items.filter(i=>issues.find(x=>x.id===i.id)?.versionId!==i.versionId);
  return (
    <div className="bulk-bar" role="region" aria-label="Bulk change">
      <button className="reg-btn" aria-expanded={inspect} onClick={()=>setInspect(!inspect)}>{n} selected <Icon name="chevron" size={13}/></button>
      {inspect&&<div className="reg-selection">
        <div className="reg-caption">Selected revisions · {n}</div>
        {issues.map(i=><div className="row gap-sm" key={i.id}><b className="mono">{i.key}</b><span className="grow ellipsis">{i.summary}</span><span className="mono muted">v{i.versionId}</span></div>)}
      </div>}
      {batch&&<BulkTransition issues={batch.items} move={batch.move} finish={saved=>{
        setBatch(undefined);
        if(saved.length){onSaved?.(saved);onClear();}
      }}/>}
      {preview&&<Modal label="Review bulk edit" onClose={()=>{if(!busy)setPreview(undefined);}} width={610}>
        <div className="modal-head"><h2>Review {preview.items.length} issues</h2></div>
        <div className="modal-body">
          <p><b>{preview.what}</b></p>
          <p className="muted small">The server checks all versions and permissions together. A conflict prevents the entire edit.</p>
          {!!changed?.length&&<p className="err" role="alert">Changed since preview · {changed.map(x=>x.key).join(", ")}</p>}
          {failed&&<p className="err" role="alert">Could not confirm this edit. Refresh and check the current versions before retrying.</p>}
          {preview.items.map(i=><div key={i.id} className="saved-search-row"><b>{i.key}</b> · v{i.versionId} · {i.summary}</div>)}
        </div>
        <div className="modal-foot">
          <button onClick={()=>setPreview(undefined)} disabled={!!busy} className="btn">Cancel</button><span className="grow"/>
          <button className="btn btn-primary" disabled={!!busy||!!changed?.length||failed||preview.actor!==me} onClick={apply}>{busy?"Saving…":"Apply edit"}</button>
        </div>
      </Modal>}
      {moves.length>0&&<Picker options={moves.map(t=>({value:t,label:t.name}))} onPick={move=>setBatch({items:issues,move})} className="btn btn-sm" placeholder="Choose transition…">Transition <Icon name="chevron" size={12}/></Picker>}
      <Picker options={userOptions} onPick={(v) => run(`assignee → ${v ? getState().users.get(v)?.name ?? v : "Unassigned"}`, () => ({ assignee: v }))} className="btn btn-sm" width={300} title="Assign the selected issues">Assignee <Icon name="chevron" size={12} /></Picker>
      <Picker options={PRIORITIES.map((p) => ({ value: p.id, label: p.name, icon: <PriorityIcon p={p.id} /> }))} onPick={(p) => run(`priority → ${PRIORITIES.find((x) => x.id === p)!.name}`, () => ({ priority: p }))} className="btn btn-sm">Priority <Icon name="chevron" size={12} /></Picker>
      <Picker options={allLabels.map((l) => ({ value: l, label: l }))} onPick={(l) => run(`add label ${l}`, (i) => ({ labels: i.labels.includes(l) ? i.labels : [...i.labels, l] }))}
        onCreate={(t) => { const l = t.toLowerCase().replace(/\s+/g, "-"); run(`add label ${l}`, (i) => ({ labels: i.labels.includes(l) ? i.labels : [...i.labels, l] })); }} placeholder="Add a label…" className="btn btn-sm">+ Label</Picker>
      {labelsInSel.length > 0 && <Picker options={labelsInSel.map((l) => ({ value: l, label: l }))} onPick={(l) => run(`remove label ${l}`, (i) => ({ labels: i.labels.filter((x) => x !== l) }))} className="btn btn-sm">− Label</Picker>}
      {issues.some((i) => i.assignee !== me) && me && <button className="btn btn-sm" onClick={() => run("assignee → you", () => ({ assignee: getState().me }))}><Avatar id={me} size={18} title={false} /> Assign to me</button>}
      <AgentMenu target={{...target,title:"Selection · "+n+" issues",what:"selected issues",prompt:c=>target.prompt(c)+"\n\nOnly these selected keys are in scope. The search returns current versions. I selected the following revisions. Before writing, compare each version and stop on changes.\n"+versions}}/>
      <div className="grow" />
      {busy ? <span className="muted small" role="status">Saving {n}…</span> : <FhirOnly><span className="muted small hide-sm">Version checks on each Task</span></FhirOnly>}
      <button className="btn btn-sm" onClick={onClear}>Clear</button>
    </div>
  );
}
