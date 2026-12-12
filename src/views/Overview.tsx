// A space's landing page, /s/<KEY>: who and what the space is, and its open issues by tracker.
// An ordinary space shows its description (Markdown, from the Group's description extension);
// a connectathon event or track space (Group.code space-kind) shows its page
// (src/connectathon/EventView.tsx, TrackViews.tsx). The issues themselves are in Issues mode
// (/t/<KEY>?space=<space>); this page only summarises them.
import React from "react";
import type { Space } from "../model";
import { useStore } from "../store";
import { Avatar, Icon, Markdown, UserName } from "../ui";
import { SpaceIssueList } from "./IssueList";
import { useOutline } from "../wiki/outline";
import { Link } from "../router";
import { spaceTarget } from "../agent/AgentMenu";
import { PageHeader } from "./kit/PageHeader";
import { kindOfSpace } from "../connectathon/data";
import { EventOverview } from "../connectathon/EventView";
import { TrackOverview } from "../connectathon/TrackViews";

export function SpaceOverview({ spaceKey }: { spaceKey: string }) {
  const space = useStore((s) => s.spaces.find((p) => p.key === spaceKey));
  const kind = kindOfSpace(space);
  if (space && kind === "event") return <EventOverview space={space} />;
  if (space && kind === "track") return <TrackOverview space={space} />;
  return space ? <PlainOverview space={space} /> : null;
}

/** " · Home page: FHIR-I WorkGroup Home · 1,445 pages": the space's own pages, from its outline. */
function SpaceHomeLink({ space, sep }: { space: Space; sep: boolean }) {
  const rows = useOutline(space.id);
  if (!rows?.length) return null;
  const home = rows.find((r) => r.home);
  const pages = rows.filter((r) => !r.template).length;
  return <>
    {home && <>{sep ? " · " : ""}<span className="muted">Home page</span> <Link to={`/pages/${home.id}`}>{home.title}</Link></>}
    {home || sep ? " · " : ""}<Link to={`/s/${space.key}/pages`}>{pages.toLocaleString()} page{pages === 1 ? "" : "s"}</Link>
  </>;
}

function PlainOverview({ space }: { space: Space }) {
  return (
    <div className="page overview-page">
      <div className="page-head">
        <PageHeader title={<div className="row gap-sm overview-title"><span className="proj-avatar lg" style={{ background: space.color }}>{space.key.slice(0, 2)}</span><h1>{space.name}</h1></div>}
          space={space.key} fhir={`Group/${space.id}`}
          agent={spaceTarget({ group: space.raw ?? { id: space.id }, key: space.key, name: space.name })} />
        <p className="muted">Space {space.key}{space.source && <> · <a href={space.source} target="_blank" rel="noreferrer">Source <Icon name="external" size={12} /></a></>}</p>
      </div>
      <div className="overview-intro">
        {space.description ? <Markdown text={space.description} space={space.key} className="overview-desc" /> : null}
        <p className="overview-facts small">
          {space.lead && <><span className="muted">Lead</span> <UserName id={space.lead} link />{space.members.length ? " · " : ""}</>}
          {space.members.length > 0 && <span className="muted">{space.members.length.toLocaleString()} member{space.members.length === 1 ? "" : "s"}</span>}
          <SpaceHomeLink space={space} sep={Boolean(space.lead || space.members.length)} />
        </p>
      </div>
      <SpaceIssueList space={space} heading="section-h" />
    </div>
  );
}
