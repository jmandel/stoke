// A person's page (/people/<id>): who they are (name, GitHub login, the spaces they lead or belong
// to), then what they are part of, each section the same issue list (or page list) with a fixed
// scope: open issues assigned to them, issues they reported, recent activity (issues they are
// involved in, comments, pages they edited), their open action items and the pages they wrote.
// Every person link (mentions, names in history, fields and participants) comes here.
import React, { useEffect, useState } from "react";
import { fhir } from "../fhir";
import { commToComment, taskToIssue, type Comment, type Issue } from "../model";
import { Link, setQuery } from "../router";
import { useStore } from "../store";
import { Avatar, Spinner, personUrl, timeAgo } from "../ui";
import { FhirOnly } from "../settings";
import { PageHeader } from "./kit/PageHeader";
import { IssueList } from "./IssueList";
import { spaceHome } from "./common";
import { InboxActions, useMyActionItems } from "../blocks/InboxActions";
import { CS_WIKI } from "../wiki/model";

export function PersonPage({ id }: { id: string }) {
  const user = useStore((s) => s.users.get(id));
  const spaces = useStore((s) => s.spaces);
  const loaded = useStore((s) => s.users.size > 0);
  const leads = spaces.filter((s) => s.lead === id);
  const member = spaces.filter((s) => s.lead !== id && s.members.includes(id));
  const who = user?.login ?? id;
  if (!user && !loaded) return <div className="center-fill"><Spinner /></div>;
  if (!user) return <div className="empty-state"><h2>No account {id}</h2><Link to="/">Go home</Link></div>;
  const q = (s: string) => s.replace(/\bX\b/g, /^[\w.-]+$/.test(who) ? who : `"${who}"`);
  return (
    <div className="page w-list person-page">
      <div className="page-head">
        <PageHeader title={<div className="row gap-sm"><Avatar id={id} size={40} title={false} /><h1>{user.name}</h1></div>} link={personUrl(id)} fhir={`Practitioner/${id}`} />
        <p className="person-facts small">
          {user.login && <><a href={`https://github.com/${user.login}`} target="_blank" rel="noreferrer">@{user.login}</a> · </>}
          <FhirOnly><span className="mono muted">Practitioner/{id}</span> · </FhirOnly>
          {leads.length > 0 && <><span className="muted">Leads</span> {leads.map((s, k) => <React.Fragment key={s.id}>{k > 0 && ", "}<Link to={spaceHome(s.key)}>{s.name}</Link></React.Fragment>)}{member.length > 0 && " · "}</>}
          {member.length > 0 && <><span className="muted">Member of</span> {member.slice(0, 8).map((s, k) => <React.Fragment key={s.id}>{k > 0 && ", "}<Link to={spaceHome(s.key)}>{s.name}</Link></React.Fragment>)}{member.length > 8 && ` and ${member.length - 8} more`}</>}
          {!leads.length && !member.length && <span className="muted">In no space yet</span>}
        </p>
      </div>
      <IssueList scope={q("assignee = X AND done = false")} terms="ORDER BY updated DESC" compact={{ title: "Open issues assigned to them", size: 8, empty: "None." }} />
      <IssueList scope={q("reporter = X")} terms="ORDER BY updated DESC" compact={{ title: "Issues they reported", size: 8, empty: "None." }} />
      <IssueList scope={q("involves = X")} terms="ORDER BY updated DESC" compact={{ title: "Recently active on", size: 8, empty: "Nothing yet." }} />
      <RecentComments id={id} />
      <section className="inbox-section"><h3 className="issue-list-title">Open action items</h3><PersonActions id={id} /></section>
      <PagesBy id={id} />
    </div>
  );
}

function PersonActions({ id }: { id: string }) {
  const actions = useMyActionItems(id);
  return <InboxActions me={id} groups={actions.groups} reload={actions.reload} />;
}

/** Their latest comments, on issues and anything else, newest first. */
function RecentComments({ id }: { id: string }) {
  const [rows, setRows] = useState<{ c: Comment; issue?: Issue }[] | null>(null);
  useEffect(() => {
    setRows(null);
    fhir("GET", `Communication?sender=Practitioner/${id}&_sort=-sent&_count=8&_include=Communication:part-of`, undefined, {}, true).then((b) => {
      const rs = (b.entry || []).map((e: any) => e.resource);
      const tasks = new Map(rs.filter((r: any) => r.resourceType === "Task").map((t: any) => [t.id, taskToIssue(t)]));
      setRows(rs.filter((r: any) => r.resourceType === "Communication").map((r: any) => { const c = commToComment(r); return { c, issue: tasks.get(c.issue) }; }));
    }, () => setRows([]));
  }, [id]);
  return (
    <section className="inbox-section">
      <h3 className="issue-list-title">Recent comments</h3>
      {!rows ? <Spinner /> : !rows.length ? <p className="muted small">None.</p> : (
        <div className="work-list">
          {rows.map(({ c, issue }) => (
            <div key={c.id} className="work-row" tabIndex={0} role="button" onClick={() => issue && setQuery("selectedIssue", issue.key, false)} onKeyDown={(e) => e.key === "Enter" && issue && setQuery("selectedIssue", issue.key, false)}>
              <div className="grow min0">
                <div className="ellipsis">{issue ? <><span className="mono small">{issue.key}</span> {issue.summary}</> : "A comment"}</div>
                <div className="muted small ellipsis">{c.body.replace(/\s+/g, " ").slice(0, 200)}</div>
              </div>
              <span className="muted small nowrap">{timeAgo(c.created)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** Pages they wrote or edited (Composition.author), most recently changed first. */
function PagesBy({ id }: { id: string }) {
  const spaces = useStore((s) => s.spaces);
  const [rows, setRows] = useState<{ id: string; title: string; space?: string; at?: string }[] | null>(null);
  const [total, setTotal] = useState<number | undefined>();
  useEffect(() => {
    setRows(null);
    fhir("GET", `Composition?author=Practitioner/${id}&type=${encodeURIComponent(`${CS_WIKI}|wiki-page`)}&status=final,amended&_sort=-_lastUpdated&_count=10&_total=accurate&_elements=title,subject,date`, undefined, {}, true).then((b) => {
      setTotal(b.total);
      setRows((b.entry || []).map((e: any) => ({ id: e.resource.id, title: e.resource.title, space: e.resource.subject?.reference?.replace(/^Group\//, ""), at: e.resource.date })));
    }, () => setRows([]));
  }, [id]);
  return (
    <section className="inbox-section">
      <div className="issue-list-head"><h3 className="issue-list-title">Pages they wrote or edited</h3>{total != null && <span className="muted small">{total.toLocaleString()}</span>}</div>
      {!rows ? <Spinner /> : !rows.length ? <p className="muted small">None.</p> : (
        <ul className="tree-rows">
          {rows.map((r) => (
            <li key={r.id} className="tree-row">
              <Link to={`/pages/${r.id}`} className="tree-title ellipsis">{r.title}</Link>
              <span className="muted small nowrap">{spaces.find((s) => s.id === r.space)?.name}</span>
              <span className="tree-date muted small">{r.at ? timeAgo(r.at) : ""}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
