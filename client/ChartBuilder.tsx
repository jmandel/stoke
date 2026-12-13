import {AnalyticsLoading,engine,initialProgress} from "./AnalyticsLoading";
import {AgentButton} from "./Agent";
import {analyticsTarget,type DataSource} from "../src/agent/analytics";
import { presets } from "../src/analytics/presets";
import React, { useEffect, useState } from "react";
import { Link } from "./workspace";
import { ChartNoAxesColumn, X } from "lucide-react";
type Engine = typeof import("./chartEngine");
export type Session = Awaited<ReturnType<Engine["openFiles"]>>;
type Dataset = DataSource & {parquet:string;rows:number;generation:string;snapshot:string;href:string};
export function ChartBuilder({ dataset }: { dataset: Dataset }) {
  const [shown, show] = useState(()=>new URLSearchParams(location.search).get("chart")==="1");
  return (
    <>
      <button
        className="button small"
        aria-expanded={shown}
        onClick={() => show(!shown)}
        title="Explore the full Parquet file using DuckDB in this tab"
      >
        {shown ? <X size={15} /> : <ChartNoAxesColumn size={15} />}
        {shown ? "Close chart" : "Visualize"}
      </button>
      {shown && <ChartSession dataset={dataset} key={dataset.parquet} />}
    </>
  );
}
function ChartSession({ dataset }: { dataset: Dataset }) {
  const [db, set] = useState<Session>();
  const [error, fail] = useState("");
  const [progress,report]=useState(initialProgress);
  useEffect(() => {
    const c = new AbortController();
    const timer = setTimeout(() => {
      fail("Chart engine timed out. Close and retry.");
      c.abort();
    }, 60000);
    (import(engine) as Promise<Engine>)
      .then((m) => m.openFiles([dataset], c.signal,report))
      .then((d) => {
        if (!c.signal.aborted) set(d);
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      })
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      c.abort();
    };
  }, [dataset.parquet]);
  return (
    <section className="an-builder" aria-label="Chart builder">
      <div className="ac-heading">
        <strong>Vega-Lite</strong>
        <span>DuckDB in this tab · {dataset.rows.toLocaleString()} rows</span>
      </div>
      {db ? (
        <Builder db={db} dataset={dataset} />
      ) : error ? (
        <p role="alert">{error}</p>
      ) : (
        <AnalyticsLoading files={[dataset]} progress={progress}/>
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
export function Builder({ db, dataset, inputs, custom }: { db: Session; dataset: Omit<Dataset,"parquet"> & {parquet?:string}; inputs?: DataSource[]; custom?: ReturnType<typeof presets> }) {
  const {name}=dataset;
  const examples = React.useMemo(() => custom ?? presets(name, db.fields), [name, db, custom]);
  const [index, pick] = useState(0);
  const example = examples[index];
  const [sql, editSQL] = useState(example.sql);
  const [code, edit] = useState(pretty(example.spec));
  const [tab, select] = useState("Chart");
  const [error, fail] = useState("");
  const [warning, warn] = useState("");
  const [ready, init] = useState(false);
  const [width, resize] = useState(0);
  const [pending, busy] = useState(true);
  const [height, size] = useState(480);
  const file = React.useRef<HTMLInputElement>(null);
  const [output, publish] = useState<{ spec: any; rows: any[]; sql: string; code: string }>();
  const frame = React.useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    let timer: number;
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
      if (Number.isFinite(m.height)) size(Math.min(1200, Math.max(160, m.height)));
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
  async function run(text: string, source: string) {
    fail("");
    warn("");
    busy(true);
    try {
      const spec = JSON.parse(source);
      if (!spec || Array.isArray(spec) || typeof spec !== "object") throw Error("Expected a Vega-Lite specification.");
      if (spec.data?.url) throw Error("Use data.name = stoke to bind local query results. External URLs are disabled.");
      const statement = text.trim().replace(/;$/, "");
      if (!/^(select|with)\b/i.test(statement) || statement.includes(";"))
        throw Error("Enter a single SELECT or WITH query.");
      const data =
        output?.sql === text
          ? output.rows
          : await db.query("SELECT * FROM (" + statement + "\n) AS chart_rows LIMIT 50001");
      if (data.length > 50000) throw Error("Over 50,000 query rows. Aggregate or filter the data in SQL.");
      const rows = JSON.parse(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? Number(v) : v)));
      if (!spec.data) spec.data = { name: "stoke" };
      spec.datasets = { ...spec.datasets, stoke: rows };
      publish({ spec, rows, sql: text, code: source });
    } catch (e) {
      fail((e as Error).message);
      busy(false);
    }
  }
  useEffect(() => {
    void run(example.sql, pretty(example.spec));
  }, []);
  useEffect(() => {
    if (output && ready)
      post({ spec: output.spec, dark: getComputedStyle(document.documentElement).colorScheme.includes("dark") });
  }, [output, ready, width]);
  const dirty = output && (sql !== output.sql || code !== output.code);
  function choose(i: number) {
    const next = examples[i];
    pick(i);
    editSQL(next.sql);
    edit(pretty(next.spec));
    select("Chart");
    void run(next.sql, pretty(next.spec));
  }
  async function restore(f: File) {
    try {
      const spec = JSON.parse(await f.text());
      const stored = spec.usermeta?.stoke;
      if (stored?.table && stored.table !== name)
        throw Error("Open the " + stored.table + " dataset to use this chart.");
      if (typeof stored?.sql === "string") editSQL(stored.sql);
      if (stored && spec.datasets) delete spec.datasets.stoke;
      edit(pretty(spec));
      select("Vega-Lite");
      fail("");
    } catch (e) {
      fail((e as Error).message);
    }
  }
  const original = output?.sql === example.sql && output.code === pretty(example.spec);
  return (
    <>
      <div className="ac-toolbar">
        <select
          aria-label="Visualization"
          value={index}
          disabled={pending}
          onChange={(e) => choose(Number(e.target.value))}
        >
          {examples.map((x, i) => (
            <option key={i} value={i}>
              {x.title}
            </option>
          ))}
        </select>
        <div className="ac-tabs">
          {["Chart", "SQL", "Vega-Lite"].map((t) => (
            <button key={t} aria-pressed={tab === t} onClick={() => select(t)}>
              {t}
            </button>
          ))}
        </div>
        {tab !== "Chart" && (
          <button className="button primary small" disabled={pending} onClick={() => run(sql, code)}>
            Apply
          </button>
        )}
      </div>
      {tab !== "Chart" && (
        <div className="ac-edit">
          <small>
            {tab === "SQL"
              ? inputs ? "Tables · "+inputs.map(x=>x.name).join(", ") : "Table " + name + " · " + db.fields.join(", ")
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
            {tab === "SQL" ? (
              inputs ? <span>Runs in this browser</span> : <Link to={"/analytics?sql=" + encodeURIComponent(sql)}>Open in SQL editor ↗</Link>
            ) : (
              <a target="_blank" rel="noopener" href="https://vega.github.io/vega-lite/docs/">
                Vega-Lite reference ↗
              </a>
            )}
          </div>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {warning && <p className="muted">{warning}</p>}
      <div className="ac-caption" role="status">
        {pending
          ? "Rendering…"
          : dirty
          ? "Unapplied changes · Review SQL and specification before applying"
          : original
          ? example.help
          : output?.rows.length + " input rows"}
      </div>
      <iframe
        ref={frame}
        sandbox="allow-scripts"
        title="Interactive Vega-Lite chart"
        src="/analytics/engine-v1/plot.html"
        style={{ height }}
      />
      <div className="ac-heading">
        <span>{output?.rows.length.toLocaleString()} query rows</span>
        <div className="ac-buttons">
          <AgentButton label="Chart agent" target={analyticsTarget({inputs,source:dataset,generation:dataset.generation,snapshot:dataset.snapshot,href:inputs?dataset.href:dataset.href+"&chart=1",sql,chart:{title:original?example.title:"Custom chart",code,dirty:!!dirty||!!error||pending,fields:inputs?inputs.map(x=>x.name):db.fields}})}/>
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
          <button className="button small" disabled={pending} onClick={() => file.current?.click()}>
            Load spec
          </button>
          <button
            className="button small"
            disabled={!output || pending || !!error}
            onClick={() => post({ export: "png" })}
          >
            PNG
          </button>
          <button
            className="button small"
            disabled={!output || pending || !!error}
            onClick={() =>
              save(name + ".vl.json", {
                ...output!.spec,
                usermeta: { ...output!.spec.usermeta, stoke: { table: name, sql: output!.sql } },
              })
            }
          >
            Spec + data
          </button>
        </div>
      </div>
    </>
  );
}
