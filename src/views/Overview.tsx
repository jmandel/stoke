// A space's landing page, /s/<KEY>: who and what the space is, and its open issues by tracker.
// An ordinary space shows its description (Markdown, from the Group's description extension);
// a connectathon event or track space (Group.code space-kind) shows its page
// (src/connectathon/EventView.tsx, TrackViews.tsx). The issues themselves are in Issues mode
// (/t/<KEY>?space=<space>); this page only summarises them.
import React from "react";
import type { Space } from "../model";
import { useStore } from "../store";
import { Avatar, Icon, Markdown, UserName } from "../ui";
import { SpaceIssuesSummary } from "./SpaceIssuesSummary";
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

function PlainOverview({ space }: { space: Space }) {
  return (
    <div className="page overview-page">
      <div className="page-head">
        <PageHeader title={<div className="row gap-sm overview-title"><span className="proj-avatar lg" style={{ background: space.color }}>{space.key.slice(0, 2)}</span><h1>{space.name}</h1></div>}
          space={space.key} fhir={`Group/${space.id}`}
          agent={spaceTarget({ group: space.raw ?? { id: space.id }, key: space.key, name: space.name })} />
        <p className="muted">Space {space.key}{space.source && <> · <a href={space.source} target="_blank" rel="noreferrer">Source <Icon name="external" size={12} /></a></>}</p>
      </div>
      <div className="overview-cols">
        <div className="overview-main">
          {space.description ? <Markdown text={space.description} space={space.key} className="overview-desc" /> : <p className="muted">This space has no description.</p>}
          <SpaceIssuesSummary space={space} heading="section-h" />
        </div>
        <aside className="overview-side">
          <h3 className="section-h">Lead</h3>
          <div className="row gap-sm"><Avatar id={space.lead} size={24} /> <UserName id={space.lead} /></div>
          <h3 className="section-h">Members <span className="muted small">{space.members.length}</span></h3>
          <p className="muted small">Group.member: everyone who reported, was assigned or commented here.</p>
          <div className="overview-members">
            {space.members.map((m) => <span key={m} className="overview-member" title={m}><Avatar id={m} size={20} /> <UserName id={m} /></span>)}
          </div>
        </aside>
      </div>
    </div>
  );
}
