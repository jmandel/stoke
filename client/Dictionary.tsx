import React, { useEffect, useState } from "react";
import { ArrowRight, Database, Play, Search, Link2 } from "lucide-react";
import { connections, sampleSql, sections } from "../src/analytics/dictionary";
import { analyticsTarget } from "../src/agent/analytics";
import { AgentButton } from "./Agent";
import { Link } from "./workspace";
import { copyView } from "./analyticsLinks";
import { AnalyticsLoading, engine, initialProgress } from "./AnalyticsLoading";
import type { Catalog } from "./Analytics";

type View = Catalog["views"][number];
const root = "/analytics/definitions";
const path = (name: string) => root + "?view=" + encodeURIComponent(name);
const fmt = (n: number) => n.toLocaleString("en-US");
const stories = [
  [
    "transitions",
    "Follow an issue",
    "From a QuestionnaireResponse to a decision",
    "/analytics#dashboard=flow",
    "Decision flow",
  ],
  [
    "source_revisions",
    "Trace a page edit",
    "Compare Confluence history with Stoke versions",
    "/analytics?report=page_history#chart=1",
    "Revision history",
  ],
  [
    "issue_votes",
    "Understand a vote",
    "Count tallies and distinguish them from ballot links",
    "/analytics?report=vote_activity#chart=1",
    "Voting patterns",
  ],
];
export function Dictionary({ catalog, name }: { catalog: Catalog; name: string | null }) {
  const [term, search] = useState("");
  const [resource, choose] = useState("");
  const view = catalog.views.find((v) => v.name === name);
  const visible = catalog.views.filter(
    (v) =>
      (!resource || resource === v.resource) &&
      term
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .every((word) =>
          [v.title, v.name, v.resource, v.description, ...Object.keys(v.columns)].join(" ").toLowerCase().includes(word)
        )
  );
  const groups = sections(visible);
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [name]);
  return (
    <div className="dict">
      <header>
        <Link to="/analytics">Analytics</Link> / {name ? <Link to={root}>Data dictionary</Link> : "Data dictionary"}
        <span>Snapshot · {catalog.snapshot.slice(0, 16).replace("T", " ")} UTC</span>
        <a href={"/analytics/catalog.json?generation=" + catalog.generation}>Catalog JSON</a>
        <a href="/analytics/guide">Guide</a>
      </header>
      {name ? (
        view ? (
          <Detail key={view.name} view={view} catalog={catalog} />
        ) : (
          <p role="alert">
            Unknown view. <Link to={root}>Browse all definitions</Link>
          </p>
        )
      ) : (
        <>
          <h1>SQL on FHIR data dictionary</h1>
          <p>
            Explore {catalog.views.length} views of Stoke’s public FHIR R4 data. Each ViewDefinition uses FHIRPath to
            turn one resource type into rows. Open a view to see the mappings, run a query or download its Parquet file.
          </p>
          <div className="dict-stories">
            {stories.map(([id, title, text, url, report]) => (
              <section key={id}>
                <Link to={path(id)}>
                  <b>
                    {title} <ArrowRight size={15} />
                  </b>
                  <span>{text}</span>
                </Link>
                <Link to={url}>{report} ↗</Link>
              </section>
            ))}
          </div>
          <div className="dict-filter">
            <label>
              <Search size={16} />
              <input
                type="search"
                aria-label="Find a view or column"
                placeholder="Find a view or column…"
                value={term}
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <select aria-label="Resource type" value={resource} onChange={(e) => choose(e.target.value)}>
              <option value="">All resource types</option>
              {[...new Set(catalog.views.map((v) => v.resource))].sort().map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
            <span role="status">
              {visible.length} of {catalog.views.length} views
            </span>
          </div>
          <div className="dict-body">
            <nav aria-label="View categories">
              {groups.map((d) => (
                <a key={d.title} href={"#" + d.title.split(" ")[0]}>
                  {d.title}
                </a>
              ))}
              <a href="/llms-full.txt?section=analytics">Agent instructions ↗</a>
            </nav>
            <div>
              {!groups.length && (
                <p>
                  No matches.{" "}
                  <button
                    className="button"
                    onClick={() => {
                      search("");
                      choose("");
                    }}
                  >
                    Clear filters
                  </button>
                </p>
              )}
              {groups.map((d) => (
                <section key={d.title}>
                  <h2 id={d.title.split(" ")[0]}>{d.title}</h2>
                  {d.items.map((v) => (
                    <Link className="dict-row" key={v.name} to={path(v.name)}>
                      <span>
                        <b>{v.title}</b>
                        <code>{v.name}</code>
                      </span>
                      <span>
                        {v.description.split(". ")[0].replace(/\.$/, "")}
                        {v.simulated && <em>Includes simulated activity</em>}
                      </span>
                      <span>
                        {v.resource}
                        <small>{v.rows ? fmt(v.rows) + " rows" : "Empty snapshot"}</small>
                      </span>
                    </Link>
                  ))}
                </section>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function Detail({ view: v, catalog: c }: { view: View; catalog: Catalog }) {
  const [definition, set] = useState<any>();
  const [error, fail] = useState("");
  const [run, start] = useState(false);
  const sql = sampleSql(v.name);
  const joins = connections(v.name).filter((x) => c.views.some((other) => other.name === x.table));
  const reports = c.reports.filter(
    (r) => r.parquet && new RegExp('\\b(?:from|join)\\s+"?' + v.name + "\\b", "i").test(r.sql)
  );
  const relevant = stories.filter(([id]) => id === v.name);
  if (v.name === "page_imports") relevant.push([v.name,"","","/analytics#review=imports","Import review"]);
  if (["issues", "issue_fields", "trackers", "spaces", "comments"].includes(v.name))
    relevant.push([v.name, "", "", "/analytics#dashboard=agenda", "Meeting preparation"]);
  if (["issues", "transitions", "issue_fields"].includes(v.name))
    relevant.push([v.name, "", "", "/analytics#dashboard=delivery", "Changes to apply"]);
  if (["pages", "page_versions"].includes(v.name))
    relevant.push([v.name, "", "", "/analytics?report=page_editing#chart=1", "Editing calendar"]);
  useEffect(() => {
    const ctrl = new AbortController();
    fetch(v.definition, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw Error("Definition unavailable. Reload for the latest snapshot.");
        const def = await res.json();
        if (def.name !== v.name || def.resourceType !== "ViewDefinition") throw Error("Unexpected definition.");
        set(def);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) fail(e.message);
      });
    return () => ctrl.abort();
  }, [v.definition]);
  return (
    <>
      <div className="dict-head">
        <h1>{v.title}</h1>
        <button className="button small" onClick={copyView}>
          <Link2 size={14} />
          Copy link
        </button>
        <AgentButton
          target={analyticsTarget({
            generation: c.generation,
            snapshot: c.snapshot,
            source: v,
            sql,
            href: path(v.name),
          })}
        />
      </div>
      <div className="dict-meta">
        <Database size={15} />
        <code>{v.name}</code>
        <span>{v.resource}</span>
        <span>{fmt(v.rows)} rows</span>
        <span>{Object.keys(v.columns).length} columns</span>
      </div>
      <p>{v.description}</p>
      {!v.rows && <p className="dict-note">This view is defined but has no rows in this snapshot.</p>}
      {v.simulated && (
        <p className="dict-note">
          Includes fictional demo activity. For observed anonymous opens use{" "}
          <Link to={path("view_counts")}>view_counts</Link>.
        </p>
      )}
      <div className="dict-actions">
        <Link className="button small" to={"/analytics?view=" + v.name}>
          Explore rows
        </Link>
        <a className="button small" href={v.parquet} download>
          Parquet · {fmt(Math.ceil(v.bytes / 1024))} KiB
        </a>
        <a href={v.canonical}>Canonical ViewDefinition ↗</a>
        <a href={v.definition}>Snapshot JSON ↗</a>
      </div>
      <h2>Try a query</h2>
      <div className="dict-sql">
        <pre>{sql}</pre>
        <div className="dict-actions">
          <button className="button small primary" onClick={() => start(!run)}>
            <Play size={13} />
            {run ? "Close results" : "Run in browser"}
          </button>
          <Link to={"/analytics?view=" + v.name + "&sql=" + encodeURIComponent(sql)}>Edit SQL</Link>
          {relevant.map((s) => (
            <Link key={s[3]} to={s[3]}>
              {s[4]} ↗
            </Link>
          ))}
        </div>
        {run && <Result view={v} sql={sql} />}
      </div>
      {reports.length > 0 && (
        <div className="dict-actions">
          Reports using this view{" "}
          {reports.map((r) => (
            <Link key={r.name} to={"/analytics?report=" + r.name}>
              {r.title}
            </Link>
          ))}
        </div>
      )}
      <h2>FHIRPath mappings</h2>
      {error ? (
        <p role="alert">{error}</p>
      ) : !definition ? (
        <p role="status">Loading definition…</p>
      ) : (
        <>
          {definition.where?.map(({ path }: any) => (
            <div className="dict-condition" key={path}>
              Include {v.resource} resources where <code>{path}</code>
            </div>
          ))}
          {definition.select.map((s: any, i: number) => (
            <section key={i}>
              <div className="dict-condition">
                {s.forEach ? (
                  <>
                    Repeat for each match. Paths below are relative to <code>{s.forEach}</code>
                  </>
                ) : (
                  <>Paths relative to {v.resource}</>
                )}
              </div>
              {s.column.map((col: any) => (
                <div className="dict-map" key={col.name}>
                  <code>{col.name}</code>
                  <code>{col.path}</code>
                </div>
              ))}
            </section>
          ))}
        </>
      )}
      {joins.length > 0 && (
        <>
          <h2>Join to other views</h2>
          <p>
            Use these expressions after SQL <code>ON</code>. Check the row counts before summing measures. One resource
            can have many matching rows.
          </p>
          {joins.map(({ table, on }) => (
            <div className="dict-map" key={table}>
              <Link to={path(table)}>{table}</Link>
              <code>{on}</code>
            </div>
          ))}
        </>
      )}
      <div className="dict-actions">
        <Link to={root}>All definitions</Link>
        <a href="/llms-full.txt?section=analytics">Agent instructions ↗</a>
      </div>
    </>
  );
}
function Result({ view, sql }: { view: View; sql: string }) {
  const [rows, set] = useState<Record<string, unknown>[]>();
  const [progress, report] = useState(initialProgress);
  const [error, fail] = useState("");
  useEffect(() => {
    const c = new AbortController();
    (async () => {
      const m = (await import(engine)) as typeof import("./chartEngine");
      const db = await m.openFiles([view], c.signal, report);
      const result = await db.query(sql);
      if (!c.signal.aborted) set(result);
    })()
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      })
      .finally(() => c.abort());
    return () => c.abort();
  }, [view, sql]);
  if (error) return <p role="alert">{error}</p>;
  if (!rows) return <AnalyticsLoading files={[view]} progress={progress} />;
  if (!rows.length) return <p>No matching rows.</p>;
  const columns = Object.keys(rows[0]);
  return (
    <div className="an-scroll" tabIndex={0}>
      <table>
        <thead>
          <tr>
            {columns.map((k) => (
              <th key={k}>{k}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {columns.map((k) => (
                <td key={k}>{String(r[k] ?? "—")}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
