// A tracker's List (/t/<KEY>, `?space=<KEY>` for one space): its issues as dense rows, open ones
// first (in board order), done ones behind one toggle. A tracker with thousands of open issues (a
// mirrored Jira project) shows the first ROWS and a link to the rest in Search.
import React, { useState } from "react";
import { Link, setQuery } from "../router";
import { useStore } from "../store";
import { Avatar, Spinner, StatusLozenge, TypeIcon } from "../ui";
import { LoadedNote, TrackerHead, useTrackerScope } from "./common";

const ROWS = 300;

export function TrackerList({ trackerKey, spaceKey }: { trackerKey: string; spaceKey?: string }) {
  const { tracker, space, data } = useTrackerScope(trackerKey, spaceKey);
  const [showDone, setShowDone] = useState(false);
  const [all, setAll] = useState(false);
  const users = useStore((s) => s.users);
  const spaces = useStore((s) => s.spaces);
  if (!tracker) return null;
  const issues = data ? [...data.issues.values()].sort((a, b) => b.rank - a.rank || b.updated.localeCompare(a.updated)) : [];
  const open = issues.filter((i) => !i.done);
  const done = issues.filter((i) => i.done);
  const row = (i: (typeof issues)[number]) => (
    <li key={i.id}>
      <button className="issue-row" onClick={() => setQuery("selectedIssue", i.key, false)}>
        <TypeIcon type={i.type} tracker={i.tracker} />
        <span className="mono small issue-row-key">{i.key}</span>
        <span className="ellipsis grow">{i.summary}</span>
        {!space && <span className="muted small nowrap hide-sm">{spaces.find((s) => s.id === i.space)?.key}</span>}
        <StatusLozenge issue={i} />
        <Avatar id={i.assignee} size={20} title={false} />
        <span className="sr-only">{i.assignee ? users.get(i.assignee)?.name : "Unassigned"}</span>
      </button>
    </li>
  );
  const where = `tracker = ${tracker.key}${space ? ` AND space = ${space.key}` : ""}`;
  const search = (q: string) => `/issues?q=${encodeURIComponent(q)}`;
  const shown = all ? open : open.slice(0, ROWS);
  return (
    <div className="page w-list">
      <TrackerHead tracker={tracker} space={space} view="list" />
      {!data?.loaded ? <Spinner /> : !issues.length ? <p className="muted">No issues{space ? ` in ${space.name}` : ""} yet.</p> : <>
        <LoadedNote data={data} />
        {open.length > 0 ? <ul className="issue-rows">{shown.map(row)}</ul> : <p className="muted">No open issues.</p>}
        {shown.length < open.length && <p><button className="link-btn" onClick={() => setAll(true)}>Show all {open.length.toLocaleString()} loaded</button> · <Link to={search(`${where} AND done = false ORDER BY updated DESC`)}>Search them</Link></p>}
        {(data.openTotal ?? 0) > open.length && data.complete && <p className="muted small"><Link to={search(`${where} AND done = false ORDER BY updated DESC`)}>All {data.openTotal!.toLocaleString()} open issues in Search</Link></p>}
        {done.length > 0 && <p><button className="link-btn" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>{showDone ? "Hide" : "Show"} {data.doneMore ? `the ${done.length} most recently changed` : done.length} done</button></p>}
        {showDone && <ul className="issue-rows">{done.map(row)}</ul>}
        {showDone && data.doneMore && <p><Link to={search(`${where} AND done = true ORDER BY updated DESC`)}>All done issues in Search</Link></p>}
      </>}
    </div>
  );
}
