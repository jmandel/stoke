// Organizer announcements in context: a collapsed "Organizer updates" list under
// the event header (every post, grouped before / during / after, repeated posts
// folded under the newest), a one-line strip above each agenda day, and the full
// post on the sessions it names. Nothing renders when there are no posts (signed
// out, restricted, or none published), and nothing here blocks the agenda.

import React from "react";
import { ChevronRight, Megaphone } from "lucide-react";
import { Link } from "../workspace";
import { LazyMarkdown } from "./LazyMarkdown";
import type { MeetingEvent, MeetingSession } from "../../src/meetings/model";
import { formatClock, formatDayTab, formatShortDate, normalizeProse, sessionUrl } from "./helpers";
import { collapseSeries, type Announcement } from "./announcements";

function when(a: Announcement, tz?: string): string {
  if (!a.sent) return "";
  return `${formatShortDate(a.sent, tz)} · ${formatClock(a.sent, tz)}`;
}

function UpdateItem({
  a,
  meeting,
  sessionsById,
  open = false,
  earlier = [],
}: {
  a: Announcement;
  meeting: MeetingEvent;
  sessionsById?: Map<string, MeetingSession>;
  open?: boolean;
  earlier?: Announcement[];
}) {
  const linked = (a.sessionIds ?? []).map((id) => sessionsById?.get(id)).filter((s): s is MeetingSession => Boolean(s));
  return (
    <details className={`mtg-update is-${a.kind}`} open={open}>
      <summary>
        <ChevronRight size={13} aria-hidden="true" className="mtg-update-caret" />
        <span className="mtg-update-subject">{a.subject}</span>
        <span className="mtg-update-when">{when(a, meeting.timezone)}</span>
      </summary>
      <div className="mtg-update-body">
        {a.body && <LazyMarkdown text={normalizeProse(a.body)} className="mtg-prose" />}
        {linked.length > 0 && (
          <p className="mtg-update-links">
            {linked.map((s) => (
              <Link key={s.id} to={sessionUrl(meeting.eventId, s)}>
                {s.title}
              </Link>
            ))}
          </p>
        )}
        {earlier.length > 0 && (
          <details className="mtg-update-earlier">
            <summary>
              {earlier.length} earlier {earlier.length === 1 ? "version" : "versions"}
            </summary>
            {earlier.map((e) => (
              <UpdateItem key={e.id} a={e} meeting={meeting} sessionsById={sessionsById} />
            ))}
          </details>
        )}
      </div>
    </details>
  );
}

function UpdateList({
  list,
  meeting,
  sessionsById,
}: {
  list: Announcement[];
  meeting: MeetingEvent;
  sessionsById?: Map<string, MeetingSession>;
}) {
  return (
    <div className="mtg-update-list">
      {collapseSeries(list).map(({ latest, earlier }) => (
        <UpdateItem key={latest.id} a={latest} earlier={earlier} meeting={meeting} sessionsById={sessionsById} />
      ))}
    </div>
  );
}

/** Under the event header: every organizer post for the meeting, collapsed to one line. */
export function OrganizerUpdates({
  list,
  meeting,
  sessionsById,
}: {
  list: Announcement[];
  meeting: MeetingEvent;
  sessionsById?: Map<string, MeetingSession>;
}) {
  if (!list.length) return null;
  const latest = list[0];
  const before = list.filter((a) => a.phase === "before" || a.phase === "undated");
  const after = list.filter((a) => a.phase === "after");
  const during = list.filter((a) => a.phase === "during");
  const days = [...new Set(during.map((a) => a.day!))].sort();
  return (
    <details className="mtg-updates">
      <summary>
        <Megaphone size={14} aria-hidden="true" />
        <span className="mtg-updates-label">Organizer updates</span>
        <small className="mono">{list.length}</small>
        <span className="mtg-updates-latest">
          {latest.subject}
          {latest.sent && <span className="muted"> · {formatShortDate(latest.sent, meeting.timezone)}</span>}
        </span>
      </summary>
      <div className="mtg-updates-body">
        {after.length > 0 && (
          <section>
            <h3>After the meeting</h3>
            <UpdateList list={after} meeting={meeting} sessionsById={sessionsById} />
          </section>
        )}
        {[...days].reverse().map((d) => (
          <section key={d}>
            <h3>{formatDayTab(d).full.replace(/, \d{4}$/, "")}</h3>
            <UpdateList list={during.filter((a) => a.day === d)} meeting={meeting} sessionsById={sessionsById} />
          </section>
        ))}
        {before.length > 0 && (
          <section>
            <h3>Before the meeting</h3>
            <UpdateList list={before} meeting={meeting} sessionsById={sessionsById} />
          </section>
        )}
      </div>
    </details>
  );
}

/** Above one agenda day: the organizer posts that concern it, collapsed to one line. */
export function DayUpdates({
  list,
  meeting,
  sessionsById,
}: {
  list: Announcement[];
  meeting: MeetingEvent;
  sessionsById?: Map<string, MeetingSession>;
}) {
  if (!list.length) return null;
  return (
    <details className="mtg-day-updates">
      <summary>
        <Megaphone size={13} aria-hidden="true" />
        <span className="mtg-day-updates-label">
          {list.length === 1 ? "Organizer update" : `${list.length} organizer updates`}
        </span>
        <span className="mtg-updates-latest">{list[0].subject}</span>
      </summary>
      <UpdateList list={list} meeting={meeting} sessionsById={sessionsById} />
    </details>
  );
}

/** On a session page: the posts that name this session, shown in full. */
export function SessionUpdates({ list, meeting }: { list: Announcement[]; meeting: MeetingEvent }) {
  if (!list.length) return null;
  return (
    <section className="mtg-session-updates" id="organizer-updates">
      <h2 className="eyebrow">
        <Megaphone size={13} aria-hidden="true" /> Organizer {list.length === 1 ? "update" : "updates"}
      </h2>
      {list.map((a) => (
        <UpdateItem key={a.id} a={a} meeting={meeting} open />
      ))}
    </section>
  );
}
