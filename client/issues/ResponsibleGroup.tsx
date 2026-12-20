import { ArrowUpRight } from "lucide-react";
import { useRef, useState } from "react";
import { buildUnitPatch } from "../../src/issueJsonPatch";
import { taskToIssue, type Issue, type Space } from "../../src/model";
import { ApiError, nativeIssueFilter, read, write } from "../api";
import { officialHome } from "../officialHome";
import { useData } from "../useData";
import { Link, notify, useWorkspace } from "../workspace";
import { governingSpace, reassignmentAccess } from "./issueAccess";
import { noResponsibleGroup, triagePath } from "./query";
import { guard } from "./transition";
import { useDirectory } from "./useDirectory";

export function groupHistory(issue: Issue, spaces: Space[]) {
  const unit = issue.placement?.responsibleUnit;
  return unit ? officialHome(spaces, unit)?.name || "Organization/" + unit : noResponsibleGroup;
}

type Props = { issue: Issue; done?: (issue: Issue) => void };

export function ResponsibleGroup({ issue, done }: Props) {
  const { me, spaces, trackers } = useDirectory();
  const unit = issue.placement?.responsibleUnit;
  const home = officialHome(spaces, unit);
  const tracker = trackers.find((t) => t.id === issue.tracker);
  const queue = !unit && !issue.done && nativeIssueFilter && tracker;
  const path = unit ? "Organization/" + unit : "";
  const { data: name } = useData(path, async (signal) => {
    const org = await read(path, signal);
    if (org?.resourceType === "Organization" && org.id === unit && typeof org.name === "string") return org.name;
  });
  const label = unit ? name || home?.name || path : noResponsibleGroup;
  const access = reassignmentAccess(governingSpace(spaces, issue), tracker, me, issue);
  return (
    <>
      <div className="iq-responsible">
        <small>Responsible group</small>
        {home ? (
          <Link to={"/s/" + home.key} title={"Open " + home.name + " home"}>
            {label} <ArrowUpRight aria-hidden />
          </Link>
        ) : queue ? (
          <Link to={triagePath(queue.key)} title={"Show open " + queue.key + " issues without a responsible group"}>
            {label} <ArrowUpRight aria-hidden />
          </Link>
        ) : (
          <strong>{label}</strong>
        )}
      </div>
      {done && me && issue.versionId && access.canReassign && (
        <ChangeGroup
          key={JSON.stringify([me, issue.id, issue.versionId])}
          issue={issue}
          done={done}
          destinations={access.destinations}
          canClear={access.canClearUnit}
        />
      )}
    </>
  );
}

function ChangeGroup({
  issue,
  done,
  destinations,
  canClear,
}: Required<Props> & { destinations: { reference: string; display: string }[]; canClear: boolean }) {
  const { me, refresh } = useDirectory();
  const [open, setOpen] = useState(false);
  const [value, choose] = useState("");
  const [busy, saving] = useState(false);
  const [retryKey, setRetryKey] = useState<string>();
  const button = useRef<HTMLButtonElement>(null);

  const choices = new Map<string, string>(destinations.map((d) => [d.reference, d.display]));
  if (canClear && issue.placement?.responsibleUnit) choices.set("triage", "Clear responsible group (No responsible group)");

  function close() {
    setOpen(false);
    choose("");
    setRetryKey(undefined);
    requestAnimationFrame(() => button.current?.focus());
  }

  async function submit() {
    if (busy || me !== useWorkspace.getState().me || !choices.has(value)) return;
    const key = retryKey ?? crypto.randomUUID();
    const nextUnit = value === "triage" ? undefined : value;
    const ops = buildUnitPatch(issue.raw, nextUnit);
    if (!ops.length) return close();
    saving(true);
    try {
      const updated = await write("PATCH", "Task/" + issue.id, ops, { ...guard(issue), "Idempotency-Key": key });
      if (me !== useWorkspace.getState().me) return;
      if (updated?.resourceType !== "Task" || updated.id !== issue.id) {
        setRetryKey(key);
        return;
      }
      done(taskToIssue(updated));
      notify(
        value === "triage"
          ? "Cleared the responsible group for " + issue.key
          : issue.key + " assigned to " + choices.get(value),
      );
      close();
      refresh();
    } catch (e) {
      if (me !== useWorkspace.getState().me) return;
      if (!(e instanceof ApiError) || e.status >= 500 || e.status === 408) {
        setRetryKey(key);
        return;
      }
      close();
      notify(
        retryKey
          ? "Couldn’t confirm the earlier change. Check issue history."
          : [409, 412].includes(e.status)
            ? "The issue changed. Review the latest group before trying again."
            : "Couldn’t change the responsible group. " + e.message,
        "error",
      );
      refresh();
    } finally {
      saving(false);
    }
  }

  if (!open) {
    return (
      <button ref={button} className="button small" aria-label="Change responsible group" onClick={() => setOpen(true)}>
        Change
      </button>
    );
  }
  return (
    <form
      className="iq-change-group"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        if (!busy && !retryKey) close();
      }}
    >
      <label>
        New responsible group
        <select
          className="input"
          autoFocus
          required
          disabled={busy || !!retryKey}
          value={value}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="" disabled>
            Choose a destination
          </option>
          {Array.from(choices, ([k, label]) => (
            <option value={k} key={k}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <div className="iq-line">
        <button type="submit" className="button primary" disabled={busy || !value}>
          {busy ? "Saving…" : retryKey ? "Retry save" : "Save group"}
        </button>
        <button
          type="button"
          className="button quiet"
          disabled={busy}
          onClick={() => {
            close();
            if (retryKey) refresh();
          }}
        >
          {retryKey ? "Check issue" : "Cancel"}
        </button>
      </div>
      {retryKey ? (
        <span role="alert">Couldn’t confirm the change. Retry the same save or check the latest issue.</span>
      ) : (
        <small>The tracker, status, assignee and access stay the same.</small>
      )}
    </form>
  );
}
