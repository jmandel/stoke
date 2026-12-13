import React from "react";
import {
  Server,
  FileCode2,
  Table2,
  ChartNoAxesCombined,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Braces,
  Database,
  SquareTerminal,
  Workflow,
} from "lucide-react";
import { Link } from "./workspace";
import { chartExamples } from "../src/analytics/presets";
import { dashboards } from "../src/analytics/workgroupSql";
import type { Catalog } from "./Analytics";

const questions = {
  agenda: "Find proposals, requests for input and issues waiting for discussion.",
  flow: "Compare new and reopened issues with decisions over twelve weeks.",
  delivery: "Follow changes from resolution to implementation.",
};
export function AnalyticsHome({ catalog }: { catalog: Catalog }) {
  const reports = catalog.reports.filter((r) => r.parquet);
  const sample = "/analytics?report=time_to_resolution";
  const entries = [
    ...Object.entries(dashboards).map(([k, title]) => ({
      title,
      path: "/analytics#dashboard=" + k,
      help: questions[k as keyof typeof questions],
      topic: "Dashboard",
    })),
    ...chartExamples(catalog.snapshot).map((e) => ({ ...e, topic: "Chart" })),
    {
      path: "/analytics#review=imports",
      title: "Confluence import review",
      help: "Find missing media and untranslated Jira tables on frequently linked pages.",
      topic: "Review",
    },
  ];
  return (
    <main className="an-home">
      <header>
        <div>
          <div className="eyebrow">SQL on FHIR · R4</div>
          <h1>Analytics</h1>
        </div>
        <Link className="button primary" to="/analytics?sql=">
          <SquareTerminal size={16} />
          New query
        </Link>
      </header>
      <p className="ah-intro">
        Stoke uses <strong>SQL on FHIR</strong> to turn HL7’s work into tables you can query. Each source table has
        a <strong>ViewDefinition</strong> that specifies which FHIR resources become rows and which FHIRPath
        expressions supply the columns.
      </p>
      <figure className="ah-flow">
        <figcaption>From the FHIR server to a dashboard</figcaption>
        <ol>
          {[
            [
              Server,
              "FHIR R4",
              "HAPI stores issues as Tasks and workflow actions as QuestionnaireResponses.",
              "Server capabilities",
              "/fhir/metadata",
            ],
            [
              FileCode2,
              "ViewDefinition",
              "The issues view maps Task.authoredOn to the created column.",
              "Inspect the mapping",
              "/analytics/definitions?view=issues",
            ],
            [
              Table2,
              "Parquet",
              "Each snapshot exports the source views as typed files.",
              "Download issues ↗",
              catalog.views.find((v) => v.name === "issues")!.parquet,
            ],
            [
              SquareTerminal,
              "DuckDB-Wasm",
              "Your browser joins issues and transitions using the report SQL.",
              "Read the SQL",
              sample + "#tab=sql",
            ],
            [
              ChartNoAxesCombined,
              "Vega-Lite",
              "The chart maps the query’s columns to marks and axes.",
              "See the chart",
              sample,
            ],
          ].map(([Icon, title, body, label, href]: any[], i) => (
            <li key={title}>
              <div>
                <Icon size={20} />
                <strong>{title}</strong>
              </div>
              <p>{body}</p>
              {href.startsWith("/analytics?") || href.startsWith("/analytics/definitions") ? (
                <Link to={href}>{label}</Link>
              ) : (
                <a href={href} download={i === 2} target="_blank" rel="noopener">
                  {label}
                </a>
              )}
              {i < 4 && <ArrowRight className="ah-arrow" size={18} />}
            </li>
          ))}
        </ol>
        <div className="ah-stages">
          <span>Server · snapshot export</span>
          <span>Browser · query and visualization</span>
        </div>
      </figure>
      <nav>
        <Link to="/analytics/definitions">
          <Database size={16} />
          {catalog.views.length} view definitions
        </Link>
        <a href="/analytics/guide">
          <BookOpen size={16} />
          Guide
        </a>
        <a href="/analytics/catalog.json">
          <Braces size={16} />
          Data catalog
        </a>
        <a href="/analytics/charts.json">
          <Workflow size={16} />
          Chart recipes
        </a>
        <time>Snapshot · {catalog.snapshot.slice(0, 16).replace("T", " ")} UTC</time>
      </nav>
      <section className="ah-tour">
        <div>
          <div className="eyebrow">Try it yourself</div>
          <h2>How long does a decision take?</h2>
          <p>
            Trace one measure from FHIR to a chart. The report’s SQL is also available as a{" "}
            <a href={reports.find((r) => r.name === "time_to_resolution")?.definition}>FHIR Library</a>.
          </p>
          <Link to={sample}>
            Open the example <ArrowUpRight size={15} />
          </Link>
        </div>
        <ol>
          <li>
            <Link to={sample + "#tab=sql"}>SQL</Link> joins{" "}
            <Link to="/analytics/definitions?view=transitions">transitions.issue</Link> to <code>Task/</code> plus{" "}
            <code>issues.id</code>. It finds the first decision and calculates median days by opening year.
          </li>
          <li>
            <Link to={sample + "#tab=vega"}>Vega-Lite</Link> reads the rows as <code>stoke</code>. Change the Y
            field from <code>median_days</code> to <code>resolved</code> and update the axis title to see issue
            counts.
          </li>
          <li>
            <strong>Save recipe</strong> downloads the SQL and chart together. Use <strong>Load spec</strong> to
            edit it again or share it with an agent.
          </li>
        </ol>
      </section>
      <h2>Dashboards and examples</h2>
      <div className="ah-gallery">
        {entries.map((e) => (
          <Link to={e.path} key={e.path}>
            <small>{e.topic}</small>
            <strong>
              {e.title}
              <ArrowUpRight size={15} />
            </strong>
            <span>{e.help}</span>
          </Link>
        ))}
      </div>
      <h2>All reports</h2>
      <p>
        Each report has a FHIR Library with its SQL. Open a report to run it locally, inspect the rows or edit the
        chart. Activity includes seeded traffic and anonymous opens.
      </p>
      <div className="ah-reports">
        {reports.map((r) => (
          <div key={r.name}>
            <Link to={"/analytics?report=" + r.name}>{r.title}</Link>
            <a href={r.definition} title={r.title + " · FHIR Library"}>
              Library ↗
            </a>
          </div>
        ))}
      </div>
      <footer>
        Use the <Link to="/analytics/definitions">data dictionary</Link> for column names, FHIRPath expressions,
        joins and individual Parquet downloads.{" "}
        <a href="/llms-full.txt?section=analytics">Instructions for agents ↗</a>
      </footer>
    </main>
  );
}
