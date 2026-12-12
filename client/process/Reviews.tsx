import { ArrowUpRight, Files, Users, FileCheck, Search } from "lucide-react";
import { useState } from "react";
import { Link, useWorkspace, go } from "../workspace";
import { IssueRows } from "../issues/Issues";
import { viewPath } from "../issues/query";
import { ballotQuery, ballotFields } from "./Ballot";
import { useData } from "./common";
import { all } from "../api";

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
    description:
      "Open an approval to record the work group’s reply. Its parent links to the full project scope statement.",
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
  const [draft, setDraft] = useState("");
  const { data: pages } = useData("review-documents", async (signal) => {
    const ids = resources.flatMap(([, ids]) => ids.map((id) => "cf-" + id));
    const list = await all<{ id: string; title: string }>(
      "Composition?_id=" + ids.join(",") + "&_elements=title&_count=20",
      signal
    );
    return new Map(list.map((p) => [p.id, p.title]));
  });
  return (
    <div className="pc-screen">
      <div className="eyebrow">HL7</div>
      <div className="pc-top">
        <h1>Reviews</h1>
        <Link className="button small" to="/t/PSS">
          PSS tracker <ArrowUpRight size={14} />
        </Link>
      </div>
      <div className="pc-split">
        <div>
          <nav className="pc-tabs" aria-label="Review type">
            {filters.map((t) => (
              <Link
                key={t.id}
                to={"/reviews?view=" + t.id}
                aria-current={!ballot && t.id === tab.id ? "page" : undefined}
              >
                {t.label}
              </Link>
            ))}
            <Link to="/reviews?view=ballots" aria-current={ballot ? "page" : undefined}>
              Ballot feedback
            </Link>
          </nav>
          {ballot ? (
            <>
              <p className="muted">
                Find FHIR feedback linked to a Selected Ballot key in Jira. Individual votes live in Jira.
              </p>
              <form
                className="pc-strip"
                onSubmit={(e) => {
                  e.preventDefault();
                  go("/reviews?view=ballots&ballot=" + draft.trim().toUpperCase());
                }}
              >
                <input
                  className="input"
                  required
                  pattern="[Bb][Aa][Ll][Ll][Oo][Tt]-[0-9]+"
                  aria-label="Ballot issue key"
                  placeholder="BALLOT-100344"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <button className="button primary">
                  <Search size={15} />
                  Find feedback
                </button>
              </form>
              {/^BALLOT-\d+$/.test(key) ? (
                <>
                  <h2 className="mono">{key}</h2>
                  <IssueRows key={key} query={ballotQuery(key)} columns={ballotFields.slice(0, 4)} limit={12} />
                </>
              ) : (
                <>
                  <h2>US Quality Core</h2>
                  {["BALLOT-100344", "BALLOT-100124"].map((k) => (
                    <Link key={k} className="pc-resource" to={"/reviews?view=ballots&ballot=" + k}>
                      <span className="mono">{k}</span> <ArrowUpRight size={14} />
                    </Link>
                  ))}
                </>
              )}
            </>
          ) : (
            <>
              <p className="muted">{tab.description}</p>
              <IssueRows
                key={tab.id}
                query={tab.query + " ORDER BY updated DESC"}
                columns={["key", "summary", "status", "updated"]}
                limit={12}
              />
            </>
          )}
        </div>
        <aside>
          <h2>
            <FileCheck size={16} /> Project scope
          </h2>
          <Link className="pc-resource" to="/browse/PSS-2769">
            Surface Anatomy FHIR IG <span className="mono">PSS-2769</span>
          </Link>
          <Link className="pc-resource" to={viewPath("parent = PSS-2769 ORDER BY key ASC")}>
            Work group approvals <ArrowUpRight size={14} />
          </Link>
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
                  )
              )}
            </section>
          ))}
        </aside>
      </div>
    </div>
  );
}
