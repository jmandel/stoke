import React, { useEffect } from "react";
import type { Space, Tracker } from "../model";
import { Link, navigate } from "../router";
import { FIRST_LOADED, OPEN_LOADED, loadScope, scopeKey, spaceByKey, trackerByKey, useStore, type Scope } from "../store";
import { spaceTarget } from "../agent/targets";
import type { AgentTarget } from "../agent/AgentMenu";
import { eventSpaceOf, kindOfSpace } from "../connectathon/data";
import { PageHeader } from "./kit/PageHeader";
import { spacesInOrder } from "./CreateMenu";

/** A space's landing page (its Overview). */
export const spaceHome = (key: string) => `/s/${key}`;

/** A space's pages besides its overview, the same in the sidebar for every space: Participants (tracks), Forms, Pages. */
export type SpaceTab = "overview" | "participants" | "forms" | "pages";
export const spaceTabUrl = (key: string, tab: SpaceTab) => (tab === "overview" ? spaceHome(key) : `/s/${key}/${tab}`);
export function spaceSections(space: Space): { id: SpaceTab; name: string; icon: string }[] {
  return [
    ...(kindOfSpace(space) === "track" ? [{ id: "participants" as const, name: "Participants", icon: "user" }] : []),
    { id: "forms", name: "Forms", icon: "form" }, { id: "pages", name: "Pages", icon: "page" },
  ];
}

/** "HL7 FHIR Connectathon 44 › SMART Imaging Access ›": a space's place, for crumbs (each part a link). */
export function SpacePath({ space, self = true }: { space: Space; self?: boolean }) {
  const spaces = useStore((s) => s.spaces);
  const event = kindOfSpace(space) === "track" ? eventSpaceOf(spaces, space) : undefined;
  return <>
    {event && <><Link to={spaceHome(event.key)}>{event.name}</Link><span className="crumb-sep" aria-hidden>›</span></>}
    {self && <><Link to={spaceHome(space.key)}>{space.name}</Link><span className="crumb-sep" aria-hidden>›</span></>}
  </>;
}
/** The space's name with its event: "HL7 FHIR Connectathon 44 › SMART Imaging Access" (plain text). */
export function spacePathText(spaces: Space[], key?: string) {
  const space = spaces.find((s) => s.key === key);
  if (!space) return key ?? "";
  const event = kindOfSpace(space) === "track" ? eventSpaceOf(spaces, space) : undefined;
  return event ? `${event.name} › ${space.name}` : space.name;
}

/**
 * Every space page's header: the event (for a track), the space's name with the shared action row
 * (src/views/kit/PageHeader.tsx), then any extra lines. The space's other pages are in the sidebar.
 */
export function SpaceHead({ space, current, actions, onEdit, agent, fhir, link, history, children }: {
  space: Space; current: SpaceTab; actions?: React.ReactNode; onEdit?: () => void; agent?: AgentTarget; fhir?: string; link?: string;
  history?: string; children?: React.ReactNode;
}) {
  return (
    <div className="page-head space-head">
      <div className="crumbs"><SpacePath space={space} self={current !== "overview"} /></div>
      <PageHeader title={<h1>{space.name}</h1>} space={space.key} actions={actions} onEdit={onEdit}
        agent={agent ?? spaceTarget({ group: space.raw ?? { id: space.id }, key: space.key, name: space.name })}
        fhir={fhir ?? `Group/${space.id}`} link={link ?? spaceTabUrl(space.key, current)} history={history} />
      {children}
    </div>
  );
}

// ---------- Issues mode: a tracker's views ----------
/** A tracker's views: List (`/t/<KEY>`), Board, Backlog, Reports; `?space=<KEY>` narrows any of them to one space. */
export type TrackerView = "list" | "board" | "backlog" | "reports";
export const TRACKER_VIEWS: { id: TrackerView; name: string; icon: string }[] = [
  { id: "board", name: "Board", icon: "board" },
  { id: "backlog", name: "Backlog", icon: "backlog" },
  { id: "list", name: "List", icon: "list" },
  { id: "reports", name: "Reports", icon: "chart" },
];
export const trackerUrl = (key: string, view: TrackerView = "list", space?: string) =>
  `/t/${key}${view === "list" ? "" : `/${view}`}${space ? `?space=${encodeURIComponent(space)}` : ""}`;

/** A tracker view's tracker, space filter and loaded issues (loading them). */
export function useTrackerScope(trackerKey: string, spaceKey?: string) {
  const tracker = useStore((s) => trackerByKey(trackerKey, s));
  const space = useStore((s) => spaceByKey(spaceKey, s));
  const scope: Scope | undefined = tracker ? { tracker: tracker.id, space: space?.id } : undefined;
  const key = scope ? scopeKey(scope) : "";
  const data = useStore((s) => (key ? s.data[key] : undefined));
  const ready = useStore((s) => s.spacesLoaded);
  useEffect(() => { if (scope && ready) loadScope(scope); }, [key, ready]);
  return { tracker, space, scope, data };
}

/** The spaces a tracker view can be narrowed to: those that use the tracker, then the one asked for. */
export function useFilterSpaces(tracker: Tracker | undefined, current?: Space): Space[] {
  const spaces = useStore((s) => s.spaces);
  const using = tracker ? spaces.filter((s) => s.trackers.includes(tracker.id)) : [];
  const ordered = spacesInOrder(spaces).map((x) => x.space).filter((s) => using.includes(s));
  return current && !ordered.includes(current) ? [...ordered, current] : ordered;
}

/**
 * Every tracker view's header: the tracker's name with the shared action row, its key prefix and
 * source, and the space filter (All spaces, or one of the spaces that use it). The views themselves
 * are in the sidebar.
 */
export function TrackerHead({ tracker, space, view, actions, children }: { tracker: Tracker; space?: Space; view: TrackerView; actions?: React.ReactNode; children?: React.ReactNode }) {
  const choices = useFilterSpaces(tracker, space);
  const name = TRACKER_VIEWS.find((v) => v.id === view)!.name;
  return (
    <div className="page-head tracker-head">
      <PageHeader title={<h1>{tracker.name} <span className="muted tracker-view-name">· {name}</span></h1>} actions={actions}
        fhir={`Task?tracker=Basic/${tracker.id}${space ? `&space=Group/${space.id}` : ""}&_sort=-_lastUpdated`} link={trackerUrl(tracker.key, view, space?.key)} />
      <div className="tracker-meta">
        {choices.length > 0 && (
          <label className="space-filter">
            <span className="muted">Space</span>
            <select className="select" value={space?.key ?? ""} onChange={(e) => navigate(trackerUrl(tracker.key, view, e.target.value || undefined))}>
              <option value="">All spaces</option>
              {choices.map((s) => <option key={s.id} value={s.key}>{s.name}</option>)}
            </select>
          </label>
        )}
        <span className="muted small">Keys <span className="mono">{tracker.key}-n</span>{tracker.source && <> · from <a href={tracker.source} target="_blank" rel="noreferrer">{tracker.source.replace(/^https?:\/\//, "")}</a></>}</span>
      </div>
      {children}
    </div>
  );
}

/** A tracker view's note on what is loaded: the first answer while the rest load, or the most recently changed of a big tracker. */
export function LoadedNote({ data }: { data?: { complete?: boolean; openTotal?: number } }) {
  const total = data?.openTotal ?? 0;
  if (data && !data.complete) return <p className="muted small loaded-note" role="status">The {FIRST_LOADED} most recently changed of {total.toLocaleString()} open issues; loading more…</p>;
  if (total > OPEN_LOADED) return <p className="muted small loaded-note">The {OPEN_LOADED.toLocaleString()} most recently changed of {total.toLocaleString()} open issues.</p>;
  return null;
}

// Epic chips: hue varies, but lightness/text carry the meaning, not colour alone.
const EPIC_COLORS = ["purple", "green", "yellow", "blue", "red", "orange"].map((h) => ({ background: `var(--${h}-subtle)`, color: `var(--${h}-strong)` }));
export function epicColor(id: string) {
  return EPIC_COLORS[[...id].reduce((a, c) => a + c.charCodeAt(0), 0) % EPIC_COLORS.length];
}
