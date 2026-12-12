// Search (/issues?q=…): the issue list with no fixed scope; the whole query is yours. Saved searches
// are in the Issues sidebar; the examples below help with the query language.
import React from "react";
import { QUERY_EXAMPLES } from "../query";
import { Link, useLocation } from "../router";
import { PageHeader } from "./kit/PageHeader";
import { DEFAULT_TERMS, IssueList, searchUrl } from "./IssueList";

export function SearchView() {
  const { query } = useLocation();
  const q = query.get("q") ?? DEFAULT_TERMS;
  return (
    <div className="page search-page">
      <div className="page-head"><PageHeader title={<h1>Search issues</h1>} link={searchUrl(q)} /></div>
      <IssueList urlKey="q" />
      <section className="query-examples">
        <h2 className="section-h">Examples</h2>
        <ul>{QUERY_EXAMPLES.map((f) => <li key={f.name}><Link to={searchUrl(f.query)}>{f.name}</Link> <code className="small">{f.query}</code></li>)}</ul>
      </section>
    </div>
  );
}
