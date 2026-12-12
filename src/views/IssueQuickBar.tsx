import React, { useEffect, useState } from "react";
import { PRIORITIES, stateOf, statusLabel, transitionsFrom, type Issue } from "../model";
import { askTransition, trackerById, useStore } from "../store";
import { Avatar, Icon, Picker, PriorityIcon, StatusLozenge, UserName, useUserOptions } from "../ui";

/**
 * Phones only (hidden by CSS on wider screens): status, assignee and priority right under the
 * title, so they are not three screens down after the description.
 */
export function IssueQuickBar({ issue: i, save, writable }: { issue: Issue; save: (patch: Partial<Issue>) => unknown; writable: boolean }) {
  const me = useStore((s) => s.me);
  const tr = useStore((s) => trackerById(i.tracker, s));
  const userOptions = useUserOptions();
  if (!tr) return <div className="issue-quickbar" role="group" aria-label="Status and assignee"><StatusLozenge issue={i} /><span className="field-static"><Avatar id={i.assignee} size={24} title={false} /> <UserName id={i.assignee} /></span></div>;
  return (
    <div className="issue-quickbar" role="group" aria-label="Status, assignee and priority">
      <Picker options={transitionsFrom(tr, i.status).map((t) => ({ value: t.code, label: t.name, hint: `to ${stateOf(tr, t.to)?.name ?? t.to}` }))} onPick={(code: string) => askTransition(i, tr.transitions.filter((t) => t.code === code))} search={false} className={`status-btn cat-${stateOf(tr, i.status)?.category ?? "new"}`} title="Change status (a transition of the workflow)">
        {statusLabel(tr, i)} <Icon name="chevron" size={12} />
      </Picker>
      <Picker options={userOptions} value={i.assignee} onPick={(v) => save({ assignee: v })} className="field-btn qb-field" width={300} title="Assignee">
        <Avatar id={i.assignee} size={24} title={false} /> <span className="ellipsis"><UserName id={i.assignee} /></span>
      </Picker>
      <Picker options={PRIORITIES.map((p) => ({ value: p.id, label: p.name, icon: <PriorityIcon p={p.id} /> }))} value={i.priority} onPick={(v) => save({ priority: v })} search={false} className="field-btn qb-field" title="Priority">
        <PriorityIcon p={i.priority} /> {PRIORITIES.find((p) => p.id === i.priority)?.name}
      </Picker>
      {writable && i.assignee !== me && me && <button className="link-btn small" onClick={() => save({ assignee: me })}>Assign to me</button>}
    </div>
  );
}

/** True on phone-width screens (matches the 800px breakpoint in styles.css). */
export function useIsPhone() {
  const q = "(max-width: 800px)";
  const [phone, setPhone] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => setPhone(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return phone;
}
