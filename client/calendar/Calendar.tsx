import type { View } from "./date";
import type { Amend } from "./Controls";
import type { Edit } from "./Manage";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  CalendarCheck,
  CalendarDays,
  CalendarPlus,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  Download,
  Plus,
  Repeat2,
  Rss,
  Search,
  X,
} from "lucide-react";
import { go, identify, Link, notify, useWorkspace } from "../workspace";
import { request } from "../api";
import type { Agenda, Call, Filter, Owner, Personal, Preference } from "../../src/calendar/types";
import { matches } from "../../src/calendar/filter";
import {
  utcFromWall,
  add,
  at,
  clock,
  eastern,
  eastWall,
  filterFrom,
  iso,
  link,
  localDay,
  move,
  nameOf,
  range,
  rangeName,
  reasons,
  valid,
  zone,
  zoneName,
} from "./date";
import { copyText, MultiSelect, Panel, Subscriptions } from "./Controls";
import { Manage, repeats } from "./Manage";

const today = () => iso(new Date());
const filters = (f: Filter, groups: Owner[], series: Owner[]) =>
  [
    f.mine ? "My calendar" : "",
    ...(f.owners || []).map((k) => groups.find((o) => o.id === k)?.name || k),
    f.hosted && f.owners?.length ? "Hosted only" : "",
    ...(f.series || []).map((k) => series.find((o) => o.id === k)?.name || "Series " + k),
    ...(f.ids || []).map((k) => "Call " + k),
    f.q && "“" + f.q + "”",
    f.hideCancelled ? "Active only" : "",
  ]
    .filter(Boolean)
    .join(" · ") || "All calls";
const callTitle = (c: Call) => c.title || c.ownerName;
const hues = [202, 249, 173, 282, 344, 42, 130, 218];
const accent = (c: Call) =>
  ({
    "--cal-hue": hues[(Array.from(c.owner).reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) | 0, 0) >>> 0) & 7],
  } as React.CSSProperties);
const nextAt = (c: Call) => Date.parse(c.start) + Math.max(c.minutes, 1) * 60000;
const duration = (c: Call) => (c.minutes === 0 ? "Duration unknown" : c.minutes + " min");
function When({ call: c }: { call: Call }) {
  const end = iso(new Date(nextAt(c)));
  return (
    <>
      {clock(c)}
      {c.minutes > 0 && (
        <>
          {" "}
          – {clock(c, true)}
          {end !== localDay(c) ? " · " + nameOf(end) : ""}
        </>
      )}
    </>
  );
}
function Details({
  call: c,
  personal,
  owners,
  dates,
  me,
  spaceAvailable,
  change,
  close,
  edit,
  filterSeries,
}: {
  call: Call;
  personal: Personal;
  owners: Owner[];
  dates: Call[];
  me: string;
  spaceAvailable: boolean;
  change: Amend;
  close: () => void;
  edit: (e: Edit) => void;
  filterSeries: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const invitees = owners.filter((o) => c.invited?.includes(o.id));
  const next =
    c.series &&
    dates.find((n) => n.series === c.series && !n.cancelled && Date.parse(n.start) > Date.parse(c.start));
  const why = reasons(c, personal);
  function toggle(kind: "date" | "owner" | "series", id: string, label: string, activeLabel: string) {
    const on =
      kind === "date"
        ? personal.dates.includes(id)
        : kind === "owner"
        ? personal.owners.includes(id)
        : personal.series.includes(id);
    return (
      <button
        className={"button" + (on ? " cal-selected" : "")}
        disabled={busy}
        aria-pressed={on}
        title={on ? "Remove " + kind + " from My calendar" : label}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            await change({ action: on ? "remove" : "add", version: personal.version, kind, id });
          } catch (e: any) {
            setError(e.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {on ? <Check size={15} /> : <Plus size={15} />}
        {on ? activeLabel : label}
      </button>
    );
  }
  const url = location.origin + link("/calendar", localDay(c), "agenda", {}, c.id);
  const editable = c.canManage && Date.parse(c.start) > Date.now();
  return (
    <Panel
      title="Call details"
      close={close}
      busy={busy}
      kind="cal-detail"
      footer={
        <>
          <button className="button" onClick={() => copyText(url, "Call link copied")}>
            <Copy size={14} />
            Copy link
          </button>
          {c.audience === "public" && c.minutes > 0 && (
            <a className="button" href={"/api/calendar/event/" + encodeURIComponent(c.id) + ".ics"} download>
              <Download size={15} />
              Download .ics
            </a>
          )}
        </>
      }
    >
      <div className="cal-topic" style={accent(c)}>
        <div className="cal-caps">
          {c.cancelled && <strong className="cal-cancelled">Cancelled</strong>}
          {c.audience !== "public" && (
            <strong>{c.audience === "members" ? "Members" : "Co-chairs"} only</strong>
          )}
          {c.changed && <strong>Changed date</strong>}
        </div>
        <h2>{callTitle(c)}</h2>
        <div>{spaceAvailable ? <Link to={"/s/" + c.space}>{c.ownerName}</Link> : c.ownerName} · Host</div>
      </div>
      {c.reason && c.cancelled && <p className="cal-warning">{c.reason}</p>}
      <div className="cal-when">
        <CalendarDays size={16} />
        <strong>{nameOf(localDay(c), true)}</strong>
        <Clock3 size={16} />
        <span>
          <When call={c} /> · {zoneName}
          <br />
          <small>
            {duration(c)}
            {zone !== eastern &&
              " · " +
                nameOf(eastWall(new Date(c.start)).slice(0, 10)) +
                ", " +
                clock(c, false, true) +
                " Eastern"}
          </small>
        </span>
        {c.series && (
          <>
            <Repeat2 size={16} />
            <button className="cal-text" onClick={filterSeries}>
              {c.rule ? repeats[c.rule.frequency] + " through " + nameOf(c.rule.until, true) : "View series"}
            </button>
          </>
        )}
      </div>
      {next && (
        <p>
          Next active date{" "}
          <Link to={link("/calendar", localDay(next), "agenda", {}, next.id)}>
            {nameOf(localDay(next))} · {clock(next)}
          </Link>
        </p>
      )}
      {!!invitees.length && <p>Invited · {invitees.map((o) => o.name).join(", ")}</p>}
      {c.list && <p>List · {c.list}</p>}
      {c.notes && <p className="cal-notes">{c.notes}</p>}
      <div className="cal-actions">
        {c.join && !c.cancelled && /^https:\/\//i.test(c.join) && (
          <a className="button primary" target="_blank" rel="noreferrer" href={c.join}>
            Join call <ArrowUpRight size={15} />
          </a>
        )}
        {c.source && (
          <a
            className="button"
            target="_blank"
            rel="noreferrer"
            href={"https://www.hl7.org/concalls/CallDetails.cfm?concall=" + c.source}
          >
            HL7 call details <ArrowUpRight size={14} />
          </a>
        )}
      </div>
      <section className="cal-section">
        <h3>My calendar</h3>
        {me ? (
          <>
            <div className="cal-actions">
              {toggle("date", c.id, "Add date", "Date added")}
              {c.series && toggle("series", c.series, "Follow series", "Following series")}
              {toggle("owner", c.owner, "Follow group", "Following group")}
            </div>
            <small>
              {why
                ? "Included via " + why + ". Select an active button to stop following."
                : "Following is personal. It does not register your attendance."}
            </small>
          </>
        ) : (
          <button className="button" onClick={() => void identify()}>
            Choose account to follow
          </button>
        )}
        {error && (
          <p className="cal-error" role="alert">
            {error}
          </p>
        )}
      </section>
      {editable && (
        <div className="cal-section cal-actions">
          {!c.cancelled && (
            <button className="button" onClick={() => edit({ action: "edit", call: c })}>
              Edit call
            </button>
          )}
          <button
            className="button"
            onClick={() => edit({ action: c.cancelled ? "restore" : "cancel", call: c })}
          >
            {c.cancelled ? "Reinstate call" : "Cancel call"}
          </button>
        </div>
      )}
    </Panel>
  );
}

function Keyword({ value, update }: { value: string; update: (q: string) => void }) {
  const [q, type] = useState(value);
  const commit = useRef(update);
  commit.current = update;
  useEffect(() => type(value), [value]);
  useEffect(() => {
    if (q === value) return;
    const id = setTimeout(() => commit.current(q), 180);
    return () => clearTimeout(id);
  }, [q, value]);
  return (
    <label className="find-field">
      <Search size={15} />
      <input
        aria-label="Search calls"
        type="search"
        value={q}
        onChange={(e) => type(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            update(q);
          }
        }}
        maxLength={200}
        placeholder="Search calls"
      />
    </label>
  );
}

function Schedule({
  byDay,
  days,
  view,
  date,
  personal,
  owners,
  select,
  showDay,
  wgm,
}: {
  byDay: Map<string, Call[]>;
  days: string[];
  view: View;
  date: string;
  personal: Personal;
  owners?: string[];
  select: (id: string) => void;
  showDay: (d: string) => void;
  wgm: string[];
}) {
  const current = today();
  const agenda = view === "agenda",
    month = view === "month";
  return (
    <div className={"cal-schedule cal-" + view}>
      {days.map((day) => {
        const calls = byDay.get(day) || [];
        if (!calls.length && agenda) return null;
        const number = +day.slice(8);
        return (
          <section
            key={day}
            data-today={day === current}
            data-faint={month && date.slice(0, 7) !== day.slice(0, 7)}
            data-weekend={at(day).getDay() % 6 === 0}
          >
            <header>
              {agenda ? (
                <h3>
                  {day === current && <span>Today · </span>}
                  {nameOf(day)}
                </h3>
              ) : (
                <button onClick={() => showDay(day)} aria-label={"Agenda for " + nameOf(day, true)}>
                  <span>{at(day).toLocaleDateString("en-US", { weekday: "short" })}</span> {number}
                </button>
              )}
              {wgm.includes(day) && <small>WGM</small>}
              {agenda && (
                <small>
                  {calls.length} {calls.length === 1 ? "call" : "calls"}
                </small>
              )}
            </header>
            {calls.slice(0, month ? 2 : undefined).map((c) => {
              const label = callTitle(c),
                why = reasons(c, personal);
              const host = c.space || c.ownerName;
              const group = owners?.length && !owners.includes(c.owner) ? "Invited · " + host : host;
              return (
                <button
                  key={c.id}
                  className="cal-event"
                  style={accent(c)}
                  data-cancelled={c.cancelled}
                  onClick={() => select(c.id)}
                  title={[label, c.ownerName, why].filter(Boolean).join(" · ")}
                  aria-label={
                    nameOf(day) +
                    " " +
                    clock(c) +
                    " " +
                    label +
                    " · " +
                    c.ownerName +
                    (c.cancelled ? " · Cancelled" : "")
                  }
                >
                  <time dateTime={c.start}>{day !== localDay(c) ? "Ongoing" : clock(c)}</time>
                  <span className="cal-owner">{group}</span>
                  <span className="cal-title">{label}</span>
                  <span className="cal-status">
                    {why && <CalendarCheck size={15} aria-label="In my calendar" />}
                    {c.cancelled ? <b className="cal-cancelled">Cancelled</b> : <span>{duration(c)}</span>}
                  </span>
                </button>
              );
            })}
            {month && calls.length > 0 && (
              <button
                className="cal-count"
                onClick={() => showDay(day)}
                aria-label={"See all " + calls.length + " calls on " + nameOf(day)}
              >
                {calls.length}
              </button>
            )}
            {month && calls.length > 2 && (
              <button className="cal-more" onClick={() => showDay(day)}>
                +{calls.length - 2} more
              </button>
            )}
            {view === "week" && calls.length === 0 && <small className="cal-blank">No calls</small>}
          </section>
        );
      })}
    </div>
  );
}

export default function Calendar({ space }: { space?: string }) {
  const href = useWorkspace((s) => s.href),
    me = useWorkspace((s) => s.me),
    spaces = useWorkspace((s) => s.spaces);
  const params = new URLSearchParams(href.split("?")[1]);
  const path = href.split("?")[0];
  const input = params.get("date");
  const date = valid(input) ? input : today();
  const mode = params.get("view");
  const view: View = mode === "week" || mode === "month" ? mode : "agenda";
  const { days, start, end } = range(date, view);
  const call = params.get("call") || "";
  const query = filterFrom(params);
  const [reload, refresh] = useState(0);
  const [result, setResult] = useState<{ key: string; data: Agenda }>();
  const [extra, setExtra] = useState<Call>();
  const [error, setError] = useState(""),
    [detailError, setDetailError] = useState("");
  const [edit, setEdit] = useState<Edit>(),
    [subs, setSubs] = useState(false);
  const [busy, setBusy] = useState(false);
  const key = start + end + ":" + reload;
  const state = result?.data;
  const loading = result?.key !== key;
  const owners = state?.owners || [];
  const hosts = owners.filter((o) => space && o.space === space);
  const local = hosts.length === 1 ? hosts[0] : undefined;
  const filter: Filter = space ? { ...query, owners: hosts.map((o) => o.id) } : query;
  const personal = state?.personal;
  const idCall = state?.calls.find((c) => c.id === call);
  const selected = idCall || (extra?.id === call ? extra : undefined);
  const series = useMemo(() => {
    const map = new Map<string, Owner>();
    for (const c of state?.calls || [])
      if (c.series && !map.has(c.series)) map.set(c.series, { id: c.series, name: callTitle(c) });
    return [...map.values()];
  }, [state?.calls]);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    const params = new URLSearchParams({ from: at(start).toISOString(), to: at(end).toISOString() });
    request<Agenda>("GET", "/api/calendar?" + params, undefined, {}, controller.signal)
      .then((data) => {
        if (!data?.calls) throw Error("Calendar unavailable.");
        if (!controller.signal.aborted) setResult({ data, key });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [key]);
  useEffect(() => {
    setDetailError("");
    setExtra(undefined);
    if (!call || loading || idCall) return;
    const controller = new AbortController();
    request<Agenda>("GET", "/api/calendar?id=" + encodeURIComponent(call), undefined, {}, controller.signal)
      .then((d) => {
        if (controller.signal.aborted) return;
        const c = d.calls.find((x) => x.id === call);
        if (!c) {
          setDetailError("Call unavailable.");
          return;
        }
        setExtra(c);
        if (!valid(input)) go(link(path, localDay(c), view, query, call), true);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setDetailError(e.message);
      });
    return () => controller.abort();
  }, [call, loading, idCall]);
  const change: Amend = async (p: Preference) => {
    setBusy(true);
    try {
      const r = await request<{ personal: Personal; url?: string }>("POST", "/api/calendar/preferences", p);
      setResult((prev) => prev && { ...prev, data: { ...prev.data, personal: r.personal } });
      return r;
    } catch (e: any) {
      if ([409, 412].includes(e.status)) refresh((x) => x + 1);
      throw e;
    } finally {
      setBusy(false);
    }
  };
  const calls = useMemo(
    () =>
      !state || (space && !hosts.length)
        ? []
        : state.calls
            .filter((c) => matches(c, filter, state.personal))
            .sort(
              (a, b) => Date.parse(a.start) - Date.parse(b.start) || a.ownerName.localeCompare(b.ownerName)
            ),
    [state, href]
  );
  const byDay = useMemo(() => {
    const map = new Map<string, Call[]>();
    for (const c of calls) {
      const k = localDay(c) < start ? start : localDay(c);
      if (!map.has(k)) map.set(k, []);
      map.get(k)!.push(c);
    }
    return map;
  }, [calls]);
  const summary = filters(filter, owners, series);
  const nav = (d = date, v = view, f = query, id = "", replace = false) => {
    if (valid(d)) go(link(path, d, v, f, id), replace);
  };
  const update = (patch: Filter, replace = false) => nav(date, view, { ...query, ...patch }, "", replace);
  const jump = (n: number) => nav(move(date, view, n));
  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.altKey ||
        e.metaKey ||
        e.ctrlKey ||
        document.querySelector("dialog[open]") ||
        (e.target as HTMLElement)?.closest("input,button,select,a,textarea,[contenteditable]")
      )
        return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        jump(e.key === "ArrowLeft" ? -1 : 1);
      }
      if (e.key === "t") nav(today());
    }
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  });
  function schedule() {
    const o =
      hosts.find((o) => o.canManage) ||
      owners.find((o) => o.canManage && query.owners?.includes(o.id)) ||
      owners.find((o) => o.canManage);
    if (!o) return;
    const eastToday = eastWall(new Date()).slice(0, 10);
    const d = date <= eastToday ? add(eastToday, 1) : date;
    setEdit({
      action: "create",
      call: {
        id: "",
        version: "",
        owner: o.id,
        ownerName: o.name,
        space: o.space,
        title: "",
        minutes: 60,
        start: utcFromWall(d + "T12:00"),
        audience: "public",
        cancelled: false,
      },
    });
  }
  const canManage = space ? hosts.some((o) => o.canManage) : owners.some((o) => o.canManage);
  const hasFilters = !!(
    query.q ||
    query.mine ||
    query.hideCancelled ||
    query.hosted ||
    query.series?.length ||
    query.owners?.length ||
    query.ids?.length
  );
  const knownScope = !space || !!hosts.length;
  const close = () => nav(date, view, query, "", true);
  return (
    <div className="cal-page">
      {space && (
        <div className="cal-context">
          <Link to={"/s/" + space}>{spaces.find((s) => s.key === space)?.name || space}</Link> /{" "}
          <Link to={link("/calendar", date, view, query)}>All calendars</Link>
        </div>
      )}
      <header className="cal-top">
        <h1>Calendar</h1>
        <div className="cal-actions">
          <button
            className="button"
            onClick={() => (me ? setSubs(true) : void identify())}
            disabled={loading || !knownScope}
          >
            <Rss size={15} />
            <span>Subscriptions</span>
          </button>
          {canManage && (
            <button className="button primary" onClick={schedule}>
              <CalendarPlus size={16} />
              Schedule call
            </button>
          )}
        </div>
      </header>
      <div className="cal-toolbar">
        <div className="cal-navigation">
          <button className="button" title="Today (T)" onClick={() => nav(today())}>
            Today
          </button>
          <button
            className="icon-button"
            aria-label="Previous range"
            title="Previous (←)"
            onClick={() => jump(-1)}
          >
            <ChevronLeft />
          </button>
          <button className="icon-button" aria-label="Next range" title="Next (→)" onClick={() => jump(1)}>
            <ChevronRight />
          </button>
          <label className="cal-date">
            {rangeName(date, view)} <CalendarDays size={15} />
            <input
              type="date"
              aria-label="Go to date"
              value={date}
              onClick={(e) => {
                try {
                  e.currentTarget.showPicker?.();
                } catch {}
              }}
              onChange={(e) => nav(e.target.value)}
            />
          </label>
        </div>
        <div className="cal-view" role="group" aria-label="Calendar view">
          {(["agenda", "week", "month"] as View[]).map((v) => (
            <button key={v} aria-pressed={view === v} onClick={() => nav(date, v)}>
              {v[0].toUpperCase() + v.slice(1)}
            </button>
          ))}
        </div>
      </div>
      <div className="cal-filters">
        <Keyword value={query.q || ""} update={(q) => update({ q }, true)} />
        {space ? (
          <button
            className="button"
            aria-pressed={!!query.hosted}
            onClick={() => update({ hosted: !query.hosted })}
          >
            Hosted only
          </button>
        ) : (
          <MultiSelect
            label="Groups"
            placeholder="Find a group"
            options={owners}
            selected={query.owners || []}
            onChange={(selected) => update({ owners: selected, hosted: !!selected.length && query.hosted })}
          />
        )}
        {!space && !!query.owners?.length && (
          <button
            className="button"
            aria-pressed={!!query.hosted}
            onClick={() => update({ hosted: !query.hosted })}
          >
            Hosted only
          </button>
        )}
        {(series.length > 0 || !!query.series?.length) && (
          <MultiSelect
            label="Series"
            placeholder="Find a series in these dates"
            options={series}
            selected={query.series || []}
            onChange={(series) => update({ series })}
          />
        )}
        <button
          className="button"
          aria-pressed={!!query.mine}
          onClick={() => (me || query.mine ? update({ mine: !query.mine }) : void identify())}
        >
          <CalendarCheck size={15} />
          My calendar
        </button>
        <button
          className="button"
          aria-pressed={!!query.hideCancelled}
          onClick={() => update({ hideCancelled: !query.hideCancelled })}
        >
          Hide cancelled
        </button>
        {hasFilters && (
          <button className="button quiet" onClick={() => nav(date, view, {})}>
            <X size={14} />
            Clear
          </button>
        )}
      </div>
      <div className="cal-meta">
        <span role="status">
          {loading && !error ? (
            <>
              <i className="spinner" /> Loading dates…
            </>
          ) : (
            !error && (
              <>
                {calls.length} {calls.length === 1 ? "call" : "calls"} · {zoneName}
              </>
            )
          )}
        </span>
        {local && personal && (
          <button
            className="cal-text"
            disabled={busy}
            onClick={() => {
              if (!me) {
                void identify();
                return;
              }
              void change({
                kind: "owner",
                id: local.id,
                action: personal.owners.includes(local.id) ? "remove" : "add",
                version: personal.version,
              }).catch((e) => notify(e.message, "error"));
            }}
          >
            {personal.owners.includes(local.id) ? (
              <>
                <Check size={14} />
                Following {space}
              </>
            ) : (
              <>
                <Plus size={14} />
                Follow {space}
              </>
            )}
          </button>
        )}
      </div>
      {error ? (
        <div role="alert" className="empty">
          {error}
          <button className="button" onClick={() => refresh((x) => x + 1)}>
            Retry
          </button>
        </div>
      ) : loading ? null : !knownScope ? (
        <div className="empty">No call group is linked to this space.</div>
      ) : !calls.length ? (
        <div className="empty">
          <h2>No matching calls</h2>
          {query.mine && (
            <p className="muted">
              {me ? "Open a call to add a date or follow a host." : "Choose an account to see your calendar."}
            </p>
          )}
          {hasFilters ? (
            <button className="button" onClick={() => nav(date, view, {})}>
              Clear filters
            </button>
          ) : (
            <button className="button" onClick={() => jump(1)}>
              Next dates
            </button>
          )}
        </div>
      ) : (
        <Schedule
          byDay={byDay}
          days={days}
          view={view}
          date={date}
          personal={personal!}
          owners={filter.owners}
          select={(id) => nav(date, view, query, id)}
          showDay={(d) => {
            nav(d, "agenda");
            window.scrollTo(0, 0);
          }}
          wgm={state!.wgm}
        />
      )}
      {call &&
        !edit &&
        !loading &&
        state &&
        (selected ? (
          <Details
            call={selected}
            me={me}
            close={close}
            change={change}
            personal={state.personal}
            dates={state.calls}
            spaceAvailable={spaces.some((s) => s.key === selected.space)}
            owners={owners}
            edit={setEdit}
            filterSeries={() => update({ series: [selected.series!] })}
          />
        ) : (
          <Panel title="Call details" close={close}>
            {detailError || "Loading call…"}
          </Panel>
        ))}
      {subs && state && (
        <Subscriptions
          summary={summary}
          personal={state.personal}
          filter={filter}
          close={() => setSubs(false)}
          open={(s) => {
            setSubs(false);
            go(link("/calendar", date, view, s.filter));
          }}
          change={change}
        />
      )}
      {edit && state && (
        <Manage
          edit={edit}
          owners={owners}
          wgm={state.wgm}
          close={() => setEdit(undefined)}
          done={(c) => {
            setEdit(undefined);
            refresh((x) => x + 1);
            nav(localDay(c), view, query, c.id, true);
            notify("Calendar updated");
          }}
        />
      )}
    </div>
  );
}
