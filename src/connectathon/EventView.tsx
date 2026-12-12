// An event space's landing page (/s/<EVENT KEY>): the event page, with its key dates on top. Its
// track list is an ordinary live list in the page's Markdown (a `pages` list of the pages made
// from the track template, columns from their properties; src/blocks), not code of its own.
import { spaceTarget } from "../agent/AgentMenu";
import React from "react";
import type { Space } from "../model";
import { Link, navigate } from "../router";
import { localDay, requireAccount, useStore } from "../store";
import { Spinner } from "../ui";
import { tracksOfEvent, useEvent } from "./data";
import { keyDatesOf, trackPageView, type PageKeyDate } from "./pages";
import { InlineLinks, fmtDay } from "./ui";
import { editHref, pageHref } from "../wiki/api";
import { getState } from "../store";
import { SpaceHead, spaceHome } from "../views/common";
import { SpaceIssuesSummary } from "../views/SpaceIssuesSummary";
import { PageBody } from "../blocks/PageBody";

/** "Dec 8 – Dec 18, 2026", from a key date's start and end. */
function dateRange(d: PageKeyDate) {
  return d.end && d.end !== d.start ? `${fmtDay(d.start)} – ${fmtDay(d.end)}` : fmtDay(d.start);
}

/** The first dated key date that starts today or later. */
function nextDate(dates: PageKeyDate[], today: string) {
  return dates.filter((d) => d.start && d.start.slice(0, 10) >= today).sort((a, b) => a.start!.localeCompare(b.start!))[0];
}

export function EventOverview({ space }: { space: Space }) {
  const { data, error, reload } = useEvent(space);
  const spaces = useStore((s) => s.spaces);
  const today = localDay();
  if (error && !data) return <div className="empty-state"><h2>Could not load {space.name}</h2><p className="muted">{error}</p><button className="btn" onClick={reload}>Try again</button></div>;
  if (!data) return <div className="center-fill"><Spinner /></div>;
  const page = data.page;
  const v = page ? trackPageView(page) : undefined;
  const meta = [v?.summary?.replace(/\s*\n\s*/g, " "), ...(v?.links ?? [])].filter(Boolean) as string[];
  const dates = [...keyDatesOf(page)].sort((a, b) => (a.start ?? "9999").localeCompare(b.start ?? "9999"));
  const next = nextDate(dates, today);
  const nTracks = tracksOfEvent(spaces, space).length;
  const users = getState().users;
  const edit = async () => { if (page && (await requireAccount())) navigate(editHref(page, spaceHome(space.key))); };
  return (
    <div className="page w-list cat-page-simple">
      <SpaceHead space={space} current="overview"
          onEdit={page ? edit : undefined}
          agent={spaceTarget({ group: space.raw ?? { id: space.id }, key: space.key, name: space.name, kindLabel: "Connectathon event", goal: "Summarize this Connectathon event's tracks and propose follow-ups", page,
            state: [`${nTracks} track${nTracks === 1 ? "" : "s"}`, ...(next ? [`Next key date: ${next.start!.slice(0, 10)} ${next.text}`] : [])] })}
          fhir={page ? `Composition/${page.id}` : `Group/${space.id}`}
          history={page ? `${pageHref(page)}?activity=history` : undefined}>
        {meta.length > 0 && <p className="cat-meta">{meta.map((x, i) => <React.Fragment key={i}>{i > 0 && " · "}<InlineLinks text={x} /></React.Fragment>)}</p>}
        {data.draft && <p className="cat-meta cat-draft-note">Unpublished changes by {data.draft.authors.map((id) => users.get(id)?.name ?? id).join(", ")} · <Link to={editHref(page!, spaceHome(space.key))}>Open the draft</Link></p>}
      </SpaceHead>

      {dates.length > 0 && (
        <section className="cat-prose" aria-label="Key dates">
          <h2 className="cat-h2">Key dates</h2>
          <ul className="cat-dates">
            {dates.map((d, i) => (
              <li key={i} className={d === next ? "cat-date-next" : undefined}>
                <span className="cat-date">{d.start ? (d.start.slice(0, 10) === today ? "Today" : dateRange(d)) : "Not dated"}{d === next && <span className="lozenge cat-next-tag">Next</span>}</span>
                <span><InlineLinks text={d.text} /></span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!page && <p className="muted">This event has no page yet.</p>}
      {page && (
        <section className="cat-prose" aria-label="More about the event">
          {v?.others.map((x, i) => <React.Fragment key={i}><h2 className="cat-h2">{x.title}</h2><PageBody markdown={x.markdown} page={page} space={space.key} className="cat-body" /></React.Fragment>)}
          <p className="cat-footnote"><Link to={`${pageHref(page)}?activity=history`}>Page history</Link></p>
        </section>
      )}
      <div className="cat-prose"><SpaceIssuesSummary space={space} /></div>
    </div>
  );
}
