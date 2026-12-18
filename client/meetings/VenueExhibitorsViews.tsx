// Venue & Rooms (/meetings/:eventId/venue) + Exhibitors & Sponsors (/meetings/:eventId/exhibitors).

import React, { useMemo, useState } from "react";
import { Store } from "lucide-react";
import { Link, go, useWorkspace } from "../workspace";
import { downloadBinary } from "../scopedMedia";
import { useStaticData } from "../useData";
import { LazyMarkdown } from "./LazyMarkdown";
import { ReadFailure } from "../ReadFailure";
import type {
  MeetingAffiliation,
  MeetingEvent,
  MeetingSession,
  RoomLocation,
  VenueLocation,
} from "../../src/meetings/model";
import { fetchMeetingAffiliations, fetchVenueRooms } from "./api";
import {
  agendaUrl,
  compareSessions,
  dayKeyInZone,
  formatClock,
  formatDayTab,
  isLocalBinaryUrl,
  isLogisticsSession,
  materialDownloadName,
  materialGroup,
  meetingUrl,
  numberPins,
  projectFloormapPins,
  sessionUrl,
  spreadPins,
  venueLines,
  type ClientMaterial,
} from "./helpers";
import { MeetingBinaryImage } from "./components";

export function VenueView({
  meeting,
  venue,
  materials,
  sessions,
  roomsById,
}: {
  meeting: MeetingEvent;
  venue?: VenueLocation;
  materials?: ClientMaterial[];
  sessions?: MeetingSession[];
  roomsById?: Map<string, RoomLocation>;
}) {
  const href = useWorkspace((s) => s.href);
  const selectedRoomId = useMemo(() => new URL(href, location.origin).searchParams.get("room") ?? "", [href]);
  const [hoverId, setHoverId] = useState("");
  const select = (id: string) =>
    go(`${meetingUrl(meeting.eventId, "venue")}${id && id !== selectedRoomId ? `?room=${encodeURIComponent(id)}` : ""}`, true);

  const roomsRes = useStaticData(
    meeting.venueLocationId ? `meeting-rooms:${meeting.venueLocationId}` : "",
    (signal) => fetchVenueRooms(meeting.venueLocationId!, signal),
  );

  const floormaps = useMemo(
    () => (materials ?? []).filter((m) => m.kind === "floormap" && isLocalBinaryUrl(m.url)),
    [materials],
  );
  const planDocs = useMemo(
    () => (materials ?? []).filter((m) => materialGroup(m) === "venue" && !floormaps.includes(m)),
    [materials, floormaps],
  );
  const [activeMapId, setActiveMapId] = useState("");
  const currentMap = floormaps.find((f) => f.id === activeMapId) ?? floormaps[0];

  const rooms = useMemo(() => {
    const byId = new Map<string, RoomLocation>();
    for (const r of roomsById?.values() ?? []) byId.set(r.id, r);
    for (const r of roomsRes.data ?? []) byId.set(r.id, r);
    return [...byId.values()];
  }, [roomsRes.data, roomsById]);

  const sessionsByRoom = useMemo(() => {
    const map = new Map<string, MeetingSession[]>();
    for (const s of sessions ?? []) {
      if (!s.roomLocationId || isLogisticsSession(s)) continue;
      const list = map.get(s.roomLocationId) ?? [];
      list.push(s);
      map.set(s.roomLocationId, list);
    }
    for (const list of map.values()) list.sort(compareSessions);
    return map;
  }, [sessions]);

  const pins = useMemo(
    () => (currentMap ? spreadPins(projectFloormapPins(rooms, currentMap.id)) : []),
    [rooms, currentMap],
  );
  const numbers = useMemo(() => numberPins(pins), [pins]);
  const orderedRooms = useMemo(
    () =>
      [...rooms].sort((a, b) => {
        const na = numbers.get(a.id) ?? Infinity;
        const nb = numbers.get(b.id) ?? Infinity;
        return na - nb || a.name.localeCompare(b.name);
      }),
    [rooms, numbers],
  );

  const lines = venueLines(venue);
  const virtual = meeting.mode === "virtual" || venue?.mode === "virtual";
  const focusId = hoverId || selectedRoomId;
  const selectedRoom = rooms.find((r) => r.id === selectedRoomId);
  const selectedSessions = selectedRoom ? sessionsByRoom.get(selectedRoom.id) ?? [] : [];
  const tz = meeting.timezone;

  return (
    <div className="mtg-venue">
      <header className="mtg-venue-head">
        {virtual ? (
          <h2>Online meeting</h2>
        ) : (
          <>
            <h2>{lines.name ?? lines.address ?? "Venue"}</h2>
            {(lines.address || lines.city) && lines.name && (
              <p className="muted">{[lines.address, lines.city].filter(Boolean).join(" · ")}</p>
            )}
            {!lines.name && lines.city && <p className="muted">{lines.city}</p>}
          </>
        )}
        {planDocs.length > 0 && (
          <p className="mtg-venue-docs">
            {planDocs.map((d) =>
              d.hasLocalBlob && d.url ? (
                <a key={d.id} href={d.url} download={materialDownloadName(d.title, d.contentType)} onClick={(e) => downloadBinary(e, e.currentTarget)}>
                  {d.title}
                </a>
              ) : (
                <span key={d.id}>{d.title}</span>
              ),
            )}
          </p>
        )}
      </header>

      <div className={`mtg-venue-grid${currentMap ? " has-map" : ""}`}>
        <section className="mtg-rooms" aria-label="Rooms">
          <h3>
            {virtual ? "Virtual rooms" : "Rooms"} {rooms.length > 0 && <small className="mono">{rooms.length}</small>}
          </h3>
          {roomsRes.error ? (
            <ReadFailure retry={roomsRes.retry}>Couldn’t load rooms ({roomsRes.error}).</ReadFailure>
          ) : !roomsRes.data && meeting.venueLocationId && !rooms.length ? (
            <div className="mtg-loading-inline" role="status">
              <span className="spinner" /> Loading rooms…
            </div>
          ) : !rooms.length ? (
            <p className="muted">No rooms are listed for this meeting.</p>
          ) : (
            <ol className="mtg-room-list">
              {orderedRooms.map((room) => {
                const n = numbers.get(room.id);
                const count = sessionsByRoom.get(room.id)?.length ?? 0;
                return (
                  <li key={room.id}>
                    <button
                      type="button"
                      className="mtg-room-row"
                      aria-pressed={room.id === selectedRoomId}
                      data-focus={room.id === focusId || undefined}
                      onMouseEnter={() => setHoverId(room.id)}
                      onMouseLeave={() => setHoverId("")}
                      onFocus={() => setHoverId(room.id)}
                      onBlur={() => setHoverId("")}
                      onClick={() => select(room.id)}
                    >
                      <span className={`mtg-room-num${n ? "" : " is-blank"}`}>{n ?? ""}</span>
                      <span className="mtg-room-name">{room.name}</span>
                      <small className="mono">{count ? `${count}` : ""}</small>
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
        </section>

        {currentMap && (
          <section className="mtg-map" aria-label="Floor map">
            {floormaps.length > 1 && (
              <div className="mtg-seg" role="group" aria-label="Floor">
                {floormaps.map((m) => (
                  <button key={m.id} type="button" aria-pressed={m.id === currentMap.id} onClick={() => setActiveMapId(m.id)}>
                    {m.title}
                  </button>
                ))}
              </div>
            )}
            <div className="mtg-map-stage">
              <MeetingBinaryImage url={currentMap.url} alt={currentMap.title || "Venue floor map"} className="mtg-map-img" />
              {pins.map(({ room, leftPct, topPct }) => {
                const n = numbers.get(room.id);
                const focused = room.id === focusId;
                return (
                  <button
                    key={room.id}
                    type="button"
                    className={`mtg-pin${focused ? " is-focus" : ""}${room.id === selectedRoomId ? " is-selected" : ""}`}
                    style={{ left: `${leftPct}%`, top: `${topPct}%` }}
                    aria-label={`${n}. ${room.name}`}
                    aria-pressed={room.id === selectedRoomId}
                    onMouseEnter={() => setHoverId(room.id)}
                    onMouseLeave={() => setHoverId("")}
                    onClick={() => select(room.id)}
                  >
                    {n}
                    {focused && <span className="mtg-pin-tag">{room.name}</span>}
                  </button>
                );
              })}
            </div>
            <p className="mtg-footnote">{currentMap.title}</p>
          </section>
        )}
      </div>

      {selectedRoom && (
        <section className="mtg-room-detail" aria-label={`Sessions in ${selectedRoom.name}`}>
          <h3>
            {selectedRoom.name}
            <Link to={agendaUrl(meeting.eventId, { room: selectedRoom.id, day: "all" })} className="mtg-quiet-link">
              Open in agenda
            </Link>
          </h3>
          {selectedSessions.length ? (
            <ol className="mtg-related">
              {selectedSessions.slice(0, 12).map((s) => {
                const dk = dayKeyInZone(s.start, tz);
                return (
                  <li key={s.id}>
                    <span className="mtg-related-when">
                      {dk ? formatDayTab(dk).weekday : ""} {formatClock(s.start, tz)}
                    </span>
                    <Link to={sessionUrl(meeting.eventId, s)}>{s.title}</Link>
                  </li>
                );
              })}
              {selectedSessions.length > 12 && <li className="muted">and {selectedSessions.length - 12} more</li>}
            </ol>
          ) : (
            <p className="muted">No sessions are scheduled in this room.</p>
          )}
        </section>
      )}
    </div>
  );
}

export function ExhibitorsView({ meeting }: { meeting: MeetingEvent }) {
  const { data, error, retry } = useStaticData(
    `meeting-affiliations:${meeting.id}`,
    (signal) => fetchMeetingAffiliations(meeting.id, signal),
  );

  if (error) {
    return <ReadFailure retry={retry}>Couldn’t load exhibitors &amp; sponsors ({error}).</ReadFailure>;
  }

  if (!data) {
    return (
      <div className="mtg-loading-inline" role="status">
        <span className="spinner" /> Loading exhibitors &amp; sponsors…
      </div>
    );
  }

  if (!data.length) {
    return (
      <div className="empty mtg-empty-box">
        <Store size={22} className="muted" aria-hidden="true" />
        <h3>No exhibitors or sponsors listed</h3>
        <p className="muted">No sponsor or exhibitor profiles are attached to this meeting.</p>
      </div>
    );
  }

  const sponsors = data.filter((a) => a.kind === "sponsor");
  const exhibitors = data.filter((a) => a.kind === "exhibitor");

  return (
    <div className="mtg-exhibitors">
      {sponsors.length > 0 && (
        <section className="mtg-org-section">
          <div className="mtg-group-head">
            <h2>Sponsors</h2>
            <span className="mono muted">{sponsors.length}</span>
          </div>
          <div className="mtg-org-grid">
            {sponsors.map((aff) => (
              <AffiliationCard key={aff.id} aff={aff} />
            ))}
          </div>
        </section>
      )}

      {exhibitors.length > 0 && (
        <section className="mtg-org-section">
          <div className="mtg-group-head">
            <h2>Exhibitors</h2>
            <span className="mono muted">{exhibitors.length}</span>
          </div>
          <div className="mtg-org-grid">
            {exhibitors.map((aff) => (
              <AffiliationCard key={aff.id} aff={aff} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function AffiliationCard({ aff }: { aff: MeetingAffiliation }) {
  const hasLogo = isLocalBinaryUrl(aff.logoUrl);
  return (
    <article className="mtg-org-card">
      <div className="mtg-org-head">
        {hasLogo ? (
          <div className="mtg-org-logo">
            <MeetingBinaryImage url={aff.logoUrl} alt={aff.organizationName} />
          </div>
        ) : (
          <div className="mtg-org-monogram" aria-hidden="true">
            {aff.organizationName.slice(0, 2).toUpperCase()}
          </div>
        )}
        <div className="mtg-org-title">
          <h3>{aff.organizationName}</h3>
          <div className="mtg-org-badges">
            {aff.tier && <span className="mtg-pill mtg-pill-accent">{aff.tier}</span>}
            {aff.booth && <span className="mtg-pill mono">Booth {aff.booth}</span>}
          </div>
        </div>
      </div>
      {aff.slogan && <p className="mtg-org-slogan">{aff.slogan}</p>}
      {aff.description && (
        <details className="mtg-org-desc">
          <summary>About {aff.organizationName}</summary>
          <LazyMarkdown text={aff.description} />
        </details>
      )}
    </article>
  );
}
