import { ActionMenu } from "./ActionMenu";
import { AnalyticsHome } from "./AnalyticsHome";
import { ImportQuality } from "./ImportQuality";
import { Dictionary } from "./Dictionary";
import { setChart, useFragment } from "./analyticsLinks";
import { Workgroup } from "./Workgroup";
import { AgentButton } from "./Agent";
import { analyticsTarget } from "../src/agent/analytics";
import { engine, AnalyticsLoading, initialProgress } from "./AnalyticsLoading";
import { presets, reportSpec } from "../src/analytics/presets";
import { ChartBuilder } from "./ChartBuilder";
import { reportLibrary, savedSql, sqlProfile } from "../src/analytics/library";
import { all, write } from "./api";
import { identify, go } from "./workspace";
import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowDownToLine,
  ArrowUpRight,
  ChartNoAxesColumn,
  ChevronDown,
  CodeXml,
  Columns3,
  Database,
  FileJson2,
  FlaskConical,
  Link2,
  Play,
  Search,
  SquareTerminal,
  Table2,
} from "lucide-react";
import { Link, notify, useWorkspace } from "./workspace";
import { Overlay } from "./wiki/Overlay";

type Entry = {
  name: string;
  title: string;
  description: string;
  definition: string;
  simulated?: boolean;
  parquet: string;
  bytes: number;
  rows: number;
};
type View = Entry & {
  canonical: string;
  resource: string;
  columns: Record<string, string>;
};
type Report = Entry & { sql: string };
export type Catalog = { snapshot: string; generation: string; views: View[]; reports: Report[] };
type Row = Record<string, unknown>;
type Query = { name?: string; sql?: string; limit: number };

const catalogPath = "/analytics/catalog.json";
const address = (x: View | Report) =>
  "/analytics?" + ("sql" in x ? "report" : "view") + "=" + encodeURIComponent(x.name);
const size = (n: number) =>
  n < 1024 ? n + " B" : n < 1048576 ? Math.ceil(n / 1024) + " KiB" : (n / 1048576).toFixed(1) + " MiB";
const stamp = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

async function json(url: string, signal: AbortSignal, body?: object) {
  const response = await fetch(
    url,
    body
      ? { signal, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : { signal }
  );
  const data = await response.json().catch(() => null);
  if (!response.ok || !data)
    throw Error(
      data?.issue?.[0]?.diagnostics ||
        data?.error ||
        (url === catalogPath ? "The analytics snapshot is unavailable." : "The server could not run this query.")
    );
  return data;
}

function useCatalog() {
  const library = useWorkspace((s) => (s.href.includes("report=saved_") ? s.href : ""));

  const [catalog, set] = useState<Catalog>();
  const [error, fail] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    fail("");
    json(catalogPath, c.signal)
      .then((data) => {
        if (!Array.isArray(data.views) || !Array.isArray(data.reports)) throw Error("Invalid analytics catalog.");
        set(data);
        all("Library?_profile=" + encodeURIComponent(sqlProfile) + "&_count=100", c.signal)
          .then((resources) => {
            if (c.signal.aborted) return;
            const saved = resources.flatMap((r) => {
              const sql = savedSql(r);
              return !sql
                ? []
                : [
                    {
                      name: "saved_" + r.id,
                      definition: "/fhir/Library/" + r.id,
                      sql,
                      title: r.title,
                      description: "Community report · saved in FHIR Library/" + r.id,
                      simulated: /\b(activity|activity_history|readership)\b/i.test(sql),
                    },
                  ];
            });
            if (saved.length) set({ ...data, reports: [...data.reports, ...saved] });
          })
          .catch(() => {});
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      });
    return () => c.abort();
  }, [attempt, library]);
  return {
    catalog,
    status: error ? (
      <div className="an-status" role="alert">
        {error}{" "}
        <button className="button small" onClick={() => retry(attempt + 1)}>
          Retry
        </button>
      </div>
    ) : (
      <div role="status" className="an-status">
        <span className="spinner" /> Loading catalog…
      </div>
    ),
  };
}

async function copy(text: string, message: string) {
  try {
    await navigator.clipboard.writeText(text);
    notify(message);
  } catch {
    notify("Allow clipboard access to copy this.", "error");
  }
}

function CatalogList({ catalog, selected, close }: { catalog: Catalog; selected?: Entry; close?: () => void }) {
  const [filter, set] = useState("");
  const term = filter.trim().toLowerCase();
  const sections = [
    {
      label: "Saved queries",
      entries: catalog.reports.filter(
        (r) =>
          r.name.startsWith("saved_") && [r.name, r.title, r.description].join(" ").toLowerCase().includes(term)
      ),
    },
    {
      label: "Data views",
      entries: catalog.views.filter((v) =>
        [v.name, v.title, v.resource, ...Object.keys(v.columns)].join(" ").toLowerCase().includes(term)
      ),
    },
  ];
  return (
    <nav className="an-list" aria-label="Analytics catalog">
      <label className="find-field">
        <Search size={15} />
        <input
          type="search"
          data-initial=""
          value={filter}
          onChange={(e) => set(e.target.value)}
          aria-label="Find views, columns or saved queries"
          placeholder="View, column or saved query"
        />
      </label>
      <div className="an-entries">
        {sections.map(({ label, entries }) =>
          entries.length ? (
            <section key={label}>
              <div className="eyebrow">
                {label} · {entries.length}
              </div>
              {entries.map((x) => (
                <Link
                  key={x.name}
                  to={address(x)}
                  aria-current={x === selected ? "page" : undefined}
                  onClick={close}
                >
                  {"sql" in x ? <ChartNoAxesColumn size={16} /> : <Table2 size={16} />}
                  <span>
                    {x.title}
                    {"resource" in x && (
                      <small>
                        {x.name} · {x.rows.toLocaleString()}
                      </small>
                    )}
                  </span>
                </Link>
              ))}
            </section>
          ) : null
        )}
        {sections.every((s) => !s.entries.length) && (
          <p>
            No matches.{" "}
            <button className="button quiet" onClick={() => set("")}>
              Clear filter
            </button>
          </p>
        )}
      </div>
    </nav>
  );
}

export default function Analytics() {
  const href = useWorkspace((s) => s.href);
  const { catalog, status } = useCatalog();
  const [mobile, show] = useState(false);

  const params = new URL(href, location.origin).searchParams;
  const fragment = new URLSearchParams(useFragment());
  if (!catalog) return status;
  if (href.split("?")[0] === "/analytics/definitions")
    return <Dictionary catalog={catalog} name={params.get("view")} />;
  if (fragment.get("review") === "imports") return <ImportQuality catalog={catalog} params={fragment} />;
  if (fragment.has("dashboard")) return <Workgroup catalog={catalog} params={fragment} />;
  if (params.has("dashboard")) {
    fragment.forEach((value, key) => params.set(key, value));
    return <Workgroup catalog={catalog} params={params} />;
  }
  const sql = params.get("sql");
  const target = params.get("target");
  if (!target && sql === null && !params.has("report") && !params.has("view"))
    return <AnalyticsHome catalog={catalog} />;
  const selected = params.has("view")
    ? catalog.views.find((v) => v.name === params.get("view"))
    : params.has("report")
      ? catalog.reports.find((r) => r.name === params.get("report"))
      : sql !== null
        ? undefined
        : catalog.reports[0] || catalog.views[0];
  return (
    <div className="an-workspace">
      <aside>
        <div className="an-name">
          <Database size={19} />
          Analytics
        </div>
        <CatalogList catalog={catalog} selected={selected} />
      </aside>
      {mobile && (
        <Overlay heading="Browse analytics" close={() => show(false)}>
          <Link className="an-directory" to="/analytics/definitions" onClick={() => show(false)}>
            Data dictionary →
          </Link>
          <CatalogList catalog={catalog} selected={selected} close={() => show(false)} />
        </Overlay>
      )}
      <div className="an-main">
        <nav className="an-top" aria-label="Analytics navigation">
          <Link to="/analytics" className="an-root">
            Analytics
          </Link>
          <button aria-label="Browse analytics" className="an-browse" onClick={() => show(true)}>
            Browse <ChevronDown size={14} />
          </button>
          <Link className="an-new" to="/analytics?sql=">
            <SquareTerminal size={14} />
            New query
          </Link>
          <Link className="an-dict" to="/analytics/definitions">
            Data dictionary
          </Link>
        </nav>
        {target && /^(Task|Composition)\/[a-zA-Z0-9.-]{1,64}$/.test(target) ? (
          <ActivityHistory catalog={catalog} key={target} target={target} />
        ) : selected || sql !== null ? (
          <Workbench key={href} subject={selected} initial={sql} catalog={catalog} />
        ) : (
          <p role="alert">
            This report or view is unavailable. <Link to="/analytics">Open analytics</Link>
          </p>
        )}
      </div>
    </div>
  );
}

function Workbench({
  subject,
  initial,
  catalog,
}: {
  subject?: Report | View;
  initial: string | null;
  catalog: Catalog;
}) {
  const view = subject && "resource" in subject ? subject : undefined;
  const report = subject && "sql" in subject ? subject : undefined;
  const base = report
    ? report.sql + (report.name === "activity_history" ? "\nLIMIT 1000" : "")
    : view
      ? 'SELECT * FROM "' + view.name + '" LIMIT 1000'
      : "";

  const manual = initial !== null || !!subject?.name.startsWith("saved_");

  const files = useMemo(() => [...catalog.views, ...catalog.reports].filter((x) => x.parquet), [catalog]);
  const examples = useMemo(() => {
    const name = subject?.name || "query";
    const list = subject?.parquet ? presets(name, catalog.snapshot) : [];
    const main = {
      title: subject?.title || "Custom query",
      help:
        name === "time_to_resolution"
          ? "The chart starts in 2020 because earlier records often show creation and resolution at the same time. The table includes all years. Recent years favor faster decisions because unresolved issues are excluded."
          : "",
      sql: initial ?? base,
      spec: manual ? {} : reportSpec(name),
    };
    if (list.length && !manual) return [...list, main];
    return [main];
  }, [subject, initial]);
  const selected = Number(new URLSearchParams(useFragment()).get("chart")) - 1;
  const index = examples[selected] ? selected : examples.length - 1;
  const preset = index !== examples.length - 1 ? examples[index] : undefined;
  const [sql, set] = useState(examples[index].sql);
  const [schema, inspect] = useState(false);
  const [saving, save] = useState(false);
  const [busy, busyState] = useState(false);
  const [title, setTitle] = useState("");
  async function publish() {
    if (!title.trim() || !sql.trim() || busy) return;
    busyState(true);
    try {
      if (!(await identify())) return;
      const r = await write<any>("POST", "Library", reportLibrary(title.trim(), sql));
      if (!r.id) throw new Error("Missing report ID.");
      go("/analytics?report=saved_" + r.id);
    } catch (e) {
      notify((e as Error).message, "error");
    } finally {
      busyState(false);
    }
  }
  const edited = !subject || sql !== (preset?.sql ?? base);
  const calendar = !edited && view?.name === "activity" && preset?.title === "Workgroup activity calendar";
  const link =
    (subject ? address(subject) : "/analytics") +
    (edited ? (subject ? "&" : "?") + "sql=" + encodeURIComponent(sql) : "");
  const simulated =
    subject?.simulated ||
    [...catalog.views, ...catalog.reports].some(
      (v) => v.simulated && sql.toLowerCase().includes(v.name.toLowerCase())
    );
  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);
  return (
    <>
      <div className="an-titlebar">
        <h1>
          {examples.length > 1 ? (
            <label className="an-switch">
              <span>{examples[index].title}</span>
              <ChevronDown size={18} />
              <select
                aria-label="Visualization"
                value={index}
                onChange={(e) => {
                  const i = Number(e.target.value);
                  set(examples[i].sql);
                  setChart(i + 1);
                }}
              >
                {examples.map((item, i) => (
                  <option key={i} value={i}>
                    {item.title}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            subject?.title || "SQL query"
          )}
        </h1>
        <button
          className="an-icon"
          aria-label={edited ? "Copy SQL link" : "Copy link"}
          title={edited ? "Copy SQL link" : "Copy link"}
          onClick={() => copy(edited ? location.origin + link : location.href, "Link copied")}
        >
          <Link2 size={18} />
        </button>
        <ActionMenu label="Report actions">
          {subject?.parquet && (
            <small>
              {subject.name} · {subject.rows.toLocaleString()} rows
            </small>
          )}
          {view && preset && (
            <Link to={"/analytics/definitions?view=" + view.name}>View definition and joins</Link>
          )}
          {view && (
            <button aria-expanded={schema} onClick={() => inspect(!schema)}>
              <Columns3 size={16} />
              {schema ? "Hide columns" : "Columns"} · {Object.keys(view.columns).length}
            </button>
          )}
          {subject?.parquet && (
            <a href={subject.parquet} download>
              <ArrowDownToLine size={16} />
              Parquet · {size(subject.bytes)}
            </a>
          )}
          <button disabled={!sql.trim()} onClick={() => save(true)}>
            Save SQL
          </button>
          {report && (
            <button
              disabled={edited}
              title={edited ? "Only published reports can be embedded" : undefined}
              onClick={() => copy("```report\n" + report.name + "\n```", "Report block copied for a wiki page")}
            >
              <CodeXml size={15} />
              Copy embed
            </button>
          )}
          {subject && (
            <a href={subject.definition} target="_blank" rel="noopener">
              <FileJson2 size={15} />
              Definition
            </a>
          )}
        </ActionMenu>
      </div>

      {saving && (
        <Overlay heading="Save a public report" close={() => save(false)}>
          <label>
            Report title
            <input
              className="input"
              data-initial=""
              maxLength={140}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <p>
            The title and SQL will be public. Leave out credentials and private information. Changes can be saved
            as a new report.
          </p>
          <button className="button primary" disabled={!title.trim() || busy} onClick={publish}>
            {busy ? "Saving…" : "Save to Library"}
          </button>
        </Overlay>
      )}
      <div className="an-heading">
        {calendar ? (
          <details>
            <summary>How activity is counted</summary>
            <p>
              Issue creation, edits, transitions, comments and page publications and edits over 365 complete UTC
              days. Excludes views and simulated activity. Pages count toward their space. Issues count toward the
              first current workgroup alphabetically, falling back to their space.
            </p>
          </details>
        ) : (
          subject && (!preset || edited) && <p>{subject.description}</p>
        )}
        {view && !preset && (
          <Link to={"/analytics/definitions?view=" + view.name}>View definition and joins →</Link>
        )}
        {simulated && !calendar && (
          <div className="an-sim">
            <FlaskConical size={16} />
            Data source · Demo backstory. Seeded views and actors are fictional. Observed opens are anonymous.
          </div>
        )}
      </div>
      {view && schema && (
        <div className="an-scroll an-schema" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>Column</th>
                <th>FHIRPath · {view.resource}</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(view.columns).map(([key, path]) => (
                <tr key={key}>
                  <td>{key}</td>
                  <td>{path}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ChartBuilder
        files={files}
        examples={examples}
        manual={manual}
        onSQL={set}
        start={examples.length - 1}
        table={(rows) => <DataTable key={Object.keys(rows[0]).join(",")} rows={rows} />}
        dataset={{
          ...subject,
          name: subject?.name || "query",
          title: subject?.title || "Custom SQL",
          generation: catalog.generation,
          snapshot: catalog.snapshot,
          href: subject ? address(subject) : "/analytics?sql=",
        }}
      />
    </>
  );
}

function Results({ query, catalog }: { query: Query; catalog: Catalog }) {
  const [data, set] = useState<{ query: Query; rows?: Row[]; error?: string }>();
  const [progress, report] = useState(initialProgress);
  const [files, discover] = useState<{ bytes?: number }[]>([]);
  const sql = query.sql ?? catalog.reports.find((r) => r.name === query.name)?.sql;
  useEffect(() => {
    const c = new AbortController();
    (async () => {
      if (!sql || !/^\s*(select|with)\b/i.test(sql) || sql.replace(/;\s*$/, "").includes(";"))
        throw Error("Expected a single read-only SQL query.");
      const m = (await import(engine)) as typeof import("./chartEngine");
      const db = await m.openFiles(
        [...catalog.views, ...catalog.reports].filter((x) => x.parquet),
        c.signal,
        report,
        discover
      );
      const rows = await db.query(
        "SELECT * FROM (" + sql.replace(/;\s*$/, "") + "\n) AS preview LIMIT " + query.limit
      );
      if (!c.signal.aborted)
        set({ query, rows: JSON.parse(JSON.stringify(rows, (_, v) => (typeof v === "bigint" ? Number(v) : v))) });
    })()
      .catch((e) => {
        if (!c.signal.aborted) set({ query, error: e.message });
      })
      .finally(() => c.abort());
    return () => c.abort();
  }, [query, sql, catalog.generation]);
  if (data?.query !== query) return <AnalyticsLoading progress={progress} files={files} />;
  if (data.error) return <p role="alert">{data.error}</p>;
  return data.rows?.length ? <DataTable rows={data.rows} /> : <p>No matching rows.</p>;
}

const cell = (x: unknown) => (x == null ? "" : typeof x === "object" ? JSON.stringify(x) : String(x));
export const DataTable = React.memo(function DataTable({ rows }: { rows: Row[] }) {
  const [offset, start] = useState(0);
  const cols = Object.keys(rows[0]);
  const peaks = cols.map((k) => rows.some((r) => typeof r[k] === "number"));
  const pageSize = 100;
  return (
    <>
      <div className="an-scroll" role="region" aria-label="Query results" tabIndex={0} key={offset}>
        <table>
          <thead>
            <tr>
              {cols.map((col, i) => (
                <th key={col} className={peaks[i] ? "an-number" : ""}>
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(offset, offset + pageSize).map((row, n) => (
              <tr key={n}>
                {cols.map((col, i) => {
                  const v = row[col];
                  return (
                    <td key={col} className={peaks[i] ? "an-number" : ""}>
                      {col === "target" && /^(Task|Composition)\/[a-zA-Z0-9.-]{1,64}$/.test(String(v)) ? (
                        <Link to={"/analytics?target=" + v}>{String(v)}</Link>
                      ) : v == null ? (
                        <em className="muted">null</em>
                      ) : (
                        cell(v)
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > pageSize && (
        <div className="an-pager flex">
          <button className="button small" disabled={!offset} onClick={() => start(offset - pageSize)}>
            Previous
          </button>
          {offset + 1}–{Math.min(offset + pageSize, rows.length)}
          <button
            className="button small"
            disabled={offset + pageSize >= rows.length}
            onClick={() => start(offset + pageSize)}
          >
            Next
          </button>
        </div>
      )}
    </>
  );
});

export function AnalyticsReport({ name }: { name: string }) {
  const { catalog, status } = useCatalog();
  const report = catalog?.reports.find((r) => r.name === name);
  const query = useMemo(() => ({ name, limit: 100 }), [name]);
  if (!catalog) return status;
  if (!report)
    return (
      <p>
        Unknown report. <Link to="/analytics">Browse analytics</Link>
      </p>
    );
  return (
    <section className="an-embed">
      <Link to={address(report)}>
        {report.title} <ArrowUpRight size={14} />
      </Link>
      <small>Snapshot · {stamp(catalog.snapshot)}</small>
      <AgentButton
        label="Report agent"
        target={analyticsTarget({
          generation: catalog.generation,
          snapshot: catalog.snapshot,
          source: report,
          sql: report.sql,
          href: address(report),
        })}
      />
      {report.simulated && (
        <p className="an-sim">
          <FlaskConical size={15} />
          Data source · Demo backstory
        </p>
      )}
      <Results catalog={catalog} query={query} />
    </section>
  );
}

function ActivityHistory({ target, catalog }: { target: string; catalog: Catalog }) {
  const generation = catalog.generation;
  const imported = /^Composition\/cf-[0-9]+$/.test(target);
  const [mode, setMode] = useState("all");
  const query = useMemo(
    () => ({
      sql:
        mode === "source"
          ? `SELECT CAST(source_version AS INTEGER) AS version, edited, availability
FROM source_revisions WHERE target = '${target}' AND edited IS NOT NULL
ORDER BY version DESC`
          : `SELECT recorded, event_kind, scenario, actor, version, evidence, views
FROM activity_history
WHERE target = '${target}'${mode === "all" ? "" : " AND views = 0"}
ORDER BY recorded DESC, evidence DESC`,
      limit: 1000,
    }),
    [target, mode]
  );
  return (
    <>
      <div className="an-heading">
        <div className="eyebrow">Activity history</div>
        <h1>{target}</h1>
        <div className="an-sim">
          <FlaskConical size={16} />
          {mode === "source"
            ? "Original version numbers and timestamps. Gaps can be unavailable or pending."
            : "Synthetic rows estimate missing history. Seeded actors are fictional. Observed opens are anonymous."}
        </div>
      </div>
      <div className="an-actions">
        <label>
          <select
            className="button"
            aria-label="History filter"
            value={mode}
            onChange={(e) => setMode(e.target.value)}
          >
            <option value="all">All activity</option>
            <option value="changes">Changes and comments</option>
            {imported && <option value="source">Confirmed Confluence revisions</option>}
          </select>
        </label>
        <AgentButton
          target={analyticsTarget({
            generation,
            snapshot: catalog.snapshot,
            source:
              mode === "source"
                ? catalog.views.find((x) => x.name === "source_revisions")
                : catalog.reports.find((x) => x.name === "activity_history"),
            custom: true,
            sql: query.sql,
            href: "/analytics?target=" + target,
          })}
        />
        <Link className="button" to={"/analytics?sql=" + encodeURIComponent(query.sql)}>
          Open in SQL editor
        </Link>
      </div>
      <Results catalog={catalog} query={query} />
    </>
  );
}
