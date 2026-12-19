import { ArrowRight, ExternalLink, FileText } from "lucide-react";
import { useState } from "react";
import { questions, type Questionnaire } from "../../src/forms/model";
import {
  appliesToType,
  createTransitions,
  startState,
  stateName,
  supportsState,
  transitionsFrom,
  typeName,
  type Issue,
  type Tracker,
  type Transition,
} from "../../src/model";
import { WorkflowImpact } from "./WorkflowImpact";

import { State } from "./Issues";
import { Sheet } from "./tools";

import { decisionLabel, type WorkflowActions } from "./workflowDecisions";
export function WorkflowMap({
  issue: i,
  tracker: t,
  actions,
  close,
}: {
  tracker: Tracker;
  issue?: Issue;
  close: () => void;
  actions?: WorkflowActions;
}) {
  const [focus, select] = useState(i?.status ?? startState(t) ?? ""),
    [example, preview] = useState<Transition>(),
    [selectedType, setType] = useState("");
  const type = i?.type ?? (selectedType || undefined);
  const [view, setView] = useState<"actions" | "diagram" | "matrix" | "impact">(i ? "actions" : "diagram"),
    [destination, limit] = useState("");
  const inspecting = example && actions?.form(example);
  const states = t.states.filter((s) => !type || s.code === i?.status || supportsState(t, s.code, type));
  const groups = [{ name: "Creation", code: "" }, ...states];
  const all = focus === "*";
  const from = (code: string) => (code ? transitionsFrom(t, code, type) : createTransitions(t, type));
  const rows = groups
    .filter((s) => all || focus === s.code)
    .flatMap((s) =>
      from(s.code)
        .filter((m) => !destination || destination === m.to)
        .map((move) => ({ s, move })),
    );
  function selectSource(code: string, to = "") {
    select(code);
    limit(to);
    setView("actions");
  }
  return (
    <Sheet
      className="iq-workflow"
      title={i && t.types.length > 1 ? t.workflowName + " · " + typeName(t, i.type) : t.workflowName}
      width={960}
      close={close}
    >
      <div className="iq-line iq-view-choice">
        <strong className="mono">{i?.key ?? t.key}</strong>
        {i ? (
          <State i={i} />
        ) : (
          t.types.length > 1 &&
          view !== "impact" && (
            <select
              aria-label="Issue type"
              value={selectedType}
              onChange={(e) => {
                setType(e.target.value);
                select(createTransitions(t, e.target.value || undefined)[0]?.to ?? "");
                limit("");
              }}
            >
              <option value="">All issue types</option>
              {t.types.map((y) => (
                <option key={y.code} value={y.code}>
                  {y.name}
                </option>
              ))}
            </select>
          )
        )}
        <span className="iq-spacer" />
        <small>
          {view === "impact" ? t.states.length : states.length} states ·{" "}
          {view === "impact" ? t.transitions.length : t.transitions.filter((m) => appliesToType(m, type)).length} transitions
        </small>
        <div className="iq-states">
          <button aria-pressed={view === "actions"} onClick={() => setView("actions")}>
            Actions
          </button>
          <button
            aria-pressed={view === "diagram"}
            onClick={() => {
              if (all) select(i?.status ?? createTransitions(t, type)[0]?.to ?? "");
              limit("");
              setView("diagram");
            }}
          >
            Diagram
          </button>
          <button aria-pressed={view === "matrix"} onClick={() => setView("matrix")}>
            Matrix
          </button>
          <button aria-pressed={view === "impact"} onClick={() => setView("impact")}>
            Impact
          </button>
        </div>
      </div>
      {view === "impact" ? (
        <WorkflowImpact tracker={t} />
      ) : view === "matrix" ? (
        <>
          <p className="muted">
            Rows show the source, columns show the destination. Choose a count to inspect actions. The diagonal shows actions that keep
            the same state.
          </p>
          <div className="iq-map iq-matrix">
            <table style={{ minWidth: 190 + states.length * 46 }} aria-label="Transitions by source and destination">
              <colgroup>
                <col style={{ width: 190 }} />
                {states.map((s) => (
                  <col key={s.code} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">From ↓ · To →</th>
                  {states.map((s, n) => (
                    <th scope="col" key={s.code} title={s.name} aria-label={s.name}>
                      {n + 1}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[...states, groups[0]].map((s, n) => (
                  <tr key={s.code} className={s.code === i?.status ? "iq-here" : ""}>
                    <th scope="row">
                      {s.code && <span>{n + 1}</span>}
                      {s.name}
                    </th>
                    {states.map((to) => {
                      const count = from(s.code).filter((m) => m.to === to.code).length;
                      const title = s.name + " → " + to.name + " · " + count + (count === 1 ? " action" : " actions");
                      return (
                        <td key={to.code} className={s.code === to.code ? "iq-loop" : ""}>
                          {count ? (
                            <button title={title} aria-label={title} onClick={() => selectSource(s.code, to.code)}>
                              {count}
                            </button>
                          ) : (
                            "·"
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <>
          <div className="iq-states iq-sources" aria-label="Source state">
            {view === "actions" && (
              <button aria-pressed={all} onClick={() => selectSource("*")}>
                All states
              </button>
            )}
            {groups.map((s) => (
              <button
                key={s.code}
                aria-pressed={focus === s.code}
                onClick={() => {
                  select(s.code);
                  limit("");
                }}
              >
                {s.name}
                {s.code === i?.status && <b>Current</b>}
              </button>
            ))}
          </div>
          {view === "diagram" ? (
            <div className="iq-map iq-diagram">
              <p className="muted">Follow a destination to explore its next steps. Choose an action to inspect the route.</p>
              <div className="iq-paths">
                <strong>{groups.find((s) => s.code === focus)?.name}</strong>
                <div>
                  {states.map((state) => {
                    const moves = from(focus).filter((m) => m.to === state.code);
                    return (
                      moves.length > 0 && (
                        <div className="iq-path" key={state.code}>
                          <button onClick={() => selectSource(focus, state.code)}>
                            {moves.map((m) => (
                              <span key={m.code}>{m.name}</span>
                            ))}
                          </button>
                          <ArrowRight aria-hidden />
                          <button disabled={focus === state.code} onClick={() => select(state.code)}>
                            {state.name}
                            {focus === state.code && " (same state)"}
                          </button>
                        </div>
                      )
                    );
                  })}
                  {!from(focus).length && <p>No outgoing actions from this state.</p>}
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="iq-map-help">
                {destination ? (
                  <button onClick={() => limit("")}>To {stateName(t, destination)} · Clear destination ×</button>
                ) : i ? (
                  "Choose a source state. Only available actions in the current state can run. The server rechecks on submit."
                ) : (
                  "Choose a source state to inspect its transitions. Open an issue to see which actions you can take."
                )}
              </div>
              <div key={focus + "-" + destination} className="iq-map iq-map-rows">
                <table>
                  <colgroup>
                    {(i ? [18, 28, 20, 20, 14] : [24, 32, 24, 20]).map((w, k) => (
                      <col key={k} style={{ width: w + "%" }} />
                    ))}
                  </colgroup>
                  <thead>
                    <tr>
                      <th>From</th>
                      <th>Action</th>
                      <th>To</th>
                      {i ? (
                        <>
                          <th>Your access</th>
                          <th>Form</th>
                        </>
                      ) : (
                        <th>Issue types</th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(({ s, move: m }) => {
                      const current = s.code === i?.status;
                      const form = current && actions?.form(m);
                      return (
                        <tr key={s.code + "-" + m.code} className={current ? "iq-here" : ""}>
                          <td>{s.name}</td>
                          <td>
                            {current && actions && !actions.reason(m) && i ? (
                              <button className="button small" onClick={() => actions.pick(m)}>
                                {decisionLabel(t, i, m)}
                                <ArrowRight />
                              </button>
                            ) : (
                              m.name
                            )}
                          </td>
                          <td>{stateName(t, m.to)}</td>
                          {!i ? (
                            <td>{m.issueTypes?.length ? m.issueTypes.map((code) => typeName(t, code)).join(", ") : "All"}</td>
                          ) : (
                            <>
                              <td>{current && actions ? actions.reason(m) || (form ? "Available" : "Check on open") : "—"}</td>
                              <td>
                                {!form && !(current && actions?.inspect && !actions.reason(m)) ? (
                                  "—"
                                ) : (
                                  <button
                                    className="button quiet small"
                                    title={"Inspect " + m.name + " form"}
                                    onClick={() => {
                                      preview(m);
                                      if (!form) actions?.inspect?.(m);
                                    }}
                                  >
                                    <FileText />
                                    Inspect
                                  </button>
                                )}
                              </td>
                            </>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {!rows.length && <p>No outgoing actions from this state.</p>}
              </div>
            </>
          )}
        </>
      )}
      {example && !inspecting && <p role="status">Opening {example.name}…</p>}
      {example && inspecting && <FormOutline move={example} q={inspecting.q} close={() => preview(undefined)} />}
    </Sheet>
  );
}
function FormOutline({ move: m, q, close }: { move: Transition; q: Questionnaire; close: () => void }) {
  return (
    <Sheet className="iq-inspect" title={m.name} close={close}>
      <p className="eyebrow">Questionnaire · version {q.version || 1}</p>
      <h3>{q.title}</h3>
      {q.description && <p>{q.description}</p>}
      <p className="muted">The form may hide questions based on earlier answers. An asterisk marks required questions when shown.</p>
      {questions(q).map(({ item, sections }) => (
        <div className="iq-line" key={item.linkId}>
          <span className="iq-spacer">
            {sections.length ? sections.join(" / ") + " / " : ""}
            {item.text || item.linkId}
            {item.required ? " *" : ""}
          </span>
          <small>{item.type}</small>
        </div>
      ))}
      {q.id && (
        <a className="iq-more" href={"/fhir/Questionnaire/" + q.id} target="_blank" rel="noreferrer">
          FHIR definition <ExternalLink />
        </a>
      )}
    </Sheet>
  );
}
