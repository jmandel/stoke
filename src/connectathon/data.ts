// Loading connectathon data for the screens: an event with its tracks, or one track with its page
// and sign-ups. Everything is read through the app's FHIR client (the proxy, logged in the inspector).
//
// Reads per screen:
//   track: Composition?subject=Group/<track>&category=home  (its page and the page's draft)
//          QuestionnaireResponse?subject=Group/<track>       (sign-ups)
//          Questionnaire?url=<participation>
//   event: Composition?subject=Group/<event>&category=home (its page and draft; the track list on
//          it is an ordinary live list, src/blocks)
import { useCallback, useEffect, useState } from "react";
import { searchAll } from "../fhir";
import type { Space } from "../model";
import { getState, useStore } from "../store";
import type { Questionnaire, QuestionnaireResponse } from "../forms/model";
import { CS_WIKI, compositionToPage, type Page } from "../wiki/model";
import { eventOfTrack, importSourceOf, participantFromResponse, spaceKindOf, CAT_EXT_GROUP, type ImportSource, type Participant } from "./model";
import { participationUrl } from "./questionnaires";

// ---------- spaces ----------
export const kindOfSpace = (s?: Space) => spaceKindOf(s?.raw);
/** The event space a track space belongs to. */
export const eventSpaceOf = (spaces: Space[], track?: Space) => {
  const id = track ? eventOfTrack(track.raw) : undefined;
  return id ? spaces.find((s) => s.id === id) : undefined;
};
/** An event's track spaces, by name. */
export const tracksOfEvent = (spaces: Space[], event?: Space) =>
  event ? spaces.filter((s) => kindOfSpace(s) === "track" && eventOfTrack(s.raw) === event.id).sort((a, b) => a.name.localeCompare(b.name)) : [];

export interface Lead { id: string; name: string; email?: string }
/** A space's leads: its Group members with member-role lead, named from their Practitioner. */
export function leadsOf(group: any): Lead[] {
  const users = getState().users;
  const ids = (group?.member || [])
    .filter((m: any) => (m.extension || []).some((e: any) => e.url === CAT_EXT_GROUP.memberRole && e.valueCode === "lead"))
    .map((m: any) => m.entity?.reference?.replace(/^Practitioner\//, "")).filter(Boolean) as string[];
  return [...new Set(ids)].map((id) => ({ id, name: users.get(id)?.name ?? id, email: users.get(id)?.email }));
}

// ---------- pages ----------
const homeQuery = (groups: string[], publishedOnly = false) =>
  `Composition?subject=${groups.map((g) => `Group/${g}`).join(",")}&category=${encodeURIComponent(`${CS_WIKI}|home`)}${publishedOnly ? "&status=final,amended" : ""}&_count=200`;
/** A Group's home page and its draft, from the Compositions found for it. */
function homeOf(cs: any[], groupId: string) {
  const mine = cs.filter((c) => c.subject?.reference === `Group/${groupId}`).map(compositionToPage);
  const page = mine.find((p) => !p.draftOf);
  return { page, draft: page ? mine.find((p) => p.draftOf === page.id) : undefined };
}

// ---------- responses ----------
const live = (qr: QuestionnaireResponse) => qr.status !== "entered-in-error" && qr.status !== "stopped";
const urlOf = (canonical?: string) => (canonical ?? "").split("|")[0];
const latestFirst = (a: QuestionnaireResponse, b: QuestionnaireResponse) => (b.authored ?? "").localeCompare(a.authored ?? "");
const latestVersion = (qs: Questionnaire[], url: string) =>
  qs.filter((q) => q.url === url).sort((a, b) => (parseInt(b.version ?? "1", 10) || 1) - (parseInt(a.version ?? "1", 10) || 1))[0];

/** Everything the screens compute for one track. */
export interface TrackData {
  group: any; page?: Page; draft?: Page; source?: ImportSource; leads: Lead[];
  participationQrs: QuestionnaireResponse[]; participants: Participant[];
}
function computeTrack(group: any, home: { page?: Page; draft?: Page }, qrs: QuestionnaireResponse[]): TrackData {
  const participationQrs = qrs.filter((q) => urlOf(q.questionnaire) === participationUrl(group.id) && live(q)).sort(latestFirst);
  return {
    group, ...home, source: importSourceOf(home.page?.raw) ?? importSourceOf(group), leads: leadsOf(group),
    participationQrs, participants: participationQrs.map(participantFromResponse),
  };
}

/** A small loader: data, error and a reload that keeps showing the old data meanwhile. */
export function useLoader<T>(key: string | undefined, load: () => Promise<T>) {
  const [state, setState] = useState<{ key?: string; data?: T; error?: string }>({});
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!key) return;
    let on = true;
    load().then((data) => on && setState({ key, data }), (e) => on && setState((s) => ({ ...s, key, error: String(e?.message ?? e) })));
    return () => { on = false; };
  }, [key, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data: state.key === key ? state.data : undefined, error: state.key === key ? state.error : undefined, reload };
}

// ---------- one track ----------
export interface TrackBundle extends TrackData {
  event?: Space;
  forms: { participation?: Questionnaire };
}
export function useTrack(space?: Space) {
  const spaces = useStore((s) => s.spaces);
  const users = useStore((s) => s.users);
  const event = eventSpaceOf(spaces, space);
  return useLoader<TrackBundle>(space ? `${space.id}:${space.versionId}:${users.size}` : undefined, async () => {
    const g = space!.raw;
    const [cs, qrs, forms] = await Promise.all([
      searchAll(homeQuery([g.id]), true),
      searchAll(`QuestionnaireResponse?subject=Group/${g.id}&_count=500`, true),
      searchAll(`Questionnaire?url=${encodeURIComponent(participationUrl(g.id))}&_count=50`, true),
    ]);
    return { ...computeTrack(g, homeOf(cs, g.id), qrs), event, forms: { participation: latestVersion(forms, participationUrl(g.id)) } };
  });
}

// ---------- an event ----------
export interface EventBundle { page?: Page; draft?: Page }
export function useEvent(space?: Space) {
  return useLoader<EventBundle>(space ? `${space.id}:${space.versionId}` : undefined, async () => homeOf(await searchAll(homeQuery([space!.id]), true), space!.id));
}
