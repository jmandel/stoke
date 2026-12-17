import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { SlidersHorizontal, Download, Plus, Pencil } from "lucide-react";
import { trackCancelled } from "../../src/connectathon/directory";
import { scheduleIds, scheduleOn } from "../../src/connectathon/schedule";
import { calendarFile, type CalendarEntry } from "../../src/calendar/ical";
import { isPageQuestionnaire } from "../../src/forms/pageEligibility";
import { canEditResponse } from "../../src/forms/responsePolicy";
import { type Page } from "../../src/wiki/model";
import { pageUrl } from "../../src/wiki/urls";
import { Link, useWorkspace, chooseAccount, go } from "../workspace";
import { scopedWorkspace } from "../api";
import {
  collectionPath,
  loadActions,
  loadCollection,
  loadRows,
  loadVersions,
  exactVersion,
} from "../forms/collections";
import { useData } from "../useData";
import { replaceFilters, useListFilters } from "../useListFilters";
import { valid, nameOf } from "../calendar/date";
import { Wait } from "./common";
import { calendarEntry, sessionOf, sessionMatches, chronological, schedulePath } from "./sessions";

async function loadSchedule(id: string, track: string, signal: AbortSignal) {
  const [{ c, raw }, actions] = await Promise.all([loadCollection(id, signal), loadActions(id, signal)]);
  const schedule = scheduleOn(raw);
  if (!schedule) throw Error("The session schedule is unavailable.");
  const [responses, versions] = await Promise.all([
    loadRows(c, signal),
    actions.submit || actions.submitAfterSignIn || actions.amend ? loadVersions(c.questionnaire, signal) : [],
  ]);
  const rows = responses
    .map((qr) => sessionOf(qr, schedule))
    .filter((s) => !track || s.tracks.some((t) => t.page === track))
    .sort(chronological);
  return { c, actions, schedule, track, rows, q: exactVersion(versions, c.questionnaire) };
}

export function useProgram(source: any, track = "") {
  const ids = [...new Set(scheduleIds(source))];
  const state = useData(ids.length ? ids.join(",") + ":" + track : "", (signal) =>
    Promise.all(ids.map((id) => loadSchedule(id, track, signal))),
  );
  const sessions = state.data?.flatMap((d) => d.rows);
  return { ...state, ids, sessions, count: ids.length ? sessions?.length : null };
}
export type Program = ReturnType<typeof useProgram>;
type Agenda = Awaited<ReturnType<typeof loadSchedule>>;

export function SessionSchedules({ page, program }: { page: Page; program: Program }) {
  if (!program.ids.length) return null;
  return (
    <section id="sessions" aria-label="Connectathon schedule">
      {!program.data ? (
        <Wait error={program.error} />
      ) : (
        program.data.map((data) => <Schedule key={data.c.id} page={page} data={data} />)
      )}
    </section>
  );
}

export function SessionActions({
  program,
  page,
  manage = false,
}: {
  program: Pick<Program, "data">;
  page: Page;
  manage?: boolean;
}) {
  const me = useWorkspace((s) => s.me);
  const params = new URLSearchParams(location.search);
  if (trackCancelled(page.raw)) return null;
  return (
    <>
      {program.data?.map(({ c, q, actions, track }) => {
        const returnTo = location.pathname + location.search;
        if (manage)
          return actions.manage ? (
            <Link
              key={c.id}
              to={collectionPath(c.id) + "?tab=settings&returnTo=" + encodeURIComponent(returnTo)}
            >
              Manage proposals
            </Link>
          ) : null;
        if (!(actions.submit || actions.submitAfterSignIn) || !q || !isPageQuestionnaire(q)) return null;
        const proposal = new URLSearchParams({ fill: "1", returnTo });
        const selected = track || params.get("sessionTrack");
        if (selected) proposal.set("track", selected);
        const day = params.get("sessionDay");
        if (valid(day)) proposal.set("day", day);
        return <Propose key={c.id} to={collectionPath(c.id) + "?" + proposal} signIn={!me} />;
      })}
    </>
  );
}
function download(entries: CalendarEntry[], name: string) {
  const url = URL.createObjectURL(
    new Blob([calendarFile(entries, name)], { type: "text/calendar;charset=utf-8" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "connectathon.ics";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const dayLabel = (day: string) => (valid(day) ? nameOf(day, true) : day === "unknown" ? "Unscheduled" : day);

function Propose({ to, signIn }: { to: string; signIn: boolean }) {
  const label = (
    <>
      <Plus size={14} aria-hidden />
      Propose a session
    </>
  );
  const className = "button primary small";
  if (!signIn)
    return (
      <Link className={className} to={to}>
        {label}
      </Link>
    );
  async function begin() {
    const account = await chooseAccount((demoId) => {
      // Both a scoped identity change and GitHub sign-in reload the app.
      // Commit navigation only once the reader has chosen an account.
      if (scopedWorkspace || demoId === null) history.pushState(null, "", to);
      return true;
    });
    if (account) go(to);
  }
  return (
    <button type="button" className={className} onClick={begin}>
      {label}
    </button>
  );
}

function Schedule({ page, data }: { page: Page; data: Agenda }) {
  const panel = useRef<HTMLElement>(null);
  const { c, q, actions, schedule, rows } = data;
  const id = c.id;
  const me = useWorkspace((s) => s.me);
  const { text: query, search, params } = useListFilters(id, "sessionQuery");
  const { text: speaker, search: setSpeaker } = useListFilters(id, "sessionSpeaker");
  const day = params.get("sessionDay") || "";
  const at = params.get("sessionTime") || "";
  const track = params.get("sessionTrack") || "";
  const { days, tracks } = useMemo(() => {
    const days = new Set<string>(),
      tracks = new Map<string, string>();
    for (const row of data?.rows ?? []) {
      days.add(row.day || "unknown");
      if (!row.tracks.length) tracks.set("none", "No track listed");
      for (const t of row.tracks) tracks.set(t.id, t.label);
    }
    return { days: [...days], tracks: [...tracks].sort((a, b) => a[1].localeCompare(b[1])) };
  }, [data]);
  const entries = useMemo(
    () => new Map(data?.rows.map((s) => [s, calendarEntry(s, data.schedule.zone, location.origin)])),
    [data],
  );
  useEffect(() => {
    if (location.hash === "#sessions") panel.current?.closest("#sessions")?.scrollIntoView({ block: "start" });
  }, []);

  const event = page.id === schedule.event;
  const filtering = !!(query || speaker || track || day || at);
  const [more, setMore] = useState(!!(track || at || speaker));
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const matches = rows.filter((s) => sessionMatches(s, day, track, at, speaker, query));
  const exportable = matches.flatMap((s) => entries.get(s) ?? []);
  const returnTo = location.pathname + location.search;
  const back = encodeURIComponent(returnTo);
  const zone = schedule.zone?.replaceAll("_", " ");
  const skipped = matches.length - exportable.length;
  const extraFilters = [speaker, at, track].filter(Boolean).length;
  return (
    <section className="ct-agenda" ref={panel}>
      <div className="ct-agenda-head">
        <div>
          {event ? <h2>Schedule</h2> : <Link to={schedulePath(schedule.event)}>Full event schedule</Link>}
          {actions.status !== "open" && (
            <small>{actions.status === "scheduled" ? "Proposals open later" : "Proposals closed"}</small>
          )}
        </div>
        <SessionActions program={{ data: [data] }} page={page} />
      </div>
      {days.length > 1 && (
        <div className="ct-days" role="group" aria-label="Session days">
          {["", ...days].map((d) => (
            <button key={d} aria-pressed={day === d} onClick={() => replaceFilters({ sessionDay: d })}>
              {!d
                ? "All days"
                : valid(d)
                  ? new Date(d + "T12:00:00").toLocaleDateString("en-US", {
                      weekday: "short",
                      day: "numeric",
                      month: "short",
                    })
                  : dayLabel(d)}
            </button>
          ))}
        </div>
      )}
      {(rows.length > 1 || filtering || more) && (
        <>
          <div className="ct-find">
            <input
              className="input"
              aria-label="Search sessions"
              type="search"
              value={query}
              placeholder="Search sessions"
              onChange={(e) => search(e.target.value)}
            />

            <button className="button" aria-expanded={more} onClick={() => setMore(!more)}>
              <SlidersHorizontal />
              Filters {extraFilters || ""}
            </button>
            {filtering && (
              <button
                className="button quiet"
                onClick={() => {
                  search("", { sessionDay: "", sessionTime: "", sessionTrack: "" });
                  setSpeaker("");
                }}
              >
                Clear
              </button>
            )}
          </div>
          {more && (
            <div className="ct-agenda-filters">
              <input
                className="input"
                aria-label="Filter by speaker"
                type="search"
                value={speaker}
                placeholder="Speaker"
                onChange={(e) => setSpeaker(e.target.value)}
              />
              <select
                className="input"
                aria-label="Filter by track"
                value={track}
                onChange={(e) => replaceFilters({ sessionTrack: e.target.value })}
              >
                <option value="">{data.track ? "All related tracks" : "All tracks"}</option>
                {track && !tracks.some(([id]) => id === track) && (
                  <option value={track}>Track unavailable</option>
                )}
                {tracks.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
              <label>
                At{" "}
                <input
                  className="input"
                  type="time"
                  aria-label="Sessions running at"
                  value={at}
                  onChange={(e) => replaceFilters({ sessionTime: e.target.value })}
                />
              </label>
            </div>
          )}
        </>
      )}
      <div className="ct-agenda-info">
        <small role="status">
          {matches.length} {matches.length === 1 ? "session" : "sessions"} ·{" "}
          {zone ? "Times in " + zone : "Time zone not recorded"}
        </small>
        <Link to={collectionPath(id) + "?returnTo=" + back}>
          {actions.status === "closed" ? "View original responses" : "View responses"}
        </Link>
        {exportable.length > 0 && (
          <button className="button small" onClick={() => download(exportable, page.title)}>
            <Download size={14} /> Download .ics
          </button>
        )}
      </div>
      {zone && skipped > 0 && (exportable.length > 0 || matches.some((s) => s.start || s.end)) && (
        <small>
          {skipped === 1
            ? "One session lacks a valid time slot and is"
            : skipped + " sessions lack valid time slots and are"}{" "}
          excluded from calendar downloads.
        </small>
      )}
      <div
        className="ct-agenda-list"
        key={JSON.stringify([query, track, speaker, day, at])}
        role="region"
        aria-label="Matching sessions"
        tabIndex={0}
      >
        {matches.map((s, i) => {
          const path = "/responses/" + s.qr.id;
          const entry = entries.get(s);
          return (
            <Fragment key={s.qr.id}>
              {(!i || s.day !== matches[i - 1].day) && <h3>{dayLabel(s.day || "unknown")}</h3>}
              <article>
                <div className="ct-slot">
                  {s.start || "Time to be set"}
                  {s.end && " – " + s.end}
                  {entry && local !== schedule.zone && (
                    <small>
                      {new Date(entry.start).toLocaleString(undefined, {
                        weekday: "short",
                        hour: "numeric",
                        minute: "2-digit",
                        timeZoneName: "short",
                      })}{" "}
                      local
                    </small>
                  )}
                  {zone && s.start && !entry && <small>Time unclear</small>}
                </div>
                <div>
                  <Link className="ct-session-title" to={path + "?returnTo=" + back}>
                    {s.title}
                  </Link>
                  {s.type && <small>{s.type}</small>}
                  {s.speakers && <div>{s.speakers}</div>}
                  {!!s.tracks.length && (
                    <div className="ct-tags">
                      {s.tracks.map((t, i) =>
                        t.page && t.page !== page.id ? (
                          <Link key={i} to={pageUrl({ id: t.page, title: t.label }) + "?sessions=1#sessions"}>
                            {t.label}
                          </Link>
                        ) : (
                          <span key={i}>{t.label}</span>
                        ),
                      )}
                    </div>
                  )}
                  {s.description && (
                    <details>
                      <summary>Session details</summary>
                      <p>{s.description}</p>
                    </details>
                  )}
                </div>
                <div className="ct-agenda-actions">
                  {entry && (
                    <button
                      className="button quiet small"
                      aria-label={"Download calendar for " + s.title}
                      onClick={() => download([entry], s.title)}
                    >
                      <Download size={13} />
                      .ics
                    </button>
                  )}
                  {actions.amend && canEditResponse(q, s.qr, me, c) && (
                    <Link to={path + "?edit=1&returnTo=" + back}>
                      <Pencil size={13} /> Edit
                    </Link>
                  )}
                </div>
              </article>
            </Fragment>
          );
        })}
        {!matches.length && <p>{filtering ? "No sessions match these filters." : "No sessions listed."}</p>}
      </div>
    </section>
  );
}
