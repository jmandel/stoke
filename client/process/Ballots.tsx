import { useEffect, useState } from "react";
import { Link, go, notify, useWorkspace } from "../workspace";
import { all, write } from "../api";
import { useData } from "../useData";
import { Sheet } from "../issues/tools";
import { viewPath, ballotQuery, ballotFields } from "../issues/query";
import { type Issue, SYS_ISSUE_KEY } from "../../src/model";
import { ballotQuery as tag, definition, submission, type Definition } from "../../src/ballot/model";
import {
  eligibleChoices,
  removeAction,
  position,
  revise,
  voting,
  type Action,
  type Submission,
} from "../../src/ballot/rules";

type Round = Definition & { version: string };
type Row = Submission & { version: string };
function useRounds(person?: string) {
  return useData(person === "" ? "" : "ballots-" + (person || "tracker"), async (signal) => {
    const answers = await all(
      "QuestionnaireResponse?" + tag + (person ? "&subject=Practitioner/" + person : ""),
      signal,
    );
    const forms = person && !answers.length ? [] : await all("Questionnaire?" + tag, signal);
    const rounds: Round[] = forms.map((q) => ({ ...definition(q), version: q.meta.versionId }));
    const rows: Row[] = answers.map((q) => ({ ...submission(q), version: q.meta.versionId }));
    const tasks = new Map<string, { key: string; status: string }>();
    if (!person) {
      const ids = [...new Set(rows.flatMap((r) => r.votes.map((v) => v.issue)))];
      for (let i = 0; i < ids.length; i += 80) {
        for (const t of await all(
          "Task?_elements=identifier,businessStatus&_count=80&_id=" + ids.slice(i, i + 80).join(","),
          signal,
        )) {
          const key = t.identifier?.find((v: any) => v.system === SYS_ISSUE_KEY)?.value;
          if (key) tasks.set(t.id, { key, status: t.businessStatus?.text || t.businessStatus?.coding?.[0]?.display });
        }
      }
    }
    return {
      rounds,
      tasks,
      rows: rows.filter((s) => !s.id.endsWith("-close")),
      closed: rows.filter((s) => s.id.endsWith("-close")),
    };
  });
}
type Command = { action: Action | "register" | "open" | "close" | "final"; follow?: string; effect: string };
const label = (s: string) => (s === "no-vote" ? "No vote" : s[0].toUpperCase() + s.slice(1));
function Controls({ round, rows, issue }: { round: Round; rows: Row[]; issue?: Issue }) {
  const me = useWorkspace((s) => s.me);
  const [pending, show] = useState<Command & { preview: string }>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const users = useWorkspace((s) => s.users);
  const mine = rows.find((s) => s.round === round.id && s.member === me);
  const actions: Command[] = [];
  const [, tick] = useState(0);
  useEffect(() => {
    if (round.phase !== "open") return;
    const remaining = Date.parse(round.ends) - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => tick((n) => n + 1), remaining + 50);
    return () => clearTimeout(timer);
  }, [round.ends, round.phase]);
  const now = Date.now();
  if (!issue && me && !mine && round.phase === "registration")
    actions.push({
      action: "register",
      effect: "Add your demo account to the visible simulated roster. This does not register you with HL7.",
    });
  if (!issue && me === round.owner) {
    if (round.phase === "registration")
      actions.push({ action: "open", effect: "Start a seven-day simulation for the registered demo accounts." });
    if (round.phase === "open")
      actions.push({
        action: "close",
        effect:
          "End the simulated voting period now. Freeze the original positions, linked votes and feedback revisions.",
      });
    if (round.phase === "reconciling")
      actions.push({
        action: "final",
        effect: "Lock this simulated round. Members will no longer be able to retract or withdraw.",
      });
  }
  if (mine) {
    const offer = (action: Action, follow?: Row) => {
      try {
        const next = revise(round, rows, me!, now, action, issue, follow?.id);
        const effect = follow
          ? "Use " + (users.get(follow.member)?.name || follow.member) + "’s position at close."
          : "Overall position · " + label(position(mine)) + " → " + label(position(next));
        actions.push({ action, follow: follow?.id, effect });
      } catch {
        /* Unavailable in this state. Server re-evaluates on commit. */
      }
    };
    if (issue) {
      const previous = mine.votes.find((v) => v.issue === issue.id && !v.removed);
      for (const c of eligibleChoices(round, rows, me!, issue, now)) if (previous?.choice !== c) offer(c);
      const remove = removeAction(round, mine, issue, now);
      if (remove) offer(remove);
    } else if (voting(round, now)) {
      for (const c of ["affirmative", "abstain", "no-vote"] as const)
        if (c !== position(mine) || mine.follows) offer(c);
      for (const s of rows) if (s.round === round.id && s.id !== mine.follows) offer("follow", s);
    }
  }
  const preview = JSON.stringify([me, round.id, round.version, mine?.version, issue?.id, issue?.versionId]);
  const stale = pending && pending.preview !== preview;
  const save = async () => {
    if (!pending || busy || stale) return;
    wait(true);
    fail("");
    try {
      await write("POST", "Questionnaire/" + round.id + "/$ballot", {
        resourceType: "Parameters",
        parameter: [
          { name: "action", valueCode: pending.action },
          { name: "roundVersion", valueString: round.version },
          ...(mine ? [{ name: "submissionVersion", valueString: mine.version }] : []),
          ...(issue
            ? [
                { name: "feedback", valueReference: { reference: "Task/" + issue.id } },
                { name: "feedbackVersion", valueString: issue.versionId },
              ]
            : []),
          ...(pending.follow ? [{ name: "follow", valueString: pending.follow }] : []),
        ],
      });
      show(undefined);
      useWorkspace.getState().refresh();
      notify("Simulated ballot updated");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  };
  const current = issue && mine?.votes.find((v) => v.issue === issue.id);
  if (!actions.length && !current && !pending) return null;
  return (
    <div className="pc-strip">
      {issue && <Link to="/t/BALLOT">{round.title}</Link>}
      {current && (
        <span>
          {label(current.choice)}
          {current.removed ? " · " + current.removed : ""}
        </span>
      )}
      {actions.map((c) => (
        <button
          className="button small"
          key={c.action + c.follow}
          onClick={() => {
            fail("");
            show({ ...c, preview });
          }}
        >
          {c.follow
            ? "Follow " + users.get(rows.find((r) => r.id === c.follow)!.member)?.name
            : (
                {
                  register: "Join simulation",
                  close: "Close simulation",
                  open: "Open simulation",
                  final: "Finalize simulation",
                } as Record<string, string>
              )[c.action] || label(c.action)}
        </button>
      ))}
      {pending && (
        <Sheet
          title={round.title}
          close={() => {
            if (!busy) show(undefined);
          }}
        >
          {issue && (
            <p>
              <b>{issue.key}</b> · {issue.summary}
            </p>
          )}
          <p>{pending.effect}</p>
          {stale && <p role="alert">This action changed. Cancel and review the latest position.</p>}
          {error && <p role="alert">{error}</p>}
          <div className="pc-strip">
            <button className="button primary" disabled={busy || stale} onClick={save}>
              Confirm {pending.action}
            </button>
            <button className="button" disabled={busy} onClick={() => show(undefined)}>
              Cancel
            </button>
          </div>
        </Sheet>
      )}
    </div>
  );
}

export function BallotActions({ issue }: { issue: Issue }) {
  const me = useWorkspace((s) => s.me);
  const { data } = useRounds(me || "");
  if (!data) return null;
  return (
    <>
      {data.rounds.map((r) => (
        <Controls key={r.id} round={r} rows={data.rows} issue={issue} />
      ))}
    </>
  );
}
export function Ballots() {
  const { data, error } = useRounds();
  const me = useWorkspace((s) => s.me);
  const users = useWorkspace((s) => s.users);
  const [key, setKey] = useState("");
  const person = (id: string) => users.get(id)?.name || id;
  return (
    <main className="pc-screen ballot-screen">
      <Link to="/issues">← Issues</Link>
      <h1>Ballots</h1>
      {error && <p role="alert">{error}</p>}
      {!error && !data && <div className="spinner" />}
      {data?.rounds.map((r) => {
        const rows = data.rows.filter((s) => s.round === r.id);
        const active = rows.flatMap((s) => s.votes.filter((v) => !v.removed));
        const issues = new Set(active.map((v) => v.issue));
        const citations = new Map<string, Set<string>>();
        for (const row of rows)
          for (const vote of row.votes) {
            if (vote.removed || vote.choice !== "negative") continue;
            if (!citations.has(vote.issue)) citations.set(vote.issue, new Set());
            citations.get(vote.issue)!.add(person(row.member));
          }
        const feedback = (id: string) => {
          const task = data.tasks.get(id);
          return task ? <Link to={"/browse/" + task.key}>{task.key}</Link> : <span>Unavailable feedback</span>;
        };
        return (
          <section key={r.id}>
            <div className="pc-top">
              <h2>{r.title}</h2>
              <span className="ballot-phase">
                {r.phase === "open" && !voting(r, Date.now()) ? "Voting ended" : label(r.phase)}
              </span>
            </div>
            <p className="muted">
              Coordinator · {person(r.owner)}
              {r.phase !== "registration" &&
                " · " + new Date(r.opens).toLocaleString() + " – " + new Date(r.ends).toLocaleString()}
            </p>
            {!me && <p className="muted">Choose an account to participate in this simulation.</p>}
            <Controls round={r} rows={data.rows} />
            <div className="ballot-stats">
              {rows.length} registrations · {issues.size} feedback items · {active.length} active votes
            </div>
            {r.phase === "reconciling" && (
              <div className="ballot-reconcile">
                <strong>Feedback with outstanding negatives · {citations.size}</strong>
                {Array.from(citations, ([id, members]) => (
                  <div key={id}>
                    {feedback(id)} · {data.tasks.get(id)?.status} · {Array.from(members).join(", ")}
                  </div>
                ))}
              </div>
            )}
            <div className="ballot-roster">
              <table>
                <thead>
                  <tr>
                    <th>Member</th>
                    <th>At close</th>
                    <th>Current position</th>
                    <th>Feedback</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((s) => {
                    const original = data.closed.find((c) => c.id === s.id + "-close");
                    const leader = rows.find((t) => t.id === s.follows);
                    return (
                      <tr key={s.id}>
                        <td>
                          {person(s.member)}
                          {s.member === me && " · You"}
                          <small>{s.organization}</small>
                        </td>
                        <td>{original ? label(position(original)) : "—"}</td>
                        <td>
                          {label(position(s))}
                          {leader && (
                            <small>
                              {original ? "Copied from " : "Following "}
                              {person(leader.member)}
                            </small>
                          )}
                        </td>
                        <td>
                          {!s.votes.length
                            ? "—"
                            : s.votes.map((v) => (
                                <div key={v.issue}>
                                  {feedback(v.issue)} · {label(v.choice)}
                                  {v.removed ? " · " + v.removed : ""}
                                </div>
                              ))}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="pc-strip">
              <Link
                to={viewPath(
                  "tracker = FHIR AND specification = " +
                    JSON.stringify(r.specification) +
                    ' AND status IN (Submitted, Triaged, "Waiting for Input") ORDER BY updated DESC',
                )}
              >
                Browse open feedback for {r.specification} →
              </Link>
            </div>
          </section>
        );
      })}
      <section>
        <h2>Imported feedback</h2>
        <p className="muted">
          Search the Selected Ballot field from Jira. Historical link changes are available on each issue.
        </p>
        <form
          className="pc-strip"
          onSubmit={(e) => {
            e.preventDefault();
            go(viewPath(ballotQuery(key.trim().toUpperCase()), ballotFields));
          }}
        >
          <input
            className="input"
            aria-label="Selected ballot key"
            required
            pattern="[Bb][Aa][Ll][Ll][Oo][Tt]-[0-9]+"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="BALLOT-100344"
          />
          <button className="button">Find feedback</button>
        </form>
      </section>
    </main>
  );
}
