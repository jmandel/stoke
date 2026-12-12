import React from "react";
import { Link, useLocation } from "../router";
import { PageHeader } from "./kit/PageHeader";
import { DEFAULT_TERMS, IssueList, searchUrl } from "./IssueList";
import { useStore } from "../store";

const examples = [
  ["Open and unassigned", "assignee IS EMPTY AND done = false ORDER BY priority, updated DESC"],
  [
    "FHIR review queue",
    'tracker = FHIR AND workgroup = "FHIR Infrastructure" AND (status = Triaged OR status = "Waiting for Input") ORDER BY updated DESC',
  ],
  ["Recent questions", "type = Question AND updated >= -30d ORDER BY updated DESC"],
];

export function SearchView() {
  const { query } = useLocation();
  const q = query.get("q") ?? DEFAULT_TERMS;
  const me = useStore((s) => s.me);
  const views = [
    ["All issues", ""],
    ["Open", DEFAULT_TERMS],
    ...(me
      ? [
          ["Assigned to me", "assignee = currentUser() AND done = false ORDER BY updated DESC"],
          ["Reported by me", "reporter = currentUser() ORDER BY updated DESC"],
        ]
      : []),
  ];
  return (
    <div className="page search-page">
      <div className="page-head">
        <PageHeader title={<h1>Issues</h1>} />
      </div>
      <nav className="if-shortcuts" aria-label="Issue views">
        {views.map(([name, terms]) => (
          <Link key={name} to={searchUrl(terms)} aria-current={q === terms ? "page" : undefined}>
            {name}
          </Link>
        ))}
      </nav>
      <IssueList urlKey="q" />
      <details className="query-examples">
        <summary>Search examples and shortcuts</summary>
        <p>Use j and k to move, Enter to open, x to select, a to assign to yourself. Alt + ↑ / ↓ moves between results in the dialog.</p>
        <ul>
          {examples.map(([name, query]) => (
            <li key={name}>
              <Link to={searchUrl(query)}>{name}</Link> <code className="small">{query}</code>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
