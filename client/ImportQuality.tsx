import {Link2 as LinkSymbol} from "lucide-react";
import React, { useEffect, useState } from "react";
import { Link, go } from "./workspace";
import type { Catalog } from "./Analytics";
import { AnalyticsLoading, engine, initialProgress } from "./AnalyticsLoading";
import { AgentButton } from "./Agent";
import { analyticsTarget } from "../src/agent/analytics";
import { pageUrl } from "../src/wiki/urls";
import { copyView, replaceFragment } from "./analyticsLinks";

const names = [
  "page_imports",
  "pages",
  "page_links",
  "spaces",
  "source_revisions",
];
const sql = `WITH backlinks AS (
 SELECT target, count(DISTINCT page_id)::INTEGER AS referring
 FROM page_links WHERE relation='links to' AND target <> 'Composition/'||page_id GROUP BY target
), history AS (
 SELECT target,count(edited)::INTEGER AS verified, max(edited) AS last_edit
 FROM source_revisions GROUP BY target
)
SELECT p.id, p.title, s.space_key AS space, i.grade,
 i.linked_image='true' AS linked_image, i.missing_media='true' AS missing_media,
 i.jira_fallback='true' AS jira_fallback, coalesce(b.referring,0) AS referring,
 h.verified, left(h.last_edit,10) AS last_edit
FROM page_imports i JOIN pages p ON p.id=i.page_id
LEFT JOIN spaces s ON p.space='Group/'||s.id
LEFT JOIN backlinks b ON b.target='Composition/'||p.id
LEFT JOIN history h ON h.target='Composition/'||p.id
ORDER BY referring DESC, last_edit DESC NULLS LAST, p.id`;
type Row = {
  id: string;
  title: string;
  space: string;
  grade: string;
  linked_image: boolean;
  missing_media: boolean;
  jira_fallback: boolean;
  referring: number;
  verified: number | null;
  last_edit: string | null;
};
const filters = {
  lossy: "Lossy",
  linked_image: "Linked images",
  missing_media: "Missing media",
  jira_fallback: "Untranslated Jira",
  approximate: "Approximate",
  exact: "Exact",
  all: "All graded",
};
type Key = keyof typeof filters;
const keys = Object.keys(filters) as Key[];
function matches(r: Row, k: Key) {
  return (
    k === "all" ||
    r.grade === k ||
    r[k as "linked_image" | "missing_media" | "jira_fallback"] === true
  );
}
const fmt = (n: number) => n.toLocaleString("en-US");
export function ImportQuality({
  catalog,
  params,
}: {
  catalog: Catalog;
  params: URLSearchParams;
}) {
  const files = React.useMemo(
    () => catalog.views.filter((v) => names.includes(v.name)),
    [catalog.views]
  );
  const [rows, set] = useState<Row[]>(),
    [progress, report] = useState(initialProgress),
    [error, fail] = useState("");
  useEffect(() => {
    const c = new AbortController();
    (async () => {
      if (files.length !== names.length)
        throw Error("Import grades are unavailable for this snapshot.");
      const m = (await import(engine)) as typeof import("./chartEngine");
      const db = await m.openFiles(files, c.signal, report);
      report((p) => ({ ...p, phase: "Counting links and verified edits" }));
      const data = await db.query(sql);
      if (!c.signal.aborted) set(data as Row[]);
    })()
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      })
      .finally(() => c.abort());
    return () => c.abort();
  }, [files]);
  if (error)
    return (
      <p className="wg" role="alert">
        {error} <Link to="/analytics">Analytics</Link>
      </p>
    );
  if (!rows)
    return (
      <div className="wg">
        <AnalyticsLoading progress={progress} files={files} />
      </div>
    );
  return <Review rows={rows} params={params} catalog={catalog} files={files} />;
}
function Review({
  rows,
  params,
  catalog,
  files,
}: {
  rows: Row[];
  params: URLSearchParams;
  catalog: Catalog;
  files: Catalog["views"];
}) {
  const heading = React.useRef<HTMLDivElement>(null);
  const group = params.get("space") || "",
    key = keys.find((k) => k === params.get("problem")) || "lossy",
    sort = params.get("order") || "links",
    q = params.get("q") || "";
  function update(change: Record<string, string>, replace = false) {
    const next = new URLSearchParams(params);
    next.delete("page");
    for (const [k, value] of Object.entries(change))
      value ? next.set(k, value) : next.delete(k);
    if (replace) replaceFragment(next);
    else go("/analytics#" + next);
  }
  const { scope, counts, selection, groups } = React.useMemo(() => {
    const scope = rows.filter((r) => !group || r.space === group);
    const counts = keys.map((k) => scope.filter((r) => matches(r, k)).length);
    const selection = scope.filter((r) => matches(r, key));
    if (sort === "edits")
      selection.sort((a, b) => (b.verified || 0) - (a.verified || 0));
    if (sort === "recent")
      selection.sort((a, b) =>
        (b.last_edit || "").localeCompare(a.last_edit || "")
      );
    const groups = [
      ...new Set(rows.map((r) => r.space).filter(Boolean)),
    ].sort();
    return { scope, counts, selection, groups };
  }, [rows, group, key, sort]);
  const term = q.trim().toLowerCase();
  const list = term
    ? selection.filter(
        (r) => r.title.toLowerCase().includes(term) || r.id.includes(term)
      )
    : selection;
  const pages = Math.ceil(list.length / 25);
  const page = Math.max(
    1,
    Math.min(pages, Math.floor(Number(params.get("page"))) || 1)
  );
  const turn = (page: number) => {
    update({ page: String(page) });
    heading.current?.scrollIntoView();
  };
  return (
    <div className="wg quality">
      <header>
        <Link to="/analytics">Analytics</Link> /{" "}
        <Link to="/analytics/definitions?view=page_imports">
          Import definition
        </Link>
        <time>Snapshot · {catalog.snapshot.slice(0, 10)}</time>
      </header>
      <div className="wg-line">
        <h1>Confluence import review</h1>
        <button className="an-icon" aria-label="Copy link" title="Copy link" onClick={copyView}>
          <LinkSymbol size={18}/>
        </button>
        <AgentButton
          target={analyticsTarget({
            inputs: files,
            generation: catalog.generation,
            snapshot: catalog.snapshot,
            sql,
            href: "/analytics#" + params,
            source: {
              ...files.find((v) => v.name === "page_imports"),
              name: "page_imports",
              title: "Confluence import review",
            },
          })}
        />
      </div>
      <p>
        Find pages where conversion lost content or behavior. Start with pages
        other people link to, then inspect each page before correcting it.
      </p>
      <div className="wg-filters">
        <label>
          Space
          <select
            value={group}
            onChange={(e) => update({ space: e.target.value })}
          >
            <option value="">All spaces</option>
            {groups.map((g) => (
              <option key={g}>{g}</option>
            ))}
          </select>
        </label>
        <label>
          Review order
          <select
            value={sort}
            onChange={(e) => update({ order: e.target.value })}
          >
            <option value="links">Most links in</option>
            <option value="recent">Latest edit</option>
            <option value="edits">Most edits</option>
          </select>
        </label>
      </div>
      <div className="wg-slices">
        {keys.map((k, i) => (
          <button
            key={k}
            aria-pressed={key === k}
            onClick={() => update({ problem: k })}
          >
            {filters[k]} <strong>{fmt(counts[i])}</strong>
          </button>
        ))}
      </div>
      <p>
        {fmt(scope.length)} published pages retain a conversion grade in this
        scope. A page can have several flagged problems.
      </p>
      <details>
        <summary>What the counts mean</summary>
        <p>
          Grades describe the original import. Later edits may have fixed a
          problem or removed the note. Linked images became download links.
          Missing media includes unresolved attachments. Untranslated Jira
          tables lack an equivalent live query. Long conversion notes are
          truncated, so flags can undercount.
        </p>
        <p>
          References count distinct other published pages with a recorded link.
          Revision counts include confirmed Confluence dates, including the
          original snapshot. History recovery is incomplete.
        </p>
        <pre>{sql}</pre>
      </details>
      <div
        className="wg-line"
        ref={heading}
        style={{ scrollMarginTop: "calc(var(--topbar) + 10px)" }}
      >
        <h3>
          {filters[key]} · {fmt(list.length)}
        </h3>
        <input
          type="search"
          aria-label="Filter pages"
          placeholder="Page title or ID…"
          value={q}
          onChange={(e) => update({ q: e.target.value }, true)}
        />
      </div>
      <div className="wg-list">
        {list.slice((page - 1) * 25, page * 25).map((r) => (
          <a key={r.id} href={pageUrl(r)} target="_blank" rel="noopener">
            <code>{r.space}</code>
            <span>
              {r.title}
              <small>
                {[
                  r.grade,
                  r.linked_image && "Linked image",
                  r.missing_media && "Missing media",
                  r.jira_fallback && "Untranslated Jira",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            </span>
            <span>
              {r.verified == null
                ? "No dates"
                : r.verified === 1
                ? "1 revision"
                : r.verified + " revisions"}
              <small>{r.last_edit}</small>
            </span>
            <b>
              {r.referring} {r.referring === 1 ? "referrer" : "referrers"}
            </b>
          </a>
        ))}
      </div>
      {!list.length && <p>No matching pages.</p>}
      {pages > 1 && (
        <footer>
          <button
            className="button"
            disabled={page === 1}
            onClick={() => turn(page - 1)}
          >
            Previous
          </button>
          {page} / {pages}
          <button
            className="button"
            disabled={page === pages}
            onClick={() => turn(page + 1)}
          >
            Next
          </button>
        </footer>
      )}
    </div>
  );
}
