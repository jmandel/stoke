// People (/meetings/:eventId/speakers and /attendees): one section with a
// Speakers / Attendees toggle; a dense ruled list (avatar or monogram, name, title,
// organization) with each speaker's sessions at this meeting and an optional bio.

import React, { useMemo, useState } from "react";
import { Lock, Search, X } from "lucide-react";
import { Link } from "../workspace";
import { useStaticData } from "../useData";
import { LazyMarkdown } from "./LazyMarkdown";
import { ReadFailure } from "../ReadFailure";
import type { MeetingEvent, MeetingRosterPerson, MeetingSession } from "../../src/meetings/model";
import { fetchMeetingRoster } from "./api";
import { compareSessions, filterRoster, meetingUrl, normalizeProse, personUrl, sessionUrl } from "./helpers";
import { PersonAvatar } from "./components";

function profileKey(id?: string): string {
  if (!id) return "";
  const i = id.lastIndexOf(":");
  return i >= 0 ? id.slice(i + 1) : id;
}

export function RosterView({
  meeting,
  kind,
  hasAttendees = false,
  sessions,
}: {
  meeting: MeetingEvent;
  kind: "speakers" | "attendees";
  hasAttendees?: boolean;
  sessions?: MeetingSession[];
}) {
  const { data, error, retry } = useStaticData(
    `meeting-roster:${meeting.eventId}:${kind}`,
    (signal) => fetchMeetingRoster(meeting.eventId, kind, signal),
  );
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(120);

  const people = data?.status === "ok" ? data.data.people : [];
  const filtered = useMemo(() => filterRoster(people, query), [people, query]);

  const sessionsBySpeaker = useMemo(() => {
    const map = new Map<string, MeetingSession[]>();
    for (const s of sessions ?? []) {
      for (const sp of s.speakers) {
        for (const key of [profileKey(sp.profileId), sp.practitionerId ?? "", `name:${sp.name.trim().toLowerCase()}`]) {
          if (!key) continue;
          const list = map.get(key) ?? [];
          if (!list.includes(s)) list.push(s);
          map.set(key, list);
        }
      }
    }
    return map;
  }, [sessions]);

  const sessionsFor = (p: MeetingRosterPerson) =>
    (
      sessionsBySpeaker.get(profileKey(p.profileId)) ??
      (p.practitionerId ? sessionsBySpeaker.get(p.practitionerId) : undefined) ??
      sessionsBySpeaker.get(`name:${p.name.trim().toLowerCase()}`) ??
      []
    ).slice().sort(compareSessions);

  const toggle = (
    <div className="mtg-seg" role="group" aria-label="People">
      <Link to={meetingUrl(meeting.eventId, "speakers")} aria-current={kind === "speakers" ? "page" : undefined}>
        Speakers
      </Link>
      {(hasAttendees || kind === "attendees") && (
        <Link to={meetingUrl(meeting.eventId, "attendees")} aria-current={kind === "attendees" ? "page" : undefined}>
          Attendees
        </Link>
      )}
    </div>
  );

  let body: React.ReactNode;
  if (error) {
    body = <ReadFailure retry={retry}>Couldn’t load {kind} ({error}).</ReadFailure>;
  } else if (!data) {
    body = (
      <div className="mtg-loading-inline" role="status">
        <span className="spinner" /> Loading {kind}…
      </div>
    );
  } else if (data.status === "restricted") {
    body = (
      <p className="muted mtg-empty-line">
        <Lock size={14} aria-hidden="true" /> The {kind} list for this meeting needs an authorized account.
      </p>
    );
  } else if (data.status === "unavailable" || !people.length) {
    body = <p className="muted mtg-empty-line">No {kind} list is published for this meeting.</p>;
  } else {
    const shown = filtered.slice(0, limit);
    body = !shown.length ? (
      <p className="muted mtg-empty-line">No {kind} match “{query}”.</p>
    ) : (
      <>
        <ol className="mtg-people">
          {shown.map((person, i) => (
            <PersonRow
              key={`${person.practitionerId ?? person.profileId ?? person.name}-${i}`}
              person={person}
              meeting={meeting}
              sessions={kind === "speakers" ? sessionsFor(person) : []}
            />
          ))}
        </ol>
        {filtered.length > limit && (
          <div className="mtg-load-more">
            <button type="button" className="button" onClick={() => setLimit((n) => n + 120)}>
              Show more ({filtered.length - limit} remaining)
            </button>
          </div>
        )}
      </>
    );
  }

  return (
    <div className="mtg-roster">
      <div className="mtg-agenda-bar">
        {toggle}
        {people.length > 0 && (
          <label className="find-field mtg-agenda-search">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setLimit(120);
              }}
              placeholder="Name, organization, title…"
              aria-label={`Search ${kind}`}
            />
            {query && (
              <button type="button" className="icon-button" aria-label="Clear search" onClick={() => setQuery("")}>
                <X size={14} />
              </button>
            )}
          </label>
        )}
        {people.length > 0 && (
          <span className="mtg-agenda-summary">
            {filtered.length.toLocaleString("en-US")} {filtered.length === 1 ? "person" : "people"}
          </span>
        )}
      </div>
      {body}
    </div>
  );
}

function PersonRow({
  person,
  meeting,
  sessions,
}: {
  person: MeetingRosterPerson;
  meeting: MeetingEvent;
  sessions: MeetingSession[];
}) {
  const role = [person.title, person.affiliation].filter(Boolean).join(", ");
  // WGM groups meet every quarter under one title: list each title once.
  const byTitle: { first: MeetingSession; count: number }[] = [];
  for (const s of sessions) {
    const hit = byTitle.find((b) => b.first.title === s.title);
    if (hit) hit.count += 1;
    else byTitle.push({ first: s, count: 1 });
  }
  return (
    <li className="mtg-person">
      <PersonAvatar
        name={person.name}
        picUrl={person.picUrl}
        seed={person.practitionerId || person.profileId || person.name}
        size={36}
      />
      <div className="mtg-person-main">
        <div className="mtg-person-name">
          {person.practitionerId ? (
            <Link to={personUrl(person.practitionerId)} className="mtg-speaker is-linked">
              {person.name}
            </Link>
          ) : (
            <span>{person.name}</span>
          )}
        </div>
        {role && <div className="mtg-person-role">{role}</div>}
        {sessions.length > 0 && (
          <ul className="mtg-person-sessions">
            {byTitle.slice(0, 4).map(({ first, count }) => (
              <li key={first.id}>
                <Link to={sessionUrl(meeting.eventId, first)}>{first.title}</Link>
                {count > 1 && <span className="muted"> · {count} sessions</span>}
              </li>
            ))}
            {byTitle.length > 4 && <li className="muted">+{byTitle.length - 4} more</li>}
          </ul>
        )}
        {person.bio && (
          <details className="mtg-person-bio">
            <summary>Bio</summary>
            <LazyMarkdown text={normalizeProse(person.bio)} className="mtg-prose" />
          </details>
        )}
      </div>
      {person.location && <span className="mtg-person-loc">{person.location}</span>}
    </li>
  );
}
