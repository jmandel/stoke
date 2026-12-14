import { positionTotals } from "../../src/ballot/positions";
import { PersonLink } from "../issues/PersonLink";
import { useEffect, useRef } from "react";
import { BallotActions } from "./Ballots";
import type { Issue } from "../../src/model";
import { taskToIssue } from "../../src/model";
import { all } from "../api";
import { useData } from "../useData";
import { Link, useWorkspace } from "../workspace";
import { useDirectory } from "../issues/useDirectory";
import { viewPath, ballotFields, ballotQuery } from "../issues/query";

const definition = (v: Issue) => v.links.find((l) => l.type === "ballot definition")?.target;
const feedback = (v: Issue) => v.links.filter((l) => l.type === "votes on").map((l) => l.target);
const state = (v: Issue) => v.raw.businessStatus?.text || v.status;
const keyFor = (id: string) => (/^jira-[a-z]+-\d+$/.test(id) ? id.slice(5).toUpperCase() : "");
const columns =
  "&_count=100&_elements=id,identifier,code,extension,partOf,businessStatus,statusReason,requester,description";

async function evidence(issue: Issue, signal: AbortSignal) {
  const submission = issue.type === "ballot-submission";
  const vote = issue.type === "ballot-vote";
  const records = new Map<string, Issue>([[issue.id, issue]]);
  async function collect(ids: (string | undefined)[]) {
    const pending = [...new Set(ids.filter((id): id is string => !!id && !!keyFor(id) && !records.has(id)))];
    for (let n = 0; n < pending.length; n += 60) {
      const tasks = await all("Task?_id=" + pending.slice(n, n + 60).join(",") + columns, signal);
      for (const t of tasks) records.set(t.id, taskToIssue(t));
    }
  }
  const votes = vote
    ? [issue]
    : (await all("Task?" + (submission ? "part-of" : "link-target") + "=Task/" + issue.id + columns, signal))
        .map(taskToIssue)
        .filter(
          (v) => v.type === "ballot-vote" && (submission ? v.parent === issue.id : feedback(v).includes(issue.id))
        );
  const selected = [
    ...new Set(
      (issue.fields.selectedballot ?? [])
        .filter((k) => /^BALLOT-\d+$/.test(k))
        .map((k) => "jira-" + k.toLowerCase())
    ),
  ];
  await collect(selected);
  for (const id of selected) {
    const v = records.get(id);
    if (v?.type === "ballot-vote" && !votes.some((row) => row.id === id)) votes.push(v);
  }
  await collect(votes.flatMap((v) => [v.parent, ...(submission || vote ? feedback(v) : [])]));
  const groups = new Map<string, { vote?: Issue; parent?: Issue; id?: string }[]>();
  function add(v?: Issue, id?: string) {
    const parent = id ? records.get(id) : undefined;
    const def = (v && definition(v)) || (parent && definition(parent)) || "";
    const rows = groups.get(def) ?? [];
    rows.push({ vote: v, parent, id });
    groups.set(def, rows);
  }
  for (const v of votes) add(v, v.parent);
  for (const id of selected) if (!votes.some((v) => v.parent === id || v.id === id)) add(undefined, id);
  if (submission && !votes.length) add(undefined, issue.id);
  await collect([...groups.keys()]);
  return { records, groups, votes, selected };
}

function Evidence({ issue }: { issue: Issue }) {
  const { users } = useDirectory();
  const { data, error } = useData("ballot-evidence-" + issue.id, (s) => evidence(issue, s));
  const panel = useRef<HTMLDivElement>(null);
  const href = useWorkspace((s) => s.href);
  const linked = new URL(href, location.origin).searchParams.get("tab") === "ballot";
  const ballot = issue.tracker === "tracker-ballot";

  const ready = !!data?.groups.size;
  useEffect(() => {
    if (linked && ready) panel.current?.scrollIntoView({ block: "start" });
  }, [linked, ready, issue.id]);
  if (error) return <p className="muted">Ballot records could not be loaded.</p>;
  if (!data || !ready) return null;
  const { records, groups, selected } = data;
  const ref = (id: string, detail = false) => {
    const k = records.get(id)?.key || keyFor(id);
    return k ? <Link to={"/browse/" + k + (detail ? "?tab=ballot" : "")}>{k}</Link> : "Unavailable";
  };
  const submitter = (p?: Issue) => (p?.reporter ? users.get(p.reporter)?.name : undefined);
  const current = issue.type === "ballot-submission";
  const cycles = [...groups.keys()].map((k) => records.get(k)?.fields.ballotcycle?.[0]);
  const affiliation = (p?: Issue) => p?.fields.organization?.[0];
  const position = (v: Issue) => v.fields.itemvote?.[0] || "Unspecified";
  const overall = (p?: Issue) => p?.fields.ballotvote?.[0] || "Unspecified";
  return (
    <div className="iq-ballot-votes" ref={panel}>
      {!ballot && <h3>Ballot feedback</h3>}
      {[...groups].map(([def, items]) => {
        const d = records.get(def);
        const cycle = d?.fields.ballotcycle?.[0];
        const parents = [
          ...new Map(
            items.flatMap(({ parent: p }) => (p?.type === "ballot-submission" ? [[p.id, p] as const] : []))
          ).values(),
        ];
        const affiliations = new Set(parents.map(affiliation));
        const org = affiliations.size === 1 ? affiliation(parents[0]) : undefined;
        const votes = items.flatMap((row) => (row.vote ? [row.vote] : []));
        const heading = cycle?.replace(/^(\d{4})-(\w+)$/, "$2 $1") || keyFor(def);
        const buckets = new Map<string, typeof items>();
        for (const item of items) {
          const v = item.vote;
          const category = v
            ? [
                position(v),
                state(v),
                item.parent && overall(item.parent) !== position(v) ? "overall " + overall(item.parent) : "",
              ]
                .filter(Boolean)
                .join(" · ")
            : "Selected submission";
          if (!buckets.has(category)) buckets.set(category, []);
          buckets.get(category)!.push(item);
        }
        return (
          <section key={def}>
            <header>
              {def && keyFor(def) ? (
                <Link to={"/browse/" + keyFor(def)} title={d?.summary}>
                  {heading} {cycle && cycles.filter((c) => c === cycle).length > 1 && <small>{keyFor(def)}</small>}
                </Link>
              ) : (
                "Definition unavailable"
              )}
              <strong>
                {current
                  ? "Submission · " + overall(issue)
                  : positionTotals(votes, "itemvote") || "Selected submission"}
              </strong>
            </header>
            <div className="iq-ballot-owner">
              {current && <PersonLink id={issue.reporter} fallback={issue.key} />}
              {org && (
                <Link
                  to={viewPath(
                    "tracker = BALLOT AND organization = " + JSON.stringify(org) + " ORDER BY updated DESC",
                    ["key", "summary", "reporter", "status", "field:ballotvote"]
                  )}
                >
                  {org}
                </Link>
              )}
              {!current && parents.length > 0 && <span>Overall · {positionTotals(parents, "ballotvote")}</span>}
              {buckets.size === 1 && votes.length > 0 && (
                <span>{current ? [...buckets.keys()][0] : state(votes[0])}</span>
              )}
            </div>
            {[...buckets].map(([category, rows]) => (
              <div key={category}>
                {buckets.size > 1 && category && (
                  <div className="iq-vote-category">
                    {rows.length} · {category}
                  </div>
                )}
                {!current && (
                  <div className="iq-vote-line iq-vote-caption">
                    <span>Submitter</span>
                    <span>Overall</span>
                    <span>On item</span>
                  </div>
                )}
                {(() => {
                  type Row = typeof rows[number];
                  const render = ({ vote: v, parent, id }: Row) => {
                    const name = submitter(parent) || "Unknown";
                    return (
                      <div className="iq-evidence-row" key={v?.id || id}>
                        {!current && (
                          <div className="iq-vote-line">
                            <div>
                              <PersonLink id={parent?.reporter} fallback={name} />
                              {affiliations.size > 1 && <small> · {affiliation(parent)}</small>}
                            </div>
                            <span>
                              {id && keyFor(id) ? (
                                <Link title={keyFor(id)} to={"/browse/" + keyFor(id) + "?tab=ballot"}>
                                  {overall(parent)}
                                </Link>
                              ) : (
                                "—"
                              )}
                            </span>
                            <span>
                              {v ? (
                                <Link title={v.key} to={"/browse/" + v.key + "?tab=ballot"}>
                                  {position(v)}
                                </Link>
                              ) : (
                                "—"
                              )}
                            </span>
                          </div>
                        )}
                        {ballot &&
                          v &&
                          feedback(v).map((target) => {
                            const f = records.get(target);
                            return (
                              <div key={target}>
                                {current && <>{ref(v.id, true)} → </>}
                                {ref(target, true)}{" "}
                                {f && (
                                  <>
                                    <strong>{state(f)}</strong> · {f.summary}
                                  </>
                                )}
                              </div>
                            );
                          })}
                        {current && v && !feedback(v).length && <div>{ref(v.id, true)} · No linked issue</div>}
                      </div>
                    );
                  };
                  if (ballot) return rows.map(render);
                  // Nest only direct references in this definition and status bucket.
                  // A submission from another round retains its own heading.
                  const byKey = new Map(
                    rows
                      .filter((r) => r.parent && !r.parent.fields.votesameas?.length)
                      .map((r) => [r.parent!.key, r])
                  );
                  const children = new Map<Row, Row[]>();
                  const roots = rows.filter((row) => {
                    const targets = row.parent?.fields.votesameas;
                    const root = targets?.length === 1 ? byKey.get(targets[0]) : undefined;
                    if (!root) return true;
                    if (!children.has(root)) children.set(root, []);
                    children.get(root)!.push(row);
                    return false;
                  });
                  return roots
                    .sort((a, b) => (children.get(b)?.length ?? 0) - (children.get(a)?.length ?? 0))
                    .map((root) => {
                      const nested = children.get(root);
                      const same = root.parent?.fields.votesameas?.filter((k) => /^BALLOT-\d+$/.test(k)) ?? [];
                      return (
                        <div key={root.vote?.id || root.id}>
                          {render(root)}
                          {nested && (
                            <details className="iq-vote-followers">
                              <summary>
                                + {nested.length} {nested.length === 1 ? "submission" : "submissions"} voting the
                                same way
                              </summary>
                              {nested.map(render)}
                            </details>
                          )}
                          {same.map((k) => (
                            <small key={k}>
                              Vote Same As <Link to={"/browse/" + k + "?tab=ballot"}>{k}</Link>
                            </small>
                          ))}
                        </div>
                      );
                    });
                })()}
              </div>
            ))}
          </section>
        );
      })}
      {selected.map((id) => (
        <Link key={id} to={viewPath(ballotQuery(keyFor(id)), ballotFields)}>
          Find feedback selecting {keyFor(id)}
        </Link>
      ))}
    </div>
  );
}

export function Ballot({ issue }: { issue: Issue }) {
  if (issue.type === "ballot-vote" || issue.type === "ballot-submission" || issue.tracker === "tracker-cda")
    return <Evidence issue={issue} />;
  if (issue.tracker !== "tracker-fhir") return null;
  return (
    <>
      <Evidence issue={issue} />
      <BallotActions issue={issue} />
    </>
  );
}
