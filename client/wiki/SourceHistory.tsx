import React, { useEffect, useState } from "react";
import { read } from "../api";
import { Markdown } from "../Markdown";
import { Redline } from "../Redline";
import { Overlay } from "./Overlay";
import { scanAll } from "../../src/scan";

type Revision = { id: string; n: number; date: string; by?: string; title: string };
const date = (s: string) =>
  new Date(s).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

async function fetchText(r: Revision, page: string, signal: AbortSignal) {
  const doc = await read("DocumentReference/" + r.id, signal);
  const file = doc.content?.[0]?.attachment;
  if (
    doc.id !== r.id ||
    doc.status !== "superseded" ||
    doc.context?.related?.[0]?.reference !== "Composition/" + page ||
    file?.contentType !== "text/markdown" ||
    !file.data
  )
    throw Error("Unavailable revision");
  return new TextDecoder().decode(Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0)));
}

function Body({ page, version, older }: { page: string; version: Revision; older?: Revision }) {
  const [content, set] = useState<string[] | null>();
  useEffect(() => {
    const ctrl = new AbortController();
    Promise.all([version, ...(older ? [older] : [])].map((r) => fetchText(r, page, ctrl.signal))).then(
      (value) => {
        if (!ctrl.signal.aborted) set(value);
      },
      () => {
        if (!ctrl.signal.aborted) set(null);
      }
    );
    return () => ctrl.abort();
  }, [page, version, older]);
  if (content === undefined) return <p role="status">Opening version {version.n}…</p>;
  if (content === null) return <p role="alert">This revision could not be opened. Try another version.</p>;
  const [after, before] = content;
  return (
    <>
      <h2>{version.title}</h2>
      <p className="muted">{[version.by, date(version.date)].filter(Boolean).join(" · ")}</p>
      {older && older.title !== version.title && <p>Previously titled “{older.title}”</p>}
      {older ? (
        before === after ? (
          <p>The page text is unchanged.</p>
        ) : (
          <Redline before={before} after={after} />
        )
      ) : (
        <Markdown wiki text={after} />
      )}
    </>
  );
}

function SourceReader({
  page,
  rows,
  initial,
  close,
}: {
  page: string;
  rows: Revision[];
  initial: number;
  close: () => void;
}) {
  const [index, select] = useState(initial);
  const [compare, choose] = useState(-1);
  const version = rows[index],
    older = rows[compare];
  const label = (r: Revision) => "v" + r.n + " · " + date(r.date);
  return (
    <Overlay heading="Confluence history" close={close}>
      <div className="revision-controls">
        <label>
          Version
          <select
            className="input"
            value={index}
            onChange={(e) => {
              const next = Number(e.target.value);
              select(next);
              if (compare <= next) choose(-1);
            }}
          >
            {rows.map((r, i) => (
              <option key={r.id} value={i}>
                {label(r)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Compare with
          <select
            className="input"
            disabled={index === rows.length - 1}
            value={compare}
            onChange={(e) => choose(Number(e.target.value))}
          >
            <option value={-1}>Read this version</option>
            {rows.map(
              (r, i) =>
                i > index && (
                  <option key={r.id} value={i}>
                    {label(r)}
                  </option>
                )
            )}
          </select>
        </label>
      </div>
      <article className="revision-reading folio-article" key={version.id + "-" + compare}>
        <Body page={page} version={version} older={older} />
      </article>
    </Overlay>
  );
}

type Inventory = { latest: number; confirmed: number; missing: number; versions: string };
export function SourceHistory({ id, hint }: { id: string; hint?: string }) {
  const [versions, loaded] = useState<Revision[] | null>();
  const [open, show] = useState(-1);
  useEffect(() => {
    if (!/^cf-\d+$/.test(id)) return;
    const ctrl = new AbortController();
    const prefix = "cf-rev-" + id.slice(3) + "-";
    scanAll(
      "DocumentReference?related=Composition/" +
        id +
        "&status=superseded&_elements=date,author,description&_count=500",
      (path) => read(path, ctrl.signal)
    )
      .then((docs) => {
        if (ctrl.signal.aborted) return;
        loaded(
          docs
            .filter((d) => d.id.startsWith(prefix) && /^\d+$/.test(d.id.slice(prefix.length)))
            .map((d) => ({
              id: d.id,
              n: Number(d.id.slice(prefix.length)),
              date: d.date,
              by: d.author?.[0]?.display,
              title: d.description,
            }))
            .sort((a, b) => b.n - a.n)
        );
      })
      .catch(() => {
        if (!ctrl.signal.aborted) loaded(null);
      });
    return () => ctrl.abort();
  }, [id]);
  const [row, set] = useState<Inventory | null>();
  useEffect(() => {
    if (!/^cf-[0-9]+$/.test(id) || versions === undefined || versions?.length) return;
    const c = new AbortController();
    // Aggregate consecutive ranges before applying the interactive row limit.
    const sql = `WITH numbered AS (
    SELECT CAST(source_version AS INTEGER) AS n FROM source_revisions
    WHERE target='Composition/${id}' AND edited IS NOT NULL
  ), runs AS (
    SELECT n,n-row_number() OVER (ORDER BY n) AS part FROM numbered
  ), ranges AS (
    SELECT min(n) AS lo,max(n) AS hi,count(*) AS total FROM runs GROUP BY part
  )
  SELECT max(hi) AS latest,sum(total) AS confirmed,
    (SELECT count(*) FROM source_revisions WHERE target='Composition/${id}' AND availability='missing') AS missing,
    string_agg(CASE WHEN lo=hi THEN CAST(lo AS VARCHAR) ELSE concat(lo,'–',hi) END, ', ' ORDER BY lo) AS versions
  FROM ranges`;
    fetch("/analytics/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql, limit: 1 }),
      signal: c.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((x) => {
        if (!c.signal.aborted) set(x?.[0]?.latest ? x[0] : null);
      })
      .catch(() => {
        if (!c.signal.aborted) set(null);
      });
    return () => c.abort();
  }, [id, versions]);
  if (versions?.length) {
    const last = versions[0].n;
    return (
      <section className="source-revisions">
        <strong>
          Confluence · {versions.length} of {last} versions
        </strong>
        {versions.length < last && (
          <div className="muted">{last - versions.length} versions unavailable in this import</div>
        )}
        <button className="button small" onClick={() => show(0)}>
          Read and compare
        </button>
        <div className="source-options">
          {versions.map((v, i) => (
            <button key={v.id} onClick={() => show(i)}>
              <b>v{v.n}</b>
              <span>
                {date(v.date)}
                {v.by && <small>{v.by}</small>}
              </span>
            </button>
          ))}
        </div>
        {open >= 0 && <SourceReader page={id} rows={versions} initial={open} close={() => show(-1)} />}
      </section>
    );
  }
  const pending = row ? row.latest - row.confirmed - row.missing : 0;
  return (
    <section className="source-revisions">
      <strong>
        Confluence{" "}
        {row ? "· " + row.confirmed + " of " + row.latest + " confirmed" : hint ? "· version " + hint : ""}
      </strong>
      {row ? (
        <>
          <div>Recorded versions {row.versions}</div>
          <div className="muted">
            {[row.missing > 0 && row.missing + " unavailable", pending > 0 && pending + " pending"]
              .filter(Boolean)
              .join(" · ")}
          </div>
          <div>Confluence export at v{row.latest}. This index shows dates only.</div>
        </>
      ) : (
        <div>
          {row === undefined ? "Checking revision history…" : "Earlier revision details are unavailable."}
        </div>
      )}
    </section>
  );
}
