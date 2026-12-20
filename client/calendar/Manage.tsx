import React, { useState } from "react";
import type { Call, Change, ChangeResult, Owner, Rule } from "../../src/calendar/types";
import { request } from "../api";
import { inviteKey, inviteLabel, inviteOptions } from "./lists";
import { Panel } from "./Controls";
import { add, at, clock, eastWall, eastern, localDay, nameOf, utcFromWall, zone, zoneName } from "./date";

export const repeats = {
  weekly: "Every week",
  fortnightly: "Every two weeks",
  fourweekly: "Every four weeks",
  monthly: "Monthly by weekday",
};
const actions = {
  create: "Schedule call",
  cancel: "Cancel call",
  restore: "Reinstate call",
  edit: "Edit call",
};
export type Edit = { action: Change["action"]; call: Call };
export function Manage({
  edit,
  owners,
  wgm,
  close,
  done,
}: {
  edit: Edit;
  owners: Owner[];
  wgm: string[];
  close: () => void;
  done: (c: Call) => void;
}) {
  const [call, setCall] = useState(edit.call);
  const set = (patch: Partial<Call>) => {
    setCall({ ...call, ...patch });
    setError("");
  };
  const [scope, setScope] = useState<Change["scope"]>("one");
  const initialWall = eastWall(new Date(edit.call.start));
  const [wall, setWall] = useState(initialWall);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<ChangeResult>();
  const isDirty = !!preview || wall !== initialWall || JSON.stringify(call) !== JSON.stringify(edit.call);
  const liveTime = (() => {
    try {
      const start = utcFromWall(wall);
      const sample = { ...call, start };
      const eastClock = clock(sample, false, true);
      if (zone === eastern) return `${eastClock} Eastern`;
      return `${eastClock} Eastern · ${clock(sample, false, false)} your time (${zoneName})`;
    } catch {
      return "";
    }
  })();
  const { action } = edit;
  const day = wall.split("T")[0];
  const nextWgm = wgm.filter((d) => d > day && !wgm.includes(add(d, -1))).sort()[0];
  const invites = call.invites || [];
  const available = React.useMemo(() => inviteOptions(owners, call.owner), [owners, call.owner]);
  const host = owners.find((o) => o.id === call.owner);
  const locked = !!call.series && scope !== "one";
  const recurring = action === "create" && !!call.rule;
  const cancel = action === "cancel",
    restore = action === "restore";
  const validWgm = !!nextWgm && add(nextWgm, -1) > day;
  async function submit() {
    setBusy(true);
    setError("");
    try {
      const change: Change = {
        action,
        scope,
        call: { ...call, start: utcFromWall(wall) },
        preview: !preview,
      };
      const result = await request<ChangeResult>(
        "POST",
        "/api/calendar/manage",
        preview
          ? { ...change, versions: Object.fromEntries(preview.calls.map((c) => [c.id, c.version])) }
          : change
      );
      if (!result.calls.length) throw Error("No dates would change.");
      if (preview) done(result.calls.find((c) => c.id === call.id) ?? result.calls[0]);
      else setPreview(result);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const count = preview?.calls.length;
  const verb =
    action === "cancel"
      ? "Cancel"
      : action === "restore"
      ? "Reinstate"
      : action === "create"
      ? "Schedule"
      : "Update";
  return (
    <Panel
      title={preview ? "Review changes" : actions[action]}
      close={close}
      busy={busy}
      dirty={isDirty}
      protectBackdrop
      kind="cal-tall"
      footer={
        <>
          {error && (
            <p role="alert" className="cal-error">
              {error}
            </p>
          )}
          <button
            disabled={busy}
            className="button"
            onClick={() => {
              if (preview) {
                setPreview(undefined);
                setError("");
              } else close();
            }}
          >
            {preview ? "Back" : "Discard"}
          </button>
          <button
            className={"button primary" + (preview && cancel ? " cal-danger" : "")}
            disabled={busy}
            type="submit"
            form="cal-change"
          >
            {busy
              ? "Working…"
              : preview
              ? verb + " " + count + (count === 1 ? " call" : " calls")
              : "Preview dates"}
          </button>
        </>
      }
    >
      <form
        key={preview ? "preview" : "change"}
        ref={(node) => {
          if (node && node.parentElement && node.parentElement.dataset.step !== String(!!preview)) {
            node.parentElement.dataset.step = String(!!preview);
            node.parentElement.scrollTop = 0;
          }
        }}
        id="cal-change"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <fieldset className="cal-form" disabled={busy}>
          {preview ? (
            <div>
              <h3>{call.title}</h3>
              <p className="muted">
                {host?.name} · {zoneName}
              </p>
              {!!invites.length && <p>Invited · {invites.map((i) => inviteLabel(i, owners)).join(", ")}</p>}
              {preview.warnings.map((w, i) => (
                <p key={i} className="cal-warning">
                  {w}
                </p>
              ))}
              {preview.calls.map((c, i) => (
                <div className="cal-preview" key={i}>
                  <strong>{nameOf(localDay(c), true)}</strong>
                  <span>
                    {clock(c)} – {clock(c, true)}
                  </span>
                  {c.cancelled && <b>Cancelled</b>}
                </div>
              ))}
            </div>
          ) : (
            <>
              {action !== "create" && (
                <div>
                  <strong>{call.title}</strong>
                  <p className="muted">
                    {host?.name} · {nameOf(localDay(edit.call))} · {clock(edit.call)}
                  </p>
                </div>
              )}
              {call.series && action !== "create" && (
                <label>
                  Apply to
                  <select
                    value={scope}
                    onChange={(e) => {
                      setScope(e.target.value as Change["scope"]);
                      setWall(eastWall(new Date(edit.call.start)).slice(0, 10) + "T" + wall.split("T")[1]);
                    }}
                  >
                    <option value="one">This date only</option>
                    <option value="future">This and following dates</option>
                    <option value="all">All future dates in this series</option>
                  </select>
                </label>
              )}
              {cancel && (
                <label>
                  Cancellation reason
                  <textarea
                    required
                    maxLength={512}
                    rows={3}
                    className="input"
                    value={call.reason || ""}
                    onChange={(e) => set({ reason: e.target.value })}
                  />
                </label>
              )}
              {restore && <p>Reinstate this call on its original schedule.</p>}
              {!cancel && !restore && (
                <>
                  {action === "create" && (
                    <label>
                      Host group
                      <select
                        required
                        value={call.owner}
                        onChange={(e) => {
                          const o = owners.find((o) => o.id === e.target.value)!;
                          set({
                            owner: o.id,
                            ownerName: o.name,
                            space: o.space,
                            list: "",
                            invites: [],
                          });
                        }}
                      >
                        {owners
                          .filter((o) => o.canManage)
                          .map((o) => (
                            <option key={o.id} value={o.id}>
                              {o.name}
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                  {call.series && (
                    <small>
                      {locked
                        ? "To move one date, select “This date only”. You can change the time for multiple dates."
                        : "Moving this date creates an exception to the series."}
                    </small>
                  )}
                  <label>
                    Call title
                    <input
                      className="input"
                      required
                      maxLength={256}
                      value={call.title}
                      onChange={(e) => set({ title: e.target.value })}
                    />
                  </label>
                  <div className="cal-pair">
                    <label>
                      Date · Eastern
                      <input
                        className="input"
                        type="date"
                        required
                        disabled={locked}
                        value={day}
                        onChange={(e) => setWall(e.target.value + "T" + wall.split("T")[1])}
                      />
                    </label>
                    <label>
                      Start · Eastern
                      <input
                        type="time"
                        required
                        className="input"
                        value={wall.split("T")[1]}
                        onChange={(e) => setWall(day + "T" + e.target.value)}
                      />
                    </label>
                  </div>
                  {liveTime && <small className="muted">{liveTime}</small>}
                  <div className="cal-pair">
                    <label>
                      Minutes
                      <input
                        type="number"
                        required
                        min={1}
                        max={1440}
                        className="input"
                        value={call.minutes || ""}
                        onChange={(e) => set({ minutes: Number(e.target.value) })}
                      />
                    </label>
                    <label>
                      Visibility
                      <select
                        value={call.audience}
                        onChange={(e) => set({ audience: e.target.value as Call["audience"] })}
                      >
                        <option value="public">Public</option>
                        <option value="members">Group members</option>
                        <option value="chairs">Co-chairs</option>
                      </select>
                    </label>
                  </div>
                  {action === "create" && (
                    <label>
                      Repeat
                      <select
                        value={call.rule?.frequency || ""}
                        onChange={(e) =>
                          set({
                            rule: e.target.value
                              ? {
                                  frequency: e.target.value as Rule["frequency"],
                                  until:
                                    call.rule?.until || add(day || eastWall(new Date()).slice(0, 10), 84),
                                }
                              : undefined,
                          })
                        }
                      >
                        <option value="">Once</option>
                        {Object.entries(repeats).map(([k, v]) => (
                          <option value={k} key={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {recurring && call.rule && (
                    <>
                      {call.rule.frequency === "monthly" && day && (
                        <small>
                          {
                            ["First", "Second", "Third", "Fourth", "Last"][
                              Math.floor((at(day).getDate() - 1) / 7)
                            ]
                          }{" "}
                          {at(day).toLocaleDateString("en-US", { weekday: "long" })} each month
                        </small>
                      )}
                      <div className="cal-pair">
                        <label>
                          Repeat through
                          <input
                            className="input"
                            type="date"
                            required
                            min={day}
                            value={call.rule.until}
                            onChange={(e) => set({ rule: { ...call.rule!, until: e.target.value } })}
                          />
                        </label>
                        {validWgm && (
                          <button
                            type="button"
                            className="button"
                            onClick={() => set({ rule: { ...call.rule!, until: add(nextWgm, -1) } })}
                          >
                            Until next WGM
                          </button>
                        )}
                      </div>
                    </>
                  )}
                  <label>
                    Mailing list (optional)
                    {host?.lists?.length ? (
                      <select value={call.list || ""} onChange={(e) => set({ list: e.target.value })}>
                        <option value="">No list</option>
                        {[...new Set([...host.lists, ...(call.list ? [call.list] : [])])].map((l) => (
                          <option key={l}>{l}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        maxLength={256}
                        className="input"
                        value={call.list || ""}
                        onChange={(e) => set({ list: e.target.value })}
                      />
                    )}
                  </label>
                  {!!available.length && (
                    <label>
                      Also show in
                      <select
                        value=""
                        onChange={(e) => {
                          const item = available.find((row) => inviteKey(row) === e.target.value);
                          if (item) set({ invites: [...invites, item] });
                        }}
                      >
                        <option value="">Choose another group (optional)</option>
                        {available
                          .filter((row) => !invites.some((i) => inviteKey(i) === inviteKey(row)))
                          .map((row) => (
                            <option key={inviteKey(row)} value={inviteKey(row)}>
                              {inviteLabel(row, owners)}
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                  {invites.map((i) => (
                    <div key={inviteKey(i)} className="cal-preview">
                      <span>{inviteLabel(i, owners)}</span>
                      <button
                        type="button"
                        className="cal-text"
                        aria-label={"Remove " + inviteLabel(i, owners)}
                        onClick={() => set({ invites: invites.filter((x) => x !== i) })}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                  {!!invites.length && (
                    <small>
                      Invited groups see the call on their calendars if they have access. Stoke sends no
                      email.
                    </small>
                  )}
                  <small>Demo accounts are shared. Never enter private links or passcodes.</small>
                  <label>
                    Meeting URL (HTTPS)
                    <input
                      className="input"
                      type="url"
                      pattern="https://.+"
                      placeholder="https://"
                      maxLength={2048}
                      value={call.join || ""}
                      onChange={(e) => set({ join: e.target.value })}
                    />
                  </label>
                  <label>
                    Notes
                    <textarea
                      className="input"
                      rows={3}
                      maxLength={6000}
                      value={call.notes || ""}
                      onChange={(e) => set({ notes: e.target.value })}
                    />
                  </label>
                </>
              )}
            </>
          )}
        </fieldset>
      </form>
    </Panel>
  );
}
