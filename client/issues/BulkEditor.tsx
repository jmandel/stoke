import { useState } from "react";
import { buildTaskPatch } from "../../src/issueJsonPatch";
import { PRIORITIES, transitionsFrom, type Issue } from "../../src/model";
import { JSON_PATCH_TYPE } from "../../src/patch";
import { checkGuard } from "../../src/workflow/engine";
import { pollBlock } from "../../src/workflow/poll";
import { read, write } from "../api";
import { useSnapshot } from "../useData";
import { notify } from "../workspace";
import { BatchTransition } from "./BatchTransition";
import { canEditIssue, governingSpace, workflowRestriction } from "./issueAccess";
import { completeSelection, isProjection } from "./listing";
import { PersonInput } from "./PersonInput";
import { Sheet } from "./tools";
import { guard } from "./transition";
import { useDirectory } from "./useDirectory";

type BulkProps = { items: Issue[]; close: () => void; finish: () => void };

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function Bulk(props: BulkProps) {
  const { items, close } = props;
  const projected = items.some(isProjection);
  const key = projected ? JSON.stringify(items.map((i) => [i.id, i.versionId])) : "";
  const { data, error } = useSnapshot(key, (signal) => completeSelection(items, (path) => read(path, signal)));
  const complete = projected ? data : items;
  const trackers = useDirectory().trackers;
  const warning = complete?.some((i) => !trackers.some((t) => t.id === i.tracker))
    ? "A selected tracker is unavailable."
    : undefined;
  if (complete?.length && !warning) return <BulkEditor {...props} items={complete} />;
  return (
    <Sheet title={`Review ${items.length} ${items.length === 1 ? "issue" : "issues"}`} close={close} width={580}>
      {warning ? <p>{warning}</p> : error ? <p role="alert">{error}</p> : <p role="status">Loading selected revisions…</p>}
    </Sheet>
  );
}

function BulkEditor({ items, close, finish }: BulkProps) {
  const d = useDirectory();
  const tracker = (i: Issue) => d.trackers.find((t) => t.id === i.tracker)!;
  const canEditAll = items.every((i) => canEditIssue(governingSpace(d.spaces, i), tracker(i), d.me, i));
  const [mode, choose] = useState(canEditAll ? "label" : "proposed"),
    [value, set] = useState(""),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const [review, inspect] = useState(false);
  const t = tracker(items[0]);
  const moves = items.every((i) => i.tracker === t.id)
    ? transitionsFrom(t, items[0].status, items[0].type).filter((m) =>
        items.every(
          (i) =>
            !checkGuard(m, i) &&
            !pollBlock(i, m.code, Date.now()) &&
            transitionsFrom(t, i.status, i.type).some((o) => o.code === m.code),
        ),
      )
    : [];
  const move = moves.find((m) => mode === "tx/" + m.code);
  const batch = move || mode === "proposed";
  const blocked = move ? items.filter((i) => workflowRestriction(d.spaces, i, move, d.me, t)) : [];
  const person = value.trim()
    ? d.users.get(value) || [...d.users.values()].find((u) => u.name === value || u.login === value)
    : undefined;
  const ready = mode === "priority" ? !!value : mode === "assignee" ? !value || !!person : !!value.trim();
  async function apply() {
    if (!["label", "priority", "assignee"].includes(mode) || !canEditAll || batch || !ready || !d.me || busy) return;
    wait(true);
    try {
      const entry = items.flatMap((i) => {
        const next: Issue =
          mode === "label"
            ? { ...i, labels: [...new Set([...i.labels, value.trim()])] }
            : mode === "priority"
              ? { ...i, priority: value as Issue["priority"] }
              : { ...i, assignee: person?.id };
        const ops = buildTaskPatch(i, next, tracker(i));
        if (!ops.length) return [];
        return [
          {
            resource: {
              resourceType: "Binary",
              contentType: JSON_PATCH_TYPE,
              data: toBase64(JSON.stringify(ops)),
            },
            request: { method: "PATCH", url: "Task/" + i.id, ifMatch: guard(i)["If-Match"] },
          },
        ];
      });
      if (entry.length) {
        await write("POST", "", { resourceType: "Bundle", type: "transaction", entry });
        notify(`Updated ${entry.length} ${entry.length === 1 ? "issue" : "issues"}`);
      } else {
        notify("No changes needed");
      }
      finish();
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  const operation = mode === "label" ? "Add label" : mode === "priority" ? "Set priority" : "Assign to";
  const preview =
    mode === "assignee"
      ? person?.name || "Unassigned"
      : mode === "priority"
        ? PRIORITIES.find((p) => p.id === value)?.name
        : value;
  if (batch && review) return <BatchTransition key={d.me} items={items} move={move} close={() => inspect(false)} finish={finish} />;
  return (
    <Sheet className="iq-filter-sheet" title={`Review ${items.length} ${items.length === 1 ? "issue" : "issues"}`} close={() => !busy && close()} width={580}>
      <div className="iq-editor">
        {review ? (
          <p>
            {operation} · <b>{preview}</b>. All revisions and permissions are checked in one transaction.
          </p>
        ) : (
          <>
            <select
              className="input"
              aria-label="Bulk action"
              value={mode}
              onChange={(e) => {
                choose(e.target.value);
                set("");
              }}
            >
              {canEditAll && (
                <>
                  <option value="label">Add label</option>
                  <option value="priority">Set priority</option>
                  <option value="assignee">Assign</option>
                </>
              )}
              <option value="proposed">Apply each issue's proposed action</option>
              {moves.length > 0 && (
                <optgroup label="Shared transitions">
                  {moves.map((m) => (
                    <option key={m.code} value={"tx/" + m.code}>
                      {m.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            {batch ? (
              <p>Review proposed changes and shared answers before submitting.</p>
            ) : mode === "label" ? (
              <input className="input" placeholder="Label" value={value} onChange={(e) => set(e.target.value)} />
            ) : mode === "priority" ? (
              <select className="input" aria-label="New priority" value={value} onChange={(e) => set(e.target.value)}>
                <option value="">Select…</option>
                {PRIORITIES.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            ) : (
              <PersonInput value={value} set={set} />
            )}
          </>
        )}
        {!!blocked.length && (
          <p role="alert">
            Your current role does not allow this action on {blocked.map((i) => i.key).join(", ")}
            {blocked.length < items.length ? " (they will be skipped in review)" : ""}. The server checks each issue again at submission.
          </p>
        )}
        <div className="iq-list">
          {items.map((i) => (
            <div key={i.id} className="iq-line">
              <b>{i.key}</b>
              <span className="iq-spacer">{i.summary}</span>
              <small>v{i.versionId}</small>
            </div>
          ))}
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="iq-actions">
          {review ? (
            <>
              <button className="button quiet" disabled={busy} onClick={() => inspect(false)}>
                Back
              </button>
              <button className="button primary" disabled={busy || !ready} onClick={apply}>
                Apply to {items.length}
              </button>
            </>
          ) : (
            <button
              className="button primary"
              disabled={!d.me || (batch ? blocked.length === items.length : !ready)}
              onClick={() => inspect(true)}
            >
              {batch ? "Review forms" : "Preview edit"}
            </button>
          )}
        </div>
      </div>
    </Sheet>
  );
}
