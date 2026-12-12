// A space's Issues tab (/s/<KEY>/issues): the issues the space owns, across all trackers, as dense
// rows: open ones first (in board order), done ones behind one toggle. Decisions and form requests
// are issue types here too. A space with thousands of open issues (a mirrored work group) shows the
// first ROWS and a link to the rest in Search.
import React, { useEffect, useState } from "react";
import { Link, setQuery } from "../router";
import { loadSpace, spaceTrackers, useStore } from "../store";
import { Avatar, Icon, Spinner, StatusLozenge, TypeIcon } from "../ui";
import { SpaceHeader, useSpaceData } from "./common";
import { openCreate } from "./CreateMenu";

const ROWS = 300;

export function SpaceIssues({ spaceKey }: { spaceKey: string }) {
  const { space, data } = useSpaceData(spaceKey);
  const [showDone, setShowDone] = useState(false);
  const [all, setAll] = useState(false);
  const users = useStore((s) => s.users);
  const canCreate = useStore((s) => spaceTrackers(space, s).length > 0);
  useEffect(() => { loadSpace(spaceKey); }, [spaceKey]);
  if (!space) return null;
  const issues = data ? [...data.issues.values()].sort((a, b) => b.rank - a.rank || b.updated.localeCompare(a.updated)) : [];
  const open = issues.filter((i) => !i.done);
  const done = issues.filter((i) => i.done);
  const row = (i: (typeof issues)[number]) => (
    <li key={i.id}>
      <button className="issue-row" onClick={() => setQuery("selectedIssue", i.key, false)}>
        <TypeIcon type={i.type} tracker={i.tracker} />
        <span className="mono small issue-row-key">{i.key}</span>
        <span className="ellipsis grow">{i.summary}</span>
        <StatusLozenge issue={i} />
        <Avatar id={i.assignee} size={20} title={false} />
        <span className="sr-only">{i.assignee ? users.get(i.assignee)?.name : "Unassigned"}</span>
      </button>
    </li>
  );
  const search = (q: string) => `/issues?q=${encodeURIComponent(q)}`;
  const shown = all ? open : open.slice(0, ROWS);
  return (
    <div className="page w-list">
      <SpaceHeader space={space} view="list" actions={canCreate && <button className="btn btn-primary" onClick={() => openCreate("issue", space.key)}><Icon name="plus" /> New issue</button>} />
      {!data?.loaded ? <Spinner /> : !issues.length ? <p className="muted">No issues yet.</p> : <>
        {open.length > 0 ? <ul className="issue-rows">{shown.map(row)}</ul> : <p className="muted">No open issues.</p>}
        {shown.length < open.length && <p><button className="link-btn" onClick={() => setAll(true)}>Show all {open.length} loaded</button> · <Link to={search(`space = ${space.key} AND done = false ORDER BY updated DESC`)}>Search them</Link></p>}
        {(data.openTotal ?? 0) > open.length && <p className="muted small">{data.openTotal!.toLocaleString()} open issues; these are the {open.length.toLocaleString()} most recently changed. <Link to={search(`space = ${space.key} AND done = false ORDER BY updated DESC`)}>All of them in Search</Link></p>}
        {done.length > 0 && <p><button className="link-btn" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>{showDone ? "Hide" : "Show"} {data.doneMore ? `the ${done.length} most recently changed` : done.length} done</button></p>}
        {showDone && <ul className="issue-rows">{done.map(row)}</ul>}
        {showDone && data.doneMore && <p><Link to={search(`space = ${space.key} AND done = true ORDER BY updated DESC`)}>All done issues in Search</Link></p>}
      </>}
    </div>
  );
}
