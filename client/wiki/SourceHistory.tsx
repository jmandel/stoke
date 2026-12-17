import { useState } from "react";
import { read } from "../api";
import { Markdown } from "../Markdown";
import { Redline } from "../Redline";
import { Overlay } from "./Overlay";
import { useSnapshot } from "../useData";
import { ReadFailure } from "../ReadFailure";
import { PersonLink } from "../issues/PersonLink";
import { sourceRevisions, type Revision } from "./history";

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
  const current = useSnapshot(version.id, (signal) => fetchText(version, page, signal));
  const previous = useSnapshot(older?.id ?? "", async (signal) => older && fetchText(older, page, signal));
  return (
    <>
      <h2>{version.title}</h2>
      <p className="muted">
        <PersonLink id={version.author} display={version.display} fallback="Author unavailable" /> · {date(version.date)}
      </p>
      {current.error ? (
        <ReadFailure retry={current.retry}>Couldn’t open version {version.n}.</ReadFailure>
      ) : current.data === undefined ? (
        <p role="status">Opening version {version.n}…</p>
      ) : older && previous.data !== undefined ? (
        <>
          {older.title !== version.title && <p>Previously titled “{older.title}”</p>}
          {previous.data === current.data ? (
            <p>The page text is unchanged.</p>
          ) : (
            <Redline before={previous.data} after={current.data} />
          )}
        </>
      ) : (
        <>
          {older && (previous.error ? (
            <ReadFailure retry={previous.retry}>
              Couldn’t compare with version {older.n}. Showing version {version.n}.
            </ReadFailure>
          ) : (
            <p role="status">Opening version {older.n} for comparison…</p>
          ))}
          <Markdown wiki text={current.data} />
        </>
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
      <article className="revision-reading folio-article" key={version.id}>
        <Body page={page} version={version} older={older} />
      </article>
    </Overlay>
  );
}

export function SourceHistory({ id, source }: { id: string; source: string }) {
  const [open, show] = useState(-1);
  const { data: versions, error, retry } = useSnapshot(id, signal =>
    sourceRevisions(id, source, path => read(path, signal))
  );
  const latest = versions?.[0]?.n;
  return (
    <section className="source-revisions">
      <strong>Confluence{versions?.length ? ` · ${versions.length} of ${latest} versions` : ""}</strong>
      {error ? (
        <ReadFailure retry={retry}>Couldn’t load Confluence versions.</ReadFailure>
      ) : !versions ? (
        <div role="status">Loading Confluence versions…</div>
      ) : !latest ? (
        <div>No Confluence versions are available to read.</div>
      ) : (
        <>
          {versions.length < latest && (
            <div className="muted">
              {latest - versions.length} {latest - versions.length === 1 ? "version" : "versions"} unavailable in this import
            </div>
          )}
          <button className="button small" onClick={() => show(0)}>
            Read and compare
          </button>
          <div className="source-options">
            {versions.map((v, i) => (
              <div key={v.id}>
                <button onClick={() => show(i)}>
                  <b>v{v.n}</b>
                  {date(v.date)}
                </button>
                <small><PersonLink id={v.author} display={v.display} fallback="Author unavailable" /></small>
              </div>
            ))}
          </div>
          {open >= 0 && <SourceReader page={id} rows={versions} initial={open} close={() => show(-1)} />}
        </>
      )}
    </section>
  );
}
