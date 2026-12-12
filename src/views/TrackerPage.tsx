// A tracker's page (/t/<KEY>, `?space=<KEY>` to start narrowed to one space): what the tracker is (its
// description, key prefix, source and workflow), then its issues: the issue list scoped to
// `tracker = KEY` (and the space), with your own terms in ?q=.
import React from "react";
import { Link, useLocation } from "../router";
import { spaceByKey, trackerByKey, trackerSpaces, useStore } from "../store";
import { Spinner } from "../ui";
import { PageHeader } from "./kit/PageHeader";
import { BallotPanel } from "../ballot/Ballot";
import { IssueList } from "./IssueList";

export function TrackerPage({ trackerKey }: { trackerKey: string }) {
  const { query } = useLocation();
  const tr = useStore((s) => trackerByKey(trackerKey, s));
  const loaded = useStore((s) => s.spacesLoaded);
  const space = useStore((s) => spaceByKey(query.get("space") ?? undefined, s));
  const liveSpaces = useStore((s) => (tr ? (space ? [space.key] : trackerSpaces(tr.id, s).map((p) => p.key)).join(",") : ""));
  if (!loaded)
    return (
      <div className="center-fill">
        <Spinner />
      </div>
    );
  if (!tr)
    return (
      <div className="empty-state">
        <h2>No tracker {trackerKey}</h2>
        <Link to="/">Go home</Link>
      </div>
    );
  return (
    <div className="page tracker-page">
      <div className="page-head">
        <PageHeader title={<h1>{tr.name}</h1>} fhir={`Basic/${tr.id}`} />
        <p className="tracker-facts muted small">
          Keys <span className="mono">{tr.key}-n</span> · Workflow <Link to={`/workflows/${tr.workflowKey}`}>{tr.workflowName}</Link>
          {tr.source && (
            <>
              {" "}
              · from{" "}
              <a href={tr.source} target="_blank" rel="noreferrer">
                {tr.source.replace(/^https?:\/\//, "")}
              </a>
            </>
          )}
        </p>
        <details className="tracker-info">
          <summary>
            About {tr.key} · {tr.types.length} issue types · {tr.fields.length} fields
          </summary>
          {tr.description && <div className="tracker-desc">{tr.description}</div>}
          <p>
            <strong>Issue types</strong> · {tr.types.map((t) => t.name).join(", ")}
          </p>
          {!!tr.fields.length && (
            <p>
              <strong>Fields</strong> · {tr.fields.map((f) => f.name).join(", ")}
            </p>
          )}
        </details>
      </div>
      {tr.key === "REVIEW" && (
        <Link className="btn" to="/reviews">
          Open reviews
        </Link>
      )}
      {tr.key === "BALLOT" && <BallotPanel />}
      <IssueList
        scope={`tracker = ${tr.key}${space ? ` AND space = ${space.key}` : ""}`}
        urlKey="q"
        live={liveSpaces ? liveSpaces.split(",") : undefined}
      />
    </div>
  );
}
