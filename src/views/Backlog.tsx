import React, { useRef, useState } from "react";
import type { Space } from "../model";
import { stateOf, transitionsFrom, type Issue, type Sprint, type Tracker } from "../model";
import { setQuery } from "../router";
import { askTransition, attempt, canWrite, createIssue, localDay, rankBetween, saveIssue, saveSprint, spaceById, toast, trackerById, trackerOf, useStore } from "../store";
import { Avatar, Icon, Label, Modal, PriorityIcon, Spinner, StatusLozenge, TypeIcon, fmtDate } from "../ui";
import { CompleteSprint, useCreateSpace } from "./Board";
import { LoadedNote, TrackerHead, epicColor, useTrackerScope } from "./common";
import { ActionMenu, BulkBar, SelectBox, commonIssueKeys, focusIssueSoon, moveFocus, useListEntryKeys, useSelection, withAccount, type MenuAction } from "./IssueActions";
import { FhirOnly } from "../settings";

export function Backlog({ trackerKey, spaceKey }: { trackerKey: string; spaceKey?: string }) {
  const { tracker, space, data } = useTrackerScope(trackerKey, spaceKey);
  const createSpace = useCreateSpace(tracker, spaceKey);
  const spaces = useStore((s) => s.spaces);
  const writable = useStore(canWrite);
  const [text, setText] = useState("");
  const [epicFilter, setEpicFilter] = useState<string | null>(null);
  const [showEpics, setShowEpics] = useState(true);
  const [drag, setDrag] = useState<{ id: string; over?: { section: string; index: number } } | null>(null);
  // Set synchronously in dragstart; React state lags a frame and early dragover events would be rejected.
  const dragId = useRef<string | null>(null);
  const [editing, setEditing] = useState<Sprint | "new" | null>(null);
  const [completing, setCompleting] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const me = useStore((s) => s.me);
  useListEntryKeys(".backlog-sections .bl-row");

  // The backlog and the sprints of the spaces in view (a sprint is a space's: it may hold issues of other
  // trackers, which show in their own tracker's backlog). Planning changes the sprint only; the state
  // changes by a transition (the card menu's Transition group).
  const all = data ? [...data.issues.values()] : [];
  const sprintSpaces = (data?.sprintSpaces ?? []).map((id) => spaces.find((x) => x.id === id)).filter((x): x is Space => Boolean(x));
  const epics = all.filter((i) => i.type === "epic").sort((a, b) => a.rank - b.rank);
  const epicMap = new Map(epics.map((e) => [e.id, e]));
  const match = (i: Issue) => i.type !== "epic" &&
    (!text || i.summary.toLowerCase().includes(text.toLowerCase()) || i.key.toLowerCase().includes(text.toLowerCase())) &&
    (!epicFilter || (epicFilter === "none" ? !i.parent : i.parent === epicFilter));
  const sprints = (data?.sprints ?? []).filter((s) => s.state !== "closed");
  const hasActive = (sp: string) => sprints.some((s) => s.state === "active" && s.space === sp);
  const sections: { id: string; sprint?: Sprint; issues: Issue[] }[] = [
    ...sprints.map((s) => ({ id: s.id, sprint: s, issues: all.filter((i) => i.sprint === s.id && match(i)) })),
    { id: "backlog", issues: all.filter((i) => !i.sprint && !i.done && match(i)) },
  ].map((s) => ({ ...s, issues: s.issues.sort((a, b) => a.rank - b.rank) }));
  const order = sections.flatMap((s) => (collapsed[s.id] ? [] : s.issues.map((i) => i.id)));
  const selection = useSelection(order);
  if (!tracker) return null;
  if (!data?.loaded) return <div className="page w-list backlog-page"><TrackerHead tracker={tracker} space={space} view="backlog" /><Spinner /></div>;

  const drop = (sectionId: string, list: Issue[]) => {
    const id = drag?.id ?? dragId.current;
    if (!id) return;
    const issue = data.issues.get(id);
    const index = drag?.over?.index ?? list.length;
    dragId.current = null;
    setDrag(null);
    if (!issue) return;
    const rest = list.filter((i) => i.id !== issue.id);
    const sprint = sectionId === "backlog" ? undefined : sectionId;
    const target = sprints.find((x) => x.id === sprint);
    if (target && target.space !== issue.space) { toast(`${target.name} is ${spaceById(target.space)?.name}'s sprint; ${issue.key} is in ${spaceById(issue.space)?.name}`, "error"); return; }
    const patch: Partial<Issue> = { rank: rankBetween(rest[index - 1], rest[index]), sprint };
    if (issue.sprint === sprint && issue.rank === patch.rank) return;
    saveIssue(issue, patch);
  };

  // Keyboard and menu alternatives to drag and drop. Ranks come from the unfiltered section.
  const sectionAll = (id: string) => all.filter((i) => i.type !== "epic" && (id === "backlog" ? !i.sprint && !i.done : i.sprint === id)).sort((a, b) => a.rank - b.rank);
  const sectionName = (id: string) => (id === "backlog" ? "Backlog" : sprints.find((s) => s.id === id)?.name ?? "sprint");
  // Sprints of several spaces (a whole tracker): each says whose it is.
  const sprintSpace = (sp: Sprint) => (sprintSpaces.length > 1 ? spaceById(sp.space)?.name : undefined);
  const act = (id: string, fn: () => unknown) => withAccount(() => { fn(); focusIssueSoon(id); });
  const place = (i: Issue, sectionId: string, where: "top" | "bottom") => {
    const rest = sectionAll(sectionId).filter((x) => x.id !== i.id);
    const sprint = sectionId === "backlog" ? undefined : sectionId;
    const patch: Partial<Issue> = { sprint, rank: where === "top" ? rankBetween(undefined, rest[0]) : rankBetween(rest[rest.length - 1], undefined) };
    act(i.id, () => saveIssue(i, patch));
  };
  const actionsFor = (i: Issue, secId: string): MenuAction[] => {
    const rest = sectionAll(secId).filter((x) => x.id !== i.id);
    return [
      ...sections.filter((s) => s.id !== secId && (!s.sprint || s.sprint.space === i.space)).map((s) => ({ group: "Move to", label: sectionName(s.id), run: () => place(i, s.id, "bottom") })),
      { group: "Position", label: `Top of ${sectionName(secId)}`, disabled: !rest.length || rest[0].rank > i.rank, run: () => place(i, secId, "top") },
      { group: "Position", label: `Bottom of ${sectionName(secId)}`, disabled: !rest.length || rest[rest.length - 1].rank < i.rank, run: () => place(i, secId, "bottom") },
      ...transitionsFrom(trackerOf(i), i.status).map((t) => ({ group: "Transition", label: t.name, hint: `to ${stateOf(trackerOf(i), t.to)?.name ?? t.to}`, run: () => askTransition(i, [t]) })),
      ...(me && i.assignee !== me ? [{ group: "Assignee", label: "Assign to me", hint: "a", run: () => act(i.id, () => saveIssue(i, { assignee: me })) }] : []),
      ...(i.assignee ? [{ group: "Assignee", label: "Unassign", run: () => act(i.id, () => saveIssue(i, { assignee: undefined })) }] : []),
      { group: "Issue", label: selection.sel.has(i.id) ? "Deselect" : "Select for bulk change", hint: "x", run: () => selection.toggle(i.id) },
      { group: "Issue", label: "Open", hint: "↵", run: () => setQuery("selectedIssue", i.key, false) },
    ];
  };
  const onRowKey = (e: React.KeyboardEvent<HTMLElement>, i: Issue, list: Issue[]) => {
    if (commonIssueKeys(e, i, () => setQuery("selectedIssue", i.key, false)) || e.metaKey || e.ctrlKey || e.altKey) return;
    const rows = ".backlog-sections .bl-row";
    if (e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      const ix = list.findIndex((x) => x.id === i.id);
      if (e.key === "ArrowUp" && ix > 0) act(i.id, () => saveIssue(i, { rank: rankBetween(list[ix - 2], list[ix - 1]) }));
      if (e.key === "ArrowDown" && ix < list.length - 1) act(i.id, () => saveIssue(i, { rank: rankBetween(list[ix + 1], list[ix + 2]) }));
    } else if (e.key === "j" || e.key === "ArrowDown") { e.preventDefault(); moveFocus(e.currentTarget, rows, 1); }
    else if (e.key === "k" || e.key === "ArrowUp") { e.preventDefault(); moveFocus(e.currentTarget, rows, -1); }
    else if (e.key === "x" && writable) { e.preventDefault(); selection.toggle(i.id); }
  };
  const selected = all.filter((i) => selection.sel.has(i.id));

  return (
    <div className="page w-list backlog-page">
      <TrackerHead tracker={tracker} space={space} view="backlog"
        actions={writable && sprintSpaces.length > 0 && <button className="btn" onClick={() => setEditing("new")}><Icon name="plus" /> Create sprint</button>} />
      <LoadedNote data={data} />
      <div className="toolbar">
        <div className="search-box"><Icon name="search" /><input placeholder="Search backlog" value={text} onChange={(e) => setText(e.target.value)} aria-label="Search backlog" /></div>
        <button className={`btn btn-toggle ${showEpics ? "on" : ""}`} onClick={() => setShowEpics(!showEpics)} aria-pressed={showEpics}>Epics</button>
        {epicFilter && <button className="link-btn" onClick={() => setEpicFilter(null)}>Clear epic filter</button>}
      </div>
      <div className="backlog-layout">
        {showEpics && (
          <aside className="epic-panel">
            <div className="epic-panel-head">Epics</div>
            <button className={`epic-item ${epicFilter === null ? "sel" : ""}`} onClick={() => setEpicFilter(null)}>All issues</button>
            {epics.map((e) => {
              const kids = all.filter((i) => i.parent === e.id);
              const done = kids.filter((k) => k.done).length;
              return (
                <button key={e.id} className={`epic-item ${epicFilter === e.id ? "sel" : ""}`} onClick={() => setEpicFilter(epicFilter === e.id ? null : e.id)}>
                  <span className="epic-dot" style={{ background: epicColor(e.id).color }} />
                  <div className="epic-item-body">
                    <div className="ellipsis">{e.summary}</div>
                    <div className="progress" title={`${done} of ${kids.length} done`}><div style={{ width: `${kids.length ? (done / kids.length) * 100 : 0}%` }} /></div>
                    <div className="muted small">{done}/{kids.length} done · <span className="link-like" onClick={(ev) => { ev.stopPropagation(); setQuery("selectedIssue", e.key, false); }}>{e.key}</span></div>
                  </div>
                </button>
              );
            })}
            <button className={`epic-item ${epicFilter === "none" ? "sel" : ""}`} onClick={() => setEpicFilter("none")}>Issues without epic</button>
          </aside>
        )}
        <div className="backlog-sections">
          {sections.map((sec) => {
            const pts = sec.issues.reduce((a, i) => a + (i.points ?? 0), 0);
            const byCat = (c: "new" | "indeterminate" | "done") => sec.issues.filter((i) => (stateOf(trackerById(i.tracker), i.status)?.category ?? "new") === c).length;
            const over = drag?.over?.section === sec.id;
            const isCollapsed = collapsed[sec.id];
            return (
              <section key={sec.id} className={`bl-section ${over ? "drop-over" : ""}`}
                onDragOver={(e) => {
                  const id = drag?.id ?? dragId.current;
                  if (!id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  const rows = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(".bl-row:not(.dragging)")];
                  const index = rows.filter((el) => { const r = el.getBoundingClientRect(); return e.clientY > r.top + r.height / 2; }).length;
                  if (drag?.over?.section !== sec.id || drag.over.index !== index) setDrag({ id, over: { section: sec.id, index } });
                }}
                onDrop={(e) => { e.preventDefault(); drop(sec.id, sec.issues); }}>
                <div className="bl-head">
                  {writable && sec.issues.length > 0 && !isCollapsed && (
                    <SelectBox checked={sec.issues.every((i) => selection.sel.has(i.id))} label={`Select all ${sec.issues.length} in ${sectionName(sec.id)}`}
                      onToggle={() => { const ids = sec.issues.map((i) => i.id); const allOn = ids.every((id) => selection.sel.has(id)); selection.set(allOn ? [...selection.sel].filter((id) => !ids.includes(id)) : [...new Set([...selection.sel, ...ids])]); }} />
                  )}
                  <button className="icon-btn" onClick={() => setCollapsed({ ...collapsed, [sec.id]: !isCollapsed })} aria-label={isCollapsed ? "Expand" : "Collapse"}><span className={`chev ${isCollapsed ? "" : "open"}`}><Icon name="right" size={14} /></span></button>
                  <b>{sec.sprint ? sec.sprint.name : "Backlog"}</b>{sec.sprint && sprintSpace(sec.sprint) && <span className="muted small">{sprintSpace(sec.sprint)}</span>}
                  {sec.sprint?.state === "active" && <span className="lozenge lozenge-indeterminate">Active</span>}
                  {sec.sprint && (sec.sprint.start || sec.sprint.end) && <span className="muted small">{fmtDate(sec.sprint.start)} – {fmtDate(sec.sprint.end)}</span>}
                  <span className="muted small">({sec.issues.length} issue{sec.issues.length === 1 ? "" : "s"})</span>
                  <div className="grow" />
                  <span className="cat-counts" title="To do / in progress / done">
                    <span className="cnt cnt-new">{byCat("new")}</span><span className="cnt cnt-ip">{byCat("indeterminate")}</span><span className="cnt cnt-done">{byCat("done")}</span>
                  </span>
                  {pts > 0 && <span className="points" title="Story points">{pts}</span>}
                  {writable && sec.sprint?.state === "future" && !hasActive(sec.sprint.space) && <button className="btn btn-primary btn-sm" onClick={() => setEditing({ ...sec.sprint!, state: "active" })} disabled={!sec.issues.length}>Start sprint</button>}
                  {writable && sec.sprint?.state === "active" && <button className="btn btn-sm" onClick={() => setCompleting(sec.sprint!.id)}>Complete sprint</button>}
                  {writable && sec.sprint && <button className="icon-btn" title="Edit sprint" onClick={() => setEditing(sec.sprint!)}><Icon name="edit" size={14} /></button>}
                </div>
                {sec.sprint?.goal && !isCollapsed && <div className="bl-goal muted small">Goal: {sec.sprint.goal}</div>}
                {!isCollapsed && (
                  <div className="bl-rows">
                    {(() => {
                      let k = 0;
                      const out: React.ReactNode[] = [];
                      for (const i of sec.issues) {
                        const isDragged = i.id === drag?.id;
                        if (!isDragged) { if (over && drag!.over!.index === k) out.push(<div key="slot" className="drop-slot thin" />); k++; }
                        out.push(<Row key={i.id} issue={i} epic={i.parent ? epicMap.get(i.parent) : undefined} dragging={isDragged} draggable={writable} onDragStart={() => { dragId.current = i.id; setDrag({ id: i.id }); }} onDragEnd={() => { dragId.current = null; setDrag(null); }}
                          selected={writable ? selection.sel.has(i.id) : undefined} onSelect={(range) => selection.toggle(i.id, range)}
                          onKeyDown={(e) => onRowKey(e, i, sec.issues)} actions={writable ? () => actionsFor(i, sec.id) : undefined} />);
                      }
                      if (over && drag!.over!.index >= k) out.push(<div key="slot" className="drop-slot thin" />);
                      return out;
                    })()}
                    {!sec.issues.length && <div className="bl-empty muted">{sec.sprint ? "Plan a sprint by dragging issues here." : "Your backlog is empty."}</div>}
                    {writable && (sec.sprint ? spaceById(sec.sprint.space)?.key : createSpace) && <InlineCreate spaceKey={(sec.sprint ? spaceById(sec.sprint.space)?.key : createSpace)!} sprint={sec.sprint?.id} tracker={tracker} />}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
      {writable && <BulkBar issues={selected} onClear={selection.clear} />}
      {editing && <SprintEditor spaces={space ? [space] : sprintSpaces} sprint={editing === "new" ? undefined : editing} count={data.sprints.length} onClose={() => setEditing(null)} />}
      {completing && sprints.find((x) => x.id === completing) && <CompleteSprint sprint={sprints.find((x) => x.id === completing)!} onClose={() => setCompleting(null)} />}
    </div>
  );
}

function Row({ issue: i, epic, dragging, draggable, onDragStart, onDragEnd, selected, onSelect, onKeyDown, actions }: {
  issue: Issue; epic?: Issue; dragging: boolean; draggable: boolean; onDragStart: () => void; onDragEnd: () => void;
  selected?: boolean; onSelect: (range: boolean) => void; onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void; actions?: () => MenuAction[];
}) {
  return (
    <div className={`bl-item ${selected ? "selected" : ""}`}>
    {selected !== undefined && <SelectBox checked={selected} label={`Select ${i.key}`} onToggle={onSelect} />}
    <div className={`bl-row ${dragging ? "dragging" : ""}`} draggable={draggable} tabIndex={0} role="button" aria-label={`${i.key}: ${i.summary}`} data-issue-id={i.id}
      onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", i.key); onDragStart(); }}
      onDragEnd={onDragEnd}
      onClick={(e) => {
        // Shift-click extends a selection, Ctrl/Cmd-click toggles one; a plain click opens the issue.
        if (selected !== undefined && (e.shiftKey || e.metaKey || e.ctrlKey)) { e.preventDefault(); onSelect(e.shiftKey); return; }
        setQuery("selectedIssue", i.key, false);
      }}
      onKeyDown={onKeyDown}>
      <TypeIcon type={i.type} tracker={i.tracker} />
      <span className={`bl-key ${i.done ? "struck" : ""}`}>{i.key}</span>
      <span className="bl-summary ellipsis">{i.summary}</span>
      <span className="bl-tags">
        {i.labels.slice(0, 2).map((l) => <Label key={l} name={l} />)}
        {epic && <span className="epic-chip" style={epicColor(epic.id)}>{epic.summary}</span>}
      </span>
      <StatusLozenge issue={i} />
      <span className="points-cell">{i.points != null ? <span className="points">{i.points}</span> : null}</span>
      <PriorityIcon p={i.priority} />
      <Avatar id={i.assignee} size={24} />
    </div>
    {actions && <ActionMenu label={`Actions for ${i.key}`} actions={actions} />}
    </div>
  );
}

function InlineCreate({ spaceKey, sprint, tracker }: { spaceKey: string; sprint?: string; tracker?: Tracker }) {
  const [open, setOpen] = useState(false);
  const [v, setV] = useState("");
  const [busy, setBusy] = useState(false);
  if (!tracker) return null;
  if (!open) return <button className="bl-create" onClick={() => setOpen(true)}><Icon name="plus" /> Create issue</button>;
  const type = tracker.types.find((t) => t.pickable)?.code ?? tracker.types[0].code;
  return (
    <div className="bl-create-box">
      <TypeIcon type={type} tracker={tracker.id} />
      <input autoFocus placeholder="What needs to be done?" value={v} onChange={(e) => setV(e.target.value)} readOnly={busy}
        onKeyDown={async (e) => {
          if (e.key === "Escape") setOpen(false);
          if (e.key === "Enter" && v.trim() && !busy) {
            // Clear only once the issue exists, so a failed write keeps the text.
            setBusy(true);
            const created = await createIssue(spaceKey, { summary: v.trim(), sprint }, tracker.id);
            setBusy(false);
            if (created) setV("");
          }
        }}
        onBlur={() => !v.trim() && setOpen(false)} />
    </div>
  );
}

function SprintEditor({ spaces, sprint, count, onClose }: { spaces: Space[]; sprint?: Sprint; count: number; onClose: () => void }) {
  const [spaceId, setSpaceId] = useState(sprint?.space ?? spaces[0]?.id);
  const starting = sprint?.state === "active" && !sprint.start;
  const today = localDay();
  const twoWeeks = localDay(new Date(Date.now() + 14 * 864e5));
  const [name, setName] = useState(sprint?.name ?? `Sprint ${count + 1}`);
  const [goal, setGoal] = useState(sprint?.goal ?? "");
  const [start, setStart] = useState(sprint?.start?.slice(0, 10) ?? (sprint?.state === "active" ? today : ""));
  const [end, setEnd] = useState(sprint?.end?.slice(0, 10) ?? (sprint?.state === "active" ? twoWeeks : ""));
  const [busy, setBusy] = useState(false);
  const title = !sprint ? "Create sprint" : sprint.state === "active" && sprint.raw && !sprint.raw.extension?.some((e: any) => e.valueCode === "active") ? "Start sprint" : "Edit sprint";
  void starting;
  return (
    <Modal onClose={onClose} label={title} width={480}>
      <form onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const saved = await attempt("Could not save the sprint", () => saveSprint({ ...(sprint ?? { id: "", space: spaceId, state: "future" }), name, goal: goal || undefined, start: start || undefined, end: end || undefined } as Sprint));
        setBusy(false);
        if (saved) onClose();
      }}>
        <div className="modal-head"><h2>{title}</h2></div>
        <div className="modal-body form-grid">
          {!sprint && spaces.length > 1 && <>
            <label htmlFor="s-space">Space</label>
            <select id="s-space" className="input" value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>{spaces.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
          </>}
          <label htmlFor="s-name">Sprint name</label><input id="s-name" className="input" value={name} onChange={(e) => setName(e.target.value)} required />
          <label htmlFor="s-start">Start date</label><input id="s-start" className="input narrow" type="date" value={start} onChange={(e) => setStart(e.target.value)} />
          <label htmlFor="s-end">End date</label><input id="s-end" className="input narrow" type="date" value={end} onChange={(e) => setEnd(e.target.value)} />
          <label htmlFor="s-goal">Sprint goal</label><textarea id="s-goal" className="input" rows={3} value={goal} onChange={(e) => setGoal(e.target.value)} />
        </div>
        <div className="modal-foot"><FhirOnly><span className="muted small">Saved as a FHIR Basic resource</span></FhirOnly><div className="grow" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{title === "Start sprint" ? "Start" : "Save"}</button>
        </div>
      </form>
    </Modal>
  );
}
