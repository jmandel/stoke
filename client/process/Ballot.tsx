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
  const panel = useRef<HTMLDetailsElement>(null);
  const href = useWorkspace((s) => s.href);
  const linked = new URL(href, location.origin).searchParams.get("tab") === "ballot";
  const ballot = issue.tracker === "tracker-ballot";
  const direct = linked || ballot;
  const ready = !!data?.groups.size;
  useEffect(() => {
    if (linked && ready) panel.current?.scrollIntoView({ block: "start" });
  }, [linked, ready, issue.id]);
  if (error) return <p className="muted">Ballot records could not be loaded.</p>;
  if (!data || !ready) return null;
  const { votes, records, groups, selected } = data;
  const counts = new Map<string, number>();
  for (const v of votes) {
    const label = v.fields.itemvote?.[0] || "Unspecified";
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const ref = (id: string, detail = false) => {
    const k = records.get(id)?.key || keyFor(id);
    return k ? <Link to={"/browse/" + k + (detail ? "?tab=ballot" : "")}>{k}</Link> : "Unavailable";
  };
  const submitter = (p?: Issue) => (p?.reporter ? users.get(p.reporter)?.name : undefined);
  const current = issue.type === "ballot-submission";
  const parents = new Map<string, Issue>();
  for (const items of groups.values())
    for (const { parent } of items) if (parent?.type === "ballot-submission") parents.set(parent.id, parent);
  const people = new Set([...parents.values()].map((p) => p.reporter).filter(Boolean));
  const affiliation = (p?: Issue) => p?.fields.organization?.[0] || "Unspecified organization";
  const affiliations = new Map<string, Issue[]>();
  const follows = new Map<string, Issue[]>();
  for (const p of parents.values()) {
    const org = affiliation(p);
    if (!affiliations.has(org)) affiliations.set(org, []);
    affiliations.get(org)!.push(p);
    for (const k of p.fields.votesameas ?? []) {
      if (!/^BALLOT-\d+$/.test(k)) continue;
      if (!follows.has(k)) follows.set(k, []);
      follows.get(k)!.push(p);
    }
  }
  const outcomes = [...new Set(votes.map((v) => v.raw.statusReason?.text))];
  const position = (v: Issue) => v.fields.itemvote?.[0] || "Unspecified";
  return (
    <details className="iq-ballot-votes" ref={panel} open={direct || undefined}>
      <summary>
        {current ? submitter(issue) || issue.key : "Ballot evidence"} ·{" "}
        {votes.length ? (
          <>
            {votes.length} {votes.length === 1 ? "vote" : "votes"} ·{" "}
            {[...counts].map(([k, n]) => n + " " + k.toLowerCase()).join(" · ")}
          </>
        ) : (
          "Selected submission"
        )}
      </summary>
      {!!parents.size && (
        <div className="iq-affiliations">
          {parents.size > 1 && (
            <div>
              {parents.size} {parents.size === 1 ? "submission" : "submissions"}
              {people.size > 0 && (
                <>
                  {" "}
                  · {people.size} {people.size === 1 ? "submitter" : "submitters"}
                </>
              )}
            </div>
          )}
          {[...affiliations]
            .sort((a, b) => b[1].length - a[1].length)
            .map(([org, ps]) => {
              const categories = [...new Set(ps.map((p) => p.fields.orgcategory?.[0]).filter(Boolean))];
              return (
                <div key={org} className="iq-affiliation">
                  <strong>{org}</strong>
                  {categories.length > 0 && " (" + categories.join(", ") + ")"}
                  {affiliations.size > 1 && (
                    <>
                      <meter min="0" max={parents.size} value={ps.length} aria-label={org} />
                      {ps.length}
                    </>
                  )}
                </div>
              );
            })}
          {[...follows].map(([k, ps]) => (
            <div key={k} className="iq-follows">
              <div className="iq-vote-stats">
                <span>
                  {parents.size > 1 && ps.length + " of " + parents.size + " · "}Vote Same As{" "}
                  <Link to={"/browse/" + k + "?tab=ballot"}>{k}</Link>
                </span>
                {parents.size > 1 && (
                  <div aria-hidden="true">
                    <i style={{ flex: ps.length }} />
                    {ps.length < parents.size && <i style={{ flex: parents.size - ps.length }} />}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {outcomes.length === 1 && outcomes[0] && (
        <div className="iq-outcome">
          Recorded resolution · <strong>{outcomes[0]}</strong>
        </div>
      )}
      {[...groups].map(([def, items]) => {
        const d = records.get(def);
        const buckets = new Map<string, typeof items>();
        for (const item of items) {
          const v = item.vote;
          const category = v
            ? [
                counts.size > 1 ? position(v) : "",
                state(v) === "Closed"
                  ? "Closed (locked)"
                  : state(v) === "Balloted"
                  ? "Balloted (unlocked)"
                  : state(v),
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
                <Link to={"/browse/" + keyFor(def)}>
                  {d?.summary || "Definition"} <small>{keyFor(def)}</small>
                </Link>
              ) : (
                "Ballot definition unavailable"
              )}
            </header>
            {[...buckets].map(([category, rows]) => (
              <div key={category}>
                {category && (
                  <div className="iq-vote-category">
                    {rows.length} · {category}
                  </div>
                )}
                {!current && (
                  <div className="iq-vote-line iq-vote-caption">
                    <span>Submitter</span>
                    <span>Submission</span>
                    <span>Vote</span>
                  </div>
                )}
                {rows.map(({ vote: v, parent, id }) => {
                  const name = submitter(parent) || "Unknown";
                  return (
                    <div className="iq-evidence-row" key={v?.id || id}>
                      {!current && (
                        <div className="iq-vote-line">
                          {id && keyFor(id) ? (
                            <Link to={"/browse/" + keyFor(id) + "?tab=ballot"}>
                              {name}
                              {affiliations.size > 1 && <small> · {affiliation(parent)}</small>}
                            </Link>
                          ) : (
                            <span>{name}</span>
                          )}
                          <span>{id ? ref(id, true) : "—"}</span>
                          <span>{v ? ref(v.id, true) : "—"}</span>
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
                })}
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
    </details>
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
