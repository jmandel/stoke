// Workflows (docs/workflows.md): /workflows lists them with the trackers that use each;
// /workflows/<key> shows one: its states, its transitions (from, to, who, form), resolutions, types
// and the field sets of its trackers. A transition's form opens in the form builder. A native
// workflow's states can be renamed, added or removed; removing a state that issues are in asks where
// they go, and the change is one POST Basic/<id>/$update-workflow. A mirrored workflow (with a source)
// is its import's: shown, not edited.
import React, { useState } from "react";
import { stateOf, workflowToBasic, type Workflow, type WorkflowState } from "../model";
import { fhir } from "../fhir";
import { Link } from "../router";
import { attempt, canWrite, loadBase, toast, useStore } from "../store";
import { Spinner } from "../ui";
import { PageHeader } from "./kit/PageHeader";
import { FhirOnly } from "../settings";

const ROLE: Record<string, string> = { anyone: "Anyone", members: "Space members", leads: "Space leads" };
const CATEGORY: Record<string, string> = { new: "To do", indeterminate: "In progress", done: "Done" };
const formIdOf = (url: string) => url.split("|")[0].split("/").pop()!;

export function WorkflowsPage() {
  const workflows = useStore((s) => s.workflows);
  const trackers = useStore((s) => s.trackers);
  const loaded = useStore((s) => s.spacesLoaded);
  if (!loaded) return <div className="center-fill"><Spinner /></div>;
  return (
    <div className="page w-list workflows-page">
      <PageHeader title={<h1>Workflows</h1>} link="/workflows" />
      <p className="muted">A workflow is shared by every tracker that uses it: its states, its transitions (each one a form) and its resolutions.</p>
      <table className="plain-table wf-list">
        <thead><tr><th>Workflow</th><th>States</th><th>Used by</th><th>Source</th></tr></thead>
        <tbody>
          {[...workflows].sort((a, b) => a.name.localeCompare(b.name)).map((w) => {
            const using = trackers.filter((t) => t.workflow === w.id);
            return (
              <tr key={w.id}>
                <td><Link to={`/workflows/${w.key}`}>{w.name}</Link></td>
                <td className="muted">{w.states.length}</td>
                <td>{using.length ? using.map((t, k) => <React.Fragment key={t.id}>{k > 0 && ", "}<Link to={`/t/${t.key}`}>{t.key}</Link></React.Fragment>) : <span className="muted">none</span>}</td>
                <td>{w.source ? <a href={w.source} target="_blank" rel="noreferrer">{new URL(w.source).host}</a> : <span className="muted">Stoke</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function WorkflowPage({ workflowKey }: { workflowKey: string }) {
  const wf = useStore((s) => s.workflows.find((w) => w.key === workflowKey));
  const trackers = useStore((s) => s.trackers);
  const fieldSets = useStore((s) => s.fieldSets);
  const loaded = useStore((s) => s.spacesLoaded);
  const writable = useStore(canWrite);
  const [editing, setEditing] = useState(false);
  if (!loaded) return <div className="center-fill"><Spinner /></div>;
  if (!wf) return <div className="empty-state"><h2>No workflow {workflowKey}</h2><Link to="/workflows">All workflows</Link></div>;
  const using = trackers.filter((t) => t.workflow === wf.id);
  const sets = fieldSets.filter((f) => using.some((t) => t.fieldSet === f.id));
  const name = (code: string) => (code === "*" ? "any state" : stateOf(wf, code)?.name ?? code);
  const create = wf.transitions.filter((t) => !t.from.length);
  const moves = wf.transitions.filter((t) => t.from.length);
  const editable = writable && !wf.source;
  return (
    <div className="page w-list workflow-page">
      <div className="crumbs"><Link to="/workflows">Workflows</Link><span className="crumb-sep" aria-hidden>›</span><span>{wf.name}</span></div>
      <PageHeader title={<h1>{wf.name}</h1>} fhir={`Basic/${wf.id}`} link={`/workflows/${wf.key}`}
        onEdit={editable && !editing ? () => setEditing(true) : undefined} />
      {wf.description && <p>{wf.description}</p>}
      <dl className="facts">
        <dt>Used by</dt><dd>{using.length ? using.map((t, k) => <React.Fragment key={t.id}>{k > 0 && " · "}<Link to={`/t/${t.key}`}>{t.name}</Link> <span className="muted mono small">{t.key}</span></React.Fragment>) : <span className="muted">No tracker yet</span>}</dd>
        <dt>Source</dt><dd>{wf.source ? <><a href={wf.source} target="_blank" rel="noreferrer">{wf.source.replace(/^https?:\/\//, "")}</a> <span className="muted">· maintained by its import; copy it to change it</span></> : "Stoke"}</dd>
        {wf.locked.length > 0 && <><dt>Set only by transitions</dt><dd>{wf.locked.map((k) => sets.flatMap((s) => s.fields).find((f) => f.key === k)?.name ?? k).join(", ")}</dd></>}
      </dl>

      <h2 className="section-h">States</h2>
      {editing ? <StatesEditor wf={wf} onDone={() => setEditing(false)} /> : (
        <table className="plain-table wf-states">
          <thead><tr><th>State</th><th>Category</th><th>Board column</th><th><FhirOnly>Task.status</FhirOnly></th></tr></thead>
          <tbody>{wf.states.map((s) => (
            <tr key={s.code}>
              <td><span className={`wf-dot cat-${s.category}`} aria-hidden />{s.name} <span className="muted mono small">{s.code}</span></td>
              <td>{CATEGORY[s.category]}</td>
              <td>{s.column ?? <span className="muted">not on the board</span>}</td>
              <td><FhirOnly><span className="mono small">{s.taskStatus}</span></FhirOnly></td>
            </tr>
          ))}</tbody>
        </table>
      )}

      <h2 className="section-h">Transitions</h2>
      <p className="muted small">Each transition is a form: what it asks, pre-filled from the issue, and where each answer goes.</p>
      <table className="plain-table wf-transitions">
        <thead><tr><th>Transition</th><th>From</th><th>To</th><th>Who</th><th>Form</th></tr></thead>
        <tbody>{[...create, ...moves].map((t) => (
          <tr key={t.code}>
            <td><b>{t.name}</b>{t.resolution && <div className="muted small">resolves {wf.resolutions.find((r) => r.code === t.resolution)?.name ?? t.resolution}</div>}{t.clears?.length ? <div className="muted small">clears {t.clears.join(", ")}</div> : null}</td>
            <td>{t.from.length ? t.from.map(name).join(", ") : <span className="muted">new issue</span>}</td>
            <td>{name(t.to)}</td>
            <td>{ROLE[t.who] ?? t.who}</td>
            <td><Link to={`/forms/${formIdOf(t.form)}${editable ? "?tab=build" : ""}`}>{editable ? "Edit form" : "View form"}</Link></td>
          </tr>
        ))}</tbody>
      </table>
      <h2 className="section-h">From each state</h2>
      <StateMap wf={wf} />

      {wf.resolutions.length > 0 && <><h2 className="section-h">Resolutions</h2><p>{wf.resolutions.map((r) => r.name).join(" · ")}</p></>}
      <h2 className="section-h">Issue types</h2>
      <p>{wf.types.filter((t) => t.pickable).map((t) => t.name).join(" · ")}</p>
      {sets.map((fs) => (
        <React.Fragment key={fs.id}>
          <h2 className="section-h">Fields <span className="muted small">{fs.name}</span></h2>
          <table className="plain-table">
            <thead><tr><th>Field</th><th>In queries</th><th>Type</th></tr></thead>
            <tbody>{fs.fields.map((f) => <tr key={f.key}><td>{f.name}</td><td className="mono">{f.key}</td><td>{f.type}{f.multiple ? ", several" : ""}{f.options ? ` (${f.options.length} options)` : ""}{wf.locked.includes(f.key) ? <span className="muted">, set by transitions</span> : null}</td></tr>)}</tbody>
          </table>
        </React.Fragment>
      ))}
    </div>
  );
}

/** Where each state can go: one line per state, its transitions as "Name → State". */
function StateMap({ wf }: { wf: Workflow }) {
  const out = (s: WorkflowState) => wf.transitions.filter((t) => t.from.includes(s.code) || t.from.includes("*"));
  return (
    <div className="wf-map" aria-label="Where each state can go">
      {wf.states.map((s) => (
        <div key={s.code} className="wf-map-row">
          <span className="wf-map-state"><span className={`wf-dot cat-${s.category}`} aria-hidden />{s.name}</span>
          <span className="wf-map-out">{out(s).length ? out(s).map((t) => <span key={t.code} className="wf-map-move">{t.name} <span aria-hidden>→</span><span className="sr-only">to</span> {stateOf(wf, t.to)?.name ?? t.to}</span>) : <span className="muted">no transitions out</span>}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * Rename, add or remove states. Removing a state that issues may be in asks where they go; the
 * change is POST Basic/<id>/$update-workflow, which moves them in the same transaction.
 */
function StatesEditor({ wf, onDone }: { wf: Workflow; onDone: () => void }) {
  const [states, setStates] = useState<WorkflowState[]>(wf.states.map((s) => ({ ...s })));
  const [map, setMap] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const set = (k: number, patch: Partial<WorkflowState>) => setStates((xs) => xs.map((x, i) => (i === k ? { ...x, ...patch } : x)));
  const codes = new Set(states.map((s) => s.code));
  const removed = wf.states.filter((s) => !codes.has(s.code));
  const save = async () => {
    // Transitions that start from or go to a removed state: from-states dropped; a transition into one goes to its mapped state.
    const transitions = wf.transitions.map((t) => ({ ...t, from: t.from.filter((f) => f === "*" || codes.has(f)), to: codes.has(t.to) ? t.to : map[t.to] ?? t.to }))
      .filter((t) => !wf.transitions.find((o) => o.code === t.code)!.from.length || t.from.length);
    const next = { ...workflowToBasic({ ...wf, states, transitions }), id: wf.id };
    const body = { resourceType: "Parameters", parameter: [{ name: "workflow", resource: next }, ...removed.filter((s) => map[s.code]).map((s) => ({ name: "map", part: [{ name: "from", valueCode: s.code }, { name: "to", valueCode: map[s.code] }] }))] };
    setBusy(true);
    const ok = await attempt("Could not change the workflow", () => fhir("POST", `Basic/${wf.id}/$update-workflow`, body).then(() => true));
    setBusy(false);
    if (ok) { toast(`Saved ${wf.name}`, "success"); await loadBase(); onDone(); }
  };
  return (
    <div className="wf-edit">
      <table className="plain-table wf-states">
        <thead><tr><th>State</th><th>Code</th><th>Category</th><th>Board column</th><th /></tr></thead>
        <tbody>{states.map((s, k) => (
          <tr key={k}>
            <td><input className="input" aria-label="State name" value={s.name} onChange={(e) => set(k, { name: e.target.value })} /></td>
            <td>{wf.states.some((o) => o.code === s.code) ? <span className="mono small">{s.code}</span> : <input className="input mono" aria-label="State code" value={s.code} onChange={(e) => set(k, { code: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "") })} />}</td>
            <td><select className="select" aria-label="Category" value={s.category} onChange={(e) => set(k, { category: e.target.value as WorkflowState["category"], taskStatus: e.target.value === "done" ? "completed" : e.target.value === "new" ? "ready" : "in-progress" })}>
              {Object.entries(CATEGORY).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select></td>
            <td><input className="input" aria-label="Board column" value={s.column ?? ""} placeholder="not on the board" onChange={(e) => set(k, { column: e.target.value || undefined })} /></td>
            <td><button className="btn btn-sm" onClick={() => setStates((xs) => xs.filter((_, i) => i !== k))}>Remove</button></td>
          </tr>
        ))}</tbody>
      </table>
      <button className="btn btn-sm" onClick={() => setStates((xs) => [...xs, { code: `state-${xs.length + 1}`, name: "New state", category: "indeterminate", taskStatus: "in-progress" }])}>+ Add state</button>
      {removed.length > 0 && (
        <div className="wf-mapping">
          <h3 className="small">Issues in removed states move to</h3>
          {removed.map((s) => (
            <label key={s.code} className="row gap-sm">
              <span className="wf-map-state">{s.name}</span> →
              <select className="select" value={map[s.code] ?? ""} onChange={(e) => setMap({ ...map, [s.code]: e.target.value })}>
                <option value="">(no issues there)</option>
                {states.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
              </select>
            </label>
          ))}
          <p className="muted small">If issues are in a removed state with no state chosen, nothing is saved and the server says how many.</p>
        </div>
      )}
      <div className="row gap-sm">
        <button className="btn btn-primary" disabled={busy || states.some((s) => !s.name.trim() || !s.code)} onClick={save}>{busy ? "Saving…" : "Save"}</button>
        <button className="btn" onClick={onDone}>Cancel</button>
      </div>
    </div>
  );
}
