// A tracker's page (/t/<KEY>, `?space=<KEY>` to start narrowed to one space): what the tracker is (its
// description, key prefix, source and workflow), then its issues: the issue list scoped to
// `tracker = KEY` (and the space), with your own terms in ?q=.
import React from "react";
import { Link, useLocation } from "../router";
import { spaceByKey, trackerByKey, trackerSpaces, useStore } from "../store";
import { Markdown, Spinner } from "../ui";
import { PageHeader } from "./kit/PageHeader";
import { IssueList } from "./IssueList";

export function TrackerPage({ trackerKey }: { trackerKey: string }) {
  const { query } = useLocation();
  const tr = useStore((s) => trackerByKey(trackerKey, s));
  const loaded = useStore((s) => s.spacesLoaded);
  const space = useStore((s) => spaceByKey(query.get("space") ?? undefined, s));
  const liveSpaces = useStore((s) => (tr ? (space ? [space.key] : trackerSpaces(tr.id, s).map((p) => p.key)).join(",") : ""));
  if (!loaded) return <div className="center-fill"><Spinner /></div>;
  if (!tr) return <div className="empty-state"><h2>No tracker {trackerKey}</h2><Link to="/">Go home</Link></div>;
  return (
    <div className="page tracker-page">
      <div className="page-head">
        <PageHeader title={<h1>{tr.name}</h1>} fhir={`Basic/${tr.id}`} link={`/t/${tr.key}`} />
        <p className="tracker-facts muted small">
          Keys <span className="mono">{tr.key}-n</span> · Workflow <Link to={`/workflows/${tr.workflowKey}`}>{tr.workflowName}</Link>
          {tr.source && <> · from <a href={tr.source} target="_blank" rel="noreferrer">{tr.source.replace(/^https?:\/\//, "")}</a></>}
        </p>
        {tr.description && <Markdown text={tr.description} className="tracker-desc" />}
      </div>
      <IssueList scope={`tracker = ${tr.key}${space ? ` AND space = ${space.key}` : ""}`} urlKey="q" live={liveSpaces ? liveSpaces.split(",") : undefined} />
    </div>
  );
}
