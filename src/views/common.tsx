import React from "react";
import type { Space } from "../model";
import { Link } from "../router";
import { useStore } from "../store";
import { spaceTarget } from "../agent/targets";
import type { AgentTarget } from "../agent/AgentMenu";
import { eventSpaceOf, kindOfSpace } from "../connectathon/data";
import { PageHeader } from "./kit/PageHeader";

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

// ---------- Issues mode ----------
/** A tracker's page: what it is, and its issues (`?space=<KEY>` starts the list narrowed to a space). */
export const trackerUrl = (key: string, space?: string) => `/t/${key}${space ? `?space=${encodeURIComponent(space)}` : ""}`;

// Epic chips: hue varies, but lightness/text carry the meaning, not colour alone.
const EPIC_COLORS = ["purple", "green", "yellow", "blue", "red", "orange"].map((h) => ({ background: `var(--${h}-subtle)`, color: `var(--${h}-strong)` }));
export function epicColor(id: string) {
  return EPIC_COLORS[[...id].reduce((a, c) => a + c.charCodeAt(0), 0) % EPIC_COLORS.length];
}
