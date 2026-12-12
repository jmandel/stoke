import React, { useEffect, useState } from "react";
import { fhir } from "../fhir";
import { commToComment, taskToIssue, type Comment, type Issue } from "../model";
import { Link, setQuery } from "../router";
import { spaceHome, trackerUrl } from "./common";
import { spacesInOrder } from "./CreateMenu";
import { useStore } from "../store";
import { Avatar, Spinner, UserName, timeAgo } from "../ui";
import { FormsToFill } from "../forms/pages";
import { kindOfSpace, tracksOfEvent } from "../connectathon/data";
import { InboxActions, useMyActionItems } from "../blocks/InboxActions";
import { CS_WIKI } from "../wiki/model";
import { IssueList } from "./IssueList";

/** A mention of you: in a comment (with the issue it is on), or on a published page. */
interface Mention { at: string; c?: Comment; issue?: Issue; page?: { id: string; title: string; by?: string } }

/** Home: a short "your work" (the Inbox has all of it), then every space and every tracker. */
export function Home() {
  const all = useStore((s) => s.spaces);
  const trackers = useStore((s) => s.trackers);
  return (
    <div className="page w-list home-page">
      <div className="page-head"><h1>Home</h1></div>
      <YourWork brief />
      <p className="small"><Link to="/inbox">Everything in your Inbox →</Link></p>
      <div className="home-cols">
        <section>
          <h2 className="section-h">Spaces</h2>
          <ul className="space-list">
            {spacesInOrder(all).map(({ space: p, depth }) => {
              const n = kindOfSpace(p) === "event" ? tracksOfEvent(all, p).length : 0;
              return (
                <li key={p.id}>
                  <Link to={spaceHome(p.key)} className={`space-row d${depth}`}>
                    {depth === 0 && <span className="proj-avatar sm" style={{ background: p.color }}>{p.key.slice(0, 2)}</span>}
                    <span className="space-row-name ellipsis">{p.name}</span>
                    {n > 0 && <span className="muted small nowrap">{n} track{n === 1 ? "" : "s"}</span>}
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
        <section>
          <h2 className="section-h">Trackers</h2>
          <ul className="space-list">
            {trackers.map((t) => (
              <li key={t.id}><Link to={trackerUrl(t.key)} className="space-row d0"><span className="tracker-key">{t.key}</span><span className="space-row-name ellipsis">{t.name}</span></Link></li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

/** The Inbox: your work in full (your issues, action items, forms to fill, mentions). */
export function Inbox() {
  return (
    <div className="page w-list home-page">
      <div className="page-head"><h1>Inbox</h1></div>
      <YourWork />
    </div>
  );
}

/**
 * Your work, one section under another (nothing behind tabs): your open issues and the issues you are
 * involved in, each the issue list with a fixed scope (compact, "All N →" opens the full list), then
 * action items, forms you were asked to fill and mentions. `brief` (Home): fewer rows, no mentions.
 */
function YourWork({ brief = false }: { brief?: boolean }) {
  const me = useStore((s) => s.me);
  const [mentions, setMentions] = useState<Mention[] | null>(null);
  const actions = useMyActionItems(me);
  // @mentions are stored as Communication.recipient, so "where was I mentioned" is one search.
  const mentionQuery = `Communication?recipient=Practitioner/${me}&_sort=-sent&_count=20&_include=Communication:part-of`;
  useEffect(() => {
    setMentions(null);
    if (!me || brief) return;
    // Mentions in comments (Communication.recipient) and on published pages (the page-mention extensions the proxy derives).
    Promise.all([
      fhir("GET", mentionQuery),
      fhir("GET", `Composition?mentioned=Practitioner/${me}&type=${encodeURIComponent(`${CS_WIKI}|wiki-page`)}&status=final,amended&_sort=-_lastUpdated&_count=20&_elements=id,title,subject,category,attester,meta`).catch(() => ({})),
    ]).then(([b, pb]: any[]) => {
      const rs = (b.entry || []).map((e: any) => e.resource);
      const tasks = new Map(rs.filter((r: any) => r.resourceType === "Task").map((t: any) => [t.id, taskToIssue(t)]));
      const comments: Mention[] = rs.filter((r: any) => r.resourceType === "Communication").map((r: any) => { const c = commToComment(r); return { at: c.created, c, issue: tasks.get(c.issue) }; });
      const pages: Mention[] = (pb.entry || []).map((e: any) => e.resource).filter((c: any) => !(c.extension || []).some((x: any) => x.url?.endsWith("/draft-of"))).map((c: any) => ({
        at: c.meta?.lastUpdated ?? "", page: { id: c.id, title: c.title, by: (c.attester || []).find((a: any) => a.mode === "official")?.party?.reference?.replace(/^Practitioner\//, "") },
      }));
      setMentions([...comments, ...pages].sort((x, y) => y.at.localeCompare(x.at)));
    }).catch(() => setMentions([]));
  }, [me, brief]);
  const size = brief ? 5 : 10;
  if (!me) return <IssueList terms="ORDER BY updated DESC" compact={{ title: "Recently updated", size }} />;
  return (
    <div className="your-work">
      <IssueList scope={`assignee = currentUser() AND done = false AND type != "Form request"`} terms="ORDER BY updated DESC" compact={{ title: "Assigned to you, open", size, empty: "Nothing open is assigned to you." }} />
      <IssueList scope="assignee = currentUser() OR reporter = currentUser() OR commenter = currentUser()" terms="ORDER BY updated DESC" compact={{ title: "Recently updated, where you are involved", size, empty: "Nothing yet: issues you are assigned, reported or commented on show here." }} />
      {!brief && <>
        <section className="inbox-section"><h3 className="issue-list-title">Action items</h3><InboxActions me={me} groups={actions.groups} reload={actions.reload} /></section>
        <section className="inbox-section"><h3 className="issue-list-title">Forms to fill out</h3><FormsToFill me={me} /></section>
        <section className="inbox-section">
          <h3 className="issue-list-title">Mentions</h3>
          {!mentions ? <Spinner /> : !mentions.length ? <p className="muted small">Nobody has @-mentioned you in a comment or on a page yet.</p> : (
            <div className="work-list">
              {mentions.map(({ c, issue, page }) => page ? (
                <Link key={`p-${page.id}`} to={`/pages/${page.id}`} className="work-row mention-row">
                  <Avatar id={page.by} size={28} />
                  <div className="grow"><div className="ellipsis">You are mentioned on the page <b>{page.title}</b>{page.by && <> · published by <UserName id={page.by} /></>}</div></div>
                </Link>
              ) : c && (
                <div key={c.id} className="work-row mention-row" tabIndex={0} role="button" aria-label={`Mention on ${issue?.key ?? "an issue"}`}
                  onClick={() => issue && setQuery("selectedIssue", issue.key, false)} onKeyDown={(e) => e.key === "Enter" && issue && setQuery("selectedIssue", issue.key, false)}>
                  <Avatar id={c.author} size={28} />
                  <div className="grow">
                    <div className="ellipsis"><b><UserName id={c.author} /></b> mentioned you on {issue ? <><span className="mono small">{issue.key}</span> {issue.summary}</> : "an issue"}</div>
                    <div className="muted small mention-snippet">{c.body.replace(/\s+/g, " ").slice(0, 200)}</div>
                  </div>
                  <span className="muted small nowrap">{timeAgo(c.created)}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </>}
    </div>
  );
}
