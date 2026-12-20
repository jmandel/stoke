import { ActionMenu } from "../ActionMenu";
import { useStore } from "zustand";
import { preferences } from "./preferences";
import { eventLinks } from "./eventLinks";
import type { View } from "./date";
import type { Amend } from "./Controls";
import type { Edit } from "./Manage";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  CalendarCheck,
  CalendarDays,
  CalendarPlus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  Download,
  FilePenLine,
  FileText,
  Minus,
  Plus,
  Repeat2,
  Rss,
  SlidersHorizontal,
  Search,
  X,
} from "lucide-react";
import { go, identify, Link, notify, useWorkspace } from "../workspace";
import { PageHeader } from "../ui/PageHeader";
import { Tabs } from "../ui/Tabs";
import { useTree } from "../tree";
import { meetingsIn } from "../wiki/meetings";
import { pageUrl } from "../../src/wiki/urls";
import { seriesKey } from "../../src/wiki/minutes";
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
import { inviteLabel } from "./lists";
import { Manage, repeats } from "./Manage";

const today = () => iso(new Date());
const filters = (f: Filter, groups: Owner[], series: Owner[]) =>
  [
    f.mine ? "My calendar" : "",
    ...(f.owners || []).map((k) => groups.find((o) => o.id === k)?.name || k),
    ...(f.series || []).map((k) => series.find((o) => o.id === k)?.name || "Series " + k),
    ...(f.ids || []).map((k) => "Call " + k),
    f.q && "“" + f.q + "”",
    f.hideCancelled ? "Active only" : "",
  ]
    .filter(Boolean)
    .join(" · ") || "All calls";
type FeedScope = "date" | "series";
function EventExport({ call, connect }: { call: Call; connect: (scope: FeedScope) => void }) {
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const android = /Android/i.test(navigator.userAgent);
  const links = eventLinks(call, location.origin);
  const download = (
    <a
      href={"/api/calendar/event/" + encodeURIComponent(call.id) + ".ics"}
      download
      onClick={() => setOpen(false)}
    >
      <Download size={15} />
      Download .ics
    </a>
  );

  return (
    <div
      className="cal-export"
      ref={root}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (open && e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          root.current?.querySelector("button")?.focus();
        }
      }}
    >
      <button className="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <CalendarPlus size={15} />
        Calendar apps
        <ChevronDown size={14} />
      </button>
      {open && (
        <div role="group" aria-label="Calendar apps" className="cal-export-options">
          <small>Subscribe with iCal</small>
          <button onClick={() => connect("date")}>
            <Rss size={15} />
            This date
          </button>
          {call.series && (
            <button onClick={() => connect("series")}>
              <Rss size={15} />
              Entire series
            </button>
          )}
          <small>Copy this date once</small>
          {links
            .filter(({ name }) => !(android && name === "Google Calendar"))
            .map(({ name, href }) => (
              <a
                key={name}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setOpen(false)}
              >
                <ArrowUpRight size={15} />
                {name}
              </a>
            ))}
          {download}
        </div>
      )}
    </div>
  );
}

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
  owners,
  prefs,
  connect,
  me,
  spaceAvailable,
  change,
  close,
  edit,
  filterSeries,
}: {
  call: Call;
  owners: Owner[];
  prefs: ReturnType<typeof preferences>;
  connect: (scope: FeedScope) => void;
  me: string;
  spaceAvailable: boolean;
  change: Amend;
  close: () => void;
  edit: (e: Edit) => void;
  filterSeries: () => void;
}) {
  const personal = useStore(prefs.store, (s) => s.personal)!;
  const [error, setError] = useState("");
  const anchor = c.rule?.anchor || c.start;
  const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(new Date(anchor));
  const schedule =
    !c.rule || c.rule.frequency === "dates"
      ? "View series"
      : (c.rule.frequency === "weekly" ? "Every " + weekday : repeats[c.rule.frequency] + " · " + weekday) +
        " at " +
        clock({ ...c, start: anchor });

  const guests = [...new Set(c.invites?.map((i) => i.owner))]
    .map((id) => owners.find((o) => o.id === id))
    .filter((o): o is Owner => !!o);
  function selection(kind: "date" | "owner" | "series", id: string, label: string) {
    const checked = (
      kind === "date" ? personal.dates : kind === "owner" ? personal.owners : personal.series
    ).includes(id);
    return (
      <label className="cal-choice">
        <input
          type="checkbox"
          checked={checked}
          onChange={async () => {
            setError("");
            try {
              await change({ action: checked ? "remove" : "add", version: personal.version, kind, id });
            } catch (e: any) {
              setError(e.message);
            }
          }}
        />
        {label}
      </label>
    );
  }
  const url = location.origin + link("/calendar", localDay(c), "agenda", {}, c.id);
  const editable = c.canManage && Date.parse(c.start) > Date.now();
  const hostSpace = useWorkspace((s) => (c.space ? s.spaces.find((x) => x.key === c.space) : undefined));
  const spaceTree = useTree(hostSpace?.id);
  const callDay = localDay(c);
  const eastDay = eastWall(new Date(c.start)).slice(0, 10);
  const titleText = callTitle(c);
  const { existingMinutes, candidateMinutes, startMinutesUrl } = useMemo(() => {
    if (!hostSpace) return { existingMinutes: undefined, candidateMinutes: [], startMinutesUrl: undefined };
    const idx = meetingsIn(spaceTree);
    const wantedKey = seriesKey(titleText);
    const sameDay: { id: string; title: string; series?: string; parent?: string; template?: string }[] = [];
    if (idx) {
      for (const entry of idx.byId.values()) {
        if (entry.day === callDay || entry.day === eastDay) sameDay.push(entry);
      }
    }
    if (!sameDay.length && spaceTree) {
      const compactDay = callDay.replace(/-/g, "");
      const compactEast = eastDay.replace(/-/g, "");
      for (const row of spaceTree.latest) {
        const isMin = row.meeting || row.labels?.includes("meeting-notes") || /\bminutes\b/i.test(row.title);
        if (!isMin) continue;
        if (
          row.meeting?.day === callDay ||
          row.meeting?.day === eastDay ||
          row.title.includes(callDay) ||
          row.title.includes(eastDay) ||
          row.title.includes(compactDay) ||
          row.title.includes(compactEast)
        ) {
          sameDay.push({ id: row.id, title: row.title, series: row.meeting?.series, parent: row.parent });
        }
      }
    }
    const existing =
      sameDay.find((m) => m.series && seriesKey(m.series) === wantedKey) ||
      sameDay.find((m) => m.title.toLowerCase().includes(titleText.toLowerCase()));
    if (existing) return { existingMinutes: existing, candidateMinutes: [], startMinutesUrl: undefined };
    if (hostSpace.restricted) return { existingMinutes: undefined, candidateMinutes: sameDay, startMinutesUrl: undefined };
    const priorSeries = idx?.bySeries.get(wantedKey)?.[0];
    const qs = new URLSearchParams({
      space: hostSpace.key,
      minutes: "",
      series: titleText,
      day: callDay,
      zone,
      ...(priorSeries?.template ? { template: priorSeries.template } : {}),
      ...(priorSeries?.parent ? { parent: priorSeries.parent } : {}),
    });
    return { existingMinutes: undefined, candidateMinutes: sameDay, startMinutesUrl: "/pages/new?" + qs.toString() };
  }, [hostSpace, spaceTree, callDay, eastDay, titleText]);
  return (
    <Panel
      title="Call details"
      close={close}
      kind="cal-detail"
      actions={
        editable && (
          <ActionMenu label="Manage call">
            {!c.cancelled && <button onClick={() => edit({ action: "edit", call: c })}>Edit call</button>}
            <button onClick={() => edit({ action: c.cancelled ? "restore" : "cancel", call: c })}>
              {c.cancelled ? "Reinstate call" : "Cancel call"}
            </button>
          </ActionMenu>
        )
      }
      footer={
        <>
          <button className="button" onClick={() => copyText(url, "Call link copied")}>
            <Copy size={14} />
            Copy link
          </button>
          {c.audience === "public" && c.minutes > 0 && <EventExport call={c} connect={connect} />}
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
        <div>Host · {spaceAvailable ? <Link to={"/s/" + c.space}>{c.ownerName}</Link> : c.ownerName}</div>
        {!!c.invites?.length && (
          <div>Invited · {c.invites.map((i) => inviteLabel(i, owners)).join(", ")}</div>
        )}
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
              {schedule}
              {schedule !== "View series" && " · View series"}
            </button>
          </>
        )}
      </div>
      {c.list && c.list !== "Primary List" && c.list !== callTitle(c) && <p>List · {c.list}</p>}
      {c.notes && <p className="cal-notes">{c.notes}</p>}
      <div className="cal-actions">
        {c.join && !c.cancelled && /^https:\/\//i.test(c.join) && (
          <a className="button primary" target="_blank" rel="noreferrer" href={c.join}>
            Join call <ArrowUpRight size={15} />
          </a>
        )}
        {existingMinutes ? (
          <Link className="button" to={pageUrl(existingMinutes)} onClick={close}>
            <FileText size={15} />
            Open minutes
          </Link>
        ) : startMinutesUrl ? (
          <Link className="button" to={startMinutesUrl} onClick={close}>
            <FilePenLine size={15} />
            Start minutes
          </Link>
        ) : !hostSpace ? (
          <small className="muted">No linked space for minutes</small>
        ) : null}
        {candidateMinutes.length > 0 && (
          <details className="cal-minutes-pick">
            <summary className="button small">Choose minutes ({candidateMinutes.length})</summary>
            <div>
              {candidateMinutes.map((m) => (
                <Link key={m.id} to={pageUrl(m)} onClick={close}>
                  <FileText size={14} />
                  {m.title}
                </Link>
              ))}
            </div>
          </details>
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
        {me ? (
          <>
            <h3>My calendar in Stoke</h3>
            <div className="cal-choices">
              {selection("date", c.id, "This date")}
              {c.series && selection("series", c.series, "Every date in this series")}
              {selection("owner", c.owner, "All calls on the " + c.ownerName + " calendar")}
              {guests.map((o) => (
                <React.Fragment key={o.id}>
                  {selection("owner", o.id, "All calls on the " + o.name + " calendar")}
                </React.Fragment>
              ))}
            </div>
            <small>Any checked option includes this date. This doesn’t register attendance. </small>
          </>
        ) : (
          <button className="button" onClick={() => void identify()}>
            <CalendarPlus size={15} />
            Add to My calendar
          </button>
        )}
        {error && (
          <p className="cal-error" role="alert">
            {error}
          </p>
        )}
      </section>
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
  owners,
  days,
  view,
  date,
  personal,
  select,
  showDay,
  wgm,
}: {
  byDay: Map<string, Call[]>;
  owners: Owner[];
  days: string[];
  view: View;
  date: string;
  personal: Personal;
  select: (id: string) => void;
  showDay: (d: string) => void;
  wgm: string[];
}) {
  const current = today();
  const spaces = useWorkspace((s) => s.spaces);
  const spaceKeys = useMemo(() => new Set(spaces.map((s) => s.key)), [spaces]);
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
              const group = (c.space && spaceKeys.has(c.space) ? c.space : c.ownerName) || c.space;
              const guestLabels = [
                ...new Set(
                  c.invites?.map((i) => {
                    const o = owners.find((o) => o.id === i.owner);
                    return o?.space || o?.name || i.list;
                  })
                ),
              ].join(", ");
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
                    (guestLabels ? " · Invited " + guestLabels : "") +
                    (c.cancelled ? " · Cancelled" : "")
                  }
                >
                  <time dateTime={c.start}>{day !== localDay(c) ? "Ongoing" : clock(c)}</time>
                  <span className="cal-owner">
                    {guestLabels ? (
                      <>
                        {"Host · " + group}
                        <small style={{ display: "block" }}>Invited · {guestLabels}</small>
                      </>
                    ) : (
                      group
                    )}
                  </span>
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
    [subs, setSubs] = useState<boolean>(() => params.has("apps") && !!me);
  const feedScope = params.get("feed");
  const [prefs] = useState(() =>
    preferences(async (p) => {
      if (me !== useWorkspace.getState().me) throw Error("Calendar account changed.");
      return request<{ personal: Personal; url?: string }>("POST", "/api/calendar/preferences", p);
    })
  );
  // Keep the schedule behind an open dialog independent of each pending write.
  const current = useStore(prefs.store, (s) => (call && !feedScope ? undefined : s.personal));
  const busy = useStore(prefs.store, (s) => !call && s.pending);
  const key = start + end + ":" + reload;
  const state = result?.data;
  const loading = result?.key !== key;
  const owners = state?.owners || [];
  const hosts = owners.filter((o) => space && o.space === space);

  const filter: Filter = space ? { ...query, owners: hosts.map((o) => o.id) } : query;
  const personal = current ?? state?.personal;
  const inSpace = hosts.length > 0 && hosts.every((o) => personal?.owners.includes(o.id));
  const [draft, setDraft] = useState<Filter>();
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
    const hydrate = prefs.beginRead();
    request<Agenda>("GET", "/api/calendar?" + params, undefined, {}, controller.signal)
      .then((data) => {
        if (!data?.calls) throw Error("Calendar unavailable.");
        if (!controller.signal.aborted) {
          hydrate(data.personal);
          setResult({ data, key });
        }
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
    try {
      return await prefs.change(p);
    } catch (e: any) {
      if ([409, 412].includes(e.status)) refresh((x) => x + 1);
      if (useWorkspace.getState().href !== href) notify(e.message, "error");
      throw e;
    }
  };
  const calls = useMemo(
    () =>
      !state || (space && !hosts.length)
        ? []
        : state.calls
            .filter((c) => matches(c, filter, personal!))
            .sort(
              (a, b) => Date.parse(a.start) - Date.parse(b.start) || a.ownerName.localeCompare(b.ownerName)
            ),
    [state, href, personal]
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
  const nav = (d = date, v = view, f = query, id = "", replace = !id && !call) => {
    if (valid(d)) go(link(path, d, v, f, id), replace);
  };
  const update = (patch: Filter) => nav(date, view, { ...query, ...patch });
  const jump = (n: number) => nav(move(date, view, n));
  const keyActions = useRef({ jump, nav });
  keyActions.current = { jump, nav };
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
        keyActions.current.jump(e.key === "ArrowLeft" ? -1 : 1);
      }
      if (e.key === "t") keyActions.current.nav(today());
    }
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, []);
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
  const advanced = !!(
    query.hideCancelled ||
    query.series?.length ||
    query.owners?.length ||
    query.ids?.length
  );
  const hasFilters = advanced || !!query.q;
  const allPath = link("/calendar", date, view, {});
  const minePath = link("/calendar", date, view, { mine: true });
  const personalNav = async () => {
    if (await identify()) go(minePath);
  };
  const openApps = async () => {
    if (me) setSubs(true);
    else if (await identify()) go(link(path, date, view, query) + "&apps=1", true);
  };
  useEffect(() => {
    if (me && params.has("apps")) {
      setSubs(true);
      go(link(path, date, view, query), true);
    }
  }, [href, me]);
  const directFilter =
    space && !series.length && !query.series?.length && !query.ids?.length && !query.owners?.length;
  const knownScope = !space || !!hosts.length;
  const close = () => nav(date, view, query, "", true);
  const spaceObj = space ? spaces.find((s) => s.key === space) : undefined;
  return (
    <div className="cal-page page-frame">
      <PageHeader
        breadcrumb={
          space ? (
            <>
              <Link to={"/s/" + space}>{spaceObj?.name || space}</Link>
              <span>/</span>
              <span>Calls</span>
            </>
          ) : undefined
        }
        title="Calls"
        documentTitle={space ? `Calls · ${spaceObj?.name || space} · Stoke` : "Calls · Stoke"}
        description="HL7 work group conference calls, agendas, and minutes."
        actions={
          <>
            <button className="button quiet" onClick={openApps} disabled={loading || !knownScope}>
              <Download size={15} />
              Calendar apps
            </button>
            {canManage && (
              <button className="button primary" onClick={schedule}>
                <CalendarPlus size={16} />
                Schedule call
              </button>
            )}
          </>
        }
      />
      <Tabs ariaLabel="Calls scope" className="cal-scope">
        {space && (
          <Link to={link(path, date, view, {})} aria-current="page">
            {space}
          </Link>
        )}
        <Link to={allPath} aria-current={!space && !query.mine ? "page" : undefined}>
          All calls
        </Link>
        <button aria-current={!space && query.mine ? "page" : undefined} onClick={personalNav}>
          <CalendarCheck size={15} />
          My calendar
        </button>
        {space && personal && knownScope && (
          <button
            className="cal-space-action ui-tabs-tail"
            disabled={busy}
            onClick={async () => {
              if (!me) {
                await identify();
                return;
              }
              try {
                await change({
                  kind: "space",
                  id: space,
                  action: inSpace ? "remove" : "add",
                  version: personal.version,
                });
                notify(
                  inSpace
                    ? "Removed " + space + " calls from My calendar"
                    : "Added " + space + " calls to My calendar"
                );
              } catch (e: any) {
                notify(e.message, "error");
              }
            }}
          >
            {inSpace ? <Minus size={15} /> : <Plus size={15} />}
            {inSpace
              ? "Remove " + space + " calls from My calendar"
              : "Add " + space + " calls to My calendar"}
          </button>
        )}
      </Tabs>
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
        <select
          className="cal-view-select"
          aria-label="Calendar view"
          value={view}
          onChange={(e) => nav(date, e.target.value as View)}
        >
          <option value="agenda">Agenda</option>
          <option value="week">Week</option>
          <option value="month">Month</option>
        </select>
        <Keyword value={query.q || ""} update={(q) => update({ q })} />
        {directFilter ? (
          <label className="cal-direct">
            <input
              type="checkbox"
              checked={!!query.hideCancelled}
              onChange={(e) => update({ hideCancelled: e.target.checked })}
            />
            Hide cancelled
          </label>
        ) : (
          <button className="button" aria-pressed={advanced} onClick={() => setDraft(query)}>
            <SlidersHorizontal size={15} /> Filters
          </button>
        )}
        {advanced && !directFilter && (
          <button className="cal-text" onClick={() => nav(date, view, { mine: query.mine, q: query.q })}>
            <X size={14} />
            {filters({ ...query, q: undefined, mine: false }, owners, series)}
          </button>
        )}
        <span className="cal-meta" role="status">
          {loading && !error ? (
            <>
              <i className="spinner" />
              Loading…
            </>
          ) : (
            !error && (
              <>
                {calls.length} {calls.length === 1 ? "call" : "calls"} · {zoneName}
              </>
            )
          )}
        </span>
      </div>
      {draft && (
        <Panel
          kind="cal-filter-panel"
          title="Filter calls"
          close={() => setDraft(undefined)}
          footer={
            <>
              <button className="button quiet" onClick={() => setDraft({ q: query.q, mine: query.mine })}>
                Clear filters
              </button>
              <button
                className="button primary"
                onClick={() => {
                  setDraft(undefined);
                  nav(date, view, draft);
                }}
              >
                Apply filters
              </button>
            </>
          }
        >
          <div className="cal-filter-options">
            {!space && (
              <MultiSelect
                label="Groups"
                placeholder="Find a group"
                options={owners}
                selected={draft.owners || []}
                onChange={(owners) => setDraft({ ...draft, owners })}
              />
            )}
            {!!draft.owners?.length && (
              <small>
                {draft.owners.map((id) => owners.find((o) => o.id === id)?.name || id).join(", ")}
              </small>
            )}
            {(series.length > 0 || !!draft.series?.length) && (
              <MultiSelect
                label="Series"
                placeholder="Find a series in these dates"
                options={series}
                selected={draft.series || []}
                onChange={(series) => setDraft({ ...draft, series })}
              />
            )}
            <label className="cal-choice">
              <input
                type="checkbox"
                checked={!!draft.hideCancelled}
                onChange={(e) => setDraft({ ...draft, hideCancelled: e.target.checked })}
              />
              Hide cancelled calls
            </label>
          </div>
        </Panel>
      )}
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
              {me
                ? "Open a call under All calls to add it to My calendar."
                : "Choose an account to see your calendar."}
            </p>
          )}
          {query.mine && !hasFilters ? (
            <Link to={allPath} className="button">
              Browse all calls
            </Link>
          ) : hasFilters ? (
            <button className="button" onClick={() => nav(date, view, { mine: query.mine })}>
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
          owners={owners}
          days={days}
          view={view}
          date={date}
          personal={personal!}
          select={(id) => nav(date, view, query, id)}
          showDay={(d) => {
            nav(d, "agenda");
            window.scrollTo(0, 0);
          }}
          wgm={state!.wgm}
        />
      )}
      {call &&
        !(selected && me && (feedScope === "date" || (feedScope === "series" && selected.series))) &&
        !edit &&
        state &&
        (selected ? (
          <Details
            call={selected}
            owners={owners}
            me={me}
            close={close}
            change={change}
            prefs={prefs}
            connect={async (scope) => {
              if (await identify()) go(link(path, date, view, query, call) + "&feed=" + scope);
            }}
            spaceAvailable={spaces.some((s) => s.key === selected.space)}
            edit={setEdit}
            filterSeries={() => update({ series: [selected.series!] })}
          />
        ) : (
          <Panel title="Call details" close={close}>
            {detailError || "Loading call…"}
          </Panel>
        ))}
      {selected && me && (feedScope === "date" || (feedScope === "series" && selected.series)) && (
        <Subscriptions
          key={selected.id + feedScope}
          scope={feedScope}
          summary={callTitle(selected) + (feedScope === "date" ? " · " + localDay(selected) : "")}
          personal={personal!}
          filter={feedScope === "date" ? { ids: [selected.id] } : { series: [selected.series!] }}
          close={() => nav(date, view, query, call, true)}
          open={(s) => go(link("/calendar", date, view, s.filter))}
          change={change}
        />
      )}
      {subs && state && (
        <Subscriptions
          summary={summary}
          personal={personal!}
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
