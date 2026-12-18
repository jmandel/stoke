// Session Detail (/meetings/:eventId/sessions/:sessionId): content first.
// Title and when/where, an .ics download, then slides & recordings, speakers
// (Stoke profiles as links, imported names as plain text), the description at
// reading width, virtual access, polls and Q&A, and more sessions from the same track.
// "Add to my agenda" sits beside the .ics button (keyboard: a). Organizer posts that
// name this session appear in full above the materials.

import React, { useEffect, useRef } from "react";
import { ArrowUpRight, CalendarPlus, Copy } from "lucide-react";
import { Link, notify } from "../workspace";
import { useStaticData } from "../useData";
import { LazyMarkdown } from "./LazyMarkdown";
import { ReadFailure } from "../ReadFailure";
import type { MeetingEvent, MeetingSession, VenueLocation } from "../../src/meetings/model";
import { fetchSessionDetail } from "./api";
import {
  agendaUrl,
  buildSessionIcs,
  dayKeyInZone,
  formatClock,
  formatDayTab,
  formatDuration,
  formatTimeRange,
  icsFileName,
  isLogisticsName,
  isLogisticsSession,
  isSafeExternalUrl,
  meetingPlaceLabel,
  meetingUrl,
  normalizeProse,
  personUrl,
  relatedTrackSessions,
  sessionUrl,
  shortZoneName,
} from "./helpers";
import { MaterialRow, PickButton, PollCard, ThreadList, TrackRule } from "./components";
import { useMyAgenda } from "./useMyAgenda";
import { SessionUpdates } from "./AnnouncementViews";
import type { Announcement } from "./announcements";

export function SessionView({
  meeting,
  venue,
  sessionParam,
  sessions,
  announcements = [],
}: {
  meeting: MeetingEvent;
  venue?: VenueLocation;
  sessionParam: string;
  sessions?: MeetingSession[];
  announcements?: Announcement[];
}) {
  const { data, error, retry } = useStaticData(
    `meeting-session:${meeting.eventId}:${sessionParam}`,
    (signal) => fetchSessionDetail(meeting.eventId, sessionParam, signal),
  );
  const my = useMyAgenda(meeting.id);
  const current = data?.session;
  const canPlan = Boolean(current && (my.planned(current.id) || (current.status !== "cancelled" && !isLogisticsSession(current))));
  const toggleRef = useRef<() => void>(() => {});
  toggleRef.current = () => {
    if (current && canPlan) my.toggle(current.id, !my.planned(current.id));
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "a" || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      e.preventDefault();
      toggleRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (error) return <ReadFailure retry={retry}>Couldn’t load session ({error}).</ReadFailure>;

  if (data === undefined) {
    return (
      <div className="mtg-loading-inline" role="status">
        <span className="spinner" /> Loading session…
      </div>
    );
  }

  if (data === null) {
    return (
      <div className="mtg-session">
        <h1>Session not found</h1>
        <p className="muted">
          This session may have been removed or is not available in this workspace.{" "}
          <Link to={meetingUrl(meeting.eventId)}>Back to the agenda</Link>
        </p>
      </div>
    );
  }

  const { session, room, materials, qa, comments, polls } = data;
  const tz = meeting.timezone;
  const dayKey = dayKeyInZone(session.start, tz);
  const dayLabel = dayKey ? formatDayTab(dayKey).full.replace(/, \d{4}$/, "") : undefined;
  const zoneAbbr = shortZoneName(session.start, tz);
  const dur = formatDuration(session.minutesDuration);
  const roomName = room?.name ?? session.roomDisplay;
  const tracks = session.tracks.filter((t) => !isLogisticsName(t.name));
  const related = sessions ? relatedTrackSessions(session, sessions) : { sessions: [] };
  const roomTo = session.roomLocationId
    ? `${meetingUrl(meeting.eventId, "venue")}?room=${encodeURIComponent(session.roomLocationId)}`
    : meetingUrl(meeting.eventId, "venue");
  const ordered = [...materials].sort((a, b) =>
    a.kind === b.kind ? a.title.localeCompare(b.title) : a.kind === "video-recording" ? -1 : b.kind === "video-recording" ? 1 : 0,
  );

  const downloadIcs = () => {
    const place = [roomName, meetingPlaceLabel(meeting, venue)].filter(Boolean).join(", ");
    const ics = buildSessionIcs({
      session,
      meetingTitle: meeting.title,
      location: place || undefined,
      url: `${location.origin}${sessionUrl(meeting.eventId, session)}`,
    });
    if (!ics) return;
    const url = URL.createObjectURL(new Blob([ics], { type: "text/calendar;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = icsFileName(session.title);
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="mtg-session">
      <header className="mtg-session-head">
        {tracks.length > 0 && (
          <div className="mtg-session-tracks">
            {tracks.map((t) => (
              <Link key={t.id} to={agendaUrl(meeting.eventId, { tracks: [t.id], day: "all" })}>
                <TrackRule name={t.name.replace(/^[\s\-–·]+/, "")} />
              </Link>
            ))}
          </div>
        )}
        <h1>{session.title}</h1>
        <p className="mtg-session-when">
          {dayLabel && <span>{dayLabel}</span>}
          {session.start && (
            <span>
              {formatTimeRange(session.start, session.end, tz)}
              {zoneAbbr && ` ${zoneAbbr}`}
              {dur && <span className="muted"> · {dur}</span>}
            </span>
          )}
          {roomName && <Link to={roomTo}>{roomName}</Link>}
          {session.status === "cancelled" && <span className="mtg-flag">Cancelled</span>}
        </p>
        <div className="mtg-session-actions">
          {canPlan && (
            <PickButton
              planned={my.planned(session.id)}
              title={session.title}
              onToggle={(on) => my.toggle(session.id, on)}
              label
            />
          )}
          {session.start && (
            <button type="button" className="button small" onClick={downloadIcs}>
              <CalendarPlus size={14} aria-hidden="true" /> Add to calendar (.ics)
            </button>
          )}
          {session.parentSessionId && (
            <Link to={sessionUrl(meeting.eventId, { id: session.parentSessionId, sessionId: session.parentSessionId })} className="button small quiet">
              Part of a larger session
            </Link>
          )}
        </div>
      </header>

      <SessionUpdates list={announcements.filter((a) => a.sessionIds.includes(session.id))} meeting={meeting} />

      {ordered.length > 0 && (
        <section className="mtg-session-section">
          <h2>Slides &amp; recordings</h2>
          <div className="mtg-mlist">
            {ordered.map((m) => (
              <MaterialRow key={m.id} material={m} />
            ))}
          </div>
        </section>
      )}

      {session.speakers.length > 0 && (
        <section className="mtg-session-section">
          <h2>{session.speakers.length === 1 ? "Speaker" : "Speakers"}</h2>
          <ul className="mtg-speaker-list">
            {session.speakers.map((sp, i) => (
              <li key={`${sp.practitionerId ?? sp.profileId ?? sp.name}-${i}`}>
                {sp.practitionerId ? (
                  <Link to={personUrl(sp.practitionerId)} className="mtg-speaker is-linked">
                    {sp.name}
                    <ArrowUpRight size={12} aria-hidden="true" />
                  </Link>
                ) : (
                  <span className="mtg-speaker">{sp.name}</span>
                )}
                {sp.role && sp.role !== "speaker" && <span className="mtg-speaker-role">{sp.role}</span>}
              </li>
            ))}
          </ul>
          {session.speakers.some((s) => s.practitionerId) && session.speakers.some((s) => !s.practitionerId) && (
            <p className="mtg-footnote">Linked names open Stoke profiles; others are as listed in the meeting app.</p>
          )}
        </section>
      )}

      {session.descriptionMarkdown && (
        <section className="mtg-session-section">
          <h2>About this session</h2>
          <LazyMarkdown text={normalizeProse(session.descriptionMarkdown)} className="mtg-prose" />
        </section>
      )}

      {session.virtualEndpoints && session.virtualEndpoints.length > 0 && (
        <section className="mtg-session-section">
          <h2>Join online</h2>
          <ul className="mtg-virtual-list">
            {session.virtualEndpoints.map((ep, idx) => (
              <li key={idx}>
                <strong>{ep.service || ep.type || "Virtual room"}</strong>
                {isSafeExternalUrl(ep.url) && (
                  <a href={ep.url} target="_blank" rel="noopener noreferrer">
                    Open link
                  </a>
                )}
                {ep.meetingId && (
                  <span>
                    Meeting ID <code className="mono">{ep.meetingId}</code>
                  </span>
                )}
                {ep.password && (
                  <span>
                    Passcode <code className="mono">{ep.password}</code>
                    <button
                      type="button"
                      className="icon-button"
                      title="Copy passcode"
                      aria-label="Copy passcode"
                      onClick={() => {
                        void navigator.clipboard?.writeText(ep.password!).then(() => notify("Passcode copied"));
                      }}
                    >
                      <Copy size={13} />
                    </button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {polls.length > 0 && (
        <section className="mtg-session-section">
          <h2>Polls</h2>
          <div className="mtg-poll-list">
            {polls.map((poll) => (
              <PollCard key={poll.id} poll={poll} />
            ))}
          </div>
        </section>
      )}

      {qa.length > 0 && (
        <section className="mtg-session-section">
          <h2>Questions <small className="mono">{qa.length}</small></h2>
          <ThreadList messages={qa} mode="qa" timezone={tz} meetingTitle={meeting.title} />
        </section>
      )}

      {comments.length > 0 && (
        <section className="mtg-session-section">
          <h2>Discussion <small className="mono">{comments.length}</small></h2>
          <ThreadList messages={comments} mode="chronological" timezone={tz} meetingTitle={meeting.title} />
        </section>
      )}

      {related.track && related.sessions.length > 0 && (
        <section className="mtg-session-section">
          <h2>
            More from <TrackRule name={related.track.name.replace(/^[\s\-–·]+/, "")} /> at this meeting
          </h2>
          <ol className="mtg-related">
            {related.sessions.map((s) => {
              const dk = dayKeyInZone(s.start, tz);
              return (
                <li key={s.id} aria-current={s.id === session.id ? "true" : undefined}>
                  <span className="mtg-related-when">
                    {dk ? formatDayTab(dk).weekday : ""} {formatClock(s.start, tz)}
                  </span>
                  <Link to={sessionUrl(meeting.eventId, s)}>{s.title}</Link>
                </li>
              );
            })}
          </ol>
          <p className="mtg-footnote">
            <Link to={agendaUrl(meeting.eventId, { tracks: [related.track.id], day: "all" })}>
              See the whole track in the agenda
            </Link>
          </p>
        </section>
      )}
    </div>
  );
}
