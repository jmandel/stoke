import React, { useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  FileText,
  FilePenLine,
  ListChecks,
  MessageSquare,
  Search,
} from "lucide-react";
import { read } from "./api";
import { Avatar } from "./Avatar";
import { Link, go, useWorkspace } from "./workspace";
import { useSnapshot } from "./useData";
import {
  discover,
  findPath,
  issueExpression,
  modes,
  parseFind,
  size,
  type Mode,
  type Search as Request,
} from "./discovery";
import { viewPath } from "./issues/query";

const labels = { pages: "Pages", issues: "Issues", comments: "Comments", people: "People", forms: "Forms" };
function mark(title: string, q: string) {
  const index = title.toLowerCase().indexOf(q.toLowerCase());
  if (index < 0) return title;
  return (
    <>
      {title.slice(0, index)}
      <mark>{title.slice(index, index + q.length)}</mark>
      {title.slice(index + q.length)}
    </>
  );
}

export function Find() {
  const href = useWorkspace((s) => s.href),
    spaces = useWorkspace((s) => s.spaces),
    users = useWorkspace((s) => s.users);
  const s = parseFind(href),
    { mode, q, start = 0, space, body } = s;
  const [attempt, retry] = useState(0);
  const scoped = mode === "pages" || mode === "issues";
  const Icon = { pages: FileText, issues: ListChecks, comments: MessageSquare, forms: FilePenLine, people: Search }[
    mode
  ];
  const { data, error } = useSnapshot(q ? JSON.stringify([href, attempt]) : "", (signal) =>
    discover(s, spaces, users, (url) => read(url, signal)),
  );
  const path = (patch: Partial<Request>) => findPath({ ...s, start: 0, ...patch });
  const tab = (kind: Mode) => path({ mode: kind });
  const validSpace = space && spaces.some((x) => x.key === space);
  return (
    <section className="discovery">
      <h1>Search Stoke</h1>
      <form
        key={q}
        onSubmit={(e) => {
          e.preventDefault();
          const next = String(new FormData(e.currentTarget).get("term")).trim();
          if (next) go(path({ q: next }));
        }}
      >
        <label>
          <Search size={17} />
          <input name="term" type="search" defaultValue={q} required aria-label="Search term" spellCheck={false} />
        </label>
        <button className="button primary">Search</button>
      </form>
      <nav aria-label="Search in">
        {modes.map((kind) => (
          <Link key={kind} to={tab(kind)} aria-current={mode === kind ? "page" : undefined}>
            {labels[kind]}
          </Link>
        ))}
      </nav>
      <div className="discovery-tools">
        {scoped ? (
          <>
            <select
              aria-label="Space"
              className="input"
              value={space || ""}
              onChange={(e) => go(path({ space: e.target.value }))}
            >
              <option value="">All spaces</option>
              {space && !validSpace && <option value={space}>Unavailable space</option>}
              {spaces.map((x) => (
                <option value={x.key} key={x.id}>
                  {x.key} · {x.name}
                </option>
              ))}
            </select>
            <select
              className="input"
              aria-label="Match"
              value={body ? "body" : "title"}
              onChange={(e) => go(path({ body: e.target.value === "body" }))}
            >
              <option value="title">{mode === "issues" ? "Summary" : "Title"}</option>
              <option value="body">{mode === "issues" ? "Summary and description" : "Title and body"}</option>
            </select>
          </>
        ) : (
          <span>
            All Stoke ·{" "}
            {mode === "forms" ? "Active form titles" : mode === "people" ? "Names and usernames" : "Comment text"}
          </span>
        )}
        {mode === "issues" && q && (
          <Link to={viewPath(issueExpression(s))}>
            Open in Issues <ArrowUpRight size={15} />
          </Link>
        )}
        {mode === "pages" && validSpace && !body && (
          <Link to={"/s/" + space + "/pages?q=" + encodeURIComponent(q)}>
            Browse pages <ArrowUpRight size={15} />
          </Link>
        )}
      </div>
      {!q ? (
        <p>Enter words to search {labels[mode].toLowerCase()}.</p>
      ) : error ? (
        <p role="alert">
          Search failed. {error}{" "}
          <button className="button" onClick={() => retry((n) => n + 1)}>
            Retry
          </button>
        </p>
      ) : (
        <>
          <div className="discovery-paging">
            <span role="status">
              {!data ? (
                <>
                  {" "}
                  <span className="spinner" /> Searching {labels[mode].toLowerCase()}…
                </>
              ) : data.hits.length ? (
                (start + 1).toLocaleString() +
                "–" +
                (start + data.hits.length).toLocaleString() +
                " · " +
                (mode === "people" || mode === "forms"
                  ? "Alphabetical"
                  : mode === "comments" || (mode === "pages" && body)
                    ? "Search order"
                    : "Newest first")
              ) : (
                "No visible results" + (data.more || start ? " on this page" : "")
              )}
            </span>
            <button
              disabled={!start || !data}
              aria-label="Previous results"
              onClick={() => go(path({ start: Math.max(0, start - size) }))}
            >
              <ArrowLeft size={16} />
            </button>
            <button disabled={!data?.more} aria-label="Next results" onClick={() => go(path({ start: start + size }))}>
              <ArrowRight size={16} />
            </button>
          </div>
          <ul>
            {data?.hits.map((hit) => (
              <li key={hit.to}>
                <Link to={hit.to}>
                  {hit.person ? <Avatar user={hit.person} size={24} /> : <Icon size={16} />}
                  <span>{mark(hit.title, q)}</span>
                  <small>{hit.context}</small>
                  {hit.when && <time dateTime={hit.when}>{hit.when.slice(0, 10)}</time>}
                </Link>
              </li>
            ))}
          </ul>
          {data?.more && (
            <button
              className="button"
              onClick={() => {
                go(path({ start: start + size }));
                window.scrollTo(0, 0);
              }}
            >
              Next results <ArrowRight size={16} />
            </button>
          )}
        </>
      )}
    </section>
  );
}
