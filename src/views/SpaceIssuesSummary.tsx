// A space's home summarises its issues: for each tracker the space uses, how many are open here and
// the few most recently changed, with "Open in Issues →" to the tracker's views narrowed to the space.
import React, { useEffect, useState } from "react";
import { fhir } from "../fhir";
import { taskToIssue, type Issue, type Space } from "../model";
import { Link, setQuery } from "../router";
import { LIST_ELEMENTS, spaceTrackers, useStore } from "../store";
import { Avatar, StatusLozenge, TypeIcon } from "../ui";
import { trackerUrl } from "./common";

/** Recently changed open issues shown per tracker on a space's home. */
const RECENT = 5;
type Summary = { trackerId: string; open: number; recent: Issue[] };

/** A space's open issues by tracker: how many, the few most recently changed (one search per tracker the space uses). */
function useIssueSummary(space: Space): Summary[] | null {
  const trackers = useStore((s) => spaceTrackers(space, s));
  const ids = trackers.map((t) => t.id).join(",");
  const [out, setOut] = useState<Summary[] | null>(null);
  useEffect(() => {
    setOut(null);
    let live = true;
    Promise.all(trackers.map((t) => fhir("GET", `Task?tracker=Basic/${t.id}&space=Group/${space.id}&status:not=completed,cancelled&_sort=-_lastUpdated&_count=${RECENT}&_total=accurate&_elements=${LIST_ELEMENTS}`, undefined, {}, true)
      .then((b): Summary => ({ trackerId: t.id, open: b.total ?? 0, recent: (b.entry || []).map((e: any) => taskToIssue(e.resource)) }))
      .catch((): Summary => ({ trackerId: t.id, open: 0, recent: [] }))))
      .then((xs) => live && setOut(xs));
    return () => { live = false; };
  }, [space.id, ids]);
  return out;
}

/**
 * "Issues": for each tracker the space uses, its open issues here (count and the most recently changed),
 * with "Open in Issues →" to the tracker's views narrowed to this space. Nothing when the space uses no tracker.
 */
export function SpaceIssuesSummary({ space, heading = "cat-h2" }: { space: Space; heading?: string }) {
  const trackers = useStore((s) => s.trackers);
  const summary = useIssueSummary(space);
  if (!space.trackers.length) return null;
  return (
    <section className="space-issues" aria-label="Issues">
      <h2 className={heading}>Issues</h2>
      {!summary ? <p className="muted small">Loading…</p> : summary.map((x) => {
        const tr = trackers.find((t) => t.id === x.trackerId);
        if (!tr) return null;
        return (
          <div key={x.trackerId} className="space-issues-tracker">
            <div className="space-issues-head">
              <b>{tr.name}</b>
              <span className="muted">{x.open.toLocaleString()} open</span>
              <Link className="space-issues-open" to={trackerUrl(tr.key, "list", space.key)}>Open in Issues →</Link>
            </div>
            {x.recent.length > 0 && (
              <ul className="issue-rows">
                {x.recent.map((i) => (
                  <li key={i.id}>
                    <button className="issue-row" onClick={() => setQuery("selectedIssue", i.key, false)}>
                      <TypeIcon type={i.type} tracker={i.tracker} />
                      <span className="mono small issue-row-key">{i.key}</span>
                      <span className="ellipsis grow">{i.summary}</span>
                      <StatusLozenge issue={i} />
                      <Avatar id={i.assignee} size={20} title={false} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </section>
  );
}

