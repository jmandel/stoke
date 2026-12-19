// Meetings directory (/meetings): a highlight line for the current or latest
// meeting, one filter input + meeting type pills, and a ruled, year-grouped
// list of every meeting in Stoke's hairline grammar.

import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Search, X } from "lucide-react";
import { Link, go, useWorkspace } from "../workspace";
import { useStaticData } from "../useData";
import { PageLoading } from "../PageLoading";
import { ReadFailure } from "../ReadFailure";
import { PageHeader } from "../ui/PageHeader";
import { SegmentedControl } from "../ui/SegmentedControl";
import type { MeetingKind } from "../../src/meetings/model";
import { fetchMeetingCounts, fetchMeetingsDirectory, type MeetingCounts } from "./api";
import {
  archiveUrl,
  featuredMeeting,
  filterMeetings,
  formatDateRange,
  groupMeetingsByYear,
  meetingKindLabel,
  meetingKinds,
  meetingModeLabel,
  meetingPlaceLabel,
  meetingUrl,
  parseArchiveParams,
  type MeetingDirectoryEntry,
} from "./helpers";
import { useMyAgenda } from "./useMyAgenda";

const KIND_FILTERS: readonly { id: MeetingKind | "all"; label: string }[] = [
  { id: "all", label: "All" },
  { id: "wgm", label: "WGM" },
  { id: "connectathon", label: "Connectathon" },
  { id: "devdays", label: "DevDays" },
];

function withoutYear(label: string): string {
  return label.replace(/,\s*\d{4}$/, "");
}

function fmtCount(n?: number): string {
  return typeof n === "number" ? n.toLocaleString("en-US") : "";
}

export function DirectoryView() {
  const href = useWorkspace((s) => s.href);
  const params = useMemo(() => parseArchiveParams(new URL(href, location.origin).search), [href]);
  const { data, error, retry } = useStaticData("meetings-directory", fetchMeetingsDirectory);

  const [draft, setDraft] = useState(params.q);
  const lastPushed = useRef(params.q);
  useEffect(() => {
    // Back/forward or an external link changed ?q= — follow it.
    if (params.q !== lastPushed.current) {
      lastPushed.current = params.q;
      setDraft(params.q);
    }
  }, [params.q]);
  useEffect(() => {
    if (draft === params.q) return;
    const t = setTimeout(() => {
      lastPushed.current = draft;
      go(archiveUrl({ ...params, q: draft }), true);
    }, 260);
    return () => clearTimeout(t);
  }, [draft, params]);

  const setKind = (kind: MeetingKind | "all") => go(archiveUrl({ kind, q: draft }), true);
  const reset = () => {
    setDraft("");
    lastPushed.current = "";
    go(archiveUrl({}), true);
  };

  if (error) {
    return (
      <article className="landing mtg-archive">
        <PageHeader title="Events" eyebrow="HL7 Working Group Meetings, Connectathons & DevDays" />
        <ReadFailure retry={retry}>Couldn’t load events ({error}).</ReadFailure>
      </article>
    );
  }

  if (!data) return <PageLoading />;

  const featured = featuredMeeting(data);

  return (
    <article className="landing mtg-archive">
      <PageHeader
        eyebrow="HL7 Working Group Meetings, Connectathons & DevDays"
        title="Events"
        description="Schedules, tracks, slides, and recordings from HL7 conferences and Connectathons."
      />
      {featured && <FeaturedLine entry={featured.entry} phase={featured.phase} />}

      <EventsList
        entries={data}
        query={draft}
        onQuery={setDraft}
        kind={params.kind}
        onKind={setKind}
        onReset={reset}
      />
    </article>
  );
}

function FeaturedLine({ entry, phase }: { entry: MeetingDirectoryEntry; phase: string }) {
  const { meeting, venue } = entry;
  const planned = useMyAgenda(meeting.id).ids.length;
  const label = phase === "live" ? "Happening now" : phase === "upcoming" ? "Up next" : "Most recent";
  const place = meetingPlaceLabel(meeting, venue);
  return (
    <Link to={meetingUrl(meeting.eventId)} className={`mtg-featured is-${phase}`}>
      <span className="mtg-featured-label">{label}</span>
      <span className="mtg-featured-title">{meeting.title}</span>
      <span className="mtg-featured-meta">
        <span>
          {formatDateRange(meeting.startDate, meeting.endDate, meeting.timezone)}
          {place && ` · ${place}`}
        </span>
        {planned > 0 && <span className="mtg-er-planned">{planned} on my agenda</span>}
      </span>
      <ArrowRight size={15} aria-hidden="true" />
    </Link>
  );
}

function EventsList({
  entries,
  query,
  onQuery,
  kind,
  onKind,
  onReset,
}: {
  entries: MeetingDirectoryEntry[];
  query: string;
  onQuery: (q: string) => void;
  kind: MeetingKind | "all";
  onKind: (k: MeetingKind | "all") => void;
  onReset: () => void;
}) {
  // Only fall back to _summary=count queries for meetings that lack denormalized count extensions.
  const missingCountIds = useMemo(
    () =>
      entries
        .filter(
          ({ meeting }) =>
            typeof meeting.sessionCount !== "number" ||
            typeof meeting.slideCount !== "number" ||
            typeof meeting.videoCount !== "number",
        )
        .map((e) => e.meeting.id),
    [entries],
  );
  const counts = useStaticData(
    missingCountIds.length ? `meetings-counts:${missingCountIds.join(",")}` : "",
    (signal) => fetchMeetingCounts(missingCountIds, signal),
  );
  const kindCounts = useMemo(() => {
    const out: Record<MeetingKind | "all", number> = { all: entries.length, wgm: 0, connectathon: 0, devdays: 0, other: 0 };
    for (const e of entries) {
      for (const k of meetingKinds(e.meeting)) out[k] += 1;
    }
    return out;
  }, [entries]);
  const filtered = useMemo(() => filterMeetings(entries, { kind, query }), [entries, kind, query]);
  const byYear = useMemo(() => groupMeetingsByYear(filtered), [filtered]);
  const kindOptions = useMemo(
    () =>
      KIND_FILTERS.filter((f) => f.id === "all" || kindCounts[f.id] > 0).map((f) => ({
        id: f.id,
        label: f.label,
        count: kindCounts[f.id],
      })),
    [kindCounts],
  );

  return (
    <section className="mtg-events" aria-label="Events">
      <div className="mtg-events-bar">
        <label className="find-field mtg-archive-field">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            placeholder="Filter events by title, city, or year…"
            aria-label="Filter events"
          />
          {query && (
            <button type="button" className="icon-button" aria-label="Clear filter" onClick={() => onQuery("")}>
              <X size={14} />
            </button>
          )}
        </label>
        <SegmentedControl ariaLabel="Event type" value={kind} options={kindOptions} onChange={onKind} />
        {filtered.length !== entries.length && (
          <span className="muted">
            {filtered.length} of {entries.length}
          </span>
        )}
      </div>

      {!entries.length ? (
        <p className="muted mtg-empty-line">No meetings are loaded in this workspace yet.</p>
      ) : !byYear.length ? (
        <p className="muted mtg-empty-line">
          No meetings match.{" "}
          <button type="button" className="mtg-text-button" onClick={onReset}>
            Show all meetings
          </button>
        </p>
      ) : (
        byYear.map(({ year, entries: list }) => (
          <section key={year} className="mtg-year" aria-labelledby={`mtg-year-${year}`}>
            <h2 id={`mtg-year-${year}`}>{year}</h2>
            <ol className="mtg-event-list">
              {list.map((entry) => (
                <EventRow key={entry.meeting.id} entry={entry} counts={counts.data?.get(entry.meeting.id)} />
              ))}
            </ol>
          </section>
        ))
      )}
    </section>
  );
}

function EventRow({ entry, counts }: { entry: MeetingDirectoryEntry; counts?: MeetingCounts }) {
  const { meeting, venue } = entry;
  const planned = useMyAgenda(meeting.id).ids.length;
  const place = meetingPlaceLabel(meeting, venue);
  const sessions = meeting.sessionCount ?? counts?.sessions;
  const slides = meeting.slideCount ?? counts?.slides;
  const videos = meeting.videoCount ?? counts?.videos;
  const parts = [
    sessions ? `${fmtCount(sessions)} sessions` : "",
    slides ? `${fmtCount(slides)} ${slides === 1 ? "deck" : "decks"}` : "",
    videos ? `${fmtCount(videos)} ${videos === 1 ? "video" : "videos"}` : "",
  ].filter(Boolean);
  return (
    <li>
      <Link to={meetingUrl(meeting.eventId)} className="mtg-event-row">
        <span className="mtg-er-date">{withoutYear(formatDateRange(meeting.startDate, meeting.endDate, meeting.timezone))}</span>
        <span className="mtg-er-main">
          <span className="mtg-er-title">{meeting.title}</span>
          <span className="mtg-er-kind">
            {meetingKinds(meeting).map((k, idx) => (
              <React.Fragment key={k}>
                {idx > 0 && " · "}
                <span className={`mtg-kind-mark mtg-kind-${k}`}>{meetingKindLabel(k)}</span>
              </React.Fragment>
            ))}
            {meeting.mode === "hybrid" && <> · {meetingModeLabel(meeting.mode)}</>}
            {place && <span className="mtg-er-place-inline"> · {place}</span>}
          </span>
        </span>
        <span className="mtg-er-place">{place}</span>
        <span className="mtg-er-counts">
          {parts.length > 0 && <span>{parts.join(" · ")}</span>}
          {planned > 0 && <span className="mtg-er-planned">{planned} on my agenda</span>}
        </span>
      </Link>
    </li>
  );
}
