import { ArrowUpRight } from "lucide-react";
import { useRef, useState } from "react";
import type { Issue } from "../../src/model";
import { ApiError, nativeIssueFilter, read } from "../api";
import { useData } from "../useData";
import { Link, notify, useWorkspace } from "../workspace";
import { loadGroups, officialHome, type GroupForm } from "./reassignment";
import { noResponsibleGroup, triagePath } from "./query";
import { useDirectory } from "./useDirectory";

type Props = { issue: Issue; done?: (issue: Issue) => void };

export function ResponsibleGroup({ issue, done }: Props) {
  const { me, spaces, trackers } = useDirectory();
  const unit = issue.placement?.responsibleUnit;
  const home = officialHome(spaces, unit);
  const queue = !unit && !issue.done && nativeIssueFilter && trackers.find(t => t.id === issue.tracker);
  const path = unit ? "Organization/" + unit : "";
  const { data: name } = useData(path, async signal => {
    const org = await read(path, signal);
    if (org?.resourceType === "Organization" && org.id === unit && typeof org.name === "string") return org.name;
  });
  const label = unit ? name || home?.name || path : noResponsibleGroup;
  return (
    <>
      <div className="iq-responsible">
        <small>Responsible group</small>
        {home ? <Link to={"/s/" + home.key} title={"Open " + home.name + " home"}>{label} <ArrowUpRight aria-hidden /></Link>
          : queue ? <Link to={triagePath(queue.key)} title={"Show open " + queue.key + " issues without a responsible group"}>{label} <ArrowUpRight aria-hidden /></Link>
          : <strong>{label}</strong>}
      </div>
      {done && me && issue.versionId && (
        <ChangeGroup key={JSON.stringify([me, issue.id, issue.versionId])} issue={issue} done={done} />
      )}
    </>
  );
}

function ChangeGroup({ issue, done }: Required<Props>) {
  const { me, refresh } = useDirectory();
  const { data, error } = useData(issue.id, signal => loadGroups(issue, signal));
  const [form, open] = useState<GroupForm>();
  const [value, choose] = useState("");
  const [busy, saving] = useState(false);
  // Freeze the exact request on a lost reply, including its original key.
  const [retry, retain] = useState<ReturnType<GroupForm["begin"]>>();
  const button = useRef<HTMLButtonElement>(null);
  function close() {
    open(undefined);
    choose("");
    retain(undefined);
    requestAnimationFrame(() => button.current?.focus());
  }
  async function submit() {
    if (!form || busy || me !== useWorkspace.getState().me || !form.choices.has(value)) return;
    const save = retry ?? form.begin(value);
    saving(true);
    try {
      const next = await save();
      if (me !== useWorkspace.getState().me) return;
      if (!next) return retain(() => save);
      done(next);
      notify(value === "triage" ? "Cleared the responsible group for " + issue.key : issue.key + " assigned to " + form.choices.get(value));
      refresh();
    } catch (e) {
      if (me !== useWorkspace.getState().me) return;
      if (!(e instanceof ApiError) || e.status >= 500 || e.status === 408) return retain(() => save);
      close();
      notify(retry ? "Couldn’t confirm the earlier change. Check issue history."
        : [409, 412].includes(e.status) ? "The issue changed. Review the latest group before trying again."
        : "Couldn’t change the responsible group. " + e.message, "error");
      refresh();
    } finally {
      saving(false);
    }
  }

  if (!form) {
    if (error) return <span role="alert">Couldn’t load group choices. <button className="button small" onClick={refresh}>Retry</button></span>;
    return data ? (
      <button ref={button} className="button small" aria-label="Change responsible group" onClick={() => open(data)}>Change</button>
    ) : null;
  }
  return (
    <form className="iq-change-group" onSubmit={e => { e.preventDefault(); void submit(); }}
      onKeyDown={e => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        if (!busy && !retry) close();
      }}>
      <label>
        New responsible group
        <select className="input" autoFocus required disabled={busy || !!retry} value={value} onChange={e => choose(e.target.value)}>
          <option value="" disabled>Choose a destination</option>
          {Array.from(form.choices, ([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select>
      </label>
      <div className="iq-line">
        <button type="submit" className="button primary" disabled={busy || !value}>
          {busy ? "Saving…" : retry ? "Retry save" : "Save group"}
        </button>
        <button type="button" className="button quiet" disabled={busy} onClick={() => { close(); if (retry) refresh(); }}>
          {retry ? "Check issue" : "Cancel"}
        </button>
      </div>
      {retry
        ? <span role="alert">Couldn’t confirm the change. Retry the same save or check the latest issue.</span>
        : <small>The tracker, status, assignee and access stay the same.</small>}
    </form>
  );
}
