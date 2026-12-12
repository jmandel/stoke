// A tracker's page (/t/<KEY>): what the tracker is (key prefix, source), the spaces that use it (each
// with its board for this tracker), the workflow and field set it uses (shared; their own pages under
// /workflows), and its newest issues. A tracker is changed through FHIR (PUT Basic/<id>, held to the
// proxy's rules).
import React, { useEffect, useState } from "react";
import { fhir } from "../fhir";
import { taskToIssue, type Issue } from "../model";
import { Link, setQuery } from "../router";
import { trackerByKey, useStore } from "../store";
import { Avatar, Spinner, StatusLozenge, TypeIcon } from "../ui";
import { PageHeader } from "./kit/PageHeader";
import { spaceHome, spaceUrl } from "./common";

export function TrackerPage({ trackerKey }: { trackerKey: string }) {
  const tr = useStore((s) => trackerByKey(trackerKey, s));
  const loaded = useStore((s) => s.spacesLoaded);
  const spaces = useStore((s) => s.spaces);
  const [issues, setIssues] = useState<{ rows: Issue[]; total?: number } | null>(null);
  useEffect(() => {
    if (!tr) return;
    setIssues(null);
    fhir("GET", `Task?tracker=Basic/${tr.id}&_sort=-_lastUpdated&_count=25&_total=accurate`)
      .then((b) => setIssues({ rows: (b.entry || []).map((e: any) => taskToIssue(e.resource)), total: b.total }))
      .catch(() => setIssues({ rows: [] }));
  }, [tr?.id]);
  if (!loaded) return <div className="center-fill"><Spinner /></div>;
  if (!tr) return <div className="empty-state"><h2>No tracker {trackerKey}</h2><Link to="/">Go home</Link></div>;
  const using = spaces.filter((s) => s.trackers.includes(tr.id));
  const search = `/issues?q=${encodeURIComponent(`tracker = ${tr.key} ORDER BY updated DESC`)}`;
  return (
    <div className="page w-list tracker-page">
      <PageHeader title={<h1>{tr.name}</h1>} fhir={`Basic/${tr.id}`} link={`/t/${tr.key}`} />
      <dl className="facts">
        <dt>Key prefix</dt><dd className="mono">{tr.key}-<span className="muted">n</span> <span className="muted small">(last {tr.counter || "none yet"})</span></dd>
        {tr.source && <><dt>Source</dt><dd><a href={tr.source} target="_blank" rel="noreferrer">{tr.source.replace(/^https?:\/\//, "")}</a></dd></>}
        <dt>Workflow</dt><dd><Link to={`/workflows/${tr.workflowKey}`}>{tr.workflowName}</Link> <span className="muted small">· {tr.states.length} states, {tr.transitions.length} transitions</span></dd>
        <dt>Fields</dt><dd>{tr.fieldSetName} <span className="muted small">· {tr.fields.length ? tr.fields.map((f) => f.name).join(", ") : "none"}</span></dd>
        <dt>Used by</dt><dd>{using.length ? using.map((s, k) => <React.Fragment key={s.id}>{k > 0 && " · "}<Link to={spaceHome(s.key)}>{s.name}</Link> (<Link to={`${spaceUrl(s.key, "board")}?tracker=${tr.key}`}>board</Link>)</React.Fragment>) : <span className="muted">No space lists it; its issues still show in their spaces</span>}</dd>
      </dl>
      {tr.description && <p>{tr.description}</p>}

      <h2 className="section-h">Issues {issues?.total != null && <span className="muted small">{issues.total.toLocaleString()}</span>} <Link className="small" to={search}>Search</Link></h2>
      {!issues ? <Spinner /> : !issues.rows.length ? <p className="muted">No issues yet.</p> : (
        <ul className="issue-rows">
          {issues.rows.map((i) => (
            <li key={i.id}>
              <button className="issue-row" onClick={() => setQuery("selectedIssue", i.key, false)}>
                <TypeIcon type={i.type} tracker={i.tracker} />
                <span className="mono small issue-row-key">{i.key}</span>
                <span className="ellipsis grow">{i.summary}</span>
                <span className="muted small nowrap hide-sm">{spaces.find((s) => s.id === i.space)?.key}</span>
                <StatusLozenge issue={i} />
                <Avatar id={i.assignee} size={20} title={false} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
