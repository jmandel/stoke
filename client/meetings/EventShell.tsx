// Meeting Event Shell (/meetings/:eventId/*): a slim editorial header (kind, title,
// dates, place, collapsible About, collapsed Organizer updates) and six consolidated
// sections. Legacy routes (/speakers, /attendees, /community, /notices, /exhibitors)
// resolve into People, Discussion and About. Session pages show only a breadcrumb
// above the session itself. Announcements load after the community probe and
// never hold up the agenda.

import React, { lazy, Suspense, useMemo } from "react";
import { ArrowLeft, ChevronRight, FileText } from "lucide-react";
import { Link } from "../workspace";
import { peekDataCache, useStaticData } from "../useData";
import { PageLoading } from "../PageLoading";
import { ReadFailure } from "../ReadFailure";
import { LazyMarkdown } from "./LazyMarkdown";
import {
  fetchAnnouncements,
  fetchMeetingAgenda,
  fetchMeetingEvent,
  fetchMeetingMaterials,
  probeEventFeatures,
} from "./api";
import {
  formatDateRange,
  isLocalBinaryUrl,
  materialGroup,
  meetingKindLabel,
  meetingModeLabel,
  meetingPlaceLabel,
  detectQuarterSlots,
  meetingUrl,
  normalizeProse,
  sectionForTab,
  venueLines,
  type EventSection,
  type EventTab,
} from "./helpers";
import { MeetingBinaryImage } from "./components";
import { AgendaView } from "./AgendaView";
import { matchAnnouncements } from "./announcements";

const SessionView = lazy(() => import("./SessionView").then((m) => ({ default: m.SessionView })));
const RosterView = lazy(() => import("./PeopleViews").then((m) => ({ default: m.RosterView })));
const MaterialsView = lazy(() => import("./MaterialsView").then((m) => ({ default: m.MaterialsView })));
const CommunityView = lazy(() => import("./CommunityView").then((m) => ({ default: m.CommunityView })));
const OrganizerUpdates = lazy(() => import("./AnnouncementViews").then((m) => ({ default: m.OrganizerUpdates })));
const PhotosView = lazy(() => import("./PhotosView").then((m) => ({ default: m.PhotosView })));
const ExhibitorsView = lazy(() => import("./VenueExhibitorsViews").then((m) => ({ default: m.ExhibitorsView })));
const VenueView = lazy(() => import("./VenueExhibitorsViews").then((m) => ({ default: m.VenueView })));

export function EventShell({
  eventParam,
  tab,
  sessionParam,
}: {
  eventParam: string;
  tab?: EventTab;
  sessionParam?: string;
}) {
  const eventRes = useStaticData(
    `meeting-event:${eventParam}`,
    (signal) => fetchMeetingEvent(eventParam, signal),
  );

  const meeting = eventRes.data?.meeting;
  const venue = eventRes.data?.venue;
  // Skip full-meeting agenda, materials, feature probe, and announcements fetches when
  // landing directly on a single SessionView; reuse cached data if already visited.
  const loadEventData = Boolean(meeting && !sessionParam);

  const agendaRes = useStaticData(
    loadEventData ? `meeting-agenda:${meeting!.id}` : "",
    (signal) => fetchMeetingAgenda(meeting!.id, signal),
  );
  const materialsRes = useStaticData(
    loadEventData ? `meeting-materials:${meeting!.id}` : "",
    (signal) => fetchMeetingMaterials(meeting!.id, signal),
  );
  const featuresRes = useStaticData(
    loadEventData ? `meeting-features:${meeting!.id}` : "",
    (signal) => probeEventFeatures(meeting!.id, meeting!.eventId, signal),
  );

  const announcementsRes = useStaticData(
    loadEventData && featuresRes.data?.hasCommunity ? `meeting-announcements:${meeting!.id}` : "",
    (signal) => fetchAnnouncements(meeting!.id, signal),
  );
  const cachedAgenda = sessionParam && meeting
    ? peekDataCache<Awaited<ReturnType<typeof fetchMeetingAgenda>>>(`meeting-agenda:${meeting.id}`)
    : undefined;
  const cachedAnnouncements = sessionParam && meeting
    ? peekDataCache<Awaited<ReturnType<typeof fetchAnnouncements>>>(`meeting-announcements:${meeting.id}`)
    : undefined;
  const agendaSessions = agendaRes.data?.sessions ?? cachedAgenda?.sessions;
  const announcementMsgs = announcementsRes.data ?? cachedAnnouncements;
  const announcements = useMemo(() => {
    if (!meeting || !announcementMsgs?.length) return [];
    const list = agendaSessions ?? [];
    return matchAnnouncements(announcementMsgs, {
      meeting,
      sessions: list,
      quarters: detectQuarterSlots(list, meeting.timezone, meeting.kind),
    });
  }, [meeting, announcementMsgs, agendaSessions]);
  const sessionsById = useMemo(() => new Map((agendaSessions ?? []).map((s) => [s.id, s])), [agendaSessions]);

  const emptyRooms = useMemo(() => new Map(), []);
  const materialCount = useMemo(
    () => materialsRes.data?.filter((m) => materialGroup(m) !== "venue").length,
    [materialsRes.data],
  );

  if (eventRes.error) {
    return (
      <article className="page-frame mtg-event">
        <Link to="/meetings" className="mtg-back-link">
          <ArrowLeft size={15} /> All meetings
        </Link>
        <ReadFailure retry={eventRes.retry}>Couldn’t load meeting ({eventRes.error}).</ReadFailure>
      </article>
    );
  }

  if (eventRes.data === undefined) return <PageLoading />;

  if (eventRes.data === null || !meeting) {
    return (
      <article className="page-frame mtg-event">
        <Link to="/meetings" className="mtg-back-link">
          <ArrowLeft size={15} /> All meetings
        </Link>
        <div className="empty">
          <h1>Meeting not found</h1>
          <p className="muted">No meeting matches “{eventParam}”.</p>
          <Link to="/meetings" className="button">
            Browse all meetings
          </Link>
        </div>
      </article>
    );
  }

  const sessions = agendaSessions;
  const roomsById = agendaRes.data?.roomsById ?? cachedAgenda?.roomsById ?? emptyRooms;

  if (sessionParam) {
    return (
      <article className="page-frame mtg-event is-session">
        <nav className="mtg-breadcrumb" aria-label="Breadcrumb">
          <Link to="/meetings">Meetings</Link>
          <ChevronRight size={13} aria-hidden="true" />
          <Link to={meetingUrl(meeting.eventId)}>{meeting.title}</Link>
        </nav>
        <Suspense fallback={<PageLoading />}>
          <SessionView
            meeting={meeting}
            venue={venue}
            sessionParam={sessionParam}
            sessions={sessions}
            announcements={announcements}
          />
        </Suspense>
      </article>
    );
  }

  const activeTab: EventTab = tab ?? "agenda";
  const section: EventSection = sectionForTab(activeTab);
  const features = featuresRes.data;
  const dateLabel = formatDateRange(meeting.startDate, meeting.endDate, meeting.timezone);
  const place = meetingPlaceLabel(meeting, venue);
  const vl = venueLines(venue);
  const venueName = meeting.mode !== "virtual" && vl.name && vl.name !== place && !/^\d/.test(vl.name) ? vl.name : "";

  const navTabs: { id: EventSection; label: string; to: string; count?: number }[] = [
    { id: "agenda", label: "Agenda", to: meetingUrl(meeting.eventId), count: sessions?.length },
    { id: "people", label: "People", to: meetingUrl(meeting.eventId, "speakers") },
    { id: "materials", label: "Slides & Videos", to: meetingUrl(meeting.eventId, "materials"), count: materialCount },
    { id: "venue", label: meeting.mode === "virtual" ? "Rooms" : "Venue", to: meetingUrl(meeting.eventId, "venue") },
    ...(features?.hasCommunity || section === "discussion"
      ? [{ id: "discussion" as const, label: "Discussion", to: meetingUrl(meeting.eventId, "discussion") }]
      : []),
    ...(features?.hasPhotos || section === "photos"
      ? [{ id: "photos" as const, label: "Photos", to: meetingUrl(meeting.eventId, "photos") }]
      : []),
    ...(section === "about"
      ? [{ id: "about" as const, label: "Exhibitors & Sponsors", to: meetingUrl(meeting.eventId, "exhibitors") }]
      : []),
  ];

  return (
    <article className="page-frame mtg-event">
      <header className="mtg-event-head">
        <div className="mtg-event-eyebrow eyebrow">
          <Link to="/meetings">Meetings</Link>
          <span aria-hidden="true">/</span>
          <span>{meetingKindLabel(meeting.kind)}</span>
          {meeting.mode !== "in-person" && <span>· {meetingModeLabel(meeting.mode)}</span>}
        </div>
        <div className="mtg-event-titlebar">
          {isLocalBinaryUrl(meeting.logoUrl) && (
            <span className="mtg-event-logo">
              <MeetingBinaryImage url={meeting.logoUrl} alt="" />
            </span>
          )}
          <h1>{meeting.title}</h1>
        </div>
        <p className="mtg-event-dateline">
          <span>{dateLabel}</span>
          {place && <span>{place}</span>}
          {venueName && <span className="muted">{venueName}</span>}
        </p>
        <details className="mtg-about">
          <summary>About this meeting</summary>
          <div className="mtg-about-body">
            {meeting.aboutMarkdown && <LazyMarkdown text={normalizeProse(meeting.aboutMarkdown)} className="mtg-prose" />}
            <p className="mtg-about-links">
              <Link to={meetingUrl(meeting.eventId, "exhibitors")}>Exhibitors &amp; sponsors</Link>
              {(meeting.relatedPageIds ?? []).map((pid) => (
                <Link key={pid} to={`/pages/${encodeURIComponent(pid)}`}>
                  <FileText size={13} aria-hidden="true" /> {pid}
                </Link>
              ))}
            </p>
          </div>
        </details>
        {announcements.length > 0 && (
          <Suspense fallback={null}>
            <OrganizerUpdates list={announcements} meeting={meeting} sessionsById={sessionsById} />
          </Suspense>
        )}
      </header>

      <nav className="tabs mtg-subnav" aria-label="Meeting sections">
        {navTabs.map((t) => (
          <Link key={t.id} to={t.to} aria-current={section === t.id ? "page" : undefined}>
            {t.label}
            {typeof t.count === "number" && t.count > 0 && <small className="mono">{t.count}</small>}
          </Link>
        ))}
      </nav>

      <div className="mtg-event-body">
        {section === "agenda" ? (
          <AgendaView
            meeting={meeting}
            sessions={sessions}
            roomsById={roomsById}
            materials={materialsRes.data}
            loading={!agendaRes.data && !agendaRes.error}
            error={agendaRes.error}
            retry={agendaRes.retry}
            announcements={announcements}
          />
        ) : (
          <Suspense fallback={<PageLoading />}>
            {section === "people" ? (
              <RosterView
                key={`${activeTab}:${meeting.eventId}`}
                meeting={meeting}
                kind={activeTab === "attendees" ? "attendees" : "speakers"}
                hasAttendees={Boolean(features?.hasAttendees)}
                sessions={sessions}
              />
            ) : section === "materials" ? (
              <MaterialsView
                meeting={meeting}
                materials={materialsRes.data}
                sessions={sessions}
                loading={!materialsRes.data && !materialsRes.error}
                error={materialsRes.error}
                retry={materialsRes.retry}
              />
            ) : section === "discussion" ? (
              <CommunityView meeting={meeting} />
            ) : section === "photos" ? (
              <PhotosView meeting={meeting} />
            ) : section === "about" ? (
              <ExhibitorsView meeting={meeting} />
            ) : (
              <VenueView meeting={meeting} venue={venue} materials={materialsRes.data} sessions={sessions} roomsById={roomsById} />
            )}
          </Suspense>
        )}
      </div>
    </article>
  );
}
