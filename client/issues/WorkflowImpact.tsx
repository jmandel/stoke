import { Link } from "../workspace";
import { useEffect, useState } from "react";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { joinTrackers, TRACKERS_QUERY, type Tracker } from "../../src/model";
import { onNotice, useLive, watchKind } from "../../src/live/client";
import { read } from "../api";
import { scanAll } from "../../src/scan";
import { useData } from "../useData";
import { loadImpact, previewRemoval, type Impact } from "./WorkflowImpact.model";

async function inspect(t: Tracker, signal: AbortSignal) {
  const { trackers, workflows } = joinTrackers(await scanAll(TRACKERS_QUERY, (path) => read(path, signal)));
  const wf = workflows.find((w) => w.id === t.workflow);
  if (!wf || !trackers.some((tr) => tr.id === t.id && tr.workflow === t.workflow))
    throw Error("The tracker binding changed. Reload this issue to inspect its current workflow.");
  return loadImpact(wf, trackers, (path) => read(path, signal), signal);
}

export function WorkflowImpact({ tracker }: { tracker: Tracker }) {
  const [revision, set] = useState(0);
  const refresh = () => set((v) => v + 1);
  useLive({ object: "Basic/" + tracker.workflow }, refresh, refresh, 15000);
  useEffect(() => {
    const off = watchKind("issue");
    let timer: number | undefined;
    const stop = onNotice((n) => {
      if (n.slot !== "kind" || !n.focus.some((ref) => ref.startsWith("Task/")) || timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        refresh();
      }, 3000);
    });
    return () => {
      clearTimeout(timer);
      stop();
      off();
    };
  }, []);
  const { data, error } = useData(
    "impact:" + tracker.workflow + ":" + tracker.id,
    async (signal) => ({ impact: await inspect(tracker, signal), revision }),
    String(revision),
  );
  if (error)
    return (
      <div className="impact-message">
        <p role="alert">{error}</p>
        <button className="button" onClick={refresh}>
          Retry
        </button>
      </div>
    );
  if (!data)
    return (
      <p className="impact-message" role="status">
        Counting issues in each state…
      </p>
    );
  return (
    <Preview
      key={data.impact.workflow.id + "-" + data.impact.workflow.versionId}
      impact={data.impact}
      refresh={refresh}
      busy={data.revision !== revision}
    />
  );
}

const fmt = (n: number) => n.toLocaleString();
function Preview({ impact, refresh, busy }: { impact: Impact; refresh: () => void; busy: boolean }) {
  const [selected, select] = useState(new Set<string>());
  const { moves, mappings, transitions, overLimit, all } = previewRemoval(impact, selected);
  function toggle(code: string) {
    const next = new Set(selected);
    if (!next.delete(code)) next.add(code);
    select(next);
  }
  return (
    <>
      <div className="impact-top">
        <div>
          <strong>{impact.trackers.join(", ")}</strong> · {fmt(impact.total)} {impact.total === 1 ? "issue" : "issues"} · All issue types
        </div>
        <button className="button quiet small" aria-busy={busy} disabled={busy} onClick={refresh}>
          <RefreshCw /> Refresh
        </button>
      </div>
      <p className="impact-note">
        Select states to preview removal. Renaming a state without changing its code keeps issues in place.
        {impact.workflow.source && " This imported workflow is read-only."}
        {" "}<Link to={"/issues/workflows/"+impact.workflow.id}>{impact.workflow.source?"Inspect roles and versions":"Edit workflow"}</Link>
      </p>
      <div className="iq-map impact-table" role="region" aria-label="Issues by workflow state" tabIndex={0}>
        <table aria-label="State removal preview">
          <thead>
            <tr>
              <th scope="col">State</th>
              <th scope="col">Issues</th>
            </tr>
          </thead>
          <tbody>
            {impact.rows.map((row) => (
              <tr key={row.code} className={selected.has(row.code) ? "impact-picked" : ""}>
                <th scope="row">
                  <label>
                    <input
                      type="checkbox"
                      checked={selected.has(row.code)}
                      onChange={() => toggle(row.code)}
                      aria-label={"Preview removing " + row.name}
                    />
                    <span>
                      {row.name}
                      <small className="mono">{row.code}</small>
                    </span>
                  </label>
                </th>
                <td>
                  {row.counts.map((c) => {
                    const name = (row.counts.length > 1 ? c.tracker + " · " : "") + fmt(c.count);
                    return c.url ? (
                      <a
                        key={c.tracker}
                        href={c.url}
                        rel="noopener"
                        target="_blank"
                        aria-label={
                          "Open " + fmt(c.count) + " " + c.tracker + (c.count === 1 ? " issue in " : " issues in ") + row.name + " in a new tab"
                        }
                      >
                        {name}
                        <ArrowUpRight />
                      </a>
                    ) : (
                      <span key={c.tracker}>{name}</span>
                    );
                  })}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="impact-summary">
        <div role="status" aria-live="polite">
          <strong>
            {fmt(moves)} {moves === 1 ? "issue" : "issues"} to move
          </strong>{" "}
          · {mappings} {mappings === 1 ? "state needs" : "states need"} mapping · {transitions.length}{" "}
          {transitions.length === 1 ? "transition" : "transitions"} to review
          <div>
            {all
              ? "A workflow must retain at least one state."
              : overLimit
                ? "Over the 2,000-issue limit. Move issues in smaller steps first."
                : "Preview only. No issues or workflow settings will change."}
          </div>
        </div>
        <button className="button small" disabled={!selected.size} onClick={() => select(new Set())}>
          Clear
        </button>
      </div>
    </>
  );
}
