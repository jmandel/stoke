// A space's landing view, /s/<KEY>: its pages, Confluence-style. A space with a home page shows that
// page (with where it sits in the sidebar); one without shows its pages as a tree. Connectathon event
// and track spaces have their own home pages (src/connectathon/EventView.tsx, TrackViews.tsx). The
// space's issues are a quiet link away (the one issue list, `space = KEY`); a home page that wants them
// on it uses an `issues` block.
import React, { useState } from "react";
import { useStore } from "../store";
import { Spinner } from "../ui";
import { kindOfSpace } from "../connectathon/data";
import { EventOverview } from "../connectathon/EventView";
import { TrackOverview } from "../connectathon/TrackViews";
import { useOutline } from "../wiki/outline";
import { NewPageDialog, PageView } from "../wiki/pages";
import { SpacePagesView } from "../wiki/PagesView";
import type { PageType } from "../wiki/model";

export function SpaceOverview({ spaceKey }: { spaceKey: string }) {
  const space = useStore((s) => s.spaces.find((p) => p.key === spaceKey));
  const kind = kindOfSpace(space);
  const rows = useOutline(space && !kind ? space.id : undefined);
  const [dialog, setDialog] = useState<PageType | null>(null);
  if (!space) return null;
  if (kind === "event") return <EventOverview space={space} />;
  if (kind === "track") return <TrackOverview space={space} />;
  if (!rows) return <div className="center-fill"><Spinner /></div>;
  const home = rows.find((r) => r.home && !r.template);
  if (home) return <PageView id={home.id} landing={space} />;
  return <>
    <SpacePagesView space={space} onNew={setDialog} landing />
    {dialog && <NewPageDialog space={space} type={dialog} onClose={() => setDialog(null)} />}
  </>;
}
