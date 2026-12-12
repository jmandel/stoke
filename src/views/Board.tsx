// A tracker's board (/t/<KEY>/board, `?space=<KEY>` for one space): the columns are the tracker's
// (each column shows one or more of its workflow states; a drop lands in the column's first state),
// the cards its issues. A space with an active sprint shows only that sprint's issues. Moving a card
// to another column is a transition of the workflow: its form opens (one transition into that
// column), or a choice (several); a column no transition reaches refuses the drop.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { boardColumns, stateOf, transitionsFrom, type Issue, type Sprint, type Tracker } from "../model";
import { Link, setQuery } from "../router";
import { askTransition, attempt, canWrite, completeSprint, createIssue, loadSpace, moveIssue, saveIssue, spaceById, spaceData, trackerById, trackerSpaces, useStore } from "../store";
import { Avatar, Icon, Label, Modal, Picker, PriorityIcon, Spinner, StatusLozenge, TypeIcon, fmtDate, parseDate } from "../ui";
import { LoadedNote, TrackerHead, epicColor, useTrackerScope } from "./common";
import { ActionMenu, commonIssueKeys, focusIssueSoon, moveFocus, useListEntryKeys, withAccount, type MenuAction } from "./IssueActions";
import { FhirOnly } from "../settings";

type GroupBy = "none" | "assignee" | "epic";
/** Cards a column shows at most (per lane). */
const CARDS = 100;

/** The space a new issue made in a tracker view goes in: the filter's, or the tracker's only space. */
export function useCreateSpace(tracker: Tracker | undefined, spaceKey?: string): string | undefined {
  return useStore((s) => { if (spaceKey) return spaceKey; const using = tracker ? trackerSpaces(tracker.id, s) : []; return using.length === 1 ? using[0].key : undefined; });
}

export function Board({ trackerKey, spaceKey }: { trackerKey: string; spaceKey?: string }) {
  const { tracker: tr, space, data } = useTrackerScope(trackerKey, spaceKey);
  const me = useStore((s) => s.me);
  const users = useStore((s) => s.users);
  const canEdit = useStore(canWrite);
  const createSpace = useCreateSpace(tr, spaceKey);
  const writable = canEdit;
  const [text, setText] = useState("");
  const [who, setWho] = useState<string[]>([]);
  const [mine, setMine] = useState(false);
  const [recent, setRecent] = useState(false);
  const [types, setTypes] = useState<string[]>([]);
  const [groupBy, setGroupBy] = useState<GroupBy>(() => (localStorage.getItem("stoke.groupBy") as GroupBy) || "none");
  const [drag, setDrag] = useState<{ id: string; over?: { col: number; lane: string; index: number } } | null>(null);
  // Set synchronously in dragstart; React state lags a frame and early dragover events would be rejected.
  const dragId = useRef<string | null>(null);
  const [completing, setCompleting] = useState(false);
  useListEntryKeys(".board .card");

  const cols = tr ? boardColumns(tr) : [];
  const colOf = (i: Issue) => cols.findIndex((c) => c.states.some((s) => s.code === i.status));
  // A space with an active sprint shows that sprint's issues; one without shows all of them.
  const activeBySpace = new Map((data?.sprints ?? []).filter((s) => s.state === "active").map((s) => [s.space, s]));
  const active = activeBySpace.size === 1 ? [...activeBySpace.values()][0] : undefined;
  const all = data ? [...data.issues.values()] : [];
  const epics = new Map(all.filter((i) => i.type === "epic").map((e) => [e.id, e]));
  const inScope = all.filter((i) => i.type !== "epic" && colOf(i) >= 0 && (!activeBySpace.has(i.space) || i.sprint === activeBySpace.get(i.space)!.id));
  const assignees = [...new Set(inScope.map((i) => i.assignee).filter(Boolean) as string[])].sort((a, b) => (users.get(a)?.name ?? a).localeCompare(users.get(b)?.name ?? b));
  const visible = inScope.filter((i) =>
    (!text || i.summary.toLowerCase().includes(text.toLowerCase()) || i.key.toLowerCase().includes(text.toLowerCase())) &&
    (!who.length || who.includes(i.assignee ?? "none")) &&
    (!mine || i.assignee === me) &&
    (!recent || Date.now() - new Date(i.updated).getTime() < 7 * 864e5) &&
    (!types.length || types.includes(i.type)),
  );

  const lanes = useMemo(() => {
    if (groupBy === "none") return [{ id: "all", title: null as React.ReactNode, issues: visible }];
    const keyOf = (i: Issue) => (groupBy === "assignee" ? i.assignee ?? "none" : i.parent && epics.has(i.parent) ? i.parent : "none");
    const ids = [...new Set(visible.map(keyOf))].sort((a, b) => (a === "none" ? 1 : b === "none" ? -1 : 0));
    return ids.map((id) => ({
      id,
      title: groupBy === "assignee"
        ? <><Avatar id={id === "none" ? undefined : id} size={20} /> {id === "none" ? "Unassigned" : users.get(id)?.name}</>
        : id === "none" ? <>Issues without epic</> : <><TypeIcon type="epic" tracker={tr?.id} /> {epics.get(id)?.summary} <span className="muted">{epics.get(id)?.key}</span></>,
      issues: visible.filter((i) => keyOf(i) === id),
    }));
  }, [visible, groupBy, users]);

  if (!tr) return <div className="empty-state"><h2>No tracker {trackerKey}</h2><Link to="/">Go home</Link></div>;
  if (!data?.loaded) return <div className="page w-list board-page"><TrackerHead tracker={tr} space={space} view="board" /><Spinner /></div>;
  // Calendar days from today to the sprint's last day, both local.
  const daysLeft = active?.end ? Math.round((parseDate(active.end.slice(0, 10)).getTime() - new Date().setHours(0, 0, 0, 0)) / 864e5) : undefined;
  const header = (
    <TrackerHead tracker={tr} space={space} view="board"
      actions={active && writable && <button className="btn" onClick={() => setCompleting(true)}>Complete sprint</button>}>
      {active && (
        <div className="sprint-meta">
          <span><b>{active.name}</b>{activeBySpace.size === 1 && !space ? <span className="muted"> · {spaceById(active.space)?.name}</span> : null}</span>
          {active.goal && <span><b>Goal:</b> {active.goal}</span>}
          {active.end && <span className="chip"><Icon name="clock" size={14} /> {daysLeft! > 0 ? `${daysLeft} day${daysLeft === 1 ? "" : "s"} remaining` : daysLeft === 0 ? "Ends today" : `ended ${fmtDate(active.end)}`}</span>}
        </div>
      )}
    </TrackerHead>
  );

  /** The states column `c` shows: a move there keeps the issue's state if it is one of them, else is a transition into one. */
  const statesOf = (c: number) => cols[c].states.map((s) => s.code);
  const onDrop = (col: number, lane: string, laneIssues: Issue[]) => {
    const id = drag?.id ?? dragId.current;
    if (!id) return;
    const issue = data.issues.get(id);
    dragId.current = null;
    setDrag(null);
    if (!issue) return;
    const list = laneIssues.filter((i) => colOf(i) === col && i.id !== issue.id).sort((a, b) => a.rank - b.rank);
    const index = drag?.over?.index ?? list.length;
    const patch: Partial<Issue> = {};
    if (groupBy === "assignee" && (issue.assignee ?? "none") !== lane) patch.assignee = lane === "none" ? undefined : lane;
    if (groupBy === "epic" && (issue.parent ?? "none") !== lane) patch.parent = lane === "none" ? undefined : lane;
    moveIssue(issue, statesOf(col), list[index - 1], list[index], patch);
  };

  // Keyboard and menu alternatives to drag and drop.
  const colIssues = (c: number, except?: string) => inScope.filter((x) => colOf(x) === c && x.id !== except).sort((a, b) => a.rank - b.rank);
  const act = (id: string, fn: () => unknown) => withAccount(() => { fn(); focusIssueSoon(id); });
  const toColumn = (i: Issue, c: number) => act(i.id, () => moveIssue(i, statesOf(c), colIssues(c, i.id).at(-1), undefined));
  const actionsFor = (i: Issue): MenuAction[] => {
    const ci = colOf(i);
    const same = colIssues(ci, i.id);
    const out: MenuAction[] = transitionsFrom(tr, i.status).map((t) => ({ group: "Transition", label: t.name, hint: `to ${stateOf(tr, t.to)?.name ?? t.to}`, run: () => askTransition(i, [t]) }));
    out.push(
      { group: "Position", label: "Top of column", disabled: !same.length || same[0].rank > i.rank, run: () => act(i.id, () => moveIssue(i, [i.status], undefined, same[0])) },
      { group: "Position", label: "Bottom of column", disabled: !same.length || same[same.length - 1].rank < i.rank, run: () => act(i.id, () => moveIssue(i, [i.status], same[same.length - 1], undefined)) },
    );
    if (me && i.assignee !== me) out.push({ group: "Assignee", label: "Assign to me", hint: "a", run: () => act(i.id, () => saveIssue(i, { assignee: me })) });
    if (i.assignee) out.push({ group: "Assignee", label: "Unassign", run: () => act(i.id, () => saveIssue(i, { assignee: undefined })) });
    if (activeBySpace.has(i.space) && i.sprint) out.push({ group: "Sprint", label: "Move to backlog", run: () => withAccount(() => saveIssue(i, { sprint: undefined })) });
    for (const s of data.sprints.filter((s) => s.state === "future" && s.space === i.space)) out.push({ group: "Sprint", label: `Move to ${s.name}`, run: () => withAccount(() => saveIssue(i, { sprint: s.id })) });
    out.push({ group: "Issue", label: "Open", hint: "↵", run: () => setQuery("selectedIssue", i.key, false) });
    return out;
  };
  const onCardKey = (e: React.KeyboardEvent<HTMLElement>, i: Issue, laneIssues: Issue[]) => {
    if (commonIssueKeys(e, i, () => setQuery("selectedIssue", i.key, false)) || e.metaKey || e.ctrlKey || e.altKey) return;
    const el = e.currentTarget;
    const colSel = (c: number) => `.board .col[data-col="${c}"] .card`;
    const ci = colOf(i);
    const horiz = e.key === "ArrowLeft" || e.key === "ArrowRight";
    if (e.shiftKey && e.key.startsWith("Arrow") && writable) {
      // Shift+arrows move the card: across columns, or up and down within its column.
      e.preventDefault();
      if (horiz) { const to = ci + (e.key === "ArrowRight" ? 1 : -1); if (to >= 0 && to < cols.length) toColumn(i, to); return; }
      const list = laneIssues.filter((x) => colOf(x) === ci).sort((a, b) => a.rank - b.rank);
      const ix = list.findIndex((x) => x.id === i.id);
      if (e.key === "ArrowUp" && ix > 0) act(i.id, () => moveIssue(i, [i.status], list[ix - 2], list[ix - 1]));
      if (e.key === "ArrowDown" && ix < list.length - 1) act(i.id, () => moveIssue(i, [i.status], list[ix + 1], list[ix + 2]));
      return;
    }
    if (e.key === "j" || e.key === "ArrowDown") { e.preventDefault(); moveFocus(el, colSel(ci), 1); }
    else if (e.key === "k" || e.key === "ArrowUp") { e.preventDefault(); moveFocus(el, colSel(ci), -1); }
    else if (e.key === "n" || e.key === "p" || horiz) {
      e.preventDefault();
      const dir = e.key === "n" || e.key === "ArrowRight" ? 1 : -1;
      const y = el.getBoundingClientRect().top;
      for (let k = ci + dir; k >= 0 && k < cols.length; k += dir) {
        const cards = [...document.querySelectorAll<HTMLElement>(colSel(k))];
        if (!cards.length) continue;
        cards.sort((a, b) => Math.abs(a.getBoundingClientRect().top - y) - Math.abs(b.getBoundingClientRect().top - y))[0].focus();
        break;
      }
    }
  };
  const typeChoices = tr.types.filter((t) => t.pickable && t.code !== "epic");

  return (
    <div className="page w-list board-page">
      {header}
      <LoadedNote data={data} />
      <div className="toolbar">
        <div className="search-box"><Icon name="search" /><input placeholder="Search board" value={text} onChange={(e) => setText(e.target.value)} aria-label="Search board" /></div>
        <div className="avatar-stack" role="group" aria-label="Filter by assignee">
          {assignees.slice(0, 9).map((a) => (
            <button key={a} className={`avatar-toggle ${who.includes(a) ? "on" : ""}`} onClick={() => setWho(who.includes(a) ? who.filter((x) => x !== a) : [...who, a])} aria-pressed={who.includes(a)}>
              <Avatar id={a} size={30} />
            </button>
          ))}
          {assignees.length > 9 && (
            <Picker options={assignees.slice(9).map((a) => ({ value: a, label: users.get(a)?.name ?? a, icon: <Avatar id={a} size={20} title={false} /> }))} value={who} multi onPick={(a) => setWho(who.includes(a) ? who.filter((x) => x !== a) : [...who, a])} className="avatar-more">+{assignees.length - 9}</Picker>
          )}
        </div>
        <button className={`btn btn-toggle ${mine ? "on" : ""}`} onClick={() => setMine(!mine)} aria-pressed={mine}>Only my issues</button>
        <button className={`btn btn-toggle ${recent ? "on" : ""}`} onClick={() => setRecent(!recent)} aria-pressed={recent}>Recently updated</button>
        <Picker options={typeChoices.map((t) => ({ value: t.code, label: t.name, icon: <TypeIcon type={t.code} tracker={tr.id} /> }))} value={types} multi search={false} onPick={(t) => setTypes(types.includes(t) ? types.filter((x) => x !== t) : [...types, t])} className={`btn btn-toggle ${types.length ? "on" : ""}`}>
          Type{types.length ? ` (${types.length})` : ""} <Icon name="chevron" size={12} />
        </Picker>
        {(text || who.length || mine || recent || types.length) ? <button className="link-btn" onClick={() => { setText(""); setWho([]); setMine(false); setRecent(false); setTypes([]); }}>Clear filters</button> : null}
        <div className="grow" />
        <label className="muted small" htmlFor="groupby">Group by</label>
        <select id="groupby" className="select" value={groupBy} onChange={(e) => { setGroupBy(e.target.value as GroupBy); localStorage.setItem("stoke.groupBy", e.target.value); }}>
          <option value="none">None</option><option value="assignee">Assignee</option><option value="epic">Epic</option>
        </select>
      </div>

      <div className="board" style={{ ["--board-cols" as any]: cols.length }}>
        <div className="board-cols board-heads">
          {cols.map((c, k) => {
            const n = visible.filter((i) => colOf(i) === k).length;
            const done = c.states.every((s) => s.category === "done");
            return <div key={c.name} className="col-head">{c.name} <span className="count">{n}</span>{done && n > 0 && <span className="done-check">✓</span>}</div>;
          })}
        </div>
        {lanes.map((lane) => (
          <div key={lane.id} className="lane">
            {lane.title && <div className="lane-head">{lane.title} <span className="muted small">{lane.issues.length} issue{lane.issues.length === 1 ? "" : "s"}</span></div>}
            <div className="board-cols">
              {cols.map((c, ck) => {
                const items = lane.issues.filter((i) => colOf(i) === ck).sort((a, b) => a.rank - b.rank);
                // A column of a big mirrored space (thousands of open Jira issues) shows its first CARDS; the rest are a search away.
                const shown = items.slice(0, CARDS);
                const over = drag?.over?.col === ck && drag.over.lane === lane.id;
                return (
                  <div key={c.name} data-col={ck} className={`col ${over ? "drop-over" : ""}`}
                    onDragOver={(e) => {
                      const id = drag?.id ?? dragId.current;
                      if (!id) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      const cards = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(".card:not(.dragging)")];
                      const index = cards.filter((el) => { const r = el.getBoundingClientRect(); return e.clientY > r.top + r.height / 2; }).length;
                      if (drag?.over?.col !== ck || drag.over.index !== index || drag.over.lane !== lane.id) setDrag({ id, over: { col: ck, lane: lane.id, index } });
                    }}
                    onDrop={(e) => { e.preventDefault(); onDrop(ck, lane.id, lane.issues); }}>
                    {(() => {
                      let k = 0;
                      const out: React.ReactNode[] = [];
                      for (const i of shown) {
                        const isDragged = i.id === drag?.id;
                        if (!isDragged) { if (over && drag!.over!.index === k) out.push(<div key="slot" className="drop-slot" />); k++; }
                        out.push(<Card key={i.id} issue={i} epic={i.parent ? epics.get(i.parent) : undefined} parent={i.parent && !epics.has(i.parent) ? data.issues.get(i.parent) : undefined} draggable={writable} dragging={isDragged}
                          onDragStart={() => { dragId.current = i.id; setDrag({ id: i.id }); }} onDragEnd={() => { dragId.current = null; setDrag(null); }}
                          onKeyDown={(e) => onCardKey(e, i, lane.issues)} actions={writable ? () => actionsFor(i) : undefined} />);
                      }
                      if (over && drag!.over!.index >= k) out.push(<div key="slot" className="drop-slot" />);
                      return out;
                    })()}
                    {items.length > shown.length && (
                      <Link className="col-more small" to={`/issues?q=${encodeURIComponent(`tracker = ${tr.key}${space ? ` AND space = ${space.key}` : ""} AND status in (${c.states.map((s) => (/^[\w.-]+$/.test(s.name) ? s.name : `"${s.name}"`)).join(", ")}) ORDER BY updated DESC`)}`}>
                        {items.length - shown.length} more in Search
                      </Link>
                    )}
                    {ck === 0 && lane.id === lanes[0].id && writable && createSpace && <QuickCreate spaceKey={createSpace} tracker={tr} sprint={[...activeBySpace.values()].find((x) => spaceById(x.space)?.key === createSpace)?.id} />}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        {!visible.length && (
          <div className="empty-state">
            <h3>{inScope.length ? "No issues match these filters" : active ? "This sprint is empty" : "Nothing on the board yet"}</h3>
            <p className="muted">{inScope.length ? "Try clearing a filter." : active ? "Plan work into the sprint from the backlog." : ""}</p>
          </div>
        )}
      </div>
      {completing && active && <CompleteSprint sprint={active} onClose={() => setCompleting(false)} />}
    </div>
  );
}

export function Card({ issue: i, epic, parent, draggable, dragging, onDragStart, onDragEnd, onKeyDown, actions }: {
  issue: Issue; epic?: Issue; parent?: Issue; draggable: boolean; dragging: boolean; onDragStart: () => void; onDragEnd: () => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void; actions?: () => MenuAction[];
}) {
  const tr = useStore((s) => trackerById(i.tracker, s));
  // A done issue resolved otherwise than plainly (Won't do), or a column that holds several states: the lozenge says which.
  const st = stateOf(tr, i.status);
  const showStatus = (i.done && i.resolution && tr?.resolutions[0]?.code !== i.resolution) || (st?.column && st.column !== st.name);
  return (
    <div className="card-wrap">
    <div className={`card ${dragging ? "dragging" : ""} ${i.done ? "is-done" : ""}`} draggable={draggable} tabIndex={0} role="button"
      aria-label={`${i.key}: ${i.summary}`} data-issue-id={i.id}
      onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", i.key); onDragStart(); }}
      onDragEnd={onDragEnd}
      onClick={() => setQuery("selectedIssue", i.key, false)}
      onKeyDown={onKeyDown}>
      <div className="card-summary">{parent && <span className="card-parent" title={`Sub-task of ${parent.key}: ${parent.summary}`}>{parent.key} ›</span>}{i.summary}</div>
      {(epic || i.labels.length > 0) && (
        <div className="card-tags">
          {epic && <span className="epic-chip" style={epicColor(epic.id)}>{epic.summary}</span>}
          {i.labels.slice(0, 2).map((l) => <Label key={l} name={l} />)}
          {i.labels.length > 2 && <span className="muted small">+{i.labels.length - 2}</span>}
        </div>
      )}
      <div className="card-foot">
        <TypeIcon type={i.type} tracker={i.tracker} />
        <span className={`card-key ${i.done ? "struck" : ""}`}>{i.key}</span>
        {showStatus && <StatusLozenge issue={i} />}
        <div className="grow" />
        {i.points != null && <span className="points" title="Story points">{i.points}</span>}
        <PriorityIcon p={i.priority} />
        <Avatar id={i.assignee} size={24} />
      </div>
    </div>
    {actions && <ActionMenu label={`Actions for ${i.key}`} actions={actions} />}
    </div>
  );
}

function QuickCreate({ spaceKey, tracker, sprint }: { spaceKey: string; tracker: Tracker; sprint?: string }) {
  const [open, setOpen] = useState(false);
  const [v, setV] = useState("");
  const [busy, setBusy] = useState(false);
  if (!open) return <button className="quick-create" onClick={() => setOpen(true)}><Icon name="plus" /> Create issue</button>;
  const submit = async () => {
    if (!v.trim()) return setOpen(false);
    if (busy) return;
    setBusy(true);
    // Clear only once the issue exists, so a failed write keeps the text.
    const created = await createIssue(spaceKey, { summary: v.trim(), sprint }, tracker.id);
    setBusy(false);
    if (created) setV("");
  };
  return (
    <div className="quick-create-box">
      <textarea autoFocus rows={2} placeholder="What needs to be done?" value={v} onChange={(e) => setV(e.target.value)} readOnly={busy}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); } if (e.key === "Escape") setOpen(false); }}
        onBlur={() => { if (!v.trim()) setOpen(false); }} />
      <div className="muted small">{busy ? "Creating…" : `↵ to create in ${tracker.key} · Esc to cancel`}</div>
    </div>
  );
}

/** Close a sprint: its unfinished issues (of every tracker the space uses) move to a future sprint or the backlog. */
export function CompleteSprint({ sprint, onClose }: { sprint: Sprint; onClose: () => void }) {
  const spaceKey = useStore((s) => spaceById(sprint.space, s)?.key) ?? "";
  const data = useStore((s) => spaceData(s, sprint.space));
  useEffect(() => { if (spaceKey) loadSpace(spaceKey); }, [spaceKey]);
  const issues = [...(data?.issues.values() ?? [])].filter((i) => i.sprint === sprint.id && i.type !== "epic");
  const done = issues.filter((i) => i.done).length;
  const future = (data?.sprints ?? []).filter((s) => s.state === "future");
  const [dest, setDest] = useState<string>(future[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  return (
    <Modal onClose={onClose} label="Complete sprint" width={480}>
      <div className="modal-head"><h2>Complete {sprint.name}</h2></div>
      <div className="modal-body">
        <p>This sprint contains <b>{done} completed</b> and <b>{issues.length - done} open</b> issues.</p>
        {issues.length - done > 0 && (
          <label className="stack">Move open issues to
            <select className="select" value={dest} onChange={(e) => setDest(e.target.value)}>
              {future.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              <option value="">Backlog</option>
            </select>
          </label>
        )}
        <FhirOnly><p className="muted small">Open issues are moved in one FHIR transaction Bundle, each entry guarded with If-Match.</p></FhirOnly>
      </div>
      <div className="modal-foot"><div className="grow" />
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={async () => { setBusy(true); const ok = await attempt("Could not complete the sprint", () => completeSprint(spaceKey, sprint, dest || undefined).then(() => true)); setBusy(false); if (ok) onClose(); }}>{busy ? "Completing…" : "Complete sprint"}</button>
      </div>
    </Modal>
  );
}
