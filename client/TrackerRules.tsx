import React, { useState } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import {
  decodeTrackerRules, type TrackerRef, type TrackerReview, type TrackerRule, type TrackerRules,
} from "../src/community/trackerRules";
import { read } from "./api";
import { useSnapshot } from "./useData";
import { useListFilters } from "./useListFilters";
import { Link } from "./workspace";
import { PageLoading } from "./PageLoading";

const count = (n: number, label: string) => n + " " + label + (n === 1 ? "" : "s");
const day = (value: string) => new Date(value).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" });

function Person({ person }: { person: TrackerRef }) {
  return person.active ? <Link to={"/people/" + person.reference.slice("Practitioner/".length)}>{person.name}</Link>
    : <span>{person.name} (inactive)</span>;
}

function People({ people }: { people: TrackerRef[] }) {
  return <div className="tr-people">{people.map(person => <Person key={person.reference} person={person} />)}</div>;
}

function Roster({ groups, appointments }: { groups: TrackerRef[]; appointments: TrackerRules["appointments"] }) {
  const [gaps, setGaps] = useState(false);
  const entries = groups.map(group => ({
    group, chairs: appointments.filter(a => a.group.reference === group.reference),
  })).sort((a, b) => a.group.name.localeCompare(b.group.name));
  const missing = entries.filter(({ group, chairs }) => group.active && !chairs.length);
  return (
    <>
      <div className="tr-roster">
        <strong>Eligible groups</strong>
        {missing.length > 0 && <label>
          <input type="checkbox" checked={gaps} onChange={e => setGaps(e.target.checked)} />
          No verified chair ({missing.length})
        </label>}
      </div>
      <small>Stoke checks current appointments through the dates shown in UTC. A missing appointment means Stoke has no verified chair on file.</small>
      {(gaps ? missing : entries).map(({ group, chairs }) => (
        <div className="tr-group" key={group.reference}>
          <strong>{group.name}</strong>
          <div>
            {!group.active ? "Inactive group" : !chairs.length ? "No verified chair" : chairs.map(a => (
              <div key={a.reference}>
                <Person person={a.person} /> · {a.role === "chair" ? "Chair" : "Co-chair"} · <time dateTime={a.end}>{day(a.end)}</time>
              </div>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

function audience(rule: TrackerRule, intake: boolean) {
  if (!rule.supported) return "Unavailable for this workflow";
  if (rule.action === "create-issue" && !intake) return "Filing turned off for this site";
  if (rule.state !== "enabled")
    return { disabled: "Policy disabled", missing: "No policy configured", invalid: "Invalid policy" }[rule.state];
  const who = [
    rule.signedIn && "Any active participant",
    rule.people.length > 0 && count(rule.people.filter(p => p.active).length, "named participant"),
    rule.groups.length > 0 && (rule.mode === "any-eligible-chair" ? "Chairs of any eligible group" : "Chairs of the responsible group"),
    rule.allowAssignee && "the issue assignee",
  ];
  return who.filter(Boolean).join(" or ");
}

function Review({ tracker, data }: { tracker: TrackerReview; data: TrackerRules }) {
  const { params, search } = useListFilters();
  const rows = [...tracker.rules];
  const priority = ["create-issue", "edit-issue", "reassign", "triage"];
  const rank = (rule: TrackerRule) => priority.includes(rule.action) ? priority.indexOf(rule.action) : priority.length;
  rows.sort((a,b) => rank(a) - rank(b));
  return <>
    <p className="tr-intro">Only trackers you can read are shown. Select an action to review named participants and current chairs, including co-chairs. Tracker access and workflow status still apply.</p>
    {rows.map(rule => {
      const open = params.get("action") === rule.action;
      const isTriage = rule.action === "triage";
      const activeGroups = rule.groups.filter(g => g.active);
      const expandable = !!(rule.reference || rule.groups.length || rule.people.length || isTriage);
      const summary = <>
        <strong>{rule.label}</strong>
        <span>{isTriage && rule.supported && rule.state === "enabled" ? <>
          Already assigned · {audience(rule, data.intakeEnabled)}
          <small>First assignment · {count(tracker.firstChairs.length + tracker.firstNamed.length, "eligible participant")}</small>
        </> : audience(rule, data.intakeEnabled)}</span>
        <small>{activeGroups.length > 0 && count(activeGroups.length, "group")}</small>
        {expandable && <ChevronDown size={16} aria-hidden />}
      </>;
      return <section className="tr-action" key={rule.action}>
        {expandable ? (
          <button className="tr-summary" aria-expanded={open} onClick={() =>
            search("", { tracker: tracker.key, action: open ? "" : rule.action })}>
            {summary}
          </button>
        ) : <div className="tr-summary">{summary}</div>}
        {open && expandable && <div className="tr-detail">
          {rule.reference && <small>{rule.reference} · Version {rule.version} · {rule.state}</small>}
          {rule.people.length > 0 && <>
            <strong>Named participants</strong>
            <People people={rule.people} />
            {rule.directOnly && <p>These grants apply only when acting directly. Agents cannot use them.</p>}
          </>}
          {rule.action === "edit-issue" && rule.state === "enabled" && <>
            {rule.people.length > 0 && <p>Named editors can edit issues with or without a responsible group.</p>}
            {rule.groups.length > 0 && <p>{rule.mode === "any-eligible-chair"
              ? "Eligible chairs can also edit unassigned issues."
              : "Chairs can edit issues assigned to their own group."}</p>}
          </>}
          {rule.action === "reassign" && rule.state === "enabled" && <p>{rule.triage
            ? rule.mode === "assigned-unit"
              ? "Named participants can assign or clear a group. Chairs can transfer an issue from their own group."
              : "Participants with this permission can assign, change or clear the responsible group."
            : "Only issues with an existing responsible group can move to another group."}</p>}
          {isTriage && <div className="tr-first">
            <strong>First assignment during triage</strong>
            {tracker.firstAssignment.length ? <>
              <p>Requires both routing and triage permission. {rule.mode === "assigned-unit" && "Anyone relying on a chair appointment for triage must represent the destination group."}</p>
              {tracker.firstNamed.length > 0 && <>
                <strong>With a named grant</strong>
                <People people={tracker.firstNamed} />
              </>}
              {tracker.firstChairs.length > 0 && <>
                <strong>Through chair appointments</strong>
                <People people={tracker.firstChairs} />
              </>}
              {!tracker.firstNamed.length && !tracker.firstChairs.length && <p>No active participant qualifies.</p>}
              <details>
                <summary>{count(tracker.firstAssignment.length, "possible destination")}</summary>
                {tracker.firstAssignment.map(g => <div key={g.reference}>{g.name}</div>)}
              </details>
            </> : <p>No shared destination is available under the routing and triage policies.</p>}
          </div>}
          {rule.groups.length > 0 && <Roster groups={rule.groups} appointments={data.appointments} />}
        </div>}
      </section>;
    })}
    {!rows.length && <p>No supported actions for this tracker.</p>}
  </>;
}

export function TrackerRuleAdmin() {
  const [revision, update] = useState(0);
  const { params, search } = useListFilters();
  const key = params.get("tracker");
  const { data, error } = useSnapshot("tracker-rules/" + revision, async signal =>
    decodeTrackerRules(await read("Basic/$tracker-rules", signal)));
  const reload = () => update(n => n + 1);
  if (error) return <p role="alert">{error} <button className="button" onClick={reload}>Retry</button></p>;
  if (!data) return <PageLoading />;
  if (!data.trackers.length) return <p>No trackers available to review.</p>;
  const selected = key ? data.trackers.find(t => t.key === key)
    : data.trackers.find(t => t.rules.some(r => r.state === "enabled" && r.supported)) ?? data.trackers[0];
  return <section className="tr-review" aria-label="Tracker rules">
    <div className="tr-tools">
      <select className="input" aria-label="Tracker" value={selected?.key ?? ""}
        onChange={e => search("", { tracker: e.target.value, action: "" })}>
        {!selected && <option disabled value="">Choose a tracker</option>}
        {data.trackers.map(t => <option key={t.reference} value={t.key}>{t.key}{t.key !== t.name && " · " + t.name}</option>)}
      </select>
      <small>As of {new Date(data.asOf).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</small>
      <button className="button" onClick={reload}><RefreshCw size={15}/> Refresh</button>
    </div>
    {selected ? <Review key={selected.reference} tracker={selected} data={data} />
      : <p role="status">This tracker is unavailable. Choose another tracker to review.</p>}
  </section>;
}
