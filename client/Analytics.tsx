import { hasUnits } from "../src/analytics/responsibility";
import { AnalyticsNav, ViewModes, gallery, queryPath } from "./AnalyticsNavigation";
import { ActionMenu } from "./ActionMenu";
import { AnalyticsHome } from "./AnalyticsHome";
import { ImportQuality } from "./ImportQuality";
import { Dictionary } from "./Dictionary";
import { chartArgs, useFragment } from "./analyticsLinks";
import { Workgroup } from "./Workgroup";
import { AgentButton } from "./Agent";
import { analyticsTarget } from "../src/agent/analytics";
import { engine, AnalyticsLoading, initialProgress } from "./AnalyticsLoading";
import { presets, reportSpec } from "../src/analytics/presets";
import { ChartBuilder, keepAnonymousQuery, usePendingQuery } from "./ChartBuilder";
import { reportLibrary, savedSql, sqlProfile } from "../src/analytics/library";
import { all, write } from "./api";
import { useSnapshot } from "./useData";
import { replaceFilters } from "./useListFilters";
import { chooseAccount, go } from "./workspace";
import React, { useEffect, useMemo, useState } from "react";
import { ArrowDownToLine, ArrowUpRight, CodeXml, Columns3, FileJson2, Link2 } from "lucide-react";
import { Link, notify, useWorkspace } from "./workspace";
import { Overlay } from "./wiki/Overlay";

type Metadata = {
  name: string;
  title: string;
  description: string;
  definition: string;
};
type Entry = Metadata & {
  parquet: string;
  bytes: number;
  rows: number;
};
type View = Entry & {
  canonical: string;
  resource: string;
  columns: Record<string, string>;
};
// Saved Library queries have SQL, but no precomputed Parquet snapshot.
type Report = { sql: string } & (Entry | (Metadata & { parquet?: undefined; bytes?: undefined }));
export type Catalog = {
  snapshot: string;
  generation: string;
  views: View[];
  reports: Report[];
  savedStatus?: React.ReactNode;
};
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

  const [attempt, retry] = useState(0);
  const [libraryAttempt, retryLibrary] = useState(0);
  const { data: base, error } = useSnapshot<Catalog>("catalog-" + attempt, async (signal) => {
    const data = await json(catalogPath, signal);
    if (!Array.isArray(data.views) || !Array.isArray(data.reports)) throw Error("Invalid analytics catalog.");
    return data;
  });
  const saved = useSnapshot<Report[]>(
    base ? "library-" + libraryAttempt + "-" + library : "",
    async (signal) => {
      const resources = await all(
        "Library?_profile=" + encodeURIComponent(sqlProfile) + "&_count=100",
        signal
      );
      return resources.flatMap((r) => {
        const sql = savedSql(r);
        return !sql
          ? []
          : [
              {
                name: "saved_" + r.id,
                definition: "/fhir/Library/" + r.id,
                sql,
                title: r.title,
                description: "Public query · Review the SQL before running it.",
              },
            ];
      });
    }
  );
  // A failed Library read should never imply the list is empty. Keep the
  // built-ins and any open editor mounted while retrying only that read.
  const catalog = useMemo(
    () =>
      base && {
        ...base,
        reports: saved.data?.length ? [...base.reports, ...saved.data] : base.reports,
        savedStatus: saved.error ? (
          <p role="alert">
            Couldn’t load saved queries.{" "}
            <button className="button small" onClick={() => retryLibrary((n) => n + 1)}>
              Retry
            </button>
          </p>
        ) : !saved.data ? (
          <p role="status">Loading saved queries…</p>
        ) : null,
      },
    [base, saved.data, saved.error]
  );
  return {
    catalog,
    status: error?.includes("Analytics is not configured") ? (
      <section className="page-frame">
        <h1>Analytics</h1>
        <p role="status">Analytics isn’t set up for this workspace. Ask your administrator to configure an analytics snapshot.</p>
        <Link to="/spaces">Browse spaces</Link>
      </section>
    ) : error ? (
      <div className="page-frame" role="alert">
        <h1>Couldn’t load analytics</h1>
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

export default function Analytics() {
  const href = useWorkspace((s) => s.href);
  const user = useWorkspace((s) => s.me);
  const { catalog, status } = useCatalog();

  const params = new URL(href, location.origin).searchParams;
  const fragment = new URLSearchParams(useFragment());
  if (!catalog) return status;
  const definition = href.split("?")[0] === "/analytics/definitions" && params.get("view") !== "activity";
  if (definition && !params.has("view")) return <Dictionary catalog={catalog} name={params.get("view")} />;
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
  // Bookmarks from when activity was a source table still open the calendar.
  if (params.get("view") === "activity") {
    params.delete("view");
    params.set("report", "activity");
  }
  const selected = params.has("view")
    ? catalog.views.find((v) => v.name === params.get("view"))
    : params.has("report")
    ? catalog.reports.find((r) => r.name === params.get("report"))
    : sql !== null
    ? undefined
    : catalog.reports[0] || catalog.views[0];
  const queryOnly = params.has("query") && params.has("report");
  const snapshot = params.has("snapshot") && params.has("report") && !!selected?.parquet;
  const chart = chartArgs().get("chart");
  const isChart =
    !queryOnly &&
    !snapshot &&
    sql === null &&
    selected &&
    gallery(catalog).some((x) => x.path === address(selected) + (chart ? "#chart=" + chart : ""));
  return (
    <div className="an-workspace">
      <div className="an-main">
        <AnalyticsNav
          catalog={catalog}
          active={isChart ? "Charts" : (params.has("view") || snapshot) && sql === null ? "Tables" : "Queries"}
        />
        {definition ? (
          <Dictionary catalog={catalog} name={params.get("view")} />
        ) : target && /^(Task|Composition)\/[a-zA-Z0-9.-]{1,64}$/.test(target) ? (
          <ActivityHistory catalog={catalog} key={target} target={target} />
        ) : params.get("report")?.startsWith("saved_") && catalog.savedStatus ? (
          catalog.savedStatus
        ) : selected || sql !== null ? (
          <Workbench
            key={JSON.stringify([user, href, chart])}
            queryOnly={queryOnly}
            snapshot={snapshot}
            subject={selected}
            initial={sql}
            catalog={catalog}
          />
        ) : (
          <p role="alert">
            This query or table is unavailable. <Link to="/analytics">Open analytics</Link>
          </p>
        )}
      </div>
    </div>
  );
}

function Workbench({
  queryOnly,
  snapshot,
  subject,
  initial,
  catalog,
}: {
  subject?: Report | View;
  queryOnly: boolean;
  snapshot: boolean;
  initial: string | null;
  catalog: Catalog;
}) {
  const view = subject && "resource" in subject ? subject : undefined;
  const report = subject && "sql" in subject ? subject : undefined;
  const preview = report && ["activity", "activity_history"].includes(report.name);
  const base = snapshot
    ? 'SELECT * FROM "' + subject!.name + '" LIMIT 1000'
    : report
    ? report.sql + (preview ? "\nLIMIT 1000" : "")
    : view
    ? 'SELECT * FROM "' + view.name + '" LIMIT 1000'
    : "";

  const manual = initial !== null || !!subject?.name.startsWith("saved_");

  const files = useMemo(() => [...catalog.views, ...catalog.reports].filter((x) => x.parquet !== undefined), [catalog]);
  const examples = useMemo(() => {
    const name = subject?.name || "query";
    const list = subject?.parquet ? presets(name, catalog.snapshot, hasUnits(catalog.views)) : [];
    const main = {
      title: subject?.title || "Custom query",
      help:
        name === "time_to_resolution"
          ? "The chart starts in 2020 because earlier records often show creation and resolution at the same time. The table includes all years. Recent years favor faster decisions because unresolved issues are excluded."
          : "",
      sql: initial ?? base,
      spec: manual || queryOnly || snapshot ? {} : reportSpec(name),
    };
    if (list.length && !manual && !snapshot && !queryOnly) return [...list, main];
    return [main];
  }, [subject, initial]);
  const selected = Number(chartArgs().get("chart")) - 1;
  const index = examples[selected] ? selected : examples.length - 1;
  const preset = index !== examples.length - 1 ? examples[index] : undefined;
  const chart = Object.keys(examples[index].spec).length > 0;
  const related =
    !chart && subject && !manual && !snapshot
      ? gallery(catalog).filter((x) => "name" in x && x.name === subject.name)
      : [];
  const me = useWorkspace((s) => s.me);
  const account = useWorkspace((s) => s.users.get(me)?.name || me);
  const resume = usePendingQuery();
  const [sql, set] = useState(resume?.sql ?? examples[index].sql);
  const [schema, inspect] = useState(false);
  const [saving, save] = useState(!!resume);
  const [busy, busyState] = useState(false);
  const [title, setTitle] = useState(resume?.title ?? "");
  const [saveError, failSave] = useState("");
  async function publish() {
    if (!title.trim() || !sql.trim() || busy) return;
    failSave("");
    if (!me) {
      await chooseAccount((demoId) => {
        if (keepAnonymousQuery(demoId, sql, title)) return true;
        failSave("This browser couldn’t keep your query through sign-in. Copy your SQL before changing accounts.");
        return false;
      });
      return;
    }
    busyState(true);
    try {
      const r = await write<any>("POST", "Library", reportLibrary(title.trim(), sql));
      if (!r.id) throw new Error("Missing query ID.");
      go("/analytics?report=saved_" + r.id);
    } catch (e) {
      failSave((e as Error).message);
    } finally {
      busyState(false);
    }
  }
  const edited = !subject || sql !== (preset?.sql ?? base);
  const calendar = !edited && report?.name === "activity" && preset?.title === "Workgroup activity calendar";
  const link =
    (subject ? address(subject) : "/analytics") +
    (edited ? (subject ? "&" : "?") + "sql=" + encodeURIComponent(sql) : "");
  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);
  return (
    <>
      <div className="an-titlebar">
        <h1>
          {chart
            ? examples[index].title
            : snapshot
            ? subject!.title + " · Snapshot"
            : subject?.title || "SQL query"}
        </h1>
        <button
          className="an-icon"
          aria-label={edited ? "Copy SQL link" : "Copy link"}
          title={edited ? "Copy SQL link" : "Copy link"}
          onClick={() => copy(edited ? location.origin + link : location.href, "Link copied")}
        >
          <Link2 size={18} />
        </button>
        <ActionMenu label={chart ? "Chart actions" : view || snapshot ? "Table actions" : "Query actions"}>
          {subject?.parquet && !chart && (
            <small>
              {subject.name} · {subject.rows.toLocaleString()} rows
            </small>
          )}

          {view && !chart && (
            <button aria-expanded={schema} onClick={() => inspect(!schema)}>
              <Columns3 size={16} />
              {schema ? "Hide columns" : "Columns"} · {Object.keys(view.columns).length}
            </button>
          )}
          {subject?.parquet && !chart && (
            <a href={subject.parquet} download>
              <ArrowDownToLine size={16} />
              {report ? "Snapshot Parquet" : "Parquet"} · {size(subject.bytes)}
            </a>
          )}
          <button
            disabled={!sql.trim()}
            onClick={() => {
              failSave("");
              save(true);
            }}
          >
            Save SQL
          </button>
          {report && !chart && !snapshot && (
            <button
              disabled={edited}
              title={edited ? "Save the query before embedding it" : undefined}
              onClick={() =>
                copy("```report\n" + report.name + "\n```", "Query embed copied for a wiki page")
              }
            >
              <CodeXml size={15} />
              Copy embed
            </button>
          )}
          {subject && !chart && (
            <a href={subject.definition} target="_blank" rel="noopener">
              <FileJson2 size={15} />
              Definition
            </a>
          )}
        </ActionMenu>
      </div>

      {saving && (
        <Overlay heading="Save public query" close={() => save(false)} busy={busy}>
          <label>
            Query name
            <input
              className="input"
              data-initial=""
              maxLength={140}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <p>
            {me ? (
              <>
                Saving as <strong>{account}</strong>. The name and SQL will be public. Leave out credentials
                and private information.
              </>
            ) : (
              "Choose an account to publish a public query. This tab will keep your draft through the reload and ask you to confirm before publishing."
            )}
          </p>
          <details>
            <summary>Review SQL</summary>
            <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{sql}</pre>
          </details>
          {saveError && <p role="alert">{saveError}</p>}
          <button className="button primary" disabled={!title.trim() || busy} onClick={publish}>
            {busy ? "Saving…" : me ? "Save query" : "Choose account and keep draft"}
          </button>
        </Overlay>
      )}
      {view && !chart && !manual && <ViewModes view={view} />}
      {report &&
        report.parquet &&
        !chart &&
        !manual &&
        (snapshot ? (
          <p className="an-context">
            Precomputed table ·{" "}
            {report.rows > 1000
              ? "First 1,000 of " + report.rows.toLocaleString() + " rows"
              : report.rows.toLocaleString() + " rows"}{" "}
            <Link to={queryPath(report.name)}>Open built-in query</Link>
          </p>
        ) : (
          <p className="an-context">
            Built-in query · {preview ? "First 1,000 rows" : "Runs in your browser"}{" "}
            <Link to={address(report) + "&snapshot=1"}>
              View precomputed table ({report.rows.toLocaleString()} rows)
            </Link>
          </p>
        ))}
      {related.length > 0 && (
        <div className="an-context">
          Related charts{" "}
          {related.map((x) => (
            <Link key={x.path} to={x.path}>
              {x.title} <ArrowUpRight size={14} />
            </Link>
          ))}
        </div>
      )}
      <div className="an-heading">
        {calendar ? (
          <details>
            <summary>How activity is counted</summary>
            <p>
              Issue creation, edits, transitions, comments and page publications and edits over 365 complete
              UTC days. Excludes opens and inferred workflow steps. Pages count toward their space. Issues
              count toward the current responsible group. Issues without one appear under Unassigned.
            </p>
          </details>
        ) : (
          subject && !chart && <p>{subject.description}</p>
        )}
        {report?.parquet && report.name === "readership" && !report.rows && (
          <p>No anonymous opens were recorded in this snapshot.</p>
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
        resume={resume}
        onSQL={set}
        start={examples.length - 1}
        table={(rows) => <DataTable key={Object.keys(rows[0]).join(",")} rows={rows} />}
        dataset={{
          ...subject,
          name: subject?.name || "query",
          title: chart ? examples[index].title : subject?.title || "Custom SQL",
          generation: catalog.generation,
          snapshot: catalog.snapshot,
          href: subject
            ? address(subject) + (snapshot ? "&snapshot=1" : queryOnly ? "&query=1" : "")
            : "/analytics?sql=",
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
        [...catalog.views, ...catalog.reports].filter((x) => x.parquet !== undefined),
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
  if (name.startsWith("saved_") && catalog.savedStatus) return catalog.savedStatus;
  if (!report)
    return (
      <p>
        Unknown query. <Link to="/analytics">Browse analytics</Link>
      </p>
    );
  return (
    <section className="an-embed">
      <Link to={queryPath(report.name)}>
        {report.title} <ArrowUpRight size={14} />
      </Link>
      <small>Snapshot · {stamp(catalog.snapshot)}</small>
      <AgentButton
        label="Query agent"
        target={analyticsTarget({
          generation: catalog.generation,
          snapshot: catalog.snapshot,
          source: report,
          sql: report.sql,
          href: queryPath(report.name),
        })}
      />
      <Results catalog={catalog} query={query} />
    </section>
  );
}

function ActivityHistory({ target, catalog }: { target: string; catalog: Catalog }) {
  const generation = catalog.generation;
  const imported = /^Composition\/cf-[0-9]+$/.test(target);
  const selected = new URL(useWorkspace((s) => s.href), location.origin).searchParams.get("history");
  const mode = selected === "changes" || (imported && selected === "source") ? selected : "all";
  const query = useMemo(
    () => ({
      sql:
        mode === "source"
          ? `SELECT CAST(source_version AS INTEGER) AS version, edited, availability
FROM source_revisions WHERE target = '${target}' AND edited IS NOT NULL
ORDER BY version DESC`
          : `SELECT recorded, event_kind, actor, version, evidence, views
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
        <p>
          {mode === "source"
            ? "Original version numbers and timestamps. Gaps can be unavailable or pending."
            : "Only recorded changes are shown. Opens are anonymous and grouped by hour."}
        </p>
      </div>
      <div className="an-actions">
        <label>
          <select
            className="button"
            aria-label="History filter"
            value={mode}
            onChange={(e) => replaceFilters({ history: e.target.value === "all" ? "" : e.target.value })}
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
            href: "/analytics?target=" + target + (mode === "all" ? "" : "&history=" + mode),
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
