import { useState } from "react";
import {
  clock,
  dates,
  levels,
  states,
  type Dates,
  type Cycle,
  type Draft,
  type Listing,
} from "../../src/ballot/cycles";
import { Sheet } from "../issues/tools";
import { go, notify, useWorkspace } from "../workspace";
import { write } from "../api";

function blank(): Cycle {
  const day = (n: number) => new Date(Math.floor(Date.now() / 60000) * 60000 + n * 86400000).toISOString();
  return {
    code: "",
    name: "",
    policy: "Demo 1",
    announcement: "",
    outOfCycle: false,
    published: false,
    signup: day(0),
    cutoff: day(30),
    opens: day(30),
    ends: day(60),
    ballots: [],
  };
}
function newRow(): Draft {
  return {
    code: "",
    title: "",
    specification: "",
    version: "",
    scope: "",
    level: "STU",
    group: "",
    packageUrl: "",
    trackerUrl: "",
    state: "scheduled",
    outOfCycle: false,
    exception: "",
  };
}
const dateLabels = { signup: "Signup starts", cutoff: "Signup ends", opens: "Voting starts", ends: "Voting ends" };
function ScheduleFields({ value, change }: { value: Dates; change: (v: Dates) => void }) {
  return (
    <div className="cycle-fields">
      {(Object.keys(dateLabels) as Array<keyof Dates>).map((k) => (
        <label key={k}>
          {dateLabels[k]} (UTC)
          <input
            type="datetime-local"
            step="any"
            className="input"
            value={value[k].replace(/Z$/, "")}
            onChange={(e) =>
              change({ ...dates(value), [k]: e.target.value ? new Date(e.target.value + "Z").toISOString() : "" })
            }
          />
          {value[k] && <small className="muted">{clock(value[k])}</small>}
        </label>
      ))}
    </div>
  );
}
const fields = {
  code: "Ballot code",
  title: "Short title",
  specification: "Specification key",
  version: "Version",
  scope: "Scope",
  group: "Responsible groups",
  packageUrl: "Package URL",
  trackerUrl: "Tracker URL",
};
function BallotFields({ row, change, defaults }: { row: Draft; change: (v: Partial<Draft>) => void; defaults: Cycle }) {
  return (
    <>
      <div className="cycle-fields">
        {(Object.keys(fields) as Array<keyof typeof fields>).map((k) => (
          <label key={k}>
            {fields[k]}
            <input className="input" value={row[k]} onChange={(e) => change({ [k]: e.target.value })} />
          </label>
        ))}
        <label>
          Level
          <select className="input" value={row.level} onChange={(e) => change({ level: e.target.value })}>
            {levels.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
        </label>
        <label>
          Status
          <select
            className="input"
            value={row.state}
            onChange={(e) => change({ state: e.target.value as Draft["state"] })}
          >
            {states.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          Exception reason
          <input className="input" value={row.exception} onChange={(e) => change({ exception: e.target.value })} />
        </label>
        <label>
          <input type="checkbox" checked={row.outOfCycle} onChange={(e) => change({ outOfCycle: e.target.checked })} />{" "}
          Out of cycle
        </label>
        <label>
          <input
            type="checkbox"
            checked={!!row.dates}
            onChange={(e) => change({ dates: e.target.checked ? dates(defaults) : undefined })}
          />{" "}
          Override dates
        </label>
      </div>
      {row.dates && <ScheduleFields value={row.dates} change={(dates) => change({ dates })} />}
    </>
  );
}
type Mode = "new" | "edit" | "copy" | "amend";
export function CycleEditor({
  source,
  mode,
  ballot,
  close,
}: {
  source?: Listing;
  mode: Mode;
  ballot?: string;
  close: () => void;
}) {
  const [cycle, set] = useState<Cycle & { revision?: string }>(() => {
    if (mode === "new" || !source) return blank();
    if (mode === "copy")
      return {
        ...blank(),
        ...dates(source),
        policy: source.policy,
        outOfCycle: source.outOfCycle,
        announcement: source.announcement,
      };
    return source;
  });
  const [initial] = useState(cycle);
  const amend = mode === "amend";
  const [index, pick] = useState(
    Math.max(
      0,
      cycle.ballots.findIndex((r) => r.code === ballot),
    ),
  );
  const row = cycle.ballots[index];
  const [reason, explain] = useState("");
  const [preview, review] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  function patch(changes: Partial<Cycle>) {
    set({ ...cycle, ...changes });
  }
  function update(i: number, changes: Partial<Draft>) {
    patch({ ballots: cycle.ballots.map((b, j) => (i === j ? { ...b, ...changes } : b)) });
  }
  async function save(action: "save" | "publish" | "amend", button: HTMLButtonElement) {
    const { me, href } = useWorkspace.getState();
    wait(true);
    fail("");
    const value = amend
      ? {
          code: cycle.code,
          revision: cycle.revision,
          ballot: row.code,
          state: row.state,
          reason,
          dates: row.dates || dates(cycle),
        }
      : cycle;
    try {
      await write("POST", "Basic/$cycles", {
        resourceType: "Parameters",
        parameter: [
          { name: "action", valueCode: action },
          { name: "cycle", valueString: JSON.stringify(value) },
        ],
      });
      const current = useWorkspace.getState();
      if (current.me !== me) return;
      // Back may have closed the editor while the request was in flight.
      // Editing an existing cycle keeps the current round and list filters.
      if (button.isConnected) {
        close();
        if (current.href === href && (mode === "new" || mode === "copy"))
          go("/ballots?cycle=" + encodeURIComponent(cycle.code));
      }
      current.refresh();
      notify(action === "save" ? "Draft saved" : amend ? "Schedule amended" : "Cycle published");
    } catch (e) {
      fail((e as Error).message);
      review(false);
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet
      width={760}
      title={
        amend ? "Amend schedule" : preview ? "Review publication" : mode === "edit" ? "Edit draft" : "Create cycle"
      }
      close={close}
      busy={busy}
      dirty={cycle !== initial || !!reason}
      protectBackdrop
    >
      {preview ? (
        <>
          <strong>
            {cycle.name} · {cycle.policy}
          </strong>
          {(amend ? [row] : cycle.ballots).map((r, i) => {
            const d = r.dates || cycle;
            return (
              <div className="cycle-review" key={i}>
                <strong>
                  {r.title} · {r.code} · {r.state}
                </strong>
                <div>{amend ? reason : r.exception || "Cycle dates"}</div>
                {amend && (
                  <div>
                    Prior schedule · {source!.ballots[index].state} · Signup ends{" "}
                    {clock((source!.ballots[index].dates || cycle).cutoff)} · Voting ends{" "}
                    {clock((source!.ballots[index].dates || cycle).ends)}
                  </div>
                )}
                <div>
                  Signup · {clock(d.signup)} – {clock(d.cutoff)}
                </div>
                <div>
                  Voting · {clock(d.opens)} – {clock(d.ends)}
                </div>
                {!amend && (
                  <p>
                    Check the{" "}
                    <a
                      target="_blank"
                      rel="noreferrer"
                      href={/^https:\/\//i.test(r.packageUrl) ? r.packageUrl : undefined}
                    >
                      package
                    </a>{" "}
                    and tracker before publishing.
                  </p>
                )}
              </div>
            );
          })}
          <div className="pc-strip">
            <button className="button" disabled={busy} onClick={() => review(false)}>
              Back
            </button>
            <button
              disabled={busy}
              className="button primary"
              onClick={(e) => save(amend ? "amend" : "publish", e.currentTarget)}
            >
              {amend ? "Confirm amendment" : "Publish cycle"}
            </button>
          </div>
        </>
      ) : (
        <>
          {amend ? (
            <>
              <div className="cycle-fields">
                <label>
                  Ballot
                  <select className="input" value={index} onChange={(e) => pick(Number(e.target.value))}>
                    {cycle.ballots.map((b, i) => (
                      <option key={i} value={i}>
                        {b.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Status
                  <select
                    className="input"
                    value={row.state}
                    onChange={(e) => update(index, { state: e.target.value as Draft["state"] })}
                  >
                    {states.map((s) => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                </label>
              </div>
              <ScheduleFields value={row.dates || cycle} change={(dates) => update(index, { dates })} />
              <label>
                Public reason for the change
                <input className="input" value={reason} onChange={(e) => explain(e.target.value)} />
              </label>
            </>
          ) : (
            <>
              {mode !== "edit" && (
                <div className="pc-strip">
                  Regular cycle
                  {["January", "May", "September"].map((month, i) => {
                    const today = new Date(),
                      year = today.getFullYear() + Number(today.getMonth() > 4 * i);
                    return (
                      <button
                        className="button small"
                        key={month}
                        onClick={() =>
                          patch({ name: month + " " + year, code: year + "-" + month.slice(0, 3), outOfCycle: false })
                        }
                      >
                        {month} {year}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="cycle-fields">
                <label>
                  Cycle name
                  <input
                    placeholder="January 2027"
                    className="input"
                    value={cycle.name}
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                </label>
                <label>
                  Stable code
                  <input
                    placeholder="2027-Jan"
                    disabled={mode === "edit"}
                    className="input"
                    value={cycle.code}
                    onChange={(e) => patch({ code: e.target.value })}
                  />
                </label>
                <label>
                  Policy edition
                  <input className="input" value={cycle.policy} onChange={(e) => patch({ policy: e.target.value })} />
                </label>
                <label>
                  Announcement
                  <input
                    className="input"
                    value={cycle.announcement}
                    onChange={(e) => patch({ announcement: e.target.value })}
                  />
                </label>
              </div>
              <label>
                <input
                  type="checkbox"
                  checked={cycle.outOfCycle}
                  onChange={(e) => patch({ outOfCycle: e.target.checked })}
                />{" "}
                Out of cycle
              </label>
              <ScheduleFields value={cycle} change={patch} />
              <p>
                {cycle.ballots.filter((b) => !b.dates).length} ballots inherit these dates. Each cutoff is exclusive.
              </p>
              {cycle.ballots.map((r, i) => (
                <details key={i} open className="cycle-review">
                  <summary>
                    Ballot {i + 1} · {r.title}
                  </summary>
                  <BallotFields row={r} defaults={cycle} change={(changes) => update(i, changes)} />
                  <button
                    className="button small"
                    onClick={() => patch({ ballots: cycle.ballots.filter((_, j) => j !== i) })}
                  >
                    Remove ballot
                  </button>
                </details>
              ))}
            </>
          )}
          <div className="pc-strip">
            {!amend && (
              <>
                <button className="button" onClick={() => patch({ ballots: [...cycle.ballots, newRow()] })}>
                  Add ballot
                </button>
                <button className="button" disabled={busy} onClick={(e) => save("save", e.currentTarget)}>
                  Save draft
                </button>
              </>
            )}
            <button className="button primary" disabled={busy || !cycle.ballots.length} onClick={() => review(true)}>
              {amend ? "Review change" : "Review publication"}
            </button>
          </div>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </Sheet>
  );
}
