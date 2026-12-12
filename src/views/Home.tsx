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

import { searchUrl, useSavedSearches } from "./IssueList";
import { togglePin, usePreferences } from "../preferences";
import { EXT_PAGE } from "../wiki/model";

type Visit = {url:string; title:string; at:string};
function recent(me:string): Visit[] {
  try { return JSON.parse(sessionStorage.getItem("stoke.recent."+me) || "[]"); }
  catch { return []; }
}

// The tab's back trail can contain sensitive searches. Keep it out of shared server logs.
export function useRecentWork(url:string) {
  const me = useStore(s=>s.me);
  useEffect(()=>{
    if (!/^\/(browse|pages|t|s|forms|responses)\/|^\/issues\?q=/.test(url)) return;
    const remember = () => {
      const title = new URL(url, location.origin).searchParams.get("q") || document.querySelector(".main h1")?.textContent?.trim();
      if (!title || location.pathname + location.search !== url) return;
      const list = [{url,title,at:new Date().toISOString()},...recent(me).filter(v=>v.url!==url)].slice(0,12);
      try { sessionStorage.setItem("stoke.recent."+me,JSON.stringify(list)); } catch {}
    };
    const timer = setInterval(remember, 750);
    const end = setTimeout(()=>clearInterval(timer), 12000);
    return ()=>{clearInterval(timer); clearTimeout(end)};
  },[url,me]);
}

function Pin({id,name}:{id:string;name:string}) {
  const active = usePreferences().pins.includes(id);
  const label = (active ? "Unpin " : "Pin ")+name;
  return <button className="pin-control" aria-pressed={active} title={label} aria-label={label} onClick={()=>togglePin(id)}>{active ? "★" : "☆"}</button>;
}

function useDestinations() {
  const spaces = useStore(s=>s.spaces), trackers = useStore(s=>s.trackers);
  return [
    ...spacesInOrder(spaces).map(({space:s,depth})=>({
      id:"space:"+s.id, key:s.key, name:s.name, url:spaceHome(s.key), depth,
      kind:depth ? "Track" : kindOfSpace(s)==="event" ? tracksOfEvent(spaces,s).length+" tracks" : "Work group"
    })),
    ...trackers.map(t=>({id:"tracker:"+t.id,key:t.key,name:t.name,url:trackerUrl(t.key),depth:0,kind:"Tracker"}))
  ];
}
type Destination = ReturnType<typeof useDestinations>[number];
function DestinationRow({d}:{d:Destination}) {
  return <div className={"destination depth-"+d.depth}>
    <Link to={d.url}><span className="dest-key">{d.key}</span><span>{d.name}</span><small>{d.kind}</small></Link>
    <Pin id={d.id} name={d.name}/>
  </div>;
}
export function Directory({trackers}:{trackers:boolean}) {
  const [term,filter] = useState("");
  const dirs = useDestinations().filter(d=>(d.kind==="Tracker")===trackers);
  const shown = dirs.filter(d=>(d.key+" "+d.name+" "+d.kind).toLowerCase().includes(term.toLowerCase().trim()));
  const title = trackers ? "Trackers" : "Spaces";
  return <div className="page w-list desk">
    <div className="page-head"><h1>{title}</h1>{trackers && <Link to="/issues">Search all issues →</Link>}</div>
    <input type="search" className="dir-filter" aria-label={"Filter "+title} placeholder={"Filter "+title.toLowerCase()+" by name or key"} value={term} onChange={e=>filter(e.target.value)} />
    {shown.map(d=><DestinationRow key={d.id} d={d}/>)}
    {!shown.length && <p>No matches.</p>}
  </div>;
}

function Drafts({me}:{me:string}) {
  const [rows,setRows] = useState<Visit[]>();
  const [error,fail] = useState(false);
  useEffect(()=>{
    let current=true;
    fhir("GET","Composition?status=preliminary&author=Practitioner/"+encodeURIComponent(me)+"&_sort=-_lastUpdated&_count=50&_elements=id,title,meta,extension")
      .then(b=>{
        if (current) setRows((b.entry??[]).map(({resource:r}:any)=>{
          const page = r.extension?.find((e:any)=>e.url===EXT_PAGE.draftOf)?.valueReference?.reference?.split("/")[1];
          return {url:"/pages/"+(page||r.id)+"/edit", title:r.title||"Untitled", at:r.meta.lastUpdated};
        }));
      }).catch(()=>{if(current) fail(true)});
    return ()=>{current=false};
  },[me]);
  return <section><h2>Shared drafts</h2>{error ? <p>Unable to load drafts.</p> : !rows ? <Spinner/> : rows.length ? <Visits rows={rows}/> : <p>No unpublished edits.</p>}</section>;
}
function Visits({rows}:{rows:Visit[]}) {
  return <>{rows.map(v=><Link key={v.url} to={v.url} className="desk-link"><span className="ellipsis">{v.title}</span><small>{timeAgo(v.at)}</small></Link>)}</>;
}
export function Home() {
  const me = useStore(s=>s.me), pins = usePreferences().pins;
  const dirs = useDestinations();
  const pinned = dirs.filter(d=>pins.includes(d.id));
  const visits = recent(me);
  const saved = useSavedSearches().filter(f=>(me && f.owner===me)||pins.includes("filter:"+f.id));
  return <div className="page desk">
    <div className="page-head"><h1>Home</h1><Link to="/inbox">Open inbox →</Link></div>
    <div className="desk-grid">
      <section><h2>{pinned.length ? "Pinned" : "Spaces and trackers"}<Link to="/spaces">Spaces</Link><Link to="/issues/trackers">Trackers</Link></h2>
        {(pinned.length ? pinned : dirs.filter(d=>!d.depth && (d.kind!=="Tracker" || d.key==="FHIR"))).map(d=><DestinationRow key={d.id} d={d}/>)}
        {visits.length>0 && <><h2>Recent in this tab</h2><Visits rows={visits.slice(0,6)}/></>}
      </section>
      <div>
        <section><h2>Saved searches<Link to="/issues">Search issues →</Link></h2>
          {saved.map(f=><Link className="desk-link" key={f.id} to={searchUrl(f.query)} title={f.query}>{f.name}</Link>)}
          {!saved.length && <p>Save a query in Issues to keep it here.</p>}
        </section>
        {me && <Drafts me={me} key={me}/>}
      </div>
    </div>
    <YourWork brief />
  </div>;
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
      <IssueList scope="involves = currentUser()" terms="ORDER BY updated DESC" compact={{ title: "Recently updated, where you are involved", size, empty: "Nothing yet: issues you are assigned, reported or commented on show here." }} />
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
