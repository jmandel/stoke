import {ImportQuality} from "./ImportQuality";
import {Dictionary} from "./Dictionary";
import {useFragment} from "./analyticsLinks";
import {Workgroup} from "./Workgroup";
import {AgentButton} from "./Agent";
import {analyticsTarget} from "../src/agent/analytics";
import {chartExamples} from "../src/analytics/presets";
import {ChartBuilder} from "./ChartBuilder";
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
const runPath = (name: string, limit: number, generation: string) =>
  "/fhir/$sql-run?" +
  (name.startsWith("saved_") ? "subjectReference=Library/" + name.slice(6) : "subject=" + encodeURIComponent(name)) +
  "&_limit=" +
  limit +
  "&generation=" +
  generation;
const address = (x: View | Report) =>
  "/analytics?" + ("sql" in x ? "report" : "view") + "=" + encodeURIComponent(x.name);
const size = (n: number) =>
  n < 1024 ? n + " B" : n < 1048576 ? Math.ceil(n / 1024) + " KiB" : (n / 1048576).toFixed(1) + " MiB";
const stamp = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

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
      label: "Reports",
      entries: catalog.reports.filter((r) => [r.name, r.title, r.description].join(" ").toLowerCase().includes(term)),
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
          aria-label="Find reports, views or columns"
          placeholder="Report, view or column"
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
                <Link key={x.name} to={address(x)} aria-current={x === selected ? "page" : undefined} onClick={close}>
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
  const [examples, gallery] = useState(false);
  const params = new URL(href, location.origin).searchParams;
  const fragment = new URLSearchParams(useFragment());
  if (!catalog) return status;
  if(href.split("?")[0]==="/analytics/definitions")return <Dictionary catalog={catalog} name={params.get("view")}/>;
  if(fragment.get("review")==="imports")return <ImportQuality catalog={catalog} params={fragment}/>;
  if(fragment.has("dashboard")) return <Workgroup catalog={catalog} params={fragment}/>;
  if (params.has("dashboard")) {
    fragment.forEach((value, key) => params.set(key, value));
    return <Workgroup catalog={catalog} params={params}/>;
  }
  const sql = params.get("sql");
  const target = params.get("target");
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
        <Overlay heading="Analytics catalog" close={() => show(false)}>
          <CatalogList catalog={catalog} selected={selected} close={() => show(false)} />
        </Overlay>
      )}
      <div className="an-main">
        <div className="an-top">
          <button className="button an-browse" onClick={() => show(true)}>
            Browse analytics <ChevronDown size={14} />
          </button>
          <Link className="button small an-new" to="/analytics?sql=">
            <SquareTerminal size={14} />
            New query
          </Link>
          <Link className="button small" to="/analytics/definitions">Data dictionary</Link>
          <Link className="button small" to="/analytics#dashboard=agenda">FHIR dashboards</Link>
          <Link className="button small" to="/analytics#review=imports">Import review</Link>
          <button className="button small" onClick={()=>gallery(true)}><ChartNoAxesColumn size={14}/>Chart examples</button>
          {examples&&<Overlay heading="SQL → Vega-Lite" close={()=>gallery(false)}>
            <p className="muted">Open a chart to explore the complete export. Edit the query or the Vega-Lite specification in your browser.</p>
            <div className="chart-examples">{chartExamples.map(e=><Link key={e.name} to={e.path} onClick={()=>gallery(false)}>
              <strong>{e.title} <ArrowUpRight size={14}/></strong><code>{e.name}</code><span>{e.help}</span>
            </Link>)}</div>
          </Overlay>}
          <a href="/analytics/guide" target="_blank" rel="noopener">
            Guide
          </a>
          <a href={catalogPath+"?generation="+catalog.generation} target="_blank" rel="noopener" title="Open snapshot catalog as JSON">
            <Database size={14} /> Snapshot · <time dateTime={catalog.snapshot}>{stamp(catalog.snapshot)}</time>
          </a>
        </div>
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
  const base = report?.sql || (view ? 'SELECT * FROM "' + view.name + '"' : "");
  const [sql, set] = useState(initial ?? base);
  const [editor, edit] = useState(initial !== null || !!subject?.name.startsWith("saved_"));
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
  const [limit, cap] = useState(100);
  const [query, run] = useState<Query | undefined>(() =>
    subject && !subject.name.startsWith("saved_") && initial === null ? { name: subject.name, limit } : undefined
  );
  const edited = !subject || sql !== base;
  const link =
    (subject ? address(subject) : "/analytics") +
    (edited ? (subject ? "&" : "?") + "sql=" + encodeURIComponent(sql) : "");
  const current = () => (sql === base && subject ? { name: subject.name, limit } : { sql, limit });
  const stale = !!query && (query.sql ?? base) !== sql;
  const simulated =
    subject?.simulated ||
    [...catalog.views, ...catalog.reports].some(
      (v) => v.simulated && (query?.sql ?? initial)?.toLowerCase().includes(v.name.toLowerCase())
    );
  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);
  return (
    <>
      <div className="an-heading">
        <div className="eyebrow">{edited ? "Custom SQL" : report ? "Report" : view?.resource + " view"}</div>
        <h1>{subject?.title || "SQL query"}</h1>
        {subject && <p>{subject.description}</p>}
        {view && <Link to={"/analytics/definitions?view="+view.name}>View definition and joins →</Link>}
        {simulated && (
          <div className="an-sim">
            <FlaskConical size={16} />
            Data source · Demo backstory. Seeded views and actors are fictional. Observed opens are anonymous.
          </div>
        )}
      </div>
      <div className="an-actions">
        <button className="button" aria-expanded={editor} onClick={() => edit(!editor)}>
          <SquareTerminal size={15} />
          {editor ? "Hide SQL" : "Edit SQL"}
        </button>
        {view && (
          <button className="button" aria-expanded={schema} onClick={() => inspect(!schema)}>
            <Columns3 size={15} />
            Columns · {Object.keys(view.columns).length}
          </button>
        )}
        <button className="button" onClick={() => copy(edited ? location.origin + link : location.href, "Link copied")}>
          <Link2 size={15} />
          Copy link
        </button>
        <AgentButton target={analyticsTarget({generation:catalog.generation,snapshot:catalog.snapshot,source:subject,sql,custom:edited,href:subject?address(subject):"/analytics?sql="})}/>
        {edited && (
          <button className="button" disabled={!sql.trim()} onClick={() => save(true)}>
            Save report
          </button>
        )}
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
              The title and SQL will be public. Leave out credentials and private information. Changes can be saved as a
              new report.
            </p>
            <button className="button primary" disabled={!title.trim() || busy} onClick={publish}>
              {busy ? "Saving…" : "Save to Library"}
            </button>
          </Overlay>
        )}
        {report && (
          <button
            className="button"
            disabled={edited}
            title={edited ? "Only published reports can be embedded" : undefined}
            onClick={() => copy("```report\n" + report.name + "\n```", "Report block copied for a wiki page")}
          >
            <CodeXml size={15} />
            Copy embed
          </button>
        )}
        {subject && (
          <a className="button quiet" href={subject.definition} target="_blank" rel="noopener">
            <FileJson2 size={15} />
            Definition
          </a>
        )}
      </div>
      {!edited && subject?.parquet && (
        <div className="an-source">
          <code>{subject.name}</code>
          <span>{subject.rows.toLocaleString()} rows</span>
          <a href={subject.parquet} download>
            <ArrowDownToLine size={14} />
            Parquet · {size(subject.bytes)}
          </a>
          <ChartBuilder key={subject.parquet} dataset={{...subject,generation:catalog.generation,snapshot:catalog.snapshot,href:address(subject)}}/>
        </div>
      )}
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
      {editor && (
        <div className="an-editor">
          <textarea
            className="input"
            aria-label="SQL"
            placeholder="SELECT state, count(*) AS issues FROM issues GROUP BY state ORDER BY issues DESC"
            spellCheck={false}
            value={sql}
            onChange={(e) => set(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && sql.trim()) {
                e.preventDefault();
                run(current());
              }
            }}
          />
          <div className="flex">
            <button
              className="button primary"
              disabled={!sql.trim()}
              title="Run query (Ctrl or ⌘ + Enter)"
              onClick={() => run(current())}
            >
              <Play size={14} />
              Run query
            </button>
            <select value={limit} onChange={(e) => cap(Number(e.target.value))} aria-label="Preview limit">
              {[100, 500, 1000].map((n) => (
                <option key={n} value={n}>
                  {n} rows
                </option>
              ))}
            </select>
            {subject && (
              <button
                className="button quiet"
                onClick={() => {
                  set(base);
                  run({ name: subject.name, limit });
                }}
              >
                Reset
              </button>
            )}
            <small className="push">Read-only · A copied link includes your SQL</small>
          </div>
        </div>
      )}
      {query ? (
        <Results generation={catalog.generation} query={query} stale={stale} />
      ) : (
        <p>Review your SQL and run the query when ready.</p>
      )}
    </>
  );
}

function Results({ query, stale = false, generation }: { query: Query; stale?: boolean; generation: string }) {
  const [result, set] = useState<{ request: Query; rows?: Row[]; error?: string }>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    const request = query.name
      ? json(runPath(query.name, query.limit, generation), c.signal)
      : json("/analytics/query?generation=" + generation, c.signal, { sql: query.sql, limit: query.limit });
    request
      .then((data) => {
        if (!Array.isArray(data)) throw Error("Unexpected result format.");
        if (!c.signal.aborted) set({ request: query, rows: data });
      })
      .catch((e) => {
        if (!c.signal.aborted) set({ request: query, error: e.message });
      });
    return () => c.abort();
  }, [query, attempt, generation]);
  if (!result || result.request !== query)
    return (
      <div className="an-status" role="status">
        <span className="spinner" /> Running query…
      </div>
    );
  if (!result.rows)
    return (
      <div className="an-status" role="alert">
        {result.error}{" "}
        <button
          className="button small"
          onClick={() => {
            set(undefined);
            retry(attempt + 1);
          }}
        >
          Retry
        </button>
      </div>
    );
  return (
    <div>
      {query.name === "readership" && <TrafficPlot rows={result.rows} />}
      <div className="an-results">
        <h2>{stale ? "Previous results" : "Results"}</h2>
        <small role="status">
          {result.rows.length === query.limit ? "Up to " : ""}
          {result.rows.length.toLocaleString()} {result.rows.length === 1 ? "row" : "rows"}
        </small>
        {query.name && (
          <a className="push" download href={runPath(query.name, query.limit, generation) + "&_format=csv"}>
            <ArrowDownToLine size={14} />
            CSV preview
          </a>
        )}
      </div>
      {result.rows.length ? <DataTable rows={result.rows} /> : <p>No matching rows.</p>}
    </div>
  );
}

const cell = (x: unknown) => (x == null ? "" : typeof x === "object" ? JSON.stringify(x) : String(x));
const DataTable = React.memo(function DataTable({ rows }: { rows: Row[] }) {
  const [offset, start] = useState(0);
  const cols = Object.keys(rows[0]);
  // Small in-cell charts share one scale per numeric column. No sorting or hidden aggregation.
  const peaks = cols.map((k) => {
    const values = rows.map((r) => r[k]).filter((v) => v != null);
    return values.length > 1 &&
      values.every((v) => typeof v === "number" && v >= 0) &&
      !/^(id|year|month|day|version)$/i.test(k)
      ? Math.max(...(values as number[]))
      : 0;
  });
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
                      {peaks[i] > 0 && typeof v === "number" && (
                        <span aria-hidden="true" style={{ width: "calc((100% - 14px) * " + v / peaks[i] + ")" }} />
                      )}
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
      <AgentButton label="Report agent" target={analyticsTarget({generation:catalog.generation,snapshot:catalog.snapshot,source:report,sql:report.sql,href:address(report)})}/>
      {report.simulated && (
        <p className="an-sim">
          <FlaskConical size={15} />
          Data source · Demo backstory
        </p>
      )}
      <Results generation={catalog.generation} query={query} />
    </section>
  );
}

function ActivityHistory({ target, catalog }: { target: string; catalog: Catalog }) {
  const generation=catalog.generation;
  const imported = /^Composition\/cf-[0-9]+$/.test(target);
  const [mode, setMode] = useState("all");
  const query = useMemo(
    () => ({
      sql: mode === "source" ? `SELECT CAST(source_version AS INTEGER) AS version, edited, availability
FROM source_revisions WHERE target = '${target}' AND edited IS NOT NULL
ORDER BY version DESC` : `SELECT recorded, event_kind, scenario, actor, version, evidence, views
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
          {mode === "source" ? "Original version numbers and timestamps. Gaps can be unavailable or pending." : "Synthetic rows estimate missing history. Seeded actors are fictional. Observed opens are anonymous."}
        </div>
      </div>
      <div className="an-actions">
        <label>
          <select className="button" aria-label="History filter" value={mode} onChange={e=>setMode(e.target.value)}>
            <option value="all">All activity</option>
            <option value="changes">Changes and comments</option>
            {imported && <option value="source">Confirmed Confluence revisions</option>}
          </select>
        </label>
        <AgentButton target={analyticsTarget({generation,snapshot:catalog.snapshot,source:mode==="source"?catalog.views.find(x=>x.name==="source_revisions"):catalog.reports.find(x=>x.name==="activity_history"),custom:true,sql:query.sql,href:"/analytics?target="+target})}/>
        <Link className="button" to={"/analytics?sql=" + encodeURIComponent(query.sql)}>
          Open in SQL editor
        </Link>
      </div>
      <Results generation={generation} query={query} />
    </>
  );
}

// Give the time axis equal calendar intervals, including empty months.
function TrafficPlot({ rows }: { rows: Row[] }) {
  const months = new Map<string, number[]>();
  for (const row of rows) {
    const month = String(row.month);
    if (!/^\d{4}-\d\d$/.test(month)) continue;
    const pair = months.get(month) ?? [0, 0];
    pair[row.resource === "Task" ? 0 : 1] = Number(row.views);
    months.set(month, pair);
  }
  const keys = [...months.keys()].sort();
  const [hover, select] = useState<string>();
  if (!keys.length) return null;
  const end = keys.at(-1)!;
  const dates: string[] = [];
  const d = new Date(end + "-01T00:00:00Z");
  for (let n = 0; n < 24; n++) {
    dates.unshift(d.toISOString().slice(0, 7));
    d.setUTCMonth(d.getUTCMonth() - 1);
  }
  const peak = Math.max(1, ...dates.map((m) => (months.get(m) || [0, 0]).reduce((a, b) => a + b)));
  const label = (month: string) => {
    const [issues, pages] = months.get(month) ?? [0, 0];
    return month + " · " + issues.toLocaleString() + " issue views · " + pages.toLocaleString() + " page views";
  };
  return (
    <figure className="an-plot">
      <figcaption>
        <strong>Views</strong>
        <span className="an-legend">
          Issues <i /> Pages
        </span>
        <span>24 months through {end}</span>
      </figcaption>
      <div className="an-bars" onMouseLeave={() => select(undefined)}>
        {dates.map((month) => {
          const [a, b] = months.get(month) ?? [0, 0];
          return (
            <button
              key={month}
              title={label(month)}
              aria-label={label(month)}
              onFocus={() => select(month)}
              onClick={() => select(month)}
              onPointerEnter={() => select(month)}
            >
              <i style={{ height: (100 * a) / peak + "%" }} />
              <i style={{ height: (100 * b) / peak + "%" }} />
            </button>
          );
        })}
      </div>
      <div className="an-axis">
        {[0, 6, 12, 18, 23].map((i) => (
          <span key={i}>{dates[i]}</span>
        ))}
      </div>
      <div className="an-note">{label(hover || end)}</div>
    </figure>
  );
}
