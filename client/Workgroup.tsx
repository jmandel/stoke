import { copyView, replaceFragment } from "./analyticsLinks";
import { AnalyticsLoading, engine, initialProgress } from "./AnalyticsLoading";
import type { Dashboard } from "./workgroupSql";
import React, { useEffect, useMemo, useState } from "react";
import { Link, go } from "./workspace";
import type { Catalog } from "./Analytics";
import type { Session } from "./ChartBuilder";
import { Builder } from "./ChartBuilder";
import { AgentButton } from "./Agent";
import { analyticsTarget } from "../src/agent/analytics";
import { schema } from "../src/analytics/presets";
import { allGroups, defaultGroup, baseSQL, dashboards, reportSQL, standalone, tables } from "./workgroupSql";

type Row = Record<string, any>;
type Workspace = { db: Session; scopes: Row[] };
const kinds = {
  agenda: ["Submitted", "Triaged", "Proposed", "Waiting for input"],
  delivery: ["Assigned", "Unassigned"],
  flow: ["Opened", "Returned", "Decided", "Other exit"],
};
const fmt = (n: number) => n.toLocaleString("en-US");
const age = (d: number | null) => (d == null ? 4 : d < 30 ? 0 : d < 90 ? 1 : d < 180 ? 2 : 3);
const bands = ["0–29", "30–89", "90–179", "180+", "Unknown"];
const labels = {
  agenda: "What needs discussion?",
  flow: "Are we keeping up?",
  delivery: "Which decisions still need implementation?",
};
function visual(mode: Dashboard) {
  const flow = mode === "flow";
  return {
    $schema: schema,
    data: { name: "stoke" },
    width: "container",
    height: 250,
    mark: { type: "bar", tooltip: true },
    encoding: {
      x: flow
        ? { field: "week", type: "ordinal", title: "Week index · 0 is the oldest" }
        : { field: "days", bin: { maxbins: 24 }, type: "quantitative", title: "Days in current state" },
      y: { aggregate: "count", type: "quantitative", title: flow ? "Events" : "Issues" },
      color: {
        field: "kind",
        type: "nominal",
        legend: { orient: "bottom", columns: 2, title: null },
        scale: {
          domain: kinds[mode],
          range: ["#6166d9", "#9393ed", "#119788", "#d98333"].slice(0, kinds[mode].length),
        },
      },
    },
  };
}
export function Workgroup({ catalog, params }: { catalog: Catalog; params: URLSearchParams }) {
  const { snapshot, generation } = catalog;
  const files = useMemo(() => catalog.views.filter((v) => tables.includes(v.name)), [catalog.views]);
  const mode = (
    Object.hasOwn(dashboards, params.get("dashboard") || "") ? params.get("dashboard") : "agenda"
  ) as Dashboard;
  const group = params.get("group") || defaultGroup,
    spec = params.get("spec") || "";
  const href = (dashboard = mode, g = group, s = spec) =>
    "/analytics#" + new URLSearchParams({ dashboard, group: g, ...(s ? { spec: s } : {}) });
  // Preserve the boundaries of a selected week when the rolling window advances.
  const until = params.get("until") || "";
  const pinned =
    mode === "flow" &&
    /^\d{4}-\d{2}-\d{2}$/.test(until) &&
    Number.isFinite(Date.parse(until)) &&
    until <= snapshot.slice(0, 10);
  const end = pinned ? until : snapshot;
  const current = new URLSearchParams(href().split("#")[1]);
  for (const key of ["slice", "q", "page"]) if (params.get(key)) current.set(key, params.get(key)!);
  if (pinned) current.set("until", until);
  const viewLink = "/analytics#" + current;
  const [ws, set] = useState<Workspace>();
  const [error, fail] = useState("");
  const [progress, report] = useState(initialProgress);
  const [result, put] = useState<{ query: string; rows: Row[] }>();
  const query = reportSQL(mode, end, group, spec);
  const sql = standalone(query);
  const editing = params.has("edit");
  useEffect(() => {
    const c = new AbortController();
    (async () => {
      if (files.length !== tables.length) throw Error("Incomplete snapshot. Please reload.");
      const m = (await import(engine)) as typeof import("./chartEngine");
      const db = await m.openFiles(files, c.signal, report);
      report((p) => ({ ...p, phase: "Matching issues to work groups" }));
      await db.query("CREATE TEMP TABLE feedback AS " + baseSQL);
      const scopes = await db.query("SELECT DISTINCT wg,spec FROM feedback ORDER BY 1,2");
      if (!c.signal.aborted) set({ db, scopes });
    })().catch((e) => {
      if (!c.signal.aborted) {
        fail(e.message);
        c.abort();
      }
    });
    return () => c.abort();
  }, [files]);
  useEffect(() => {
    if (!ws) return;
    let stale = false;
    fail("");
    ws.db
      .query(query)
      .then((rows) => {
        if (!stale) put({ query, rows });
      })
      .catch((e) => {
        if (!stale) fail(e.message);
      });
    return () => {
      stale = true;
    };
  }, [ws, query]);
  const opts = (values: string[]) => [...new Set(values)].sort().map((x) => <option key={x}>{x}</option>);
  const title = dashboards[mode],
    name = "wg_" + mode;
  const example = {
    title,
    sql,
    spec: visual(mode),
    help: "Query all six Parquet tables locally. Reset example restores this work group and specification.",
  };
  const rows = result?.query === query ? result.rows : null;
  return (
    <div className="wg">
      <header>
        <Link to="/analytics">Analytics</Link>
        <span> / </span>
        <Link to="/t/FHIR">FHIR tracker</Link>
        <time>Snapshot · {snapshot.slice(0, 16).replace("T", " ")} UTC</time>
      </header>
      <div className="wg-line">
        <h1>Work group dashboards</h1>
        <Link className="button small" to={viewLink + (editing ? "" : "&edit=1")}>
          {editing ? "Dashboard" : "SQL & Vega-Lite"}
        </Link>
        {!editing && (
          <button className="button small" onClick={copyView}>
            Copy link
          </button>
        )}
        {!editing && (
          <AgentButton
            target={analyticsTarget({
              generation,
              snapshot,
              href: viewLink,
              inputs: files,
              source: { name, title },
              sql,
            })}
          />
        )}
      </div>
      <div className="wg-filters">
        <label>
          Work group
          <select disabled={!ws} value={group} onChange={(e) => go(href(mode, e.target.value, ""))}>
            <option>{allGroups}</option>
            {opts([...(group === allGroups ? [] : [group]), ...(ws?.scopes || []).map((r) => r.wg)])}
          </select>
        </label>
        <label>
          Specification
          <select disabled={!ws} value={spec} onChange={(e) => go(href(mode, group, e.target.value))}>
            <option value="">All specifications</option>
            {opts(
              [
                spec,
                ...(ws?.scopes || []).filter((r) => group === allGroups || r.wg === group).map((r) => r.spec),
              ].filter(Boolean)
            )}
          </select>
        </label>
      </div>
      <nav>
        {(Object.keys(dashboards) as Dashboard[]).map((k) => (
          <Link key={k} aria-current={mode === k ? "page" : undefined} to={href(k)}>
            {dashboards[k]}
          </Link>
        ))}
      </nav>
      {error ? (
        <p role="alert">
          {error}{" "}
          <button className="button small" onClick={() => location.reload()}>
            Reload dashboard
          </button>
        </p>
      ) : !rows || !ws ? (
        <AnalyticsLoading
          files={files}
          progress={ws ? { ...progress, phase: "Calculating " + title.toLowerCase() } : progress}
        />
      ) : editing ? (
        <section className="an-builder">
          <Builder
            key={query}
            db={ws.db}
            inputs={files}
            custom={[example]}
            dataset={{ name, title, rows: rows.length, snapshot, generation, href: viewLink + "&edit=1" }}
          />
        </section>
      ) : (
        <Panel params={current} key={query} mode={mode} rows={rows} snapshot={end} />
      )}
    </div>
  );
}

function Panel({
  mode,
  rows,
  snapshot,
  params,
}: {
  params: URLSearchParams;
  mode: Dashboard;
  rows: Row[];
  snapshot: string;
}) {
  const listTop = React.useRef<HTMLDivElement>(null);
  const search = params.get("q") || "";
  const selectedKey = params.get("slice") || "";
  const slug = (key: string) =>
    key
      .replace(/^(\d{4}-\d\d-\d\d) .*/, "week-$1")
      .toLowerCase()
      .replace("≥", "ge-")
      .replace("+", "-plus")
      .replace(/[^a-z0-9]+/g, "-");
  function change(values: Record<string, string>, replace = false) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) value ? next.set(key, value) : next.delete(key);
    if (replace && location.hash.includes("dashboard=")) replaceFragment(next);
    else go("/analytics#" + next, replace);
  }
  const turn = (n: number) => change({ page: n ? String(n + 1) : "" });
  const flow = mode === "flow",
    agenda = mode === "agenda",
    unit = flow ? "events" : "issues";
  const day = (n: number) =>
    new Date(Date.parse(snapshot.slice(0, 10)) + (n - 84) * 86400000).toISOString().slice(0, 10);
  const groups = kinds[mode];
  const cards = useMemo(() => {
    const map = new Map<string, Row[]>();
    map.set("", rows);
    groups.forEach((k) =>
      map.set(
        k,
        rows.filter((r) => r.kind === k)
      )
    );
    if (agenda) {
      map.set(
        "In person requested",
        rows.filter((r) => r.in_person_requested === "true")
      );
      map.set(
        "Scheduling label",
        rows.filter((r) => r.scheduling)
      );
      map.set(
        "Comments after request",
        rows.filter((r) => r.state === "waiting-for-input" && r.comments_since > 0)
      );
    } else if (!flow) {
      map.set(
        "Non-compatible",
        rows.filter((r) => r.impact === "Non-compatible")
      );
      map.set(
        "Unassigned ≥90 days in state",
        rows.filter((r) => !r.assignee && r.days >= 90)
      );
    }
    return map;
  }, [mode, rows]);
  const facets = new Map(cards);
  const choose = (key: string) => {
    const slice = slug(key) === selectedKey ? "" : slug(key);
    change({ slice, q: "", page: "", until: slice.startsWith("week-") ? snapshot.slice(0, 10) : "" });
  };
  function button(key: string, body: React.ReactNode, data: Row[], style?: React.CSSProperties) {
    facets.set(key, data);
    return (
      <button
        key={key}
        aria-label={(key || "All") + " · " + data.length}
        aria-pressed={selectedKey === slug(key)}
        onClick={() => choose(key)}
        style={style}
      >
        {body}
      </button>
    );
  }
  const count = (k: string) => cards.get(k)!.length;
  const old = rows.filter((r) => r.days >= 180);
  const delta = flow ? count("Opened") + count("Returned") - count("Decided") - count("Other exit") : 0;
  function graph() {
    if (flow) {
      const weeks = Array.from({ length: 12 }, (_, i) => rows.filter((r) => r.week === i));
      const parts = weeks.map((w) => groups.map((k) => w.filter((r) => r.kind === k).length));
      const max = Math.max(1, ...parts.flatMap((p) => [p[0] + p[1], p[2] + p[3]]));
      return (
        <>
          <div className="wg-key">
            {groups.map((k, i) => (
              <span key={k}>
                <i className={"wg-c" + i} />
                {k} {fmt(count(k))}
              </span>
            ))}
          </div>
          <div className="wg-weeks">
            {weeks.map((w, i) => {
              const [a, b, c, d] = parts[i];
              const bar = (n: number, j: number) => <i className={"wg-c" + j} style={{ height: (70 * n) / max }} />;
              return button(
                day(i * 7) + " – " + day(i * 7 + 6),
                <>
                  <b>{a + b}</b>
                  <div>
                    {bar(b, 1)}
                    {bar(a, 0)}
                  </div>
                  <div>
                    {bar(c, 2)}
                    {bar(d, 3)}
                  </div>
                  <b>{c + d}</b>
                  <small>
                    {day(i * 7)
                      .slice(5)
                      .replace("-", "/")}
                  </small>
                </>,
                w
              );
            })}
          </div>
        </>
      );
    }
    const cols = bands.slice(0, rows.some((r) => r.days == null) ? 5 : 4);
    const max = Math.max(1, ...groups.map((k) => count(k)));
    return (
      <div className="wg-matrix" style={{ gridTemplateColumns: "minmax(88px,1.5fr) repeat(" + cols.length + ",1fr)" }}>
        <small>Days in state</small>
        {cols.map((k) => (
          <small key={k}>{k}</small>
        ))}
        {groups.map((k) => (
          <React.Fragment key={k}>
            {button(
              k,
              <>
                {k} <strong>{fmt(count(k))}</strong>
              </>,
              cards.get(k)!
            )}
            {cols.map((v, j) => {
              const data = cards.get(k)!.filter((r) => age(r.days) === j);
              return button(k + " · " + v + " days", fmt(data.length), data, {
                backgroundColor:
                  "color-mix(in srgb,var(--accent) " +
                  (data.length ? 6 + 32 * Math.sqrt(data.length / max) : 0) +
                  "%,var(--wash))",
              });
            })}
          </React.Fragment>
        ))}
      </div>
    );
  }
  const chart = graph();
  const filter = [...facets.keys()].find((k) => slug(k) === selectedKey);
  const selected = filter === undefined ? [] : facets.get(filter)!;
  const list = search
    ? selected.filter((r) =>
        [r.issue_key, r.title, r.spec, r.scheduling, r.assignee, r.target_version, r.action, r.impact, r.resolution]
          .join(" ")
          .toLowerCase()
          .includes(search.trim().toLowerCase())
      )
    : selected;
  const page = Math.min(
    Math.max(0, Math.ceil(list.length / 25) - 1),
    Math.max(0, Math.floor(Number(params.get("page")) || 1) - 1)
  );
  return (
    <>
      <h2>{labels[mode]}</h2>
      <p>
        {flow
          ? day(0) +
            " through " +
            day(83) +
            " · " +
            (delta > 0 ? "+" : "") +
            delta +
            " net change in the decision queue. Entries above the line, exits below. Select a week to inspect events."
          : agenda
          ? fmt(old.length) +
            " open issues have spent at least 180 days in the same state. Select a row or cell to build a discussion list."
          : fmt(old.length) +
            " changes have awaited application for at least 180 days. " +
            fmt(old.filter((r) => !r.assignee).length) +
            " of those have no current assignee."}
      </p>
      {chart}
      <div className="wg-slices">
        {[...cards]
          .filter(([k]) => !k || flow || !groups.includes(k))
          .map(([k, data]) =>
            button(
              k,
              <>
                {k || "All " + unit} <strong>{fmt(data.length)}</strong>
              </>,
              data
            )
          )}
      </div>
      <details>
        <summary>How to read this</summary>
        <p>
          FHIR tracker only. Current work group and specification apply to the full history, including Jira replay.{" "}
          {flow
            ? "Each issue opening or return to Submitted, Triaged or Waiting for Input adds one entry. Resolve actions leaving those states count as decisions. Other exits include deferrals, duplicates and direct moves to Applied. An issue can appear several times. Counts describe workflow events. A vote may cover many issues. Weeks span seven complete UTC days."
            : "Age starts at the last recorded entry into this state. Same-state edits keep that clock. Unknown means the event is missing. " +
              (agenda
                ? "Waiting for input takes precedence. Proposed means a submitted or triaged item has a resolution value. Scheduling labels are local hints. A later comment may still leave the question unanswered. Filters can overlap."
                : "Applied and Published items are excluded. Assignment reflects the snapshot. The age of an unassigned item measures time since resolution, regardless of prior owners.")}
        </p>
      </details>
      <div className="wg-line" ref={listTop} style={{ scrollMarginTop: "calc(var(--topbar) + 16px)" }}>
        <h3>
          {filter === undefined ? "Selection unavailable in this snapshot" : filter || "All " + unit} ·{" "}
          {fmt(list.length)}
        </h3>
        <input
          type="search"
          aria-label="Filter results"
          placeholder="Filter by key, title, spec…"
          value={search}
          onChange={(e) => {
            change({ q: e.target.value, page: "" }, true);
          }}
        />
      </div>
      <div className="wg-list">
        {list.slice(page * 25, page * 25 + 25).map((r, i) => (
          <a key={i} href={"/browse/" + r.issue_key} target="_blank" rel="noopener">
            <code>{r.issue_key}</code>
            <span>
              {r.title}
              <small>
                {[
                  r.spec,
                  r.wg,
                  flow ? r.action : agenda ? r.resolution : r.impact,
                  agenda && r.scheduling,
                  agenda && r.in_person_requested === "true" && "In person requested",
                  agenda &&
                    r.state === "waiting-for-input" &&
                    r.comments_since > 0 &&
                    r.comments_since + " later comments",
                  !flow && !agenda && r.target_version,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            </span>
            <span>
              {flow || agenda ? r.kind : r.assignee?.replace(/^Practitioner\//, "") || "Unassigned"}
              {agenda && r.kind === "Proposed" && <small>{r.state}</small>}
            </span>
            <b title={r.entered}>{flow ? r.event_day : r.days == null ? "Unknown" : fmt(r.days) + " days"}</b>
          </a>
        ))}
      </div>
      {!list.length ? (
        <p>No matching {unit}.</p>
      ) : (
        list.length > 25 && (
          <footer>
            <button
              className="button"
              disabled={!page}
              onClick={() => {
                turn(page - 1);
                listTop.current?.scrollIntoView();
              }}
            >
              Previous
            </button>
            {page + 1} / {Math.ceil(list.length / 25)}
            <button
              className="button"
              disabled={(page + 1) * 25 >= list.length}
              onClick={() => {
                turn(page + 1);
                listTop.current?.scrollIntoView();
              }}
            >
              Next
            </button>
          </footer>
        )
      )}
    </>
  );
}
