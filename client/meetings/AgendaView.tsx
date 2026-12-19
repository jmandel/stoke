// Agenda (/meetings/:eventId): day strip in the meeting's timezone, a searchable
// track picker (grouped by facet), room filter and a meals & breaks toggle, all kept
// in the URL; hairline rows in /calendar's grammar, WGM quarter headings, quiet
// logistics rows, and a Now / Next strip while the meeting is running.
// "My agenda": a + / ✓ on each row, an All ⇄ Mine switch that keeps the day, filters
// and scroll position, overlap notes, and a multi-event .ics export. Organizer
// updates show on the rows and days they concern.

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CalendarArrowDown, Film, Megaphone, Presentation, Search, Video, X } from "lucide-react";
import { Link, go, useWorkspace } from "../workspace";
import { ReadFailure } from "../ReadFailure";
import type { MeetingEvent, MeetingSession, RoomLocation } from "../../src/meetings/model";
import {
  agendaRowTracks,
  agendaUrl,
  buildAgendaIcs,
  buildSessionIndex,
  buildTrackOptions,
  collectTracks,
  dayKeyInZone,
  defaultAgendaDay,
  detectQuarterSlots,
  filterIndexedSessions,
  formatClock,
  icsFileName,
  findOverlaps,
  formatDayTab,
  groupSessionsByDay,
  groupSessionsByTimeSlot,
  isLogisticsName,
  isLogisticsSession,
  meetingPhase,
  nowAndNext,
  parseAgendaParams,
  primaryTrack,
  quarterForSession,
  sessionUrl,
  shortZoneName,
  type AgendaParams,
  type ClientMaterial,
} from "./helpers";
import { PickButton, SpeakerList, TrackPicker, TrackRule } from "./components";
import { useMyAgenda } from "./useMyAgenda";
import { announcementsBySession, announcementsForDay, type Announcement } from "./announcements";
import { DayUpdates } from "./AnnouncementViews";

type Badges = { slides: number; videos: number };

export function AgendaView({
  meeting,
  sessions,
  roomsById,
  materials,
  loading,
  error,
  retry,
  announcements = [],
}: {
  meeting: MeetingEvent;
  sessions?: MeetingSession[];
  roomsById: Map<string, RoomLocation>;
  materials?: ClientMaterial[];
  loading: boolean;
  error?: string;
  retry: () => void;
  announcements?: Announcement[];
}) {
  const my = useMyAgenda(meeting.id);
  const listRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ id: string; start: string; top: number } | null>(null);
  const href = useWorkspace((s) => s.href);
  const params = useMemo(() => parseAgendaParams(new URL(href, location.origin).search), [href]);
  const [query, setQuery] = useState(params.q ?? "");
  const lastPushed = useRef(params.q ?? "");
  const tz = meeting.timezone;
  const all = sessions ?? [];

  const update = (patch: Partial<AgendaParams>) =>
    go(agendaUrl(meeting.eventId, { ...params, q: query || undefined, ...patch }), true);

  // Sync URL -> search input when Back/Forward or "Clear filters" updates ?q=.
  useEffect(() => {
    const urlQ = params.q ?? "";
    if (urlQ !== lastPushed.current) {
      lastPushed.current = urlQ;
      setQuery(urlQ);
    }
  }, [params.q]);

  // Keep ?q= in step with the search box without pushing history on every keystroke.
  useEffect(() => {
    if ((params.q ?? "") === query) return;
    const t = setTimeout(() => {
      lastPushed.current = query;
      go(agendaUrl(meeting.eventId, { ...params, q: query || undefined }), true);
    }, 300);
    return () => clearTimeout(t);
  }, [query, meeting.eventId, params]);

  const days = useMemo(() => groupSessionsByDay(all, tz), [all, tz]);
  const live = meetingPhase(meeting) === "live";
  const todayKey = live ? dayKeyInZone(new Date().toISOString(), tz) : undefined;

  const activeDay = useMemo(
    () => defaultAgendaDay(meeting, days, params.day),
    [meeting, days, params.day],
  );

  useEffect(() => {
    const strip = stripRef.current;
    const selected = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!strip || !selected) return;
    const left = selected.offsetLeft;
    const right = left + selected.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
  }, [activeDay, days.length]);

  const trackGroups = useMemo(() => buildTrackOptions(collectTracks(meeting, all), all), [meeting, all]);
  const trackNames = useMemo(() => {
    const m = new Map<string, { name: string; color?: string }>();
    for (const g of trackGroups) for (const o of g.options) m.set(o.id, { name: o.name, color: o.color });
    return m;
  }, [trackGroups]);
  const quarters = useMemo(() => detectQuarterSlots(all, tz, meeting.kind), [all, tz, meeting.kind]);

  const roomName = (s: MeetingSession) =>
    (s.roomLocationId ? roomsById.get(s.roomLocationId)?.name : undefined) ?? s.roomDisplay;

  const rooms = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of roomsById.values()) map.set(r.id, r.name);
    for (const s of all) {
      if (s.roomLocationId && !map.has(s.roomLocationId)) map.set(s.roomLocationId, s.roomDisplay || s.roomLocationId);
    }
    return [...map.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [roomsById, all]);

  const badgesBySession = useMemo(() => {
    const map = new Map<string, Badges>();
    for (const m of materials ?? []) {
      for (const sid of m.sessionIds) {
        const entry = map.get(sid) ?? { slides: 0, videos: 0 };
        if (m.kind === "video-recording") entry.videos += 1;
        else if (m.kind === "slide-deck" || m.kind === "handout") entry.slides += 1;
        map.set(sid, entry);
      }
    }
    return map;
  }, [materials]);

  const sessionIndex = useMemo(() => buildSessionIndex(all, tz, roomsById), [all, tz, roomsById]);
  const plannedSet = useMemo(() => new Set(my.ids), [my.ids]);
  const trackKey = params.tracks.join(",");
  const filtered = useMemo(() => {
    const list = filterIndexedSessions(sessionIndex, {
      day: activeDay,
      trackIds: params.tracks,
      roomId: params.room,
      query,
      hideLogistics: params.mine || !params.logistics,
    });
    return params.mine ? list.filter((s) => plannedSet.has(s.id)) : list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionIndex, activeDay, trackKey, params.room, params.logistics, params.mine, plannedSet, query]);
  const nowNextSessions = useMemo(
    () =>
      live
        ? filterIndexedSessions(sessionIndex, {
            trackIds: params.tracks,
            roomId: params.room,
            query,
            hideLogistics: true,
          })
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [live, sessionIndex, trackKey, params.room, query],
  );
  const planned = useMemo(() => all.filter((s) => plannedSet.has(s.id)), [all, plannedSet]);
  const overlaps = useMemo(() => findOverlaps(planned), [planned]);
  const plannedByDay = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of planned) {
      const d = dayKeyInZone(s.start, tz) ?? "unscheduled";
      m.set(d, (m.get(d) ?? 0) + 1);
    }
    return m;
  }, [planned, tz]);
  const sessionsById = useMemo(() => new Map(all.map((s) => [s.id, s])), [all]);
  const titleById = useMemo(() => new Map(all.map((s) => [s.id, s.title])), [all]);
  const updatesBySession = useMemo(() => announcementsBySession(announcements), [announcements]);

  // Switching All ⇄ Mine keeps the reader's place: remember the first row in view,
  // then after the switch scroll that row (or the next one by time) back to the same spot.
  const switchMine = (mine: boolean) => {
    const rows = listRef.current?.querySelectorAll<HTMLElement>(".mtg-arow[data-sid]") ?? [];
    const first = [...rows].find((r) => r.getBoundingClientRect().bottom > 80);
    anchor.current = first ? { id: first.dataset.sid!, start: first.dataset.start ?? "", top: first.getBoundingClientRect().top } : null;
    update({ mine });
  };
  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    if (!a || !listRef.current) return;
    const rows = [...listRef.current.querySelectorAll<HTMLElement>(".mtg-arow[data-sid]")];
    const el = rows.find((r) => r.dataset.sid === a.id) ?? rows.find((r) => (r.dataset.start ?? "") >= a.start);
    if (el) window.scrollBy(0, el.getBoundingClientRect().top - a.top);
  }, [params.mine]);

  const exportIcs = () => {
    const ics = buildAgendaIcs({
      sessions: planned,
      meetingTitle: meeting.title,
      location: (s) => roomName(s as MeetingSession),
      url: (s) => `${location.origin}${sessionUrl(meeting.eventId, s as MeetingSession)}`,
    });
    if (!ics) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar;charset=utf-8" }));
    a.download = icsFileName(`${meeting.title} my agenda`);
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const sections = useMemo(() => {
    const groups = activeDay === "all" ? groupSessionsByDay(filtered, tz) : [{ day: activeDay, sessions: filtered }];
    return groups.map((g) => ({ day: g.day, slots: groupSessionsByTimeSlot(g.sessions, tz) }));
  }, [activeDay, filtered, tz]);

  const zoneAbbr = shortZoneName(all[0]?.start ?? meeting.startDate, tz);
  const viewerZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const viewerAbbr = viewerZone && viewerZone !== tz ? shortZoneName(all[0]?.start ?? meeting.startDate, viewerZone) : "";

  if (error) return <ReadFailure retry={retry}>Couldn’t load the agenda ({error}).</ReadFailure>;
  if (loading && !sessions) {
    return (
      <div className="mtg-loading-inline" role="status">
        <span className="spinner" /> Loading agenda…
      </div>
    );
  }
  if (!all.length) return <p className="muted mtg-empty-line">No sessions are published for this meeting yet.</p>;

  const hasFilter = Boolean(params.tracks.length || params.room || query.trim());
  const contentCount = filtered.filter((s) => !isLogisticsSession(s)).length;
  const showsNewEnd = (prev: MeetingSession, s: MeetingSession) =>
    !isQuietRow(s, badgesBySession) &&
    Boolean(s.end) &&
    s.end !== (isQuietRow(prev, badgesBySession) ? undefined : prev.end);

  return (
    <div className="mtg-agenda">
      {live && (
        <NowNext
          meeting={meeting}
          sessions={nowNextSessions}
          roomName={roomName}
        />
      )}

      <div className="mtg-day-strip" ref={stripRef} role="tablist" aria-label="Agenda days">
        {days.map((d) => {
          const label = d.day === "unscheduled" ? { weekday: "", monthDay: "Unscheduled" } : formatDayTab(d.day);
          return (
            <button
              key={d.day}
              type="button"
              role="tab"
              aria-selected={activeDay === d.day || (days.length === 1 && activeDay === "all")}
              onClick={() => update({ day: d.day })}
            >
              <span className="mtg-ds-wk">{label.weekday}</span>
              <span className="mtg-ds-day">{label.monthDay.replace(/^[A-Za-z]+ /, "")}</span>
              {d.day === todayKey && <span className="mtg-ds-today">Today</span>}
              {(plannedByDay.get(d.day) ?? 0) > 0 &&
                (params.mine ? (
                  <span className="mtg-ds-picks" aria-label={`${plannedByDay.get(d.day)} planned`}>
                    {plannedByDay.get(d.day)}
                  </span>
                ) : (
                  <span className="mtg-ds-dot" aria-label="Has planned sessions" />
                ))}
            </button>
          );
        })}
        {days.length > 1 && (
          <button type="button" role="tab" aria-selected={activeDay === "all"} onClick={() => update({ day: "all" })}>
            <span className="mtg-ds-wk">All</span>
            <span className="mtg-ds-day">{days.length} days</span>
            {params.mine && planned.length > 0 && <span className="mtg-ds-picks">{planned.length}</span>}
          </button>
        )}
      </div>

      <div className="mtg-agenda-bar">
        <div className="mtg-seg mtg-mine-switch" role="group" aria-label="Which sessions">
          <button type="button" aria-pressed={!params.mine} onClick={() => params.mine && switchMine(false)}>
            All
          </button>
          <button
            type="button"
            aria-pressed={params.mine}
            onClick={() => !params.mine && switchMine(true)}
            title={my.mode === "account" ? "Sessions on your agenda" : "Sessions on your agenda (saved in this browser)"}
          >
            My agenda <small className="mono">{my.ids.length}</small>
          </button>
        </div>
        <label className="find-field mtg-agenda-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search titles, speakers, rooms…"
            aria-label="Search agenda"
          />
          {query && (
            <button type="button" className="icon-button" aria-label="Clear search" onClick={() => setQuery("")}>
              <X size={14} />
            </button>
          )}
        </label>
        {trackGroups.length > 0 && (
          <TrackPicker groups={trackGroups} selected={params.tracks} onChange={(tracks) => update({ tracks })} />
        )}
        {rooms.length > 1 && (
          <select
            aria-label="Filter by room"
            className="mtg-room-select"
            value={params.room ?? ""}
            onChange={(e) => update({ room: e.target.value || undefined })}
          >
            <option value="">All rooms</option>
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        )}
        {!params.mine && (
          <label className="mtg-check">
            <input type="checkbox" checked={params.logistics} onChange={(e) => update({ logistics: e.target.checked })} />
            Meals &amp; breaks
          </label>
        )}
        <span className="mtg-agenda-summary">
          {planned.length > 0 && (
            <button type="button" className="mtg-text-button mtg-export" onClick={exportIcs}>
              <CalendarArrowDown size={13} aria-hidden="true" /> Export my agenda (.ics)
            </button>
          )}
          {contentCount} {params.mine ? "planned" : contentCount === 1 ? "session" : "sessions"}
          {zoneAbbr && <> · times in {zoneAbbr}</>}
          {viewerAbbr && viewerAbbr !== zoneAbbr && <span className="muted"> (you’re on {viewerAbbr})</span>}
        </span>
      </div>

      {(params.tracks.length > 0 || params.room) && (
        <div className="mtg-active-filters">
          {params.tracks.map((id) => (
            <span key={id} className="mtg-active-filter">
              <TrackRule name={trackNames.get(id)?.name ?? id} color={trackNames.get(id)?.color} />
              <button
                type="button"
                aria-label={`Remove ${trackNames.get(id)?.name ?? id}`}
                onClick={() => update({ tracks: params.tracks.filter((t) => t !== id) })}
              >
                <X size={12} />
              </button>
            </span>
          ))}
          {params.room && (
            <span className="mtg-active-filter">
              <span>{rooms.find((r) => r.id === params.room)?.name ?? "Room"}</span>
              <button type="button" aria-label="Remove room filter" onClick={() => update({ room: undefined })}>
                <X size={12} />
              </button>
            </span>
          )}
        </div>
      )}

      {activeDay !== "all" && <DayUpdates list={announcementsForDay(announcements, activeDay)} meeting={meeting} sessionsById={sessionsById} />}

      {!filtered.length && params.mine ? (
        <MineEmpty
          activeDay={activeDay}
          plannedByDay={plannedByDay}
          total={planned.length}
          hasFilter={hasFilter}
          onDay={(day) => update({ day })}
          onAll={() => switchMine(false)}
        />
      ) : !filtered.length ? (
        <p className="muted mtg-empty-line">
          No sessions match{activeDay !== "all" ? " on this day" : ""}.{" "}
          {hasFilter && (
            <button
              type="button"
              className="mtg-text-button"
              onClick={() => {
                lastPushed.current = "";
                setQuery("");
                go(agendaUrl(meeting.eventId, { day: params.day }), true);
              }}
            >
              Clear filters
            </button>
          )}
          {activeDay !== "all" && days.length > 1 && (
            <>
              {" "}
              <button type="button" className="mtg-text-button" onClick={() => update({ day: "all" })}>
                Search all days
              </button>
            </>
          )}
        </p>
      ) : (
        <div className="mtg-agenda-list" ref={listRef}>
          {sections.map((section) => (
            <section key={section.day} className="mtg-day">
              {activeDay === "all" && (
                <h2 className="mtg-day-heading">
                  {section.day === "unscheduled" ? "Unscheduled" : formatDayTab(section.day).full}
                </h2>
              )}
              {section.slots.map((slot) => {
                const quarter = slot.items[0] ? quarterForSession(slot.items[0].session, quarters, tz) : undefined;
                const slotContent = slot.items.filter((i) => !isQuietRow(i.session, badgesBySession)).length;
                const slotPicks = slot.items.filter((i) => plannedSet.has(i.session.id)).length;
                return (
                  <div key={slot.key} className={`mtg-slot${quarter ? " is-quarter" : ""}`}>
                    {quarter && (
                      <div className="mtg-quarter">
                        <span className="mtg-q-label">{quarter.label}</span>
                        <span className="muted">
                          {params.mine ? (slotContent === 1 ? "1 planned" : `${slotContent} planned`) : `${slotContent} ${slotContent === 1 ? "session" : "sessions"}`}
                        </span>
                        {!params.mine && slotPicks > 0 && <span className="mtg-q-picks">{slotPicks} on your agenda</span>}
                      </div>
                    )}
                    {slot.items.map(({ session, children }, i) => (
                      <AgendaRow
                        key={session.id}
                        eventId={meeting.eventId}
                        session={session}
                        subSessions={children}
                        room={roomName(session)}
                        tz={tz}
                        showTime={i === 0 || showsNewEnd(slot.items[i - 1].session, session)}
                        trackColor={(id) => trackNames.get(id)?.color}
                        badges={badgesBySession.get(session.id)}
                        quiet={isQuietRow(session, badgesBySession)}
                        planned={plannedSet.has(session.id)}
                        onPlan={(on) => my.toggle(session.id, on)}
                        overlapsWith={(overlaps.get(session.id) ?? []).map((id) => titleById.get(id) ?? "another session")}
                        updates={updatesBySession.get(session.id)}
                      />
                    ))}
                  </div>
                );
              })}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function MineEmpty({
  activeDay,
  plannedByDay,
  total,
  hasFilter,
  onDay,
  onAll,
}: {
  activeDay: string;
  plannedByDay: Map<string, number>;
  total: number;
  hasFilter: boolean;
  onDay: (day: string) => void;
  onAll: () => void;
}) {
  if (!total) {
    return (
      <p className="muted mtg-empty-line">
        Your agenda for this meeting is empty. Use <span className="mtg-inline-plus">+</span> beside any session to add it.{" "}
        <button type="button" className="mtg-text-button" onClick={onAll}>
          Show all sessions
        </button>
      </p>
    );
  }
  const others = [...plannedByDay.entries()].filter(([d]) => d !== activeDay && d !== "unscheduled").sort(([a], [b]) => a.localeCompare(b));
  const dayName = activeDay === "all" ? "" : formatDayTab(activeDay).weekday;
  return (
    <p className="muted mtg-empty-line">
      {hasFilter ? "No planned sessions match these filters" : `Nothing planned${dayName ? ` for ${dayName}` : ""}`}.{" "}
      {others.map(([d, n], i) => (
        <React.Fragment key={d}>
          {i > 0 && " · "}
          <button type="button" className="mtg-text-button" onClick={() => onDay(d)}>
            {formatDayTab(d).weekday} has {n}
          </button>
        </React.Fragment>
      ))}
      {others.length > 0 && " · "}
      <button type="button" className="mtg-text-button" onClick={onAll}>
        Show all{dayName ? ` ${dayName}` : ""} sessions
      </button>
    </p>
  );
}

function isQuietRow(s: MeetingSession, badges: Map<string, Badges>): boolean {
  const b = badges.get(s.id);
  return isLogisticsSession(s) && !b?.slides && !b?.videos;
}

function AgendaRow({
  eventId,
  session,
  subSessions,
  room,
  tz,
  showTime,
  trackColor,
  badges,
  quiet,
  planned,
  onPlan,
  overlapsWith,
  updates,
}: {
  eventId: string;
  session: MeetingSession;
  subSessions: MeetingSession[];
  room?: string;
  tz?: string;
  showTime: boolean;
  trackColor?: (id: string) => string | undefined;
  badges?: Badges;
  quiet: boolean;
  planned: boolean;
  onPlan: (planned: boolean) => void;
  overlapsWith: string[];
  updates?: Announcement[];
}) {
  const contentTracks = quiet ? [] : agendaRowTracks(session);
  const track = primaryTrack(contentTracks);
  const others = contentTracks.filter((t) => t !== track);
  const clean = (n: string) => n.replace(/^[\s\-–·]+/, "");
  const cancelled = session.status === "cancelled";
  const hasSub = session.speakers.length > 0 || badges?.slides || badges?.videos || (session.virtualEndpoints?.length ?? 0) > 0;
  const hasDetails =
    (!quiet && hasSub) || (planned && overlapsWith.length > 0) || Boolean(updates?.length) || subSessions.length > 0;

  return (
    <div
      className={`mtg-arow${quiet ? " is-quiet" : ""}${cancelled ? " is-cancelled" : ""}${planned ? " is-planned" : ""}`}
      data-sid={session.id}
      data-start={session.start ?? ""}
    >
      <span className="mtg-arow-pick">
        {(planned || (!quiet && !cancelled && !isLogisticsSession(session))) && (
          <PickButton planned={planned} title={session.title} onToggle={onPlan} />
        )}
      </span>
      <span className="mtg-arow-time">
        {showTime && session.start ? (
          <>
            <time dateTime={session.start}>{formatClock(session.start, tz)}</time>
            {session.end && !quiet && <small>{formatClock(session.end, tz)}</small>}
          </>
        ) : null}
      </span>
      <div className="mtg-arow-head">
        <Link to={sessionUrl(eventId, session)} className="mtg-arow-title">
          {session.title}
        </Link>
        {cancelled && <span className="mtg-flag">Cancelled</span>}
      </div>
      {(track || room) && (
        <div className="mtg-arow-meta">
          {track && (
            <span className="mtg-arow-track">
              <TrackRule name={clean(track.name)} color={trackColor?.(track.id)} />
              {others.length > 0 && (
                <small className="mtg-arow-more" title={others.map((t) => clean(t.name)).join(", ")}>
                  +{others.slice(0, 2).map((t) => clean(t.name)).join(", ")}
                  {others.length > 2 && ` +${others.length - 2}`}
                </small>
              )}
            </span>
          )}
          {room && <span className="mtg-arow-room">{room}</span>}
        </div>
      )}
      {hasDetails && (
        <div className="mtg-arow-details">
          {!quiet && hasSub ? (
            <div className="mtg-arow-sub">
              {session.speakers.length > 0 && <SpeakerList speakers={session.speakers} limit={4} />}
              {badges?.slides ? (
                <span className="mtg-arow-badge">
                  <Presentation size={12} aria-hidden="true" /> {badges.slides === 1 ? "Slides" : `${badges.slides} decks`}
                </span>
              ) : null}
              {badges?.videos ? (
                <span className="mtg-arow-badge">
                  <Film size={12} aria-hidden="true" /> {badges.videos === 1 ? "Video" : `${badges.videos} videos`}
                </span>
              ) : null}
              {(session.virtualEndpoints?.length ?? 0) > 0 && (
                <span className="mtg-arow-badge">
                  <Video size={12} aria-hidden="true" /> Online
                </span>
              )}
            </div>
          ) : null}
          {planned && overlapsWith.length > 0 && (
            <div className="mtg-arow-overlap" title={overlapsWith.join("\n")}>
              Overlaps {overlapsWith[0]}
              {overlapsWith.length > 1 && ` and ${overlapsWith.length - 1} more`}
            </div>
          )}
          {updates?.map((u) => (
            <div key={u.id} className={`mtg-arow-update is-${u.kind}`}>
              <Megaphone size={12} aria-hidden="true" />
              <Link to={sessionUrl(eventId, session) + "#organizer-updates"}>Organizer update: {u.subject}</Link>
            </div>
          ))}
          {subSessions.length > 0 && (
            <ol className="mtg-arow-children">
              {subSessions.map((sub) => (
                <li key={sub.id}>
                  <span className="mtg-arow-child-time">{formatClock(sub.start, tz)}</span>
                  <Link to={sessionUrl(eventId, sub)}>{sub.title}</Link>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}

function NowNext({
  meeting,
  sessions,
  roomName,
}: {
  meeting: MeetingEvent;
  sessions: MeetingSession[];
  roomName: (s: MeetingSession) => string | undefined;
}) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(t);
  }, []);
  const { current, next } = nowAndNext(sessions, now);
  if (!current.length && !next.length) return null;
  const tz = meeting.timezone;
  const list = (items: MeetingSession[]) => (
    <ul>
      {items.slice(0, 6).map((s) => (
        <li key={s.id}>
          <Link to={sessionUrl(meeting.eventId, s)}>{s.title}</Link>
          {roomName(s) && <span className="mtg-now-room">{roomName(s)}</span>}
        </li>
      ))}
      {items.length > 6 && <li className="muted">and {items.length - 6} more</li>}
    </ul>
  );
  return (
    <section className="mtg-now" aria-label="Now and next">
      {current.length > 0 && (
        <div>
          <div className="eyebrow mtg-now-label">Now</div>
          {list(current)}
        </div>
      )}
      {next.length > 0 && (
        <div>
          <div className="eyebrow">Next · {formatClock(next[0].start, tz)}</div>
          {list(next)}
        </div>
      )}
    </section>
  );
}
