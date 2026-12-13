import { useState } from "react";
import { ROLES, TRACKERS_QUERY, basicToWorkflow, joinTrackers, type Workflow, type Role } from "../../src/model";
import { scanAll } from "../../src/scan";
import { instanceHistory, read, write } from "../api";
import { useSnapshot } from "../useData";
import { identify, Link, notify, useWorkspace } from "../workspace";
import { loadImpact, type Impact } from "./WorkflowImpact.model";
import { blankEdits, permitted, planWorkflow, roleNames, type Edits } from "./WorkflowEdit.model";

export function WorkflowEdit({ id }: { id: string }) {
  const [rev, refresh] = useState(0);
  const { data, error } = useSnapshot("workflow:" + id + ":" + rev, async (signal) => {
    const { trackers, workflows } = joinTrackers(await scanAll(TRACKERS_QUERY, (path) => read(path, signal)));
    const wf = workflows.find((w) => w.id === id);
    if (!wf) throw Error("Workflow not found.");
    return loadImpact(wf, trackers, (path) => read(path, signal), signal);
  });
  if (error)
    return (
      <p className="empty" role="alert">
        {error}{" "}
        <button className="button" onClick={() => refresh(rev + 1)}>
          Retry
        </button>
      </p>
    );
  if (!data) return <div className="spinner" />;
  return <Editor key={id + "-" + rev} impact={data} reload={() => refresh(rev + 1)} />;
}
function Editor({ impact, reload }: { impact: Impact; reload: () => void }) {
  const current = impact.workflow;
  const me = useWorkspace((s) => s.me);
  const [edits, set] = useState<Edits>(blankEdits);
  const [review, confirm] = useState(false);
  const [version, select] = useState("");
  const [role, act] = useState<Role>("anyone");
  const [busy, wait] = useState(false);
  const [failure, fail] = useState("");
  const [tab, show] = useState<"states" | "roles" | "history">("states");
  const history = useSnapshot(tab === "history" ? "history:" + current.id : "", async (signal) =>
    (await instanceHistory("Basic/" + current.id, signal)).filter((b) => b.id === current.id).map(basicToWorkflow),
  );
  const previous = history.data?.find((w) => w.versionId === version);
  const readonly = !!current.source || !me;
  let plan: ReturnType<typeof planWorkflow> | undefined;
  let problem = "";
  try {
    plan = planWorkflow(impact, edits, previous);
  } catch (e: any) {
    problem = e.message;
  }
  const candidate = plan?.workflow ?? current;
  const dirty = !!(edits.moves.size || edits.labels.size || edits.roles.size);
  function change<K extends keyof Edits>(kind: K, key: string, value: string | undefined) {
    const copy = new Map<string, string>(edits[kind]);
    if (value === undefined) copy.delete(key);
    else copy.set(key, value);
    set({ ...edits, [kind]: copy });
    fail("");
  }
  function switchTab(t: typeof tab) {
    show(t);
    select("");
    fail("");
  }
  async function publish() {
    if (readonly || !review || !plan || !plan.changes.length || busy) return;
    wait(true);
    fail("");
    try {
      if (!(await identify())) return;
      await write("POST", "Basic/" + current.id + "/$update-workflow", plan.body);
      notify("Workflow published");
      await useWorkspace.getState().reload();
      reload();
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  const states = new Map(current.states.map((s) => [s.code, s.name]));
  const title = (w: Workflow, k: string) => w.states.find((s) => s.code === k)?.name ?? (k === "*" ? "Any state" : k);
  return (
    <article className="wf-admin">
      <nav className="flex">
        <Link to="/issues">Issues</Link> / {impact.trackers.join(", ")} / Workflow
      </nav>
      <div className="heading">
        <h1>{current.name}</h1>
        <small>
          Version {current.versionId} · {impact.total.toLocaleString()} {impact.total === 1 ? "issue" : "issues"}
        </small>
      </div>
      {current.source ? (
        <p className="muted">Imported definition · Read only</p>
      ) : (
        !me && (
          <button className="button" onClick={() => void identify()}>
            Sign in to edit
          </button>
        )
      )}
      <div className="wf-controls">
        {review ? (
          <button className="button" disabled={busy} onClick={() => confirm(false)}>
            Back to changes
          </button>
        ) : (
          <div className="flex">
            {(["states", "roles", "history"] as const).map((t) => (
              <button
                key={t}
                className="button"
                aria-pressed={tab === t}
                disabled={dirty && t === "history"}
                onClick={() => switchTab(t)}
              >
                {t === "states" ? "States" : t === "roles" ? "Actions and roles" : "Versions"}
              </button>
            ))}
          </div>
        )}
        {!readonly && (
          <div className="flex">
            {!review && tab !== "history" && (
              <button
                className="button quiet"
                disabled={!dirty}
                onClick={() => {
                  set(blankEdits());
                  fail("");
                }}
              >
                Discard changes
              </button>
            )}
            <button
              className="button primary"
              disabled={busy || !plan?.changes.length}
              onClick={
                review
                  ? publish
                  : () => {
                      confirm(true);
                      window.scrollTo(0, 0);
                    }
              }
            >
              {busy ? "Publishing…" : review ? "Publish workflow" : "Review changes"}
            </button>
          </div>
        )}
      </div>
      {failure && (
        <p role="alert">
          {failure}{" "}
          <button className="button" onClick={reload}>
            Reload workflow
          </button>
        </p>
      )}
      {problem && <p role="alert">{problem}</p>}
      {review && plan && (
        <section className="wf-check">
          <h2>Review changes for {impact.trackers.join(", ")}</h2>
          <ul>
            {plan.changes.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
          <p>
            Publishing creates a new version. Restoring an earlier definition leaves issue history and any moved issues
            in place.
          </p>
        </section>
      )}
      {!review && tab === "history" && (
        <section>
          <h2>Version history</h2>
          {history.error ? (
            <p role="alert">{history.error}</p>
          ) : !history.data ? (
            <p>Loading versions…</p>
          ) : (
            <label>
              Definition to inspect
              <select className="input" value={version} onChange={(e) => select(e.target.value)}>
                <option value="">Current · {current.versionId}</option>
                {history.data
                  .filter((w) => w.versionId !== current.versionId)
                  .map((w) => (
                    <option key={w.versionId} value={w.versionId}>
                      Version {w.versionId} · {new Date(w.raw.meta.lastUpdated).toLocaleString()}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {previous && (
            <p>
              Review version {version} below. Restoring creates a new version and keeps issues in their current states.
            </p>
          )}
        </section>
      )}
      {!review && tab === "states" && (
        <>
          <p>
            Renaming keeps issue links and codes intact.{" "}
            {readonly ? "" : "To retire a state, choose where its issues and incoming actions should go."}
          </p>
          {impact.rows.map((row) => (
            <div key={row.code} className="wf-state wf-status">
              <div>
                <strong>{row.name}</strong> <small className="mono">{row.code}</small>
                <div className="flex">
                  {row.counts.map((c) =>
                    c.url ? (
                      <a key={c.tracker} href={c.url} target="_blank" rel="noopener">
                        {c.tracker} · {c.count.toLocaleString()}
                      </a>
                    ) : (
                      <span key={c.tracker}>
                        {c.tracker} · {c.count.toLocaleString()}
                      </span>
                    ),
                  )}
                </div>
              </div>
              {!readonly && (
                <>
                  <label>
                    Display name
                    <input
                      aria-label={"Name for " + row.code}
                      className="input"
                      disabled={edits.moves.has(row.code)}
                      value={edits.labels.get(row.code) ?? row.name}
                      onChange={(e) =>
                        change("labels", row.code, e.target.value === row.name ? undefined : e.target.value)
                      }
                    />
                  </label>
                  <label>
                    State and issues
                    <select
                      aria-label={"Destination for " + row.code}
                      className="input"
                      value={edits.moves.get(row.code) ?? ""}
                      onChange={(e) => change("moves", row.code, e.target.value || undefined)}
                    >
                      <option value="">Keep state</option>
                      {[...states]
                        .filter(([key]) => key !== row.code)
                        .map(([key, name]) => (
                          <option key={key} value={key} disabled={edits.moves.has(key)}>
                            Retire → {name}
                          </option>
                        ))}
                    </select>
                  </label>
                </>
              )}
            </div>
          ))}
        </>
      )}
      {(review || tab !== "states") && (
        <section>
          <div className="heading">
            <h2>{previous ? "Version " + version : "Actions and roles"}</h2>
            <label>
              Preview as{" "}
              <select className="input" value={role} onChange={(e) => act(e.target.value as Role)}>
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r === "anyone" ? "Non-member" : r === "members" ? "Member" : "Lead"}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="muted">
            This checks the role requirement. Issue type, state, form answers and other workflow rules still apply.
          </p>
          {(previous ?? candidate).transitions.map((t) => (
            <div className="wf-state" key={t.code}>
              <div>
                <strong>{t.name}</strong>
                <small className="mono">{t.code}</small>
              </div>
              <div>
                {t.from.map((k) => title(previous ?? candidate, k)).join(", ") || "Create"} →{" "}
                {title(previous ?? candidate, t.to)}
              </div>
              <div>
                {readonly || review || tab === "history" ? (
                  roleNames[t.who]
                ) : (
                  <select
                    className="input"
                    aria-label={"Role for " + t.code}
                    value={edits.roles.get(t.code) ?? t.who}
                    onChange={(e) =>
                      change(
                        "roles",
                        t.code,
                        e.target.value === current.transitions.find((m) => m.code === t.code)?.who
                          ? undefined
                          : e.target.value,
                      )
                    }
                  >
                    {ROLES.map((r) => (
                      <option key={r} value={r}>
                        {roleNames[r]}
                      </option>
                    ))}
                  </select>
                )}
                <small>{permitted(role, t.who) ? "Role allowed" : "Outside this role"}</small>
              </div>
            </div>
          ))}
        </section>
      )}
    </article>
  );
}
