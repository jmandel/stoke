import type { ReactNode } from "react";
import { useMemo, useState } from "react";
import { Check, ArrowUpRight, Vote } from "lucide-react";
import { Link, go, notify, useWorkspace } from "../workspace";
import { read, write } from "../api";
import type { Issue } from "../../src/model";
import type { Round, Action, Command } from "../../src/ballot/model";
import {
  BALLOT,
  FEEDBACK,
  MEMBERS,
  CHAIR,
  person,
  actions,
  stateNames,
  baseChoices,
  voteChoices,
  eligible,
  inWindow,
  resolved,
  loadRounds,
  focusOf,
} from "../../src/ballot/model";
import { Account, Field, Wait, useData } from "./common";
const ballot = "/t/BALLOT";
const names = [[CHAIR, person(CHAIR) + " · Coordinator"], ...MEMBERS.map((m) => [m.id, m.name])];
const field = (r: Issue, k: string) => r.fields[k]?.[0] || "";
const phases = ["dormant", "registration", "open", "closed", "final"];
const advance: Record<string, Action> = {
  dormant: "start",
  registration: "open",
  open: "close",
  closed: "finalize",
  final: "next",
};
const guides: Record<string, string> = {
  dormant:
    "Choose the coordinator to begin registration. Once voting opens, registered members can vote directly on feedback issues.",
  registration:
    "Choose a member account to register. Only registered members can vote when the coordinator opens the round.",
  open: "Vote on feedback below or on each issue. One negative makes your overall position negative.",
  closed:
    "The work group resolves feedback on each issue. Voters can then withdraw their own negatives until the round is locked.",
  final: "This round is locked. The register preserves votes at close and the final work group responses.",
};
const link = (r: Issue) => "/browse/" + r.key;
const view = (r: Issue) => ballot + "?round=" + r.id;
export function Ballot({ issue, children }: { issue?: Issue; children?: ReactNode }) {
  const href = useWorkspace((s) => s.href),
    me = useWorkspace((s) => s.me);
  const enabled = useWorkspace((s) => s.trackers.some((t) => t.id === BALLOT));
  const target = !!issue && FEEDBACK.includes(issue.id);
  const visible = enabled && (!issue || (target && MEMBERS.some((m) => m.id === me)));
  const params = new URL(href, location.origin).searchParams;
  const id = issue ? "" : params.get("round") || "";
  const list = !!children && (params.has("q") || params.has("selectedIssue"));
  const rounds = useData(visible && !list ? "ballot" : "", (signal) => loadRounds((p) => read(p, signal)));
  const { data, error } = useMemo(() => {
    try {
      return { data: rounds.data?.(id || undefined), error: rounds.error };
    } catch (e: any) {
      return { data: undefined, error: e.message };
    }
  }, [rounds.data, rounds.error, id]);
  const [busy, wait] = useState(false),
    [problem, fail] = useState("");
  if (issue?.tracker === BALLOT)
    return (
      <Link className="button small" to={ballot + "?round=ballot-round-" + field(issue, "round")}>
        View round {field(issue, "round")} <ArrowUpRight size={14} />
      </Link>
    );
  if (!visible) return <>{children}</>;
  if (list) return <>{children}</>;
  if (!data)
    return issue ? null : (
      <>
        <Wait error={error} />
        {error && <Link to={ballot}>Current round</Link>}
      </>
    );
  const { def, definitions, submission, submissions, votes, feedback } = data;
  const phase = def.status,
    sub = submission(me),
    current = def.id === definitions[0].id;
  async function act(action: Action, extra: Partial<Command> = {}) {
    wait(true);
    fail("");
    try {
      await write("POST", "Task/$ballot", { round: def.id, version: def.versionId, action, ...extra });
      if (action === "next") go(ballot);
      useWorkspace.getState().refresh();
      notify("Ballot updated");
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  const warning = problem && (
    <p role="alert">
      {problem}{" "}
      <button
        className="button small"
        onClick={() => {
          fail("");
          useWorkspace.getState().refresh();
        }}
      >
        Refresh
      </button>
    </p>
  );
  const live = inWindow(def, Date.now());
  const status = (s: string) => stateNames[s] || "—";
  if (issue) {
    const fresh = feedback.find((x) => x.id === issue.id);
    if (
      !fresh ||
      !sub ||
      !((live && eligible(fresh)) || (phase === "closed" && data.vote(me, issue.id)?.status === "negative"))
    )
      return null;
    return (
      <div className="pc-panel">
        <div className="pc-strip">
          <Link to={ballot}>
            <Vote size={16} /> Home Monitoring IG · Round {field(def, "round")}
          </Link>
          Local exercise
        </div>
        {issue.versionId === fresh.versionId ? (
          <Choice item={fresh} round={data} act={act} busy={busy} />
        ) : (
          <Link to={ballot}>Review updated feedback</Link>
        )}
        {warning}
      </div>
    );
  }
  const next = advance[phase];
  const blocked =
    phase === "closed" &&
    votes.some((v) => v.status !== "unvoted" && !feedback.some((x) => x.id === focusOf(v) && resolved(x)));
  return (
    <section className="pc-panel pc-ballot">
      <div className="pc-top">
        <div>
          <div className="eyebrow">Organizational ballot</div>
          <h1>Home Monitoring IG</h1>
        </div>
        <Account options={names} />
      </div>
      <div className="pc-top">
        <div className="pc-strip">
          <select
            className="input"
            aria-label="Round"
            value={def.id}
            onChange={(e) => go(ballot + "?round=" + e.target.value)}
          >
            {definitions.map((r) => (
              <option key={r.id} value={r.id}>
                Round {field(r, "round")} · {stateNames[r.status]}
              </option>
            ))}
          </select>
        </div>
        {children && (
          <Link to={ballot + "?q="}>
            All ballot records <ArrowUpRight size={15} />
          </Link>
        )}
      </div>
      <ol className="pc-rail">
        {phases.map((p, i) => (
          <li key={p} aria-current={phase === p ? "step" : undefined}>
            {phases.indexOf(phase) > i ? <Check size={14} /> : String(i + 1).padStart(2, "0")} {stateNames[p]}
          </li>
        ))}
      </ol>
      <div className="pc-top pc-instructions">
        <div className="pc-guide">
          {guides[phase]}
          {phase === "open" && <small>Deadline · {new Date(field(def, "deadline")).toLocaleString()}</small>}
        </div>
        {me === CHAIR && current && (
          <button
            className="button primary"
            disabled={busy || blocked}
            onClick={() => {
              if (["close", "open", "finalize"].includes(next) && !confirm(actions[next] + " for all members?"))
                return;
              act(next);
            }}
          >
            {actions[next]}
          </button>
        )}
        {phase === "registration" && !sub && MEMBERS.some((m) => m.id === me) && (
          <button className="button primary" disabled={busy} onClick={() => act("register")}>
            Register as {person(me)}
          </button>
        )}
      </div>
      {warning}
      {phase === "dormant" && definitions[1] && (
        <Link className="button small" to={view(definitions[1])}>
          View previous round <ArrowUpRight size={15} />
        </Link>
      )}
      {sub && (
        <div className="pc-call">
          <strong>
            {person(me)} · {status(sub.status)}
          </strong>
          {live && (
            <>
              <small>Your fallback choice applies when no active feedback votes remain.</small>
              <div className="pc-strip">
                {baseChoices.map((k) => (
                  <button
                    key={k}
                    className="button small"
                    aria-pressed={field(sub, "explicit") === k}
                    disabled={busy}
                    onClick={() => act("position", { choice: k })}
                  >
                    {status(k)}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      <h2>Feedback in scope</h2>
      {feedback.map((x) => (
        <div className="pc-entry" key={x.id}>
          <Link className="pc-feedback" to={link(x)}>
            <span className="mono">{x.key}</span>
            <span>{x.summary}</span>
          </Link>
          {phase !== "final" && <span className="muted">{x.status.replaceAll("-", " ")}</span>}
          {sub && <Choice item={x} round={data} act={act} busy={busy} />}
        </div>
      ))}
      {phase !== "dormant" && (
        <>
          <h2>
            Registered voters · {submissions.length} of {MEMBERS.length}
          </h2>
          {submissions.map((s) => (
            <details key={s.id}>
              <summary>
                {person(s.assignee)} · {status(s.status)}{" "}
                {field(s, "atclose") &&
                  field(s, "atclose") !== s.status &&
                  " · At close " + status(field(s, "atclose"))}
              </summary>
              <Link className="mono" to={link(s)}>
                {s.key}
              </Link>
              {data.positions(s.assignee!).map((v) => (
                <div className="pc-entry" key={v.id}>
                  <Link to={link(v)}>
                    {v.key} · {field(v, "feedback")}
                  </Link>
                  <strong>{status(v.status)}</strong>
                  {field(v, "original") && <p>{field(v, "original")}</p>}
                  {field(v, "atlock") && <p>Final response · {field(v, "atlock")}</p>}
                  {field(v, "reason") && <p>Withdrawal · {field(v, "reason")}</p>}
                </div>
              ))}
            </details>
          ))}
        </>
      )}
    </section>
  );
}
function Choice({
  item,
  round,
  act,
  busy,
}: {
  item: Issue;
  round: Round;
  busy: boolean;
  act: (action: Action, extra: Partial<Command>) => Promise<void>;
}) {
  const me = useWorkspace((s) => s.me);
  const position = round.vote(me, item.id);
  const target = { feedback: item.id, feedbackVersion: item.versionId };
  if (inWindow(round.def, Date.now()) && eligible(item))
    return (
      <div className="pc-strip">
        {voteChoices.map((k) => (
          <button
            key={k}
            className="button small"
            aria-pressed={position?.status === k}
            disabled={busy || position?.status === k || (k === "unvoted" && !position)}
            onClick={() => act("vote", { ...target, choice: k })}
          >
            {k === "unvoted" ? "Remove vote" : stateNames[k]}
          </button>
        ))}
      </div>
    );
  if (!position) return null;
  if (position.status === "negative" && round.def.status === "closed")
    return resolved(item) ? (
      <details>
        <summary>Withdraw negative</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            act("withdraw", { ...target, reason: String(new FormData(e.currentTarget).get("reason")) });
          }}
        >
          <p>
            {item.resolution} {field(item, "resolutiondescription")}
          </p>
          <Field name="reason" title="Why are you withdrawing?" max={2000} />
          <button disabled={busy} className="button primary">
            Withdraw negative
          </button>
        </form>
      </details>
    ) : (
      <span>Awaiting disposition</span>
    );
  return <span>{stateNames[position.status]}</span>;
}
