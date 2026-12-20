import {AgentButton} from "../Agent";
import {communityTarget} from "../../src/agent/community";
import { useEffect, useState } from "react";
import { Link, go, notify, useWorkspace } from "../workspace";
import { all, write, read, demoBallots } from "../api";
import { useData } from "../useData";
import { Sheet } from "../issues/tools";
import { viewPath, ballotQuery, ballotFields } from "../issues/query";
import { type Issue, taskToIssue } from "../../src/model";
import { ballotQuery as tag, definition, submission, type Definition } from "../../src/ballot/model";
import {
  effectiveSubmission,
  inScope,
  eligibleChoices,
  tally,
  position,
  revise,
  voting,
  type Action,
  type Submission,
} from "../../src/ballot/rules";

import { issueBallots } from "./issueBallots";
import { Cycles } from "./Cycles";
import { BallotTime } from "./BallotTime";
import { periodLabel } from "../../src/ballot/cycles";
import type { BallotRole } from "../../src/ballot/authority";

export function Ballots() {
  if (!demoBallots)
    return (
      <main className="pc-screen ballot-screen page-frame">
        <div className="pc-top"><h1>Ballots</h1><AgentButton target={communityTarget("ballots")} /></div>
        <p>Ballot participation is unavailable in this workspace.</p>
        <ImportedFeedback />
      </main>
    );
  return <Cycles />;
}
export function ImportedFeedback() {
  const [key, setKey] = useState("");
  return (
    <details>
      <summary>Imported ballots and feedback</summary>
      <p><Link to="/t/BALDEF">Ballot definitions</Link> · <Link to="/t/BALLOT">Ballot submissions</Link></p>
      <p className="muted">Find FHIR issues linked to an imported ballot submission.</p>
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
    </details>
  );
}
export type Round = Definition & { version: string };
export type Row = Submission & { version: string; authored: string };
type Access = { roles: BallotRole[]; eligible: string[] };
function useBallotData<T extends { rows: Row[] }>(key: string, fetch: (s: AbortSignal) => Promise<T>) {
  const [poll, refresh] = useState(0);
  const result = useData(key, fetch, String(poll));
  const me = useWorkspace(s => s.me);
  const following = result.data?.rows.some(s => s.member === me && s.follows && !s.returnVersion);
  useEffect(() => {
    if (!following) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refresh(n => n + 1);
    }, 15000);
    return () => clearInterval(timer);
  }, [following]);
  return { ...result, retry: () => refresh(n => n + 1) };
}
const roundRows = (forms: any[]): Round[] => forms.map(q => ({ ...definition(q), version: q.meta.versionId }));
export function useRounds(enabled = true) {
  return useBallotData(
    enabled ? "ballots" : "",
    async (signal) => {
      const [forms, answers] = await Promise.all([
        all("Questionnaire?" + tag, signal),
        all("QuestionnaireResponse?" + tag, signal),
      ]);
      const rounds = roundRows(forms);
      const rows: Row[] = answers
        .filter((q) => q.status !== "entered-in-error")
        .map((q) => ({ ...submission(q), version: q.meta.versionId, authored: q.authored }));
      return {
        rounds,
        rows: rows.filter((s) => !s.id.endsWith("-close")),
        closed: rows.filter((s) => s.id.endsWith("-close")),
      };
    },
  );
}
export function useAccess(enabled = true) {
  const me = useWorkspace((s) => s.me);
  return useData(enabled && me ? "ballot-roles" : "", (signal) => read<Access>("Basic/$ballot-roles", signal));
}
function useClock() {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => tick(Date.now()), 10000);
    return () => clearInterval(id);
  }, []);
  return now;
}
const page = (id: string) => "/ballots?round=" + id;
const person = (id: string) => useWorkspace.getState().users.get(id)?.name || id;
const label = (v: string) =>
  (
    ({
      "no-vote": "No vote returned",
      "stop-follow": "Stop following",
      unvote: "Remove vote",
      follow: "Vote Same As",
      open: "Open for voting",
      close: "Close voting",
      final: "Lock reconciliation",
      retract: "Retract objection",
      withdraw: "Withdraw negative",
    }) as Record<string, string>
  )[v] || v[0].toUpperCase() + v.slice(1);
const removed = { unvote: "Removed", withdraw: "Withdrawn", retract: "Retracted" };
const status = (s?: Submission) => (s ? label(position(s)) : "Source needs attention");
const capacity = (s: Row, access?: Access) =>
  [s.capacity, access?.roles.find((r) => r.id === s.authority)?.name || s.organization, s.interest]
    .filter(Boolean)
    .join(" · ");
export const active = (s: Row, r: Round, access?: Access) =>
  (!r.schedule && !s.authority) || !!access?.eligible?.includes(s.id);
function preview(s: Row, r: Round, rows: Row[], access?: Access) {
  if (s.follows && !s.returnVersion) {
    const leader = rows.find((t) => t.id === s.follows);
    if (!leader || !active(leader, r, access)) return;
  }
  return effectiveSubmission(s, rows);
}
type Command = {
  action: Action | "open" | "close" | "final";
  source?: Row;
  issues?: Issue[];
  excluded?: string[];
  effect: string;
};
type Context = { round: Round; rows: Row[]; mine?: Row; access?: Access };
function Confirm({ round, mine, access, command, close }: { command: Command; close: () => void } & Context) {
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const { action, source, issues = [], excluded = [], effect } = command;
  const save = async () => {
    if (busy) return;
    wait(true);
    fail("");
    try {
      await write("POST", "Questionnaire/" + round.id + "/$ballot", {
        resourceType: "Parameters",
        parameter: [
          { name: "action", valueCode: action },
          { name: "roundVersion", valueString: round.version },
          ...(mine ? [
            { name: "registration", valueString: mine.id },
            { name: "submissionVersion", valueString: mine.version },
          ] : []),
          ...issues.flatMap((i) => [
            { name: "feedback", valueReference: { reference: "Task/" + i.id } },
            { name: "feedbackVersion", valueString: i.versionId },
          ]),
          ...(source
            ? [
                { name: "follow", valueString: source.id },
                { name: "sourceVersion", valueString: source.version },
              ]
            : []),
        ],
      });
      close();
      useWorkspace.getState().refresh();
      notify("Demo ballot updated · " + round.title);
    } catch (e) {
      fail((e as Error).message);
      useWorkspace.getState().refresh();
    } finally {
      wait(false);
    }
  };
  return (
    <Sheet
      title={label(action)}
      close={() => {
        if (!busy) close();
      }}
    >
      <strong>{round.title}</strong>
      {mine && <p className="muted">{capacity(mine, access)}</p>}
      {!!issues.length && (
        <div className="ballot-review">
          {issues.map((i) => (
            <p key={i.id}>
              <b>{i.key}</b> · {i.summary}
            </p>
          ))}
        </div>
      )}
      {!!excluded.length && (
        <details open>
          <summary>{excluded.length} excluded</summary>
          {excluded.map((text) => (
            <p key={text}>{text}</p>
          ))}
        </details>
      )}
      <p className="ballot-reconcile">{effect}</p>
      <p className="muted">This change is public in the demo. It has no effect on official HL7 ballots.</p>
      {error && <p role="alert">{error}</p>}
      <div className="pc-strip">
        <button className="button primary" disabled={busy || !!error || issues.length > 100} onClick={save}>
          Confirm {label(action).toLowerCase()}
          {issues.length > 1 ? " · " + issues.length : ""}
        </button>
        <button className="button" disabled={busy} onClick={close}>
          Cancel
        </button>
      </div>
      {issues.length > 100 && <p role="alert">Select up to 100 issues at a time.</p>}
    </Sheet>
  );
}

function itemCommand(
  { round, rows, mine }: Context,
  issues: Issue[],
  action: Action,
  now: number,
): Command | undefined {
  if (!mine) return;
  const selected: Issue[] = [],
    excluded: string[] = [];
  let next: Submission = mine;
  for (const i of issues) {
    const old = mine.votes.find((v) => v.issue === i.id && !v.removed);
    try {
      if (old?.choice === action) throw Error("Already " + action);
      if (!old && !inScope(round, i)) throw Error("Outside the ballot scope");
      if (action === "negative" && i.type !== "change-request") throw Error("Requires a change request");
      if (!old && !["submitted", "triaged", "waiting-for-input"].includes(i.status))
        throw Error("Feedback is no longer open");
      if (
        rows.some(
          (s) =>
            s.member === mine.member &&
            s.round !== round.id &&
            effectiveSubmission(s, rows)?.votes.some((v) => v.issue === i.id && !v.removed),
        )
      )
        throw Error("Already voted on another ballot");
      next = revise(
        round,
        rows.map((s) => (s === mine ? next : s)),
        mine.member,
        now,
        action,
        i,
      );
      selected.push(i);
    } catch (e) {
      excluded.push(i.key + " · " + (e as Error).message);
    }
  }
  if (!selected.length) return;
  const effect = "Overall position · " + status(mine) + " → " + status(next);
  return { action, issues: selected, excluded, effect };
}

function ItemButtons({ issues, ...ctx }: Context & { issues: Issue[] }) {
  const [pending, set] = useState<Command>();
  const now = useClock();
  const { round, mine, access } = ctx;
  if (!mine || !active(mine, round, access)) return null;
  const commands: Command[] = [];
  for (const a of ["affirmative", "negative", "unvote", "withdraw", "retract"] as const) {
    const command = itemCommand(ctx, issues, a, now);
    if (command) commands.push(command);
  }
  return (
    <>
      {commands.map((c) => (
        <button className="button small" key={c.action} onClick={() => set(c)}>
          {label(c.action)}
        </button>
      ))}
      {pending && <Confirm {...ctx} command={pending} close={() => set(undefined)} />}
    </>
  );
}
export function BallotActions({ issue, issues }: { issue?: Issue; issues?: Issue[] }) {
  const me = useWorkspace((s) => s.me);
  const href = useWorkspace((s) => s.href);
  const requested = new URL(href, location.origin).searchParams.get("round");
  const list = issues || (issue ? [issue] : []);
  const enabled = !!me && demoBallots && list.some((i) => i.tracker === "tracker-fhir");
  const { data, error, retry } = useBallotData(enabled ? "issue-ballots-" + (requested ?? "") : "", async signal => {
    const { forms, rows, access } = await issueBallots(requested, p => read(p, signal), p => all(p, signal));
    return { rounds: roundRows(forms), rows, access };
  });
  const [selected, choose] = useState("");
  const now = useClock();
  if (error) return (
    <p className="muted" role="alert">
      Couldn’t check ballot eligibility.{" "}
      <button type="button" className="button small" onClick={retry}>Retry</button>{" "}
      {requested && <Link to={page(requested)}>View ballot</Link>}
    </p>
  );
  if (!data || !me) return null;
  const { rows, access } = data;
  const candidates = data.rounds.filter((r) => {
    const mine = rows.find((s) => s.round === r.id && s.member === me);
    return (
      r.id === requested ||
      (mine &&
        list.some(
          (i) =>
            mine.votes.some((v) => v.issue === i.id) ||
            (voting(r, now) && inScope(r, i) && (mine.follows || eligibleChoices(r, rows, me, i, now).length > 0)),
        ))
    );
  });
  const round = candidates.find((r) => r.id === selected) || (candidates.length === 1 ? candidates[0] : undefined);
  if (!candidates.length) return null;
  const mine = rows.find((s) => s.round === round?.id && s.member === me);
  const current = mine && round && preview(mine, round, rows, access)?.votes.find((v) => v.issue === issue?.id);
  return (
    <div className="pc-strip ballot-actions">
      {candidates.length > 1 && (
        <select
          className="input"
          aria-label="Choose ballot"
          value={round?.id || ""}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">Choose ballot</option>
          {candidates.map((r) => (
            <option key={r.id} value={r.id}>
              {r.title} · {r.schedule?.code || r.id} · {r.schedule?.scope}
            </option>
          ))}
        </select>
      )}
      {round && (
        <>
          <Link to={page(round.id)}>
            {!issues && round.title + " · "}
            {mine ? "My submission" : "Ballots"}
          </Link>
          {current && (
            <strong>
              My vote · {label(current.choice)}
              {current.removed ? " · " + removed[current.removed] : ""}
            </strong>
          )}
          {!mine ? (
            <span>No registration</span>
          ) : access && !active(mine, round, access) ? (
            <span>Check your voting appointment</span>
          ) : mine.follows && !mine.returnVersion ? (
            <span>Vote Same As · Manage in My submission</span>
          ) : (
            <ItemButtons
              key={JSON.stringify([round.id, round.version, me, mine.id, mine.version, list.map(i => [i.id, i.versionId])])}
              round={round}
              mine={mine}
              rows={rows}
              access={access}
              issues={list}
            />
          )}
          {requested === round.id && !voting(round, now) && <span>{periodLabel(round, now)}</span>}
        </>
      )}
    </div>
  );
}

function SubmissionButtons({ round, rows, mine, access }: Context) {
  const [pending, set] = useState<Command>();
  const [source, pick] = useState("");
  const now = useClock();
  if (!mine || !voting(round, now)) return null;
  if (!active(mine, round, access))
    return access ? <p role="alert">Your appointment has changed. Contact ballot staff before voting.</p> : null;
  const old = preview(mine, round, rows, access);
  const options: Command[] = [];
  const offer = (action: Action, leader?: Row) => {
    try {
      const next = revise(round, rows, mine.member, now, action, undefined, leader?.id);
      let effect = "Overall position · " + status(old) + " → " + status(effectiveSubmission(next, rows));
      if (leader)
        effect +=
          ". Follow " +
          person(leader.member) +
          " for this ballot only. Their position and item votes can change until cutoff.";
      if (action === "stop-follow") effect += ". After confirming, vote independently.";
      if (action === "no-vote" && rows.some((s) => s.follows === mine.id))
        effect += ". Anyone following you will need to review their submission.";
      options.push({ action, source: leader, effect });
    } catch {
      /* Only choices allowed by the current state are available. */
    }
  };
  for (const action of ["affirmative", "abstain", "no-vote", "stop-follow"] as const) {
    if (action !== position(mine)) offer(action);
  }
  if (mine.organization && !mine.follows)
    for (const row of rows) {
      if (row.round === round.id && row.organization === mine.organization && active(row, round, access))
        offer("follow", row);
    }
  const sources = options.filter((c) => c.source);
  const selected = sources.find((c) => c.source?.id === source);
  const previous = rows
    .filter(
      (s) => s.member === mine.member && s.round !== round.id && s.organization === mine.organization && s.follows,
    )
    .sort((a, b) => b.authored.localeCompare(a.authored))[0];
  const repeat =
    previous && sources.find((c) => c.source?.member === rows.find((t) => t.id === previous.follows)?.member);
  return (
    <>
      <div className="pc-strip">
        {options
          .filter((c) => !c.source)
          .map((c) => (
            <button className="button small" key={c.action} onClick={() => set(c)}>
              {c.action === "no-vote" ? "Return to no vote" : label(c.action)}
            </button>
          ))}
      </div>
      {mine.votes.some((v) => !v.removed) && (
        <p className="muted">
          Your item votes determine your overall position. A single active negative keeps it negative.
        </p>
      )}
      {mine.organization && !mine.follows && !mine.votes.some((v) => !v.removed) && (
        <div className="ballot-source">
          <b>Vote Same As</b>
          {sources.length ? (
            <>
              <p>Follow an eligible representative for this ballot. Each voter keeps an independent copy at close.</p>
              <div className="pc-strip">
                <select
                  className="input"
                  aria-label="Vote Same As"
                  value={selected ? source : ""}
                  onChange={(e) => pick(e.target.value)}
                >
                  <option value="">Choose a representative</option>
                  {sources.map(({ source: s }) => (
                    <option key={s!.id} value={s!.id}>
                      {person(s!.member)} · {status(s)}
                    </option>
                  ))}
                </select>
                <button className="button small" disabled={!selected} onClick={() => set(selected)}>
                  Review choice
                </button>
                {repeat && (
                  <button className="button small" onClick={() => set(repeat)}>
                    Use my previous choice · {person(repeat.source!.member)}
                  </button>
                )}
              </div>
            </>
          ) : (
            <p className="muted">
              No eligible source yet. A representative from your organization or affiliate must return an independent
              vote first.
            </p>
          )}
        </div>
      )}
      {pending && <Confirm command={pending} round={round} mine={mine} access={access} rows={rows} close={() => set(undefined)} />}
    </>
  );
}
function StaffButtons({ round, rows, access }: Context) {
  const me = useWorkspace((s) => s.me);
  const [pending, set] = useState<Command>();
  const now = useClock();
  if (!me || me !== round.owner || (round.schedule && !access?.roles.some((r) => r.code === "coordinator")))
    return null;
  let command: Command | undefined;
  if (round.phase === "registration" && !round.schedule && now < Date.parse(round.ends))
    command = { action: "open", effect: "End signup. Voting follows the existing schedule." };
  if (
    round.phase === "open" &&
    now >= Date.parse(round.ends) &&
    (!round.schedule || round.schedule.state === "scheduled")
  )
    command = {
      action: "close",
      effect: "Freeze the roster, returned positions, source revisions and linked issues. Start reconciliation.",
    };
  if (round.phase === "reconciling")
    command = { action: "final", effect: "Stop further retractions and withdrawals. This does not certify a result." };
  if (!command) return null;
  return (
    <div className="pc-strip">
      <button className="button small" onClick={() => set(command)}>
        {label(command.action)}
      </button>
      {pending && <Confirm command={pending} round={round} rows={rows} close={() => set(undefined)} />}
    </div>
  );
}
function Tally({ title, pool, round }: { title: string; pool: Row[]; round: Round }) {
  const { counts, total, returned, threshold, deciding, approval, majority, interests } = tally(
    pool,
    round.schedule?.level,
  );
  return (
    <div className="pc-box">
      <b>{title}</b>
      <p>
        {returned} of {total} returned
        {majority !== undefined && " · " + (majority ? "Majority response" : "No majority response")}
      </p>
      <p>
        {counts.affirmative} affirmative · {counts.negative} negative · {counts.abstain} abstained · {counts["no-vote"]}{" "}
        no return
      </p>
      {threshold ? (
        <p>
          {approval === undefined
            ? "No deciding votes"
            : counts.affirmative +
              " of " +
              deciding +
              " deciding votes affirmative (" +
              approval.toFixed(1) +
              "%)"}{" "}
          · {threshold}% threshold
        </p>
      ) : (
        <p>No approval calculation for this ballot.</p>
      )}
      <small>{[...interests].map(([k, v]) => k + " " + v).join(" · ")}</small>
    </div>
  );
}
export function BallotDetail({ now, round, rows, closed }: { now: number; round: Round; rows: Row[]; closed: Row[] }) {
  const me = useWorkspace((s) => s.me);
  const { data: access, error: roleError } = useAccess();
  const pool = rows.filter((s) => s.round === round.id);
  const frozen = closed.filter((s) => s.round === round.id);
  const mine = pool.find((s) => s.member === me);
  const upcoming = round.schedule?.state === "scheduled" && round.phase === "open" && now < Date.parse(round.opens);
  const original = frozen.find((s) => s.member === me);
  const source = pool.find((s) => s.id === mine?.follows);
  const current = mine && preview(mine, round, rows, access);
  const after = ["reconciling", "final"].includes(round.phase);
  const staff = me === round.owner && (!round.schedule || access?.roles.some((r) => r.code === "coordinator"));
  const ids = [...new Set(pool.flatMap((s) => s.votes.map((v) => v.issue)))];
  const { data: tasks, error } = useData("ballot-tasks-" + JSON.stringify(ids), async (signal) => {
    const result = new Map<string, Issue>();
    for (let i = 0; i < ids.length; i += 60) {
      const tasks = await all("Task?_count=60&_id=" + ids.slice(i, i + 60).join(","), signal);
      for (const t of tasks) result.set(t.id, taskToIssue(t));
    }
    return result;
  });
  const feedback = (id: string) => {
    const i = tasks?.get(id);
    return i ? (
      <>
        <Link to={"/browse/" + i.key + "?tab=ballot&round=" + round.id}>{i.key}</Link> ·{" "}
        {i.raw.businessStatus?.text || i.status} · {i.summary}
      </>
    ) : tasks ? (
      "Unavailable issue"
    ) : (
      "Loading issue…"
    );
  };
  const ctx = { round, rows, mine, access };
  const citations = new Map<string, string[]>();
  for (const s of pool)
    for (const v of s.votes)
      if (v.choice === "negative" && !v.removed) citations.set(v.issue, [...(citations.get(v.issue) || []), s.member]);
  const keys = [...citations.keys()].flatMap((id) => tasks?.get(id)?.key || []);
  const publicQuery =
    "tracker = FHIR AND specification = " +
    JSON.stringify(round.specification) +
    ' AND status IN (Submitted, Triaged, "Waiting for Input") ORDER BY updated DESC';
  return (
    <>
      {roleError && <p role="alert">Voting appointments could not be checked. {roleError}</p>}
      {error && <p role="alert">{error}</p>}
      {mine && (
        <section className="pc-box ballot-mine">
          <div className="pc-top">
            <h2>My submission</h2>
            <strong className="ballot-phase">
              {upcoming ? "Registered" : !access && mine.follows && !after ? "Checking source…" : status(current)}
            </strong>
          </div>
          <p className="muted">{capacity(mine, access)}</p>
          {upcoming && <p>Voting opens <strong><BallotTime value={round.opens} /></strong>.</p>}
          {(upcoming || voting(round, now)) && !mine.follows && !mine.votes.some((v) => !v.removed) && (
            <p>You can vote affirmative or abstain without linking an issue. To vote negative, add a negative vote to a change request. You can revise your vote until voting closes.</p>
          )}
          {mine.follows && (
            <p>
              {after ? "Copied from " : "Following "}
              {source ? person(source.member) : "unavailable representative"}
              {mine.sourceVersion ? " · source revision " + mine.sourceVersion : " · preview until cutoff"}
            </p>
          )}
          {access && !current && (
            <p role="alert">
              Your source is no longer eligible or has no returned vote. Stop following and review your choice before
              cutoff.
            </p>
          )}
          {original && (
            <p>
              At close · {status(original)} · {original.policy} · submission revision {original.returnVersion}
            </p>
          )}
          {current?.votes.map((v) => {
            const i = tasks?.get(v.issue);
            return (
              <div className="pc-entry" key={v.issue}>
                <div>
                  <strong>
                    {label(v.choice)}
                    {v.removed ? " · " + removed[v.removed] : ""}
                  </strong>{" "}
                  · {feedback(v.issue)} <small> · cited revision {v.version}</small>
                </div>
                {i && !v.removed && (
                  <div className="pc-strip">
                    <ItemButtons key={JSON.stringify([round.id, round.version, mine.id, mine.version, i.id, i.versionId])} {...ctx} issues={[i]} />
                  </div>
                )}
              </div>
            );
          })}
          <SubmissionButtons key={JSON.stringify([round.id, round.version, mine.id, mine.version])} {...ctx} />
          <div className="pc-strip">
            <Link to={viewPath(publicQuery)}>Browse open feedback for {round.specification} →</Link>
          </div>
        </section>
      )}
      <StaffButtons key={round.id + round.version} {...ctx} />
      {after && (
        <section>
          <h2>Reconciliation</h2>
          <div className="ballot-reconcile">
            <b>Issues with outstanding negatives · {citations.size}</b>
            {Array.from(citations, ([id, members]) => (
              <div key={id}>
                {feedback(id)} · {members.length} negative{members.length !== 1 ? "s" : ""}
                {staff && " · " + members.map(person).join(", ")}
              </div>
            ))}
            {!!keys.length && (
              <Link to={viewPath("key IN (" + keys.join(", ") + ")", ["key", "summary", "status"])}>
                Open outstanding issues →
              </Link>
            )}
          </div>
          <p className="muted">
            A work group decision leaves item votes intact. Voters can retract unresolved objections or withdraw
            disposed negatives until reconciliation is locked.
          </p>
          <div className="ballot-tallies">
            {frozen.length === pool.length ? (
              <Tally title="At close" round={round} pool={frozen} />
            ) : (
              <p role="alert">Close records are incomplete.</p>
            )}
            <Tally title="After adjustments" round={round} pool={pool} />
          </div>
          <p className="muted">
            Demo calculations only · {frozen[0]?.policy || round.schedule?.policy}. Approval excludes abstentions and no
            returns. Membership composition and exceptions require staff review.
          </p>
        </section>
      )}
      {staff && (
        <details>
          <summary>Voting pool · {pool.length} registrations</summary>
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
                {pool.map((s) => {
                  const original = frozen.find((f) => f.id === s.id + "-close");
                  const leader = pool.find((t) => t.id === s.follows);
                  const projected = effectiveSubmission(s, rows);
                  return (
                    <tr key={s.id}>
                      <td>
                        {person(s.member)}
                        <small>{capacity(s)}</small>
                      </td>
                      <td>
                        {original ? (
                          <>
                            {status(original)}
                            <small>Revision {original.returnVersion}</small>
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>
                        {status(projected)}
                        {leader && (
                          <small>
                            {original ? "Copied from " : "Following "}
                            {person(leader.member)} {original?.sourceVersion && " · revision " + original.sourceVersion}
                          </small>
                        )}
                      </td>
                      <td>
                        {projected?.votes.map((v) => (
                          <div key={v.issue}>
                            {feedback(v.issue)} · {label(v.choice)}
                            {v.removed && " · " + removed[v.removed]}
                          </div>
                        ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </>
  );
}
