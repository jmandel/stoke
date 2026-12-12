// Keyboard and touch alternatives to drag and drop: a "…" actions menu on cards and rows,
// j/k navigation, and the bulk-edit bar for multi-selected issues.
import React, { useEffect, useRef, useState } from "react";
import { PRIORITIES, backlogState, startState, stateOf, type Issue } from "../model";
import { bulkUpdate, canWrite, getState, requireAccount, saveIssue, toast, trackerById, trackerOf, useStore } from "../store";
import { Avatar, Icon, Picker, Popover, PriorityIcon, StatusLozenge, useUserOptions } from "../ui";
import { FhirOnly, showFhir } from "../settings";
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
  const [busy, setBusy] = useState<string | null>(null);
  if (!issues.length) return null;
  // A status changes only by a transition, with its form, one issue at a time: not in bulk.
  const spaces = [...new Set(issues.map((i) => i.space))];
  const oneSpace = spaces.length === 1 ? data[spaces[0]] : undefined;
  const sprints = (oneSpace?.sprints ?? []).filter((s) => s.state !== "closed");
  const labelsInSel = [...new Set(issues.flatMap((i) => i.labels))].sort();
  const allLabels = [...new Set(Object.values(data).flatMap((d) => [...d.issues.values()].flatMap((i) => i.labels)))].sort();
  const n = issues.length;
  const run = (what: string, change: (i: Issue) => Partial<Issue>) => withAccount(async () => {
    setBusy(what);
    try {
      const saved = await bulkUpdate(issues, change);
      if (saved) {
        toast(`Saved ${saved.length} issue${saved.length === 1 ? "" : "s"}${showFhir() ? " in one FHIR transaction" : ""} (${what})`, "success");
        onSaved?.(saved);
      }
    } finally { setBusy(null); }
  });
  return (
    <div className="bulk-bar" role="region" aria-label="Bulk change">
      <b className="nowrap">{n} selected</b>
      <Picker options={userOptions} onPick={(v) => run(`assignee → ${v ? getState().users.get(v)?.name ?? v : "Unassigned"}`, () => ({ assignee: v }))} className="btn btn-sm" width={300} title="Assign the selected issues">Assignee <Icon name="chevron" size={12} /></Picker>
      <Picker options={PRIORITIES.map((p) => ({ value: p.id, label: p.name, icon: <PriorityIcon p={p.id} /> }))} onPick={(p) => run(`priority → ${PRIORITIES.find((x) => x.id === p)!.name}`, () => ({ priority: p }))} search={false} className="btn btn-sm">Priority <Icon name="chevron" size={12} /></Picker>
      {oneSpace ? (
        <Picker options={[{ value: undefined as string | undefined, label: "Backlog (no sprint)" }, ...sprints.map((s) => ({ value: s.id as string | undefined, label: s.name, hint: s.state === "active" ? "active" : undefined }))]}
          onPick={(v) => run(`sprint → ${sprints.find((s) => s.id === v)?.name ?? "backlog"}`, () => ({ sprint: v }))}
          className="btn btn-sm">Sprint <Icon name="chevron" size={12} /></Picker>
      ) : <button className="btn btn-sm" disabled title="Sprints belong to one space; select issues from a single space">Sprint</button>}
      <Picker options={allLabels.map((l) => ({ value: l, label: l }))} onPick={(l) => run(`add label ${l}`, (i) => ({ labels: i.labels.includes(l) ? i.labels : [...i.labels, l] }))}
        onCreate={(t) => { const l = t.toLowerCase().replace(/\s+/g, "-"); run(`add label ${l}`, (i) => ({ labels: i.labels.includes(l) ? i.labels : [...i.labels, l] })); }} placeholder="Add a label…" className="btn btn-sm">+ Label</Picker>
      {labelsInSel.length > 0 && <Picker options={labelsInSel.map((l) => ({ value: l, label: l }))} onPick={(l) => run(`remove label ${l}`, (i) => ({ labels: i.labels.filter((x) => x !== l) }))} className="btn btn-sm">− Label</Picker>}
      {issues.some((i) => i.assignee !== me) && me && <button className="btn btn-sm" onClick={() => run("assignee → you", () => ({ assignee: getState().me }))}><Avatar id={me} size={18} title={false} /> Assign to me</button>}
      <div className="grow" />
      {busy ? <span className="muted small" role="status">Saving {n}…</span> : <FhirOnly><span className="muted small hide-sm">One transaction Bundle, a PATCH per issue</span></FhirOnly>}
      <button className="btn btn-sm" onClick={onClear}>Clear</button>
    </div>
  );
}
