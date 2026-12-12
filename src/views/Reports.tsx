import React, { useEffect, useState } from "react";
import { fhir } from "../fhir";
import { PRIORITIES, resolutionName, stateName, taskToIssue, typeName, type Issue, type Sprint } from "../model";
import { trackerById, useStore } from "../store";

/** Rows of a bar chart: issues counted by a name, most first. */
function counted(issues: Issue[], name: (i: Issue) => string, icon?: (i: Issue) => React.ReactNode) {
  const m = new Map<string, { n: number; first: Issue }>();
  for (const i of issues) { const k = name(i); const e = m.get(k); if (e) e.n++; else m.set(k, { n: 1, first: i }); }
  return [...m].sort((a, b) => b[1].n - a[1].n).map(([k, e]) => ({ label: icon ? <>{icon(e.first)} {k}</> : k, value: e.n }));
}
import { Avatar, PriorityIcon, Spinner, TypeIcon, fmtDate } from "../ui";
import { LoadedNote, TrackerHead, useTrackerScope } from "./common";
import { FhirOnly, useShowFhir } from "../settings";

// Theme colours (styles.css tokens), so the charts follow light and dark.
const INK = "var(--text)", MID = "var(--chart-bar)", LIGHT = "var(--blue-subtle-2)", GRID = "var(--border)", MUTED = "var(--text-subtlest)";

export function Reports({ trackerKey, spaceKey }: { trackerKey: string; spaceKey?: string }) {
  const { tracker, space, data } = useTrackerScope(trackerKey, spaceKey);
  const users = useStore((s) => s.users);
  if (!tracker) return null;
  if (!data?.loaded) return <div className="page w-list reports-page"><TrackerHead tracker={tracker} space={space} view="reports" /><Spinner /></div>;
  const issues = [...data.issues.values()].filter((i) => i.type !== "epic");
  const open = issues.filter((i) => !i.done);
  // A burndown needs one sprint: the only active one among the spaces in view.
  const actives = data.sprints.filter((s) => s.state === "active");
  const active = actives.length === 1 ? actives[0] : undefined;

  const byAssignee = [...open.reduce((m, i) => m.set(i.assignee ?? "", (m.get(i.assignee ?? "") ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const maxA = Math.max(1, ...byAssignee.map((x) => x[1]));

  return (
    <div className="page w-list reports-page">
      <TrackerHead tracker={tracker} space={space} view="reports" />
      <LoadedNote data={data} />
      <div className="report-grid">
        <div className="report-card wide">
          <h3>Sprint burndown {active && <span className="muted small">· {active.name}</span>}</h3>
          {active ? <Burndown sprint={active} issues={issues.filter((i) => i.sprint === active.id)} /> : <p className="muted">{actives.length ? "Several spaces have an active sprint: choose a space." : "No active sprint."}</p>}
        </div>
        <div className="report-card wide">
          <h3>Created vs resolved <span className="muted small">· last 12 weeks</span></h3>
          <CreatedResolved issues={issues} />
        </div>
        <div className="report-card">
          <h3>Status</h3>
          <Bars rows={counted(issues, (i) => stateName(trackerById(i.tracker), i.status))} />
        </div>
        <div className="report-card">
          <h3>Resolutions <span className="muted small">· resolved issues<FhirOnly>, by statusReason</FhirOnly></span></h3>
          <Bars rows={counted(issues.filter((i) => i.resolution), (i) => resolutionName(trackerById(i.tracker), i.resolution)!)} />
        </div>
        <div className="report-card">
          <h3>Open issues by type</h3>
          <Bars rows={counted(open, (i) => typeName(trackerById(i.tracker), i.type), (i) => <TypeIcon type={i.type} tracker={i.tracker} />)} />
        </div>
        <div className="report-card">
          <h3>Open issues by priority</h3>
          <Bars rows={PRIORITIES.map((p) => ({ label: <><PriorityIcon p={p.id} /> {p.name}</>, value: open.filter((i) => i.priority === p.id).length }))} />
        </div>
        <div className="report-card">
          <h3>Workload <span className="muted small">· open issues by assignee</span></h3>
          {byAssignee.map(([id, n]) => (
            <div key={id} className="bar-row">
              <span className="bar-label"><Avatar id={id || undefined} size={20} /> {id ? users.get(id)?.name ?? id : "Unassigned"}</span>
              <span className="bar-track"><span className="bar-fill" style={{ width: `${(n / maxA) * 100}%` }} /></span>
              <span className="bar-val">{n}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Bars({ rows }: { rows: { label: React.ReactNode; value: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div>
      {rows.map((r, ix) => (
        <div key={ix} className="bar-row">
          <span className="bar-label">{r.label}</span>
          <span className="bar-track"><span className="bar-fill" style={{ width: `${(r.value / max) * 100}%` }} /></span>
          <span className="bar-val">{r.value}</span>
        </div>
      ))}
    </div>
  );
}

function CreatedResolved({ issues }: { issues: Issue[] }) {
  const weeks = 12;
  const start = new Date(Date.now() - weeks * 7 * 864e5);
  const bucket = (iso?: string) => (iso ? Math.floor((new Date(iso).getTime() - start.getTime()) / (7 * 864e5)) : -1);
  const created = Array(weeks).fill(0), resolved = Array(weeks).fill(0);
  for (const i of issues) {
    const c = bucket(i.created); if (c >= 0 && c < weeks) created[c]++;
    if (i.done) { const r = bucket(i.resolved); if (r >= 0 && r < weeks) resolved[r]++; }
  }
  const W = 720, H = 200, pad = { l: 32, b: 28, t: 18, r: 8 };
  const max = Math.max(1, ...created, ...resolved);
  const bw = (W - pad.l - pad.r) / weeks;
  const y = (v: number) => H - pad.b - (v / max) * (H - pad.b - pad.t);
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Issues created and resolved per week">
        {[0, 0.5, 1].map((f) => <g key={f}><line x1={pad.l} x2={W - pad.r} y1={y(max * f)} y2={y(max * f)} stroke={GRID} /><text x={pad.l - 6} y={y(max * f) + 4} textAnchor="end" fontSize="11" fill={MUTED}>{Math.round(max * f)}</text></g>)}
        {created.map((c, k) => {
          const x = pad.l + k * bw;
          const wk = new Date(start.getTime() + k * 7 * 864e5);
          return (
            <g key={k}>
              <rect x={x + bw * 0.12} y={y(c)} width={bw * 0.36} height={H - pad.b - y(c)} fill={LIGHT} stroke={MID}><title>{c} created</title></rect>
              <rect x={x + bw * 0.5} y={y(resolved[k])} width={bw * 0.36} height={H - pad.b - y(resolved[k])} fill={INK}><title>{resolved[k]} resolved</title></rect>
              {k % 2 === 0 && <text x={x + bw / 2} y={H - 8} textAnchor="middle" fontSize="11" fill={MUTED}>{wk.toLocaleDateString(undefined, { month: "short", day: "numeric" })}</text>}
            </g>
          );
        })}
      </svg>
      <div className="legend"><span><i style={{ background: LIGHT, border: `1px solid ${MID}` }} /> Created ({created.reduce((a, b) => a + b, 0)})</span><span><i style={{ background: INK }} /> Resolved ({resolved.reduce((a, b) => a + b, 0)})</span></div>
    </div>
  );
}

/**
 * Remaining story points per day, rebuilt from Task version history:
 * GET Task/_history?_since=<sprint start> gives every version written during the sprint.
 */
function Burndown({ sprint, issues }: { sprint: Sprint; issues: Issue[] }) {
  const fhirOn = useShowFhir();
  const [versions, setVersions] = useState<Issue[] | null>(null);
  const startIso = sprint.start ?? new Date(Date.now() - 14 * 864e5).toISOString();
  useEffect(() => {
    (async () => {
      const out: Issue[] = [];
      let b = await fhir("GET", `Task/_history?_since=${encodeURIComponent(new Date(startIso).toISOString())}&_count=500`);
      for (let page = 0; page < 10; page++) {
        for (const e of b.entry || []) if (e.resource) out.push(taskToIssue(e.resource));
        const next = b.link?.find((l: any) => l.relation === "next")?.url;
        if (!next) break;
        b = await fhir("GET", next.replace(/^.*?\/fhir\/?/, ""));
      }
      setVersions(out);
    })().catch(() => setVersions([]));
  }, [sprint.id]);
  if (!versions) return <Spinner />;

  const start = new Date(startIso.slice(0, 10) + "T00:00:00");
  const end = new Date((sprint.end ?? new Date(start.getTime() + 14 * 864e5).toISOString()).slice(0, 10) + "T23:59:59");
  const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / 864e5));
  const today = Math.min(days, Math.floor((Date.now() - start.getTime()) / 864e5));
  const pts = (i: Issue) => i.points ?? 1;
  // Per issue: its versions within the sprint in time order; before the first one, assume the first version's state.
  const hist = new Map<string, Issue[]>();
  for (const v of versions) hist.set(v.id, [...(hist.get(v.id) ?? []), v]);
  for (const list of hist.values()) list.sort((a, b) => (a.raw?.meta?.lastUpdated ?? "").localeCompare(b.raw?.meta?.lastUpdated ?? ""));
  const ids = new Set([...issues.map((i) => i.id), ...[...hist.entries()].filter(([, l]) => l.some((v) => v.sprint === sprint.id)).map(([id]) => id)]);
  const current = new Map(issues.map((i) => [i.id, i]));
  const stateAt = (id: string, t: number): Issue | undefined => {
    const list = hist.get(id);
    if (!list) return current.get(id);
    let s = list[0];
    for (const v of list) if (new Date(v.raw.meta.lastUpdated).getTime() <= t) s = v;
    return s;
  };
  const remaining: number[] = [];
  for (let d = 0; d <= today; d++) {
    const t = start.getTime() + (d + 1) * 864e5 - 1;
    let r = 0;
    for (const id of ids) { const s = stateAt(id, t); if (s && s.sprint === sprint.id && !s.done && s.type !== "epic") r += pts(s); }
    remaining.push(r);
  }
  const W = 720, H = 220, pad = { l: 36, b: 28, t: 14, r: 12 };
  const max = Math.max(1, ...remaining);
  const x = (d: number) => pad.l + (d / days) * (W - pad.l - pad.r);
  const y = (v: number) => H - pad.b - (v / max) * (H - pad.b - pad.t);
  const path = remaining.map((v, d) => `${d ? "L" : "M"}${x(d)},${y(d ? remaining[d - 1] : v)} L${x(d)},${y(v)}`).join(" ");
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Sprint burndown">
        {[0, 0.5, 1].map((f) => <g key={f}><line x1={pad.l} x2={W - pad.r} y1={y(max * f)} y2={y(max * f)} stroke={GRID} /><text x={pad.l - 6} y={y(max * f) + 4} textAnchor="end" fontSize="11" fill={MUTED}>{Math.round(max * f)}</text></g>)}
        <line x1={x(0)} y1={y(remaining[0] ?? 0)} x2={x(days)} y2={y(0)} stroke={MUTED} strokeDasharray="5 5" />
        <path d={path} fill="none" stroke={INK} strokeWidth="2.5" />
        {remaining.map((v, d) => <circle key={d} cx={x(d)} cy={y(v)} r="3" fill={INK}><title>Day {d + 1}: {v} points remaining</title></circle>)}
        <text x={x(0)} y={H - 8} fontSize="11" fill={MUTED}>{fmtDate(start.toISOString())}</text>
        <text x={x(days)} y={H - 8} fontSize="11" fill={MUTED} textAnchor="end">{fmtDate(end.toISOString())}</text>
        {today < days && <line x1={x(today)} x2={x(today)} y1={pad.t} y2={H - pad.b} stroke={MID} />}
      </svg>
      <div className="legend"><span><i className="line-solid" /> Remaining points ({remaining[remaining.length - 1] ?? 0} now)</span><span><i className="line-dashed" /> Guideline</span><span className="muted small">{fhirOn ? <>{versions.length} Task versions read from <code>Task/_history?_since=…</code>; u</> : "U"}nestimated issues count as 1 point</span></div>
    </div>
  );
}
