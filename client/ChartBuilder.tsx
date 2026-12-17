import { ChartSelection } from "./ChartSelection";
import { copyView, useFragment, chartArgs, setChart, replaceFragment } from "./analyticsLinks";
import { AnalyticsLoading, engine, initialProgress } from "./AnalyticsLoading";
import { AgentButton } from "./Agent";
import type { DataSource } from "../src/agent/analytics";
import { analyticsTarget } from "../src/agent/analytics";
import { presets } from "../src/analytics/presets";
import React, { useEffect, useState } from "react";
import { Link, useWorkspace } from "./workspace";
import { Encoding, starter } from "./Encoding";
type Engine = typeof import("./chartEngine");
export type Session = Awaited<ReturnType<Engine["openFiles"]>>;
type Dataset = DataSource & { generation: string; snapshot: string; href: string };
export function ChartBuilder({
  dataset,
  files,
  examples,
  start,
  onSQL,
  resume,
  manual,
  table,
}: {
  dataset: Dataset;
  files: (DataSource & { parquet: string })[];
  examples: ReturnType<typeof presets>;
  start: number;
  onSQL: (s: string) => void;
  resume?: QueryDraft;
  manual: boolean;
  table: (r: any[], sql: string) => React.ReactNode;
}) {
  const [db, set] = useState<Session>();
  const [progress, report] = useState(initialProgress);
  const [inputs, discover] = useState<DataSource[]>([]);
  const [error, fail] = useState("");
  useEffect(() => {
    const c = new AbortController();
    (import(engine) as Promise<Engine>)
      .then((m) =>
        m.openFiles(files, c.signal, report, (found) => discover(files.filter((f) => found.includes(f))))
      )
      .then((d) => {
        if (!c.signal.aborted) set(d);
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      });
    return () => c.abort();
  }, []);
  return (
    <section className="an-builder" aria-label="Chart builder">
      {db ? (
        <Builder
          db={db}
          inputs={inputs}
          custom={examples}
          dataset={dataset}
          studio={{ start, onSQL, resume, manual, table, progress }}
        />
      ) : error ? (
        <p role="alert">{error}</p>
      ) : (
        <AnalyticsLoading files={inputs} progress={progress} />
      )}
    </section>
  );
}

const pretty = (v: unknown) => JSON.stringify(v, null, 2);
function download(name: string, url: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
}
function save(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([pretty(data)], { type: "application/json" }));
  download(name, url);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
// Back to an edited query should restore the editor without executing it.
// Keep only a random key in history. Text stays in this tab's memory.
type Draft = { sql: string; code: string; user: string };
const drafts = new Map<string, Draft>();

// Only the explicit anonymous Save SQL flow crosses a reload. Keep one
// short-lived draft in this tab, scoped to its route and chosen identity.
type QueryDraft = { sql: string; title: string; code?: string };
const pendingQuery = "stoke.pendingQuery";
export function keepAnonymousQuery(demoId: string | null, sql: string, title: string) {
  if (useWorkspace.getState().me) return false;
  const prior = drafts.get(history.state?.studioEntry);
  const code = prior?.user === "" ? prior.code : undefined;
  try {
    sessionStorage.setItem(
      pendingQuery,
      JSON.stringify({
        demoId,
        sql,
        title,
        code,
        url: location.href,
        expires: Date.now() + 10 * 60_000,
      })
    );
    return true;
  } catch {
    return false;
  }
}
export function usePendingQuery() {
  const [draft] = useState<QueryDraft | undefined>(() => {
    try {
      const { me, signedIn } = useWorkspace.getState();
      const value = JSON.parse(sessionStorage.getItem(pendingQuery) || "null");
      if (
        value?.url === location.href &&
        value.expires > Date.now() &&
        me &&
        (signedIn ? value.demoId === null : value.demoId === me) &&
        typeof value.sql === "string" &&
        typeof value.title === "string" &&
        (value.code === undefined || typeof value.code === "string")
      )
        return value;
    } catch {
      /* Storage may be disabled. */
    }
  });
  React.useLayoutEffect(() => {
    try {
      sessionStorage.removeItem(pendingQuery);
    } catch {
      /* Storage disabled. */
    }
  }, []);
  return draft;
}

export function Builder({
  db,
  dataset,
  inputs,
  custom,
  studio,
}: {
  db: Session;
  dataset: Dataset;
  studio?: {
    start: number;
    onSQL: (s: string) => void;
    resume?: QueryDraft;
    manual: boolean;
    table: (r: any[], sql: string) => React.ReactNode;
    progress: typeof initialProgress;
  };
  inputs?: DataSource[];
  custom: ReturnType<typeof presets>;
}) {
  const { name } = dataset;
  const examples = custom;
  const fragment = useFragment();
  const args = chartArgs();
  const requested = args.has("chart") ? Number(args.get("chart")) - 1 : studio?.start ?? 0;
  const index =
    Number.isInteger(requested) && requested >= 0 && requested < examples.length ? requested : studio?.start ?? 0;
  const example = examples[index];
  const user = useWorkspace((s) => s.me);
  const [recovered] = useState(() => {
    if (studio?.resume) return studio.resume;
    const prior = studio && drafts.get(history.state?.studioEntry);
    return prior?.user === user ? prior : undefined;
  });
  const [sql, setSQL] = useState(recovered?.sql ?? example.sql);
  function editSQL(s: string) {
    setSQL(s);
    studio?.onSQL(s);
  }
  const [code, edit] = useState(recovered?.code ?? pretty(example.spec));
  React.useLayoutEffect(() => {
    if (!studio) return;
    let key = history.state?.studioEntry;
    if (sql === example.sql && code === pretty(example.spec)) {
      if (key) drafts.delete(key);
      return;
    }
    if (!key) {
      key = crypto.randomUUID();
      history.replaceState({ ...history.state, studioEntry: key }, "");
    }
    drafts.set(key, { sql, code, user });
    if (drafts.size > 30) drafts.delete(drafts.keys().next().value!);
  }, [sql, code, user]);
  const first = React.useRef(true);
  const tab =
    (studio?.manual && !args.has("tab")) || args.get("tab") === "sql"
      ? "SQL"
      : studio && args.get("tab") === "rows"
      ? "Rows"
      : args.get("tab") === "vega"
      ? "Vega-Lite"
      : "Chart";
  function select(t: string) {
    const a = chartArgs();
    if (t === "Chart") a.set("tab", "chart");
    else a.set("tab", t === "SQL" ? "sql" : t === "Rows" ? "rows" : "vega");
    replaceFragment(a);
  }
  const renderID = React.useRef(0);
  const lastSelection = React.useRef("");
  const selection = JSON.stringify([...args].filter(([key]) => key.startsWith("p.")));
  const linkable = React.useRef(false);
  const [error, fail] = useState("");
  const [warning, warn] = useState("");
  const [ready, init] = useState(false);
  const [width, resize] = useState(0);
  const [settled, settle] = useState(false);
  const [pending, busy] = useState(true);
  const [height, size] = useState(330);
  const file = React.useRef<HTMLInputElement>(null);
  const [output, publish] = useState<{ spec: any; rows: any[]; sql: string; code: string }>();
  const frame = React.useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    let timer: number;
    resize(frame.current!.clientWidth);
    const observer = new ResizeObserver(([entry]) => {
      clearTimeout(timer);
      timer = window.setTimeout(() => resize(Math.round(entry.contentRect.width)), 150);
    });
    observer.observe(frame.current!);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, []);
  const post = (data: any) => frame.current?.contentWindow?.postMessage(data, "*");
  useEffect(() => {
    const receive = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const m = e.data;
      if (m.ready) init(true);
      if (m.id != null && m.id !== renderID.current) return;
      if (m.error || m.done) settle(true);
      if (
        m.param &&
        m.id === renderID.current &&
        linkable.current &&
        typeof m.param === "string" &&
        /^\w+$/.test(m.param)
      ) {
        const a = chartArgs();
        const key = "p." + m.param;
        if (m.value == null) a.delete(key);
        else {
          const row = Array.isArray(m.value) && m.value.length === 1 ? m.value[0] : null;
          const scalar =
            row && typeof row === "object" && Object.keys(row).length === 1 ? Object.values(row)[0] : null;
          a.set(
            key,
            typeof scalar === "string" && /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(scalar)
              ? scalar
              : JSON.stringify(m.value)
          );
        }
        lastSelection.current = JSON.stringify([...a].filter(([k]) => k.startsWith("p.")));
        replaceFragment(a);
      }
      if (Number.isFinite(m.height) && m.height > 40) size(Math.min(1600, Math.max(160, m.height)));
      if (m.error) {
        fail(m.error);
        busy(false);
      }
      if (m.done) {
        warn(m.warnings.join(" "));
        busy(false);
      }
      if (typeof m.png === "string" && m.png.startsWith("data:image/png;")) download(name + ".png", m.png);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [name]);
  const currentRun = React.useRef(0);
  async function run(text: string, source: string) {
    const runId = ++currentRun.current;
    fail("");
    warn("");
    busy(true);
    try {
      let spec = JSON.parse(source);
      if (!spec || Array.isArray(spec) || typeof spec !== "object")
        throw Error("Expected a Vega-Lite specification.");
      if (spec.data?.url)
        throw Error("Use data.name = stoke to bind local query results. External URLs are disabled.");
      const statement = text.trim().replace(/;$/, "");
      if (!/^(select|with)\b/i.test(statement) || statement.includes(";"))
        throw Error("Enter a single SELECT or WITH query.");
      const data =
        output?.sql === text
          ? output.rows
          : await db.query("SELECT * FROM (" + statement + "\n) AS chart_rows LIMIT 50001");
      if (runId !== currentRun.current) return;
      if (data.length > 50000) throw Error("Over 50,000 query rows. Aggregate or filter the data in SQL.");
      const rows = JSON.parse(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? Number(v) : v)));
      if (!rows.length) throw Error("No matching rows. Change the SQL and apply again.");
      if (!Object.keys(spec).length) {
        linkable.current = false;
        renderID.current++;
        publish({ spec: null, rows, sql: text, code: source });
        busy(false);
        settle(true);
        return;
      }
      if (!spec.data) spec.data = { name: "stoke" };
      for (const p of spec.params || []) {
        const key = spec.usermeta?.stoke?.optionsFrom?.[p.name];
        if (typeof key === "string" && p.bind?.input === "select") {
          p.bind.options = [
            ...new Set(rows.map((r: any) => r[key]).filter((v: any) => typeof v === "string")),
          ].sort();
        }
      }
      spec.datasets = { ...spec.datasets, stoke: rows };
      linkable.current = text === example.sql && source === pretty(example.spec);
      if (!linkable.current) {
        const a = chartArgs();
        for (const k of [...a.keys()]) if (k.startsWith("p.")) a.delete(k);
        replaceFragment(a);
      }
      publish({ spec, rows, sql: text, code: source });
    } catch (e) {
      if (runId !== currentRun.current) return;
      fail((e as Error).message);
      busy(false);
    }
  }
  useEffect(() => {
    if (first.current && recovered) {
      first.current = false;
      studio?.onSQL(recovered.sql);
      if (tab !== "Vega-Lite" && tab !== "SQL") select(recovered.sql === example.sql ? "Vega-Lite" : "SQL");
      busy(false);
      return;
    }
    editSQL(example.sql);
    edit(pretty(example.spec));
    if (first.current && studio?.manual) {
      busy(false);
    } else void run(example.sql, pretty(example.spec));
    first.current = false;
  }, [index]);
  function render() {
    if (!output?.spec || !ready || !width) return;
    lastSelection.current = selection;
    post({
      id: ++renderID.current,
      spec: output.spec,
      params: linkable.current ? JSON.parse(selection) : [],
      dark: getComputedStyle(document.documentElement).colorScheme.includes("dark"),
    });
  }
  useEffect(render, [output, ready, width]);
  useEffect(() => {
    if (selection !== lastSelection.current) render();
  }, [selection]);
  const dirty = output && (sql !== output.sql || code !== output.code);
  function choose(i: number) {
    if (!studio) setChart(i + 1);
    else {
      const args = chartArgs();
      for (const key of [...args.keys()]) if (key.startsWith("p.")) args.delete(key);
      replaceFragment(args);
    }
    if (i === index) {
      editSQL(example.sql);
      edit(pretty(example.spec));
      void run(example.sql, pretty(example.spec));
    }
  }
  async function restore(f: File) {
    try {
      const spec = JSON.parse(await f.text());
      const stored = spec.usermeta?.stoke;
      if (!studio && stored?.table && stored.table !== name)
        throw Error("Open the " + stored.table + " dataset to use this chart.");
      if (typeof stored?.sql === "string") editSQL(stored.sql);
      if (stored && spec.datasets) delete spec.datasets.stoke;
      if (stored) {
        delete stored.sql;
        delete stored.inputs;
        delete stored.table;
      }
      edit(pretty(spec));
      select("Vega-Lite");
      fail("");
    } catch (e) {
      fail((e as Error).message);
    }
  }
  const recipe = (spec: any, text: string) => ({
    ...spec,
    usermeta: {
      ...spec.usermeta,
      stoke: { ...spec.usermeta?.stoke, table: name, inputs: inputs?.map((x) => x.name) ?? [name], sql: text },
    },
  });
  const original = output?.sql === example.sql && output.code === pretty(example.spec);
  const tableOnly = output ? !output.spec : pretty(example.spec) === "{}";
  const tabs = studio && !tableOnly ? ["Chart", "Rows", "SQL", "Vega-Lite"] : ["Chart", "SQL", "Vega-Lite"];
  const editing = tab === "SQL" || tab === "Vega-Lite";
  const sourcesOnly = inputs?.every(f => !("sql" in f));
  const snapshotsOnly = inputs?.every(f => "sql" in f);
  const inputLabel = sourcesOnly ? "Source table" : snapshotsOnly ? "Precomputed table" : "Input";

  return (
    <>
      <div className="ac-toolbar">
        <div className="ac-tabs">
          {tabs.map((t) => (
            <button
              key={t}
              aria-pressed={(tableOnly && tab === "Rows" ? "Chart" : tab) === t}
              onClick={() => select(t)}
            >
              {t === "Chart" && tableOnly ? "Rows" : t}
            </button>
          ))}
        </div>
        {(editing || !output || dirty) && (
          <button
            className="button primary small"
            disabled={pending || !sql.trim()}
            onClick={() => run(sql, code)}
          >
            {tableOnly && studio && tab !== "Vega-Lite" ? "Run query" : "Apply"}
          </button>
        )}
      </div>
      {studio &&
        inputs &&
        inputs.length > 0 &&
        (!tableOnly || tab === "SQL" || inputs.some((f) => f.name !== name)) && (
          <nav className="ac-inputs" aria-label="Query inputs">
            {inputLabel}{inputs.length > 1 ? "s" : ""}
            {inputs.map((f) => {
              const derived = "sql" in f;
              return (
                <Link
                  key={f.name}
                  to={
                    derived
                      ? "/analytics?report=" + encodeURIComponent(f.name) + "&snapshot=1"
                      : "/analytics?view=" + encodeURIComponent(f.name)
                  }
                >
                  {f.name}
                  {derived && !snapshotsOnly ? " · precomputed" : ""}
                </Link>
              );
            })}
          </nav>
        )}
      {tab === "SQL" && inputs && inputs.length > 0 && (
        <div className="ac-sources">
          Download
          {inputs.map((f) => (
            <a key={f.name} href={f.parquet} download>
              {f.name}.parquet
            </a>
          ))}
        </div>
      )}
      {editing && (
        <div className="ac-edit">
          <small>
            {tab === "SQL"
              ? inputs
                ? studio
                  ? "Join snapshot tables by name. Queries run in this browser."
                  : "Inputs · " + inputs.map((x) => x.name).join(", ")
                : "Table " + name + " · " + db.fields.join(", ")
              : "Bind query rows with data.name = stoke. Local values and transformations are supported."}
          </small>
          <textarea
            aria-label={tab + " source"}
            spellCheck={false}
            value={tab === "SQL" ? sql : code}
            onChange={(e) => (tab === "SQL" ? editSQL : edit)(e.target.value)}
            onKeyDown={(e) => {
              if (!pending && (e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void run(sql, code);
              }
            }}
          />
          <div className="ac-heading">
            <button className="button small" disabled={pending} onClick={() => choose(index)}>
              Reset example
            </button>
            {tab === "Vega-Lite" && output && code.trim() === "{}" && (
              <button className="button small" onClick={() => edit(pretty(starter(output.rows)))}>
                Draft chart from columns
              </button>
            )}
            {tab === "SQL" ? (
              inputs ? (
                <span>Runs in this browser</span>
              ) : (
                <Link to={"/analytics?sql=" + encodeURIComponent(sql)}>Open in SQL editor ↗</Link>
              )
            ) : (
              <a target="_blank" rel="noopener" href="https://vega.github.io/vega-lite/docs/">
                Vega-Lite reference ↗
              </a>
            )}
          </div>
        </div>
      )}
      {output?.spec && tab === "Chart" && (
        <Encoding
          rows={output.rows}
          source={code}
          disabled={pending || !!dirty}
          change={(s) => {
            const text = pretty(s);
            edit(text);
            void run(sql, text);
          }}
        />
      )}
      {output && tab === "Vega-Lite" && (
        <p className="ac-contract">Fields · {Object.keys(output.rows[0] || {}).join(", ")}</p>
      )}
      {studio && pending && studio.progress.phase !== "Running SQL" && (
        <AnalyticsLoading progress={studio.progress} files={inputs || []} />
      )}
      {error && <p role="alert">{error}</p>}
      {warning && <p className="muted">{warning}</p>}
      <div className="ac-caption" role="status">
        {pending
          ? "Rendering…"
          : !output
          ? tableOnly
            ? "Review the SQL before running it in your browser."
            : "Review SQL and Vega-Lite, then Apply to run locally."
          : dirty
          ? tableOnly
            ? "Query changed. Run it to update the results."
            : "Unapplied changes · Review SQL and specification before applying"
          : tableOnly
          ? tab === "Vega-Lite"
            ? "Bind your specification to data.name = stoke, or draft a chart and adjust its fields."
            : ""
          : tab === "Rows"
          ? "All rows from this query, before any chart selections or visual filters."
          : original && tab === "Chart"
          ? example.help
          : output?.rows.length + " input rows"}
      </div>
      {original && !dirty && output && tab === "Chart" && example.spec.usermeta?.stoke?.story && (
        <ChartSelection story={example.spec.usermeta.stoke.story} rows={output.rows} />
      )}
      <iframe
        ref={frame}
        sandbox="allow-scripts"
        title="Interactive Vega-Lite chart"
        src="/analytics/engine-v1/plot.html?params=2"
        style={{ height: output?.spec && tab !== "Rows" ? height : 0 }}
      />
      {original && !dirty && output && tab === "Chart" && example.spec.usermeta?.stoke?.story === "queue" && (
        <ChartSelection story="queue" rows={output.rows} links />
      )}
      <div className="ac-heading" hidden={tab === "Rows" && !tableOnly}>
        {output?.spec && <span>{output.rows.length.toLocaleString()} query rows</span>}
        <div className="ac-buttons">
          {!studio && !inputs && original && !dirty && (
            <button className="button small" onClick={copyView}>
              Copy chart link
            </button>
          )}
          <AgentButton
            label={tableOnly ? "Query agent" : "Chart agent"}
            target={analyticsTarget({
              inputs,
              source: dataset,
              generation: dataset.generation,
              snapshot: dataset.snapshot,
              href: (inputs ? dataset.href.split("#")[0] : dataset.href) + (fragment ? "#" + fragment : ""),
              sql,
              chart: {
                title: original ? example.title : "Custom chart",
                code,
                dirty: !!dirty || !!error || pending,
                fields: inputs ? inputs.map((x) => x.name) : db.fields,
              },
            })}
          />
          <input
            type="file"
            ref={file}
            hidden
            accept=".json,application/json"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void restore(f);
              e.target.value = "";
            }}
          />
          {output?.spec && (
            <button
              className="button small"
              disabled={!output || pending || !!dirty || !!error}
              onClick={() =>
                save(
                  name + ".recipe.vl.json",
                  recipe(
                    { ...output!.spec, datasets: { ...output!.spec.datasets, stoke: undefined } },
                    output!.sql
                  )
                )
              }
            >
              Save recipe
            </button>
          )}
          {(!tableOnly || tab === "Vega-Lite") && (
            <button className="button small" disabled={pending} onClick={() => file.current?.click()}>
              Load spec
            </button>
          )}
          {output?.spec && (
            <>
              <button
                className="button small"
                disabled={!output || pending || !!error || !!dirty}
                onClick={() => post({ export: "png" })}
              >
                PNG
              </button>
              <button
                className="button small"
                disabled={!output || pending || !!error || !!dirty}
                onClick={() => save(name + ".vl.json", recipe(output!.spec, output!.sql))}
              >
                Spec + data
              </button>
            </>
          )}
        </div>
      </div>
      {output && studio && settled && (
        <>
          <div className="an-results">
            <h2>{dirty || error ? "Previous results" : "Results"}</h2>
            <small>{output.rows.length.toLocaleString()} rows</small>
            <button
              className="button small push"
              onClick={() => {
                const columns = Object.keys(output.rows[0]);
                const cell = (v: any) => '"' + String(v ?? "").replaceAll('"', '""') + '"';
                const csv = [columns, ...output.rows.map((r) => columns.map((c) => r[c]))]
                  .map((r) => r.map(cell).join(","))
                  .join("\r\n");
                const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
                download(name + ".csv", url);
                setTimeout(() => URL.revokeObjectURL(url), 5000);
              }}
            >
              CSV
            </button>
          </div>
          {studio.table(output.rows, output.sql)}
        </>
      )}
    </>
  );
}
