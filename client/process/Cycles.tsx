import { useListFilters } from "../useListFilters";
import {AgentButton} from "../Agent";
import {communityTarget} from "../../src/agent/community";
import { useState, useEffect } from "react";
import { Link, go, selectUser, useWorkspace } from "../workspace";
import { read, write } from "../api";
import { useData } from "../useData";
import { Sheet } from "../issues/tools";
import { position } from "../../src/ballot/rules";
import { BallotTime } from "./BallotTime";
import { accepting, interests, periodLabel, type Listing } from "../../src/ballot/cycles";
import type { BallotRole } from "../../src/ballot/authority";
import { BallotDetail, ImportedFeedback, useRounds, type Round, type Row } from "./Ballots";
import { OrganizationSeats } from "./OrganizationSeats";
import { CycleEditor } from "./CyclesEditor";
import { PageHeader } from "../ui/PageHeader";
import { SegmentedControl } from "../ui/SegmentedControl";

const base = "/ballots";
const route = (cycle: string, round?: string) =>
  base + "?cycle=" + encodeURIComponent(cycle) + (round ? "&round=" + encodeURIComponent(round) : "");
const capacity = (r: BallotRole) => [r.capacity, r.name].filter(Boolean).join(" · ");
type Selection = { round: Round; mine?: Row };
function Signup({
  selection,
  roles: offeredRoles,
  close,
}: {
  selection: Selection[];
  roles: BallotRole[];
  close: () => void;
}) {
  // Keep the reviewed appointment version through live directory refreshes.
  // The server will reject a changed appointment and ask the voter to review again.
  const [roles] = useState(offeredRoles);
  const leaving = !!selection[0].mine;
  const [defaults, set] = useState({ authority: roles.length === 1 ? roles[0].id : "", interest: "" });
  const [overrides, adjust] = useState<Record<string, Partial<typeof defaults>>>({});
  const [busy, wait] = useState(false);
  const [receipts, finish] = useState<string[]>();
  const me = useWorkspace((s) => s.me);
  const fields = (id?: string) => {
    const values = id ? overrides[id] : defaults;
    function change(key: keyof typeof defaults, v: string) {
      if (!id) set({ ...defaults, [key]: v });
      else adjust({ ...overrides, [id]: { ...values, [key]: v || undefined } });
    }
    return (
      <div className="cycle-fields">
        <label>
          Voting capacity
          <select
            className="input"
            value={values?.authority || ""}
            onChange={(e) => change("authority", e.target.value)}
          >
            <option value="">{id ? "Use default" : "Choose a capacity"}</option>
            {roles.map((r) => (
              <option key={r.id} value={r.id}>
                {capacity(r)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Interest class
          <select
            className="input"
            value={values?.interest || ""}
            onChange={(e) => change("interest", e.target.value)}
          >
            <option value="">{id ? "Use default" : "Choose an interest"}</option>
            {interests.map((i) => (
              <option key={i}>{i}</option>
            ))}
          </select>
        </label>
      </div>
    );
  };
  const review = selection.map(({ round, mine }) => ({
    round,
    mine,
    role: roles.find((r) => r.id === (overrides[round.id]?.authority || defaults.authority)),
    interest: overrides[round.id]?.interest || defaults.interest,
  }));
  async function save() {
    wait(true);
    const results = [];
    for (const { round, mine, role, interest } of review) {
      try {
        if (me !== useWorkspace.getState().me) throw Error("Account changed");
        const data = await write("POST", "Questionnaire/" + round.id + "/$ballot", {
          resourceType: "Parameters",
          parameter: [
            { name: "action", valueCode: mine ? "leave" : "register" },
            { name: "roundVersion", valueString: round.version },
            ...(mine
              ? [
                  { name: "registration", valueString: mine.id },
                  { name: "submissionVersion", valueString: mine.version },
                ]
              : [
                  { name: "authority", valueString: role!.id },
                  { name: "authorityVersion", valueString: role!.version },
                  { name: "interest", valueString: interest },
                ]),
          ],
        });
        results.push(
          mine
            ? "Left voting pool"
            : (data?.status === "Already registered" ? data.status : "Registered · No vote returned") +
                " · " +
                capacity(role!) +
                " · " +
                interest,
        );
      } catch (e) {
        results.push("Failed · " + (e as Error).message);
      }
    }
    finish(results);
    wait(false);
    useWorkspace.getState().refresh();
  }
  return (
    <Sheet
      title={receipts ? "Registration receipts" : leaving ? "Leave voting pool" : "Review signup"}
      close={() => {
        if (!busy) close();
      }}
      width={620}
    >
      {!receipts && !leaving && (
        <>
          <p>{selection.length > 1 ? "Choose defaults, then review each ballot." : "Review your voting capacity and interest class."} Your registration is public in this demo.</p>
          {fields()}
        </>
      )}
      {review.map(({ round, role, interest }, i) => (
        <div className="cycle-review" key={round.id}>
          <strong>{round.title}</strong>
          <div>
            {receipts
              ? receipts[i]
              : leaving
                ? "Remove this registration from the voting pool?"
                : [role ? capacity(role) : "Choose capacity", interest || "Choose interest"].join(" · ")}
          </div>
          {!receipts && !leaving && selection.length > 1 && (
            <details>
              <summary>Change for this ballot</summary>
              {fields(round.id)}
            </details>
          )}
        </div>
      ))}
      {receipts ? (
        <button className="button primary" onClick={close}>
          Done
        </button>
      ) : (
        <button
          className="button primary"
          onClick={save}
          disabled={busy || (!leaving && review.some((r) => !r.role || !r.interest))}
        >
          {busy ? "Saving…" : leaving ? "Confirm leave" : "Confirm signup"}
        </button>
      )}
    </Sheet>
  );
}

export function Cycles() {
  const me = useWorkspace((s) => s.me);
  const href = useWorkspace((s) => s.href);
  const query = new URL(href, location.origin).searchParams;
  const { data, error } = useRounds();
  const list = useData("cycles", (signal) =>
    read<{ cycles: Listing[]; roles: BallotRole[] }>("Basic/$cycles", signal),
  );
  const [editing, edit] = useState<"new" | "edit" | "amend" | "copy">();
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    // Refresh at the next boundary, including while looking at a single ballot.
    const times =
      data?.rounds.flatMap((r) =>
        [r.opens, r.ends, r.schedule?.signup, r.schedule?.cutoff]
          .map((t) => Date.parse(t || ""))
          .filter((t) => t > now),
      ) || [];
    if (!times.length) return;
    const timer = setTimeout(
      () => tick(Date.now()),
      Math.min(2147483647, Math.max(0, Math.min(...times) - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [data, now]);
  const cycles = list.data?.cycles || [];
  const selected = data?.rounds.find((r) => r.id === query.get("round"));
  const code = selected
    ? selected.schedule?.cycle || ""
    : (query.get("cycle") ??
      cycles.find(
        (c) => c.published && data?.rounds.some((r) => r.schedule?.cycle === c.code && accepting(r, now)),
      )?.code ??
      cycles[0]?.code ??
      "");
  const cycle = cycles.find((c) => c.code === code);
  const voters = list.data?.roles.filter((r) => r.code === "voter") || [];
  const staff = list.data?.roles.some((r) => r.code === "coordinator");
  const legacy = data?.rounds.some((r) => !r.schedule);
  const rounds = data?.rounds.filter((r) => (r.schedule?.cycle || "") === code) || [];
  const { text, search } = useListFilters(code);
  const filter = query.get("view") === "mine" ? "My ballots"
    : query.get("view") === "open" ? "Accepting signups" : "All ballots";
  const cyclePath = (round?: string, view = filter) =>
    route(code, round) + (view === "My ballots" ? "&view=mine" : view === "Accepting signups" ? "&view=open" : "") +
    (query.get("q") ? "&q=" + encodeURIComponent(query.get("q")!) : "");
  const [checked, select] = useState<string[]>([]);
  const [review, open] = useState<Selection[]>();
  useEffect(() => {
    select([]);
    open(undefined);
    edit(undefined);
  }, [code, query.get("round"), me]);
  const mine = (r: Round) => data?.rows.find((s) => s.round === r.id && s.member === me);
  const visible = rounds.filter(
    (r) =>
      (filter === "All ballots" || (filter === "My ballots" ? mine(r) : accepting(r, now))) &&
      [r.title, r.specification, r.schedule?.code, r.schedule?.scope, r.schedule?.group, r.schedule?.level]
        .join(" ")
        .toLowerCase()
        .includes(text.trim().toLowerCase()),
  );
  const needsVote = (r: Round) => {
    const m = mine(r);
    if (!m || m.follows) return false;
    return now >= Date.parse(r.opens) && now < Date.parse(r.ends) && position(m) === "no-vote";
  };
  const picks = rounds.filter((r) => checked.includes(r.id) && !mine(r) && accepting(r, now));
  const toVote = visible.filter((r) => needsVote(r));
  const available = visible.filter((r) => !needsVote(r) && accepting(r, now));
  const other = visible.filter((r) => !needsVote(r) && !accepting(r, now));
  const eligible = available.filter((r) => !mine(r));
  const allSelected = eligible.every((r) => checked.includes(r.id));
  const demoVoter = useWorkspace((s) => s.demoPicker && s.users.get("sim-ballot-c"));
  const failed = error || list.error;
  const showSelect = !selected && !!voters.length && eligible.length > 0;
  return (
    <article className="pc-screen ballot-screen page-frame">
      <PageHeader
        title={selected?.title || "Ballots"}
        documentTitle={selected ? `${selected.title} · Ballots · Stoke` : "Ballots · Stoke"}
        description={!selected ? "Sign up and vote here, or vote on individual issues during an open ballot." : undefined}
        actions={
          <>
            <AgentButton target={communityTarget("ballots", { cycle: code, round: selected?.id })} />
            {staff && (
              <button className="button" onClick={() => edit("new")}>
                Create cycle
              </button>
            )}
          </>
        }
      />
      {failed ? (
        <p role="alert">{failed}</p>
      ) : !data || !list.data ? (
        <div className="spinner" />
      ) : (query.has("round") && !selected) || (code && !cycle) ? (
        <p>
          Ballot or cycle unavailable. <Link to={base}>All ballots</Link>
        </p>
      ) : (
        <>
          <div className="pc-strip">
            {selected ? (
              <Link to={cyclePath()}>← {cycle?.name || "All ballots"}</Link>
            ) : (
              <>
                <select
                  className="input"
                  aria-label="Ballot cycle"
                  value={code}
                  onChange={(e) => go(route(e.target.value), true)}
                >
                  {cycles.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.name}
                      {!c.published ? " · Draft" : ""}
                    </option>
                  ))}
                  {legacy && <option value="">Unscheduled rounds</option>}
                </select>
                <strong>{rounds.filter((r) => accepting(r, now)).length} accepting signups</strong>
                {staff && cycle && (
                  <button className="button small" onClick={() => edit("copy")}>
                    Copy settings
                  </button>
                )}
              </>
            )}
            {cycle?.outOfCycle && <span className="ballot-phase">Out of cycle</span>}
            {staff && cycle?.owner === me && (
              <button className="button small" onClick={() => edit(cycle.published ? "amend" : "edit")}>
                {cycle.published ? "Amend schedule" : "Edit draft"}
              </button>
            )}
          </div>
          {cycle && !selected && cycle.announcement && (
            <p className="muted">{cycle.announcement}</p>
          )}
          {!voters.length && demoVoter && (selected ? accepting(selected, now) : available.length > 0) && (
            <div className="cycle-demo">
              <span>{me ? "This account has no voting appointment." : "Choose a voter to try signup."}</span>
              <button className="button primary small" onClick={() => selectUser(demoVoter.id)}>
                Switch to Member C
              </button>
            </div>
          )}
          {!selected && (
            <>
              <div className="pc-top">
                <SegmentedControl
                  ariaLabel="Filter ballots"
                  value={filter}
                  options={[
                    { id: "All ballots", label: "All ballots" },
                    { id: "My ballots", label: "My ballots" },
                    { id: "Accepting signups", label: "Accepting signups" },
                  ]}
                  onChange={(f) => go(cyclePath(undefined, f), true)}
                />
                <input
                  type="search"
                  className="input"
                  value={text}
                  onChange={(e) => search(e.target.value, code ? { cycle: code } : {})}
                  aria-label="Search ballots"
                  placeholder="Find a ballot"
                />
              </div>
              {((voters.length ? eligible.length : available.length) > 0 || picks.length > 0) && (
                <div className="cycle-bulk">
                  {!voters.length && <strong>Open for signup</strong>}
                  {!!voters.length && (
                    <>
                      <label>
                        <input
                          type="checkbox"
                          checked={eligible.length > 0 && allSelected}
                          ref={(el) => {
                            if (el)
                              el.indeterminate = !allSelected && eligible.some((r) => checked.includes(r.id));
                          }}
                          disabled={!eligible.length}
                          onChange={(e) =>
                            select(
                              e.target.checked
                                ? [...new Set([...checked, ...eligible.map((r) => r.id)])]
                                : checked.filter((id) => !eligible.some((r) => r.id === id)),
                            )
                          }
                        />
                        {text.trim() ? "Select all shown" : "Select all open"}
                      </label>
                      <button className="button small" disabled={!picks.length} onClick={() => select([])}>
                        Clear
                      </button>
                      <button
                        className="button primary small"
                        disabled={!picks.length}
                        onClick={() => open(picks.map((round) => ({ round })))}
                      >
                        Sign up ({picks.length})
                      </button>
                    </>
                  )}
                </div>
              )}
              {!visible.length && (
                <p>
                  {cycle && !cycle.published
                    ? cycle.ballots.length + " draft ballots. Edit the draft to review and publish."
                    : "No ballots match."}
                </p>
              )}
            </>
          )}
          {(selected ? [selected] : [...toVote, ...available, ...other]).map((r) => {
            const s = r.schedule,
              m = mine(r),
              canJoin = accepting(r, now),
              canVoteNow = needsVote(r);
            const status = periodLabel(r, now);
            return (
              <div key={r.id}>
                {!selected && r === toVote[0] && (
                  <div className="cycle-other cycle-needs-vote">
                    Needs your vote <span className="ui-badge">{toVote.length}</span>
                  </div>
                )}
                {!selected && r === available[0] && toVote.length > 0 && !voters.length && (
                  <div className="cycle-other">Open for signup</div>
                )}
                {!selected && r === other[0] && <div className="cycle-other">Other ballots</div>}
                <div className={selected ? "cycle-row cycle-detail" : showSelect ? "cycle-row has-select" : "cycle-row"}>
                  {showSelect && <div>
                    {canJoin && !m && (
                      <input
                        aria-label={"Select " + r.title}
                        type="checkbox"
                        checked={checked.includes(r.id)}
                        onChange={(e) =>
                          select(e.target.checked ? [...checked, r.id] : checked.filter((id) => id !== r.id))
                        }
                      />
                    )}
                  </div>}
                  <div>
                    {!selected && <strong><Link to={cyclePath(r.id)}>{r.title}</Link></strong>}
                    {s && (
                      <>
                        <div>
                          {s.level} · {s.version} {s.outOfCycle && " · Out of cycle"}
                        </div>
                        <div className="muted">
                          {s.scope} · {s.group}
                        </div>
                        <div className="pc-strip">
                          {/^https?:\/\//i.test(s.packageUrl || "") ? (
                            <a href={s.packageUrl} target="_blank" rel="noopener noreferrer">Package</a>
                          ) : (
                            <span>Package</span>
                          )}
                          {/^https?:\/\//i.test(s.trackerUrl || "") ? (
                            <a href={s.trackerUrl} target="_blank" rel="noopener noreferrer">Tracker</a>
                          ) : (
                            <span>Tracker</span>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                  <div>
                    <strong>{status}</strong>
                    {s?.exception && <div>{s.exception}</div>}
                    {s?.state === "scheduled" && (
                      <div className="muted">
                        {now < Date.parse(s.signup) ? <>Signup opens <BallotTime value={s.signup} /></>
                          : canJoin ? <>Signup ends <BallotTime value={s.cutoff} /></>
                          : now < Date.parse(r.opens) ? <>Voting opens <BallotTime value={r.opens} /></>
                          : <>{now < Date.parse(r.ends) ? "Voting ends" : "Voting ended"} <BallotTime value={r.ends} /></>}
                        {selected && (
                          <details className="cycle-schedule">
                            <summary>Full schedule</summary>
                            <dl>
                              {[["Signup opens", s.signup], ["Signup ends", s.cutoff],
                                ["Voting opens", r.opens], ["Voting ends", r.ends]].map(([label, value]) =>
                                <div key={label}><dt>{label}</dt><dd><BallotTime value={value} exact /></dd></div>)}
                            </dl>
                          </details>
                        )}
                      </div>
                    )}
                  </div>
                  <div>
                    {m && !selected && (
                      <>
                        <div>
                          Registered
                          {m.follows ? " · Following" : position(m) !== "no-vote" ? " · " + position(m)
                            : now >= Date.parse(r.opens) ? " · No vote returned" : ""}
                        </div>
                        <div className="muted">
                          {[
                            m.capacity,
                            voters.find((v) => v.id === m.authority)?.name || m.organization,
                            m.interest,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </>
                    )}
                    {canVoteNow && !selected ? (
                      <Link className="button primary small" to={cyclePath(r.id)}>
                        Vote now
                      </Link>
                    ) : canJoin ? (
                      m || voters.length ? (
                        <button className="button small" onClick={() => open([{ round: r, mine: m }])}>
                          {m ? "Leave" : "Sign up"}
                        </button>
                      ) : (
                        <div className="cycle-no-seat">
                          <span className="muted">Voting appointment required</span>
                          <small className="muted">
                            Ask your organization representative for a voting seat, or{" "}
                            <a href="#organization-seats">check organization seats</a> below.
                          </small>
                        </div>
                      )
                    ) : (
                      !selected && <Link to={cyclePath(r.id)}>{m ? "My submission" : "View ballot"} →</Link>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
          {selected && <BallotDetail now={now} round={selected} rows={data.rows} closed={data.closed} />}
          {editing && (
            <CycleEditor
              mode={editing}
              source={cycle}
              ballot={selected?.schedule?.code}
              close={() => edit(undefined)}
            />
          )}
          {review && (
            <Signup
              selection={review}
              roles={voters}
              close={() => {
                open(undefined);
                select([]);
              }}
            />
          )}
        </>
      )}
      <div id="organization-seats">
        <OrganizationSeats />
      </div>
      <ImportedFeedback />
    </article>
  );
}
