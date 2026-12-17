import { ArrowUpRight, Files, Users } from "lucide-react";
import { useEffect } from "react";
import { Link, useWorkspace, go } from "../workspace";
import { IssueRows } from "../issues/Issues";
import { useDirectory } from "../issues/useDirectory";
import { reviewAccess } from "../issues/reviewAccess";
import { compile, requestPath, viewPath } from "../issues/query";
import { ballotQuery, ballotFields } from "../issues/query";
import { useData } from "../useData";
import { Wait } from "./common";
import { all, read } from "../api";
import { taskToIssue } from "../../src/model";
import type { Issue } from "../../src/model";

// Page titles come from the current imported Compositions. References are
// Confluence content IDs, not guesses based on titles or work group names.
const resources = [
  ["FMG", ["474742968", "256512335", "161060056"]],
  ["Connectathon", ["498537691", "474745406"]],
] as const;

const filters = [
  {
    id: "approvals",
    label: "Work group replies",
    query: 'tracker = PSS AND type = "PSS Approval" AND status = Review',
    description: "Open a project to read its scope statement. Requests without a confirmed receiving group are read only.",
  },
  {
    id: "scope",
    label: "Scope statements",
    query:
      'tracker = PSS AND type = "Project Scope Statement" AND status IN ("WG Approval", "Consensus-Review", "TSC Review")',
    description: "Scope statements with work groups, the consensus group or the TSC.",
  },
  {
    id: "proposals",
    label: "Project proposals",
    query: 'tracker = PSS AND type = "Project Proposal" AND done = false',
    description: "Open proposals in the Project Scope Statement tracker.",
  },
];

export default function Reviews() {
  const href = useWorkspace((s) => s.href);
  const params = new URL(href, location.origin).searchParams;
  const selected = params.get("view");
  const key = params.get("ballot") || "";
  const ballot = selected === "ballots";
  const tab = filters.find((f) => f.id === selected) || filters[0];
  useEffect(() => {
    if (ballot) go(/^BALLOT-\d+$/.test(key) ? viewPath(ballotQuery(key), ballotFields) : "/ballots", true);
  }, [ballot, key]);
  const { data: pages } = useData(ballot ? "" : "review-documents", async (signal) => {
    const ids = resources.flatMap(([, ids]) => ids.map((id) => "cf-" + id));
    const list = await all<{ id: string; title: string }>(
      "Composition?_id=" + ids.join(",") + "&_elements=title&_count=20",
      signal,
    );
    return new Map(list.map((p) => [p.id, p.title]));
  });
  if (ballot) return null;
  return (
    <div className="pc-screen">
      <div className="eyebrow">HL7</div>
      <div className="pc-top">
        <h1>PSS reviews</h1>
        <Link className="button small" to="/t/PSS">
          PSS tracker <ArrowUpRight size={14} />
        </Link>
      </div>
      <div className="pc-split">
        <div>
          <nav className="pc-tabs" aria-label="Review type">
            {filters.map((t) => (
              <Link
                replace
                key={t.id}
                to={"/reviews?view=" + t.id}
                aria-current={!ballot && t.id === tab.id ? "page" : undefined}
              >
                {t.label}
              </Link>
            ))}
          </nav>
          <p className="muted">{tab.description}</p>
          {tab.id === "approvals" ? (
            <Approvals />
          ) : (
            <IssueRows
              key={tab.id}
              query={tab.query + " ORDER BY updated DESC"}
              columns={["key", "summary", "status", "updated"]}
              limit={12}
            />
          )}
        </div>
        <aside>
          {resources.map(([name, ids]) => (
            <section key={name}>
              <h2>
                {name === "FMG" ? <Files size={16} /> : <Users size={16} />} {name}
              </h2>
              {ids.map(
                (id) =>
                  pages?.has("cf-" + id) && (
                    <Link key={id} to={"/pages/cf-" + id} className="pc-resource">
                      {pages.get("cf-" + id)}
                      <ArrowUpRight size={14} />
                    </Link>
                  ),
              )}
            </section>
          ))}
        </aside>
      </div>
    </div>
  );
}

// Return the project scopes with their open approvals in one FHIR search.
// Only matching approvals count toward the total. Included parents provide context.
function Approvals() {
  const d = useDirectory();
  const query = filters[0].query + " ORDER BY updated DESC";
  const { data, error } = useData("pss-approvals", async (signal) => {
    const path = requestPath(compile(query, useWorkspace.getState()), 0, 100);
    const bundle = await read(
      path + "&_include=Task:part-of&_elements=identifier,status,description,partOf,lastModified,businessStatus,code,extension,input",
      signal,
    );
    const open: Issue[] = [],
      projects = new Map<string, Issue>();
    for (const entry of bundle.entry || []) {
      if (entry.search?.mode === "outcome") continue;
      const issue = taskToIssue(entry.resource);
      if (entry.search?.mode === "include") projects.set(issue.id, issue);
      else open.push(issue);
    }
    const groups = new Map<string, Issue[]>();
    for (const issue of open) {
      const key = issue.parent || issue.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(issue);
    }
    return { projects, groups, total: bundle.total ?? open.length, shown: open.length };
  });
  if (!data) return <Wait error={error} />;
  return (
    <>
      <Link className="pc-all" to={viewPath(query)}>
        View all {data.total} in Issues <ArrowUpRight size={14} />
      </Link>
      {data.shown < data.total && <p>Showing the latest {data.shown} approvals.</p>}
      {Array.from(data.groups, ([key, items]) => {
        const parent = data.projects.get(key);
        return (
          <section className="pc-project" key={key}>
            {parent && (
              <Link className="pc-parent" to={"/browse/" + parent.key}>
                <span className="mono">{parent.key}</span>
                {parent.summary}
              </Link>
            )}
            <div className="pc-responses">
              {items.map((i) => {
                const review = reviewAccess(i, d);
                return (
                  <Link key={i.id} to={"/browse/" + i.key}>
                    <span className="mono">{i.key}</span>
                    <span>
                      {i.summary}
                      {review && <span className="pc-recipient muted">{review.label} · {review.recipient}</span>}
                    </span>
                    <ArrowUpRight size={13} />
                  </Link>
                );
              })}
            </div>
          </section>
        );
      })}
      {!data.total && <p>No pending approvals.</p>}
    </>
  );
}
