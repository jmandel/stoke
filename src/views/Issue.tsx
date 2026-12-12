import React, { useEffect, useRef, useState } from "react";
import { ISSUE_KIND } from "../kinds";
import { PRIORITIES, resolutionName, stateOf, statusLabel, transitionsFrom, typeName, type Issue, type IssueLink, type Tracker } from "../model";
import { Link, navigate, setQuery } from "../router";
import {
  askTransition, attempt, canWrite, requireAccount, createIssue, deleteIssue, fetchIssueByKey, findIssueByKey, isPartial, loadSpace, restoreVersion, saveIssue, setPageSpace, setPageTracker, spaceById, spaceData, toast, trackerById, useStore,
} from "../store";
import { spacesInOrder } from "./CreateMenu";
import { BlameLine, blameTitle, useIssueBlame, type BlameField } from "./IssueBlame";
import {
  Avatar, Icon, InlineText, Label, Markdown, Modal, Picker, PriorityIcon, Spinner, StatusLozenge, TypeIcon, UserName,
  fmtDate, timeAgo, useUserOptions,
} from "../ui";
import { epicColor } from "./common";
import { MarkdownEditor } from "./MarkdownEditor";
import { IssueQuickBar, useIsPhone } from "./IssueQuickBar";
import { Activity } from "./kit/Activity";
import { DetailLayout, Field } from "./kit/Detail";
import { LinkedItems } from "./kit/Links";
import { spaceHome, trackerUrl } from "./common";
import { RequestPanel } from "../forms/pages";
import { ViaAgent, issueTargetFor } from "../agent/AgentMenu";
import { useShowFhir } from "../settings";
import { viaOf } from "../agent/model";
import { requestedForm } from "../forms/requests";
import { othersEditing, useEditing } from "../live/presenceClient";
import { EditingMarker, personName } from "./kit/Presence";

function useIssue(issueKey: string) {
  const issue = useStore(() => findIssueByKey(issueKey));
  const [missing, setMissing] = useState(false);
  const seen = useRef(false);
  useEffect(() => {
    setMissing(false);
    seen.current = false;
    if (!findIssueByKey(issueKey)) fetchIssueByKey(issueKey).then((i) => { if (!i) setMissing(true); else { const k = spaceById(i.space)?.key; if (k) loadSpace(k); } }).catch(() => setMissing(true));
  }, [issueKey]);
  // Deleted while open (here or by someone else, via live updates).
  useEffect(() => { if (issue) seen.current = true; else if (seen.current) setMissing(true); }, [issue]);
  // A board's copy lacks the description: read the whole Task before showing it.
  const partial = issue ? isPartial(issue) : false;
  useEffect(() => { if (partial) fetchIssueByKey(issueKey).catch(() => {}); }, [partial, issueKey]);
  return { issue: partial ? undefined : issue, missing };
}

export function IssueModal({ issueKey }: { issueKey: string }) {
  const { issue, missing } = useIssue(issueKey);
  const close = () => setQuery("selectedIssue", undefined, false);
  return (
    <Modal onClose={close} label={issueKey} width={1100} className="issue-modal">
      {issue ? <IssueDetail issue={issue} onClose={close} /> : missing ? <div className="pad">Issue {issueKey} not found. <button className="link-btn" onClick={close}>Close</button></div> : <div className="center-fill pad"><Spinner /></div>}
    </Modal>
  );
}

export function IssuePage({ issueKey }: { issueKey: string }) {
  const { issue, missing } = useIssue(issueKey);
  // The sidebar shows the issue's space (for a track: its event's tracks).
  const spaceKey = useStore((s) => s.spaces.find((p) => p.id === issue?.space)?.key);
  const trackerKey = useStore((s) => s.trackers.find((t) => t.id === issue?.tracker)?.key);
  useEffect(() => { setPageSpace(spaceKey); setPageTracker(trackerKey); }, [spaceKey, trackerKey]);
  useEffect(() => () => { setPageSpace(undefined); setPageTracker(undefined); }, []);
  if (missing) return <div className="empty-state"><h2>{issueKey} does not exist</h2><p className="muted">It may have been deleted.</p><Link to="/">Go home</Link></div>;
  if (!issue) return <div className="center-fill"><Spinner /></div>;
  return <div className="page issue-page"><IssueDetail issue={issue} /></div>;
}

function IssueDetail({ issue: i, onClose }: { issue: Issue; onClose?: () => void }) {
  const space = useStore((s) => s.spaces.find((p) => p.id === i.space));
  const spaces = useStore((s) => s.spaces);
  const tr = useStore((s) => trackerById(i.tracker, s));
  const data = useStore((s) => spaceData(s, i.space));
  const me = useStore((s) => s.me);
  const writable = useStore(canWrite);
  const userOptions = useUserOptions();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const fhirOn = useShowFhir();
  const phone = useIsPhone();
  const [detailsOpen, setDetailsOpen] = useState(false); // phones collapse Details; wider screens always show it
  const all = data ? [...data.issues.values()] : [];
  // Sub-tasks hang off a standard issue; other issues off an epic.
  const parentOptions = all.filter((x) => x.id !== i.id && x.parent !== i.id && (i.type === "subtask" ? x.type !== "epic" && x.type !== "subtask" : x.type === "epic")).sort((a, b) => b.rank - a.rank);
  const parent = i.parent ? data?.issues.get(i.parent) : undefined;
  const grandparent = parent?.parent ? data?.issues.get(parent.parent) : undefined;
  const children = all.filter((x) => x.parent === i.id).sort((a, b) => a.rank - b.rank);
  const allLabels = [...new Set(all.flatMap((x) => x.labels))].sort();
  const sprints = (data?.sprints ?? []).filter((s) => s.state !== "closed" || s.id === i.sprint);
  const cancelled = i.done && tr?.resolutions.find((r) => r.code === i.resolution)?.taskStatus === "cancelled";
  const category = stateOf(tr, i.status)?.category ?? "new";
  // The workflow's transitions from here: named buttons in the header, and the status menu.
  const moves = tr ? transitionsFrom(tr, i.status) : [];
  const save = (patch: Partial<Issue>) => writable ? saveIssue(i, patch) : requireAccount().then((ok) => (ok ? saveIssue(i, patch) : undefined));
  const locked = (key: string) => Boolean(tr?.locked.includes(key));
  // Who last changed each field, and what others changed since this person last looked.
  const hb = useIssueBlame(i);
  const users = useStore((s) => s.users);
  const nameOf = (id?: string) => (id ? users.get(id)?.name ?? id : "");
  const fb = (f: BlameField) => ({ note: <BlameLine e={hb.blame.get(f)} changed={hb.changed.has(f)} />, changed: hb.changed.has(f), title: blameTitle(hb.blame.get(f), nameOf) });

  const crumbs = <>
    {tr && <><Link to={trackerUrl(tr.key)} onClick={onClose}>{tr.name}</Link><span className="crumb-sep" aria-hidden>›</span></>}
    {[grandparent, parent].map((p) => p && <React.Fragment key={p.id}><span className="crumb-issue" onClick={() => setQuery("selectedIssue", p.key, false)}><TypeIcon type={p.type} tracker={p.tracker} size={14} /> {p.key}</span><span className="crumb-sep" aria-hidden>›</span></React.Fragment>)}
    <span className="crumb-issue"><TypeIcon type={i.type} tracker={i.tracker} size={14} /> <Link to={`/browse/${i.key}`} onClick={onClose}>{i.key}</Link></span>
  </>;
  const title = writable ? <InlineText className="issue-title" value={i.summary} onSave={(v) => save({ summary: v })} multiline /> : <h1 className="issue-title">{i.summary}</h1>;
  // The space that owns the issue, under the title: a link to it and Move (the issue keeps its key).
  const spaceLine = (
    <p className="issue-space-line">
      in {space ? <Link to={spaceHome(space.key)} onClick={onClose}>{space.name}</Link> : <span>{i.space}</span>}
      {writable && <Picker options={spacesInOrder(spaces).map(({ space: s, depth }) => ({ value: s.id, label: `${depth ? "  " : ""}${s.name}`, hint: s.key }))} value={i.space} onPick={(v: string) => save({ space: v })} className="link-btn issue-move" width={320} placeholder="Move to a space">Move</Picker>}
      {hb.changed.has("space") && <BlameLine e={hb.blame.get("space")} changed />}
    </p>
  );
  const main = <>
          {spaceLine}
          {hb.changed.has("summary") && <div className="title-changed"><BlameLine e={hb.blame.get("summary")} changed label="Summary" /></div>}
          {phone && <IssueQuickBar issue={i} save={save} writable={writable} />}
          {i.type === "fill-form" && <RequestPanel issue={i} />}
          <h3 className="section-h">Description <BlameLine e={hb.blame.get("description")} changed={hb.changed.has("description")} /> <EditingMarker subject={`Task/${i.id}`} space={space?.key} section="description" /></h3>
          <Description issue={i} writable={writable} onSave={(v) => save({ description: v })} />

          {(children.length > 0 || i.type === "epic") && (
            <>
              <h3 className="section-h">{i.type === "epic" ? "Child issues" : "Sub-tasks"} <span className="muted small">{children.filter((c) => c.done).length} of {children.length} done</span></h3>
              {children.length > 0 && <div className="progress big"><div style={{ width: `${(children.filter((c) => c.done).length / children.length) * 100}%` }} /></div>}
              <div className="child-list">
                {children.map((c) => (
                  <div key={c.id} className="child-row" onClick={() => setQuery("selectedIssue", c.key, false)}>
                    <TypeIcon type={c.type} tracker={c.tracker} /> <span className={`mono small ${c.done ? "struck" : ""}`}>{c.key}</span>
                    <span className="ellipsis grow">{c.summary}</span>
                    <PriorityIcon p={c.priority} /><Avatar id={c.assignee} size={20} /><StatusLozenge issue={c} />
                  </div>
                ))}
              </div>
            </>
          )}

          <LinkedItems target={`Task/${i.id}`} self={i} writable={writable} />
          <Activity kind={ISSUE_KIND} target={`Task/${i.id}`} version={i.versionId} space={space?.key} writable={writable} lastSeen={hb.lastSeen}
            onRestore={(v) => attempt(`Could not restore version ${v}`, async () => { await restoreVersion(`Task/${i.id}`, v, i.versionId); toast(`Restored ${i.key} to version ${v} (saved as a new version)`, "success"); })} />
  </>;
  const side = <>
          <div className="row gap-sm side-status">
            {tr && moves.length ? <Picker options={moves.map((t) => ({ value: t.code, label: t.name, hint: `to ${stateOf(tr, t.to)?.name ?? t.to}` }))} onPick={(code: string) => askTransition(i, moves.filter((t) => t.code === code))} search={false} className={`status-btn cat-${category} ${cancelled ? "cat-cancelled" : ""}`} title="Change status (a transition of the workflow)">
              {statusLabel(tr, i)} <Icon name="chevron" size={12} />
            </Picker> : <StatusLozenge issue={i} />}
          </div>
          <div className={`status-blame ${hb.changed.has("status") ? "changed" : ""}`}><BlameLine e={hb.blame.get("status")} changed={hb.changed.has("status")} label="Status" /></div>
          <div className={`details ${phone && !detailsOpen ? "collapsed" : ""}`}>
            {phone
              ? <button className="details-head details-toggle" aria-expanded={detailsOpen} onClick={() => setDetailsOpen(!detailsOpen)}><span className={`chev ${detailsOpen ? "open" : ""}`}><Icon name="right" size={14} /></span> Details</button>
              : <div className="details-head">Details</div>}
            {(i.done || i.resolution) && tr && (
              <Field label="Resolution" {...fb("status")}>
                <span className="field-static" title="Set by the workflow's transitions">{resolutionName(tr, i.resolution) ?? "None"}</span>
              </Field>
            )}
            {tr?.fields.filter((f) => (writable && !locked(f.key)) || i.fields[f.key]?.length).map((f) => (
              <Field key={f.key} label={f.name}>
                {writable && !locked(f.key) ? <FieldInput def={f} values={i.fields[f.key] ?? []} onSave={(vs) => save({ fields: { ...i.fields, [f.key]: vs } })} />
                  : <span className="field-static field-values">{(i.fields[f.key] ?? []).map((v, k) => <FieldValue key={k} type={f.type} value={v} />)}</span>}
              </Field>
            ))}
            <Field label="Assignee" {...fb("assignee")}>
              <Picker options={userOptions} value={i.assignee} onPick={(v) => save({ assignee: v })} className="field-btn" width={300}>
                <Avatar id={i.assignee} size={24} /> <UserName id={i.assignee} />
              </Picker>
              {writable && i.assignee !== me && <button className="link-btn small" onClick={() => save({ assignee: me })}>Assign to me</button>}
            </Field>
            <Field label="Reporter"><span className="field-static"><Avatar id={i.reporter} size={24} /> <UserName id={i.reporter} /></span></Field>
            <Field label="Labels" {...fb("labels")}>
              <div className="row wrap gap-sm">
                {i.labels.map((l) => <Label key={l} name={l} onRemove={writable ? () => save({ labels: i.labels.filter((x) => x !== l) }) : undefined} />)}
                {<Picker options={allLabels.map((l) => ({ value: l, label: l }))} value={i.labels} multi onPick={(l) => save({ labels: i.labels.includes(l) ? i.labels.filter((x) => x !== l) : [...i.labels, l] })} onCreate={(t) => save({ labels: [...i.labels, t.toLowerCase().replace(/\s+/g, "-")] })} className="field-btn subtle">{i.labels.length ? "+" : "Add labels"}</Picker>}
              </div>
            </Field>
            {i.type !== "epic" && (
              <Field label="Parent" {...fb("parent")}>
                <Picker options={[{ value: undefined, label: "None" }, ...parentOptions.map((e) => ({ value: e.id as string | undefined, label: e.summary, hint: e.key, icon: <TypeIcon type={e.type} tracker={e.tracker} /> }))]} value={i.parent} onPick={(v) => save({ parent: v })} className="field-btn" width={340}>
                  {!parent ? <span className="muted">None</span>
                    : parent.type === "epic" ? <span className="epic-chip" style={epicColor(parent.id)}>{parent.summary}</span>
                    : <span className="parent-ref"><TypeIcon type={parent.type} tracker={parent.tracker} /> <span className="mono small">{parent.key}</span> <span className="ellipsis">{parent.summary}</span></span>}
                </Picker>
              </Field>
            )}
            {i.type !== "epic" && tr && <>
            <Field label="Sprint" {...fb("sprint")}>
              <Picker options={[{ value: undefined, label: "None (backlog)" }, ...sprints.map((s) => ({ value: s.id as string | undefined, label: s.name, hint: s.state }))]} value={i.sprint} onPick={(v) => save({ sprint: v })} className="field-btn">
                {sprints.find((s) => s.id === i.sprint)?.name ?? <span className="muted">None</span>}
              </Picker>
            </Field>
            <Field label="Story points" {...fb("points")}>
              <Picker options={[0, 1, 2, 3, 5, 8, 13, 21].map((n) => ({ value: n as number | undefined, label: String(n) })).concat({ value: undefined, label: "None" })} value={i.points} onPick={(v) => save({ points: v })} search={false} className="field-btn" width={160}>
                {i.points != null ? <span className="points">{i.points}</span> : <span className="muted">None</span>}
              </Picker>
            </Field>
            </>}
            <Field label="Priority" {...fb("priority")}>
              <Picker options={PRIORITIES.map((p) => ({ value: p.id, label: p.name, icon: <PriorityIcon p={p.id} /> }))} value={i.priority} onPick={(v) => save({ priority: v })} search={false} className="field-btn">
                <PriorityIcon p={i.priority} /> {PRIORITIES.find((p) => p.id === i.priority)?.name}
              </Picker>
            </Field>
            <Field label="Type" {...fb("type")}>
              {!writable || !tr?.types.find((t) => t.code === i.type)?.pickable ? <span className="field-static"><TypeIcon type={i.type} tracker={i.tracker} /> {typeName(tr, i.type)}</span> : <Picker options={tr.types.filter((t) => t.pickable).map((t) => ({ value: t.code, label: t.name, icon: <TypeIcon type={t.code} tracker={tr.id} /> }))} value={i.type} onPick={(v) => save({ type: v })} search={false} className="field-btn">
                <TypeIcon type={i.type} tracker={i.tracker} /> {typeName(tr, i.type)}
              </Picker>}
            </Field>
            {(writable || i.due) && <Field label="Due date" {...fb("due")}>
              {writable ? <DueDate value={i.due} onSave={(due) => save({ due })} /> : <span>{fmtDate(i.due) || "None"}</span>}
            </Field>}
          </div>
          <div className="dates muted small">
            <div>Created {fmtDate(i.created)} <span title={i.created}>({timeAgo(i.created)})</span></div>
            <div>Updated {timeAgo(i.updated)}{i.modifiedBy && <> by <UserName id={i.modifiedBy} /><ViaAgent via={viaOf(i.raw)} /></>}</div>
            {i.resolved && i.done && <div>Resolved {fmtDate(i.resolved)}</div>}
            {fhirOn ? <div className="mono">Task/{i.id} · version {i.versionId}</div> : <div>Version {i.versionId}</div>}
            {i.source && <a href={i.source} target="_blank" rel="noreferrer" className="source-link"><Icon name="external" size={12} /> {new URL(i.source).hostname === "github.com" ? "View on GitHub" : /jira/.test(new URL(i.source).hostname) ? "Discuss in Jira" : "Source"}</a>}
          </div>
  </>;

  return (
    <DetailLayout kind={ISSUE_KIND} item={i} crumbs={crumbs} title={title} main={main} side={side} onClose={onClose} onDelete={writable ? () => setConfirmDelete(true) : undefined}
      actions={writable && <>
        {moves.map((t) => <button key={t.code} className="btn btn-sm tx-btn" title={`${t.name}: to ${stateOf(tr, t.to)?.name ?? t.to}`} onClick={() => askTransition(i, [t])}>{t.name}</button>)}
        {i.type !== "subtask" && <AddChild issue={i} />}<LinkIssue issue={i} /></>}
      space={space?.key} section={(s) => (s === "description" ? "the description" : s)}
      agent={issueTargetFor({ task: i.raw, key: i.key, summary: i.summary, spaceId: space?.id, spaceKey: space?.key, tracker: tr, requestedForm: i.type === "fill-form" ? requestedForm(i.raw) : undefined })}>
      {confirmDelete && (
        <Modal onClose={() => setConfirmDelete(false)} label="Delete issue" width={420}>
          <div className="modal-head"><h2>Delete {i.key}?</h2></div>
          <div className="modal-body">{fhirOn
            ? <>This sends one transaction deleting <code>Task/{i.id}</code> and its comments, and removing links other issues have to it. The FHIR server keeps prior versions in history.</>
            : <>This deletes {i.key} and its comments, and removes links other issues have to it.</>}</div>
          <div className="modal-foot"><div className="grow" />
            <button className="btn" onClick={() => setConfirmDelete(false)}>Cancel</button>
            <button className="btn btn-danger" onClick={async () => { if (!(await deleteIssue(i))) return setConfirmDelete(false); toast(`Deleted ${i.key}`); onClose ? onClose() : navigate(tr ? trackerUrl(tr.key) : "/"); }}>Delete</button>
          </div>
        </Modal>
      )}
    </DetailLayout>
  );
}

/** A custom field's value: a link opens, a date reads as a date, the rest as text. */
function FieldValue({ type, value }: { type: string; value: string }) {
  if (type === "link" && /^https?:\/\//.test(value)) return <a href={value} target="_blank" rel="noreferrer" className="field-value">{value.replace(/^https?:\/\//, "").slice(0, 60)}</a>;
  if (type === "date") return <span className="field-value">{fmtDate(value)}</span>;
  if (type === "markdown") return <div className="field-value"><Markdown text={value} /></div>;
  return <span className="field-value">{value}</span>;
}
/** Edit a custom field: a choice picks from its options; anything else is text (several values: one per line). */
function FieldInput({ def, values, onSave }: { def: Tracker["fields"][number]; values: string[]; onSave: (vs: string[]) => void }) {
  if (def.type === "choice" && def.options?.length) {
    return <Picker options={def.options.map((o) => ({ value: o, label: o }))} value={def.multiple ? values : values[0]} multi={def.multiple}
      onPick={(o: string) => onSave(def.multiple ? (values.includes(o) ? values.filter((x) => x !== o) : [...values, o]) : [o])} className="field-btn">
      {values.length ? values.join(", ") : <span className="muted">None</span>}
    </Picker>;
  }
  return <InlineText className="field-text" value={values.join("\n")} multiline={def.multiple || def.type === "markdown"} placeholder="None"
    onSave={(v) => onSave((def.multiple ? v.split("\n") : [v]).map((x) => x.trim()).filter(Boolean))} />;
}

/**
 * A date input fires change events while the year is still being typed (0002, 0020, 0202…),
 * so save only on blur or Enter, and only a complete, plausible date.
 */
function DueDate({ value, onSave }: { value?: string; onSave: (v: string | undefined) => void }) {
  const [v, setV] = useState(value?.slice(0, 10) ?? "");
  useEffect(() => setV(value?.slice(0, 10) ?? ""), [value]);
  const commit = () => {
    if (v === (value?.slice(0, 10) ?? "")) return;
    if (!v) return onSave(undefined);
    if (/^\d{4}-\d{2}-\d{2}$/.test(v) && Number(v.slice(0, 4)) >= 1900) return onSave(v);
    setV(value?.slice(0, 10) ?? "");
  };
  return <input type="date" className="input date-input" aria-label="Due date" value={v} onChange={(e) => setV(e.target.value)} onBlur={commit}
    onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") { e.stopPropagation(); setV(value?.slice(0, 10) ?? ""); } }} />;
}

function Description({ issue, writable, onSave }: { issue: Issue; writable: boolean; onSave: (v: string) => Promise<unknown> }) {
  const spaceKey = useStore((s) => s.spaces.find((p) => p.id === issue.space)?.key);
  const [editing, setEditing] = useState(false);
  const [v, setV] = useState(issue.description);
  // Others see "… is editing" (advisory); saving while someone else edits it asks once.
  const [warn, setWarn] = useState<string | null>(null);
  useEditing(`Task/${issue.id}`, "description", editing);
  useEffect(() => { if (!editing) setV(issue.description); }, [issue.description, editing]);
  useEffect(() => { if (!editing) setWarn(null); }, [editing]);
  if (!editing) {
    return (
      <div className={`description ${writable ? "editable" : ""}`} onClick={(e) => { if (writable && !(e.target as HTMLElement).closest("a")) setEditing(true); }}>
        {issue.description ? <Markdown text={issue.description} space={spaceKey} /> : <span className="muted">{writable ? "Add a description…" : "No description"}</span>}
      </div>
    );
  }
  // Keep the editor open if the save fails, so the text isn't lost.
  const submit = async () => {
    const others = v === issue.description ? [] : othersEditing(`Task/${issue.id}`, "description");
    if (others.length && !warn) { setWarn(others.map(personName).join(" and ")); return; }
    if (v === issue.description || (await onSave(v))) setEditing(false);
  };
  return (
    <div className="desc-editor">
      <MarkdownEditor autoFocus value={v} onChange={setV} space={spaceKey} minRows={6} imageContext={`Task/${issue.id}`}
        onSubmit={submit} onCancel={() => setEditing(false)} />
      <div className="row gap-sm">
        <button className="btn btn-primary btn-sm" onClick={submit}>{warn ? "Save anyway" : "Save"}</button>
        <button className="btn btn-sm" onClick={() => setEditing(false)}>Cancel</button>
        {warn ? <span className="editing-warn small" role="alert">{warn} {warn.includes(" and ") ? "are" : "is"} also editing the description. Save anyway?</span>
          : <span className="muted small">⌘↵ to save · Esc to cancel</span>}
      </div>
    </div>
  );
}

/** Epics get child issues; standard issues get sub-tasks, which follow the parent's sprint. */
function AddChild({ issue }: { issue: Issue }) {
  const [open, setOpen] = useState(false);
  const [v, setV] = useState("");
  const [busy, setBusy] = useState(false);
  const tr = useStore((s) => trackerById(issue.tracker, s));
  const spaceKey = useStore((s) => s.spaces.find((p) => p.id === issue.space)?.key);
  const epic = issue.type === "epic";
  if (!tr || !spaceKey) return null;
  if (!open) return <button className="btn btn-sm" onClick={() => setOpen(true)}><Icon name="plus" size={12} /> {epic ? "Add child issue" : "Create sub-task"}</button>;
  const fields: Partial<Issue> = epic ? { parent: issue.id }
    : { parent: issue.id, ...(tr.types.some((t) => t.code === "subtask") ? { type: "subtask" } : {}), sprint: issue.sprint };
  return (
    <input autoFocus className="input" placeholder={`${epic ? "Child issue" : "Sub-task"} summary, ↵ to create`} value={v} readOnly={busy} onChange={(e) => setV(e.target.value)} onBlur={() => !v && setOpen(false)}
      onKeyDown={async (e) => {
        if (e.key === "Escape") { e.stopPropagation(); setOpen(false); }
        if (e.key === "Enter" && v.trim() && !busy) {
          setBusy(true);
          const created = await createIssue(spaceKey, { summary: v.trim(), ...fields }, tr.id);
          setBusy(false);
          if (created) setV(""); // keep the text if the write failed
        }
      }} />
  );
}

function LinkIssue({ issue }: { issue: Issue }) {
  const data = useStore((s) => spaceData(s, issue.space));
  const [type, setType] = useState<IssueLink["type"]>("relates to");
  const [open, setOpen] = useState(false);
  const options = data ? [...data.issues.values()].filter((x) => x.id !== issue.id).sort((a, b) => b.rank - a.rank).map((x) => ({ value: x.id, label: x.summary, hint: x.key, icon: <TypeIcon type={x.type} tracker={x.tracker} /> })) : [];
  // The link type only shows once you start linking: "This issue [blocks ▾] [Choose an issue]".
  if (!open) return <button className="btn btn-sm" onClick={() => setOpen(true)}><Icon name="link" size={12} /> Link issue</button>;
  return (
    <div className="row gap-sm">
      <span className="small muted">This issue</span>
      <select className="select select-sm" value={type} onChange={(e) => setType(e.target.value as any)} aria-label="Link type">
        <option>relates to</option><option>blocks</option><option>is blocked by</option><option>duplicates</option><option>is duplicated by</option>
      </select>
      <Picker options={options} onPick={(target) => { setOpen(false); saveIssue(issue, { links: [...issue.links, { type, target }] }); }} className="btn btn-sm" width={380} placeholder="Find an issue by key or summary">
        Choose an issue
      </Picker>
      <button className="icon-btn" onClick={() => setOpen(false)} aria-label="Cancel linking"><Icon name="close" size={14} /></button>
    </div>
  );
}

