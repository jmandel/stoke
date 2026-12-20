import { DialogCancel } from "../ui/Dialog";
import { prepareCompiler } from "#sdc-compiler";
import { useEffect, useState } from "react";
import type { FillState, QuestionnaireResponse } from "../../src/forms/model";
import { taskToIssue, type Issue, type Transition, type Tracker } from "../../src/model";
import { restriction } from "../../src/workflow/access";
import { checkGuard } from "../../src/workflow/engine";
import { pollBlock } from "../../src/workflow/poll";
import { read } from "../api";
import { Link, useWorkspace } from "../workspace";
import {
  batchAction,
  effectiveAnswers,
  failure,
  batchPlan,
  receipt,
  revisionChanges,
  rowOverrides,
  sharedQuestionnaire,
  stageUnchanged,
  type Progress,
  type Shared,
} from "./batchModel";
import { loadMotion } from "./MotionEvidence";
import { Form } from "./Form";
import { Sheet } from "./tools";
import { transition } from "./transition";
import { useDirectory } from "./useDirectory";
import { populateDecision, type DecisionForm } from "./workflowDecisions";
import { Answers, WorkflowForm } from "./WorkflowForm";

type Row = Progress & {
  issue: Issue;
  tracker: Tracker;
  move?: Transition;
  form?: DecisionForm;
  draft?: QuestionnaireResponse;
  overrides?: FillState;
};
type Props = { items: Issue[]; move?: Transition; close: () => void; finish: () => void };

export function BatchTransition({ items, move, close, finish }: Props) {
  const d = useDirectory();
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, wait] = useState("Loading forms…");
  const [error, fail] = useState("");
  const [person, setPerson] = useState<any>();
  const [shared, share] = useState<Shared & { motionKeys?: Set<string> }>();
  function sharedFor(issue: Issue) {
    return shared?.motionKeys && !shared.motionKeys.has(issue.key) ? undefined : shared;
  }
  const [editing, edit] = useState<Row>();
  const [unapplied, setUnapplied] = useState(false);
  const [reset, setReset] = useState(0);
  const completed = rows.filter((r) => r.saved).length;
  const withdrawnCount = rows.filter((r) => r.withdrawn).length;
  const skippedCount = rows.filter((r) => r.skipped).length;

  const context = (i: Issue) => ({ issue: i.raw, user: person, space: d.spaces.find((s) => s.id === i.space)?.raw });
  const { remaining, ready, checked, missing } = batchPlan(rows, (row) => context(row.issue), unapplied);
  const hasUnsaved = unapplied || (remaining.length > 0 && !!(shared || rows.some((r) => r.overrides || r.withdrawn)));
  const eligible = remaining.filter((r) => r.form && !r.conflict);
  // Retain previously shared fields if a withdrawal leaves only one
  // applicable row. Newly populated forms must still match the schema.
  const schemas = eligible.map((r) => r.form!.q);
  const common = sharedQuestionnaire(shared ? [...schemas, shared.q] : schemas);
  function patch(row: Row, change: Partial<Row>) {
    setRows((old) => old.map((r) => (r.issue.id === row.issue.id ? { ...r, ...change } : r)));
  }
  async function load(issue: Issue, signal: AbortSignal): Promise<Row> {
    const tracker = d.trackers.find((t) => t.id === issue.tracker)!;
    const action = batchAction(tracker, issue, move);
    const row = { issue, tracker, move: action };
    if (!action) return { ...row, skipped: move ? "Action unavailable" : "No proposed action" };
    const blocked =
      checkGuard(action, issue) ||
      pollBlock(issue, action.code, Date.now()) ||
      (!issue.placement &&
        restriction(
          action,
          d.spaces.find((s) => s.id === issue.space),
          d.me,
          tracker.key,
          issue,
        ));
    if (blocked) return { ...row, skipped: blocked };
    if (!issue.versionId) throw Error("Missing issue revision.");
    const form = await populateDecision(issue, action, signal);
    await prepareCompiler(form.q);
    return { ...row, form };
  }
  function stage(row: Row, answers?: Shared, user = person) {
    const draft = effectiveAnswers(row.form!, answers, row.overrides, { ...context(row.issue), user });
    return { ...row, draft: { ...draft, authored: new Date().toISOString() }, checked: undefined, error: undefined };
  }
  // Freeze selected revisions until the user explicitly reviews a conflict.
  // BulkEditor remounts this component on account changes.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function start() {
      if (!d.me) throw Error("Choose an account first.");
      const user = await read("Practitioner/" + d.me, signal);
      const loaded: Row[] = [];
      // Keep network concurrency bounded while retaining selection order.
      for (let offset = 0; offset < items.length; offset += 4) {
        const chunk = await Promise.all(
          items.slice(offset, offset + 4).map(async (issue) => {
            signal.throwIfAborted();
            try {
              const row = await load(issue, signal);
              return row.form ? stage(row, undefined, user) : row;
            } catch (e: any) {
              return { issue, tracker: d.trackers.find((t) => t.id === issue.tracker)!, ...failure(e) };
            }
          }),
        );
        loaded.push(...chunk);
      }
      if (!signal.aborted) {
        setPerson(user);
        setRows(loaded);
      }
    }
    start()
      .catch((e) => {
        if (!signal.aborted) fail(e.message);
      })
      .finally(() => {
        if (!signal.aborted) wait("");
      });
    return () => controller.abort();
  }, []);
  async function review(row: Row) {
    if (row.form && !row.conflict) return edit(row.withdrawn ? stage(row, sharedFor(row.issue)) : row);
    wait("Loading current form…");
    try {
      const prior = row.issue;
      const current = row.conflict ? taskToIssue(await read("Task/" + prior.id)) : prior;
      if (current.id !== prior.id || current.key !== prior.key || current.tracker !== prior.tracker)
        throw Error("Could not confirm the current issue.");
      const fresh = await load(current, new AbortController().signal);
      if (!fresh.form) throw Error(fresh.skipped);
      edit(stage(fresh, sharedFor(current)));
    } catch (e: any) {
      patch(row, { ...failure(e), conflict: row.conflict || failure(e).conflict });
    } finally {
      wait("");
    }
  }
  async function run(preview: boolean) {
    if (!ready || busy || !d.me || (!preview && !checked)) return;
    wait(preview ? "Checking revisions, permissions and answers…" : "Saving…");
    try {
      for (const row of remaining) {
        if (d.me !== useWorkspace.getState().me) break;
        patch(row, { checked: undefined, error: undefined });
        try {
          const result = await transition(row.issue, row.move!, row.draft!, preview);
          patch(row, receipt(row.issue, result, preview));
        } catch (e: any) {
          patch(row, failure(e));
        }
      }
    } finally {
      wait("");
    }
  }
  function leave() {
    if (busy && rows.length) return;
    if (completed) finish();
    else close();
  }
  const prior = rows.find((r) => r.issue.id === editing?.issue.id);
  const source = eligible.find((r) => r.form?.q.item?.some((i) => i.linkId === "vote")) ?? eligible[0];
  const sheetTitle = `${move?.name ?? "Apply each issue’s proposed action"} · ${items.length} ${items.length === 1 ? "issue" : "issues"}`;
  const statusSummary = [
    completed && completed + " saved",
    withdrawnCount && withdrawnCount + " withdrawn",
    skippedCount && skippedCount + " skipped",
    remaining.length && remaining.length + " pending",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Sheet
      className="iq-form-sheet"
      title={sheetTitle}
      key={editing ? "edit-" + editing.issue.id : "batch"}
      close={editing ? () => edit(undefined) : leave}
      width={680}
      busy={!!busy && !!rows.length}
      dirty={editing ? undefined : hasUnsaved}
      protectBackdrop
    >
      {editing && prior ? (
        <>
          <h3>
            {editing.issue.key} · {editing.move!.name}
          </h3>
          <p>{editing.issue.summary}</p>
          {prior.conflict && (
            <div className="iq-proposal-note">
              <strong>
                Review v{prior.issue.versionId} → v{editing.issue.versionId}
              </strong>
              <p>{revisionChanges(prior.issue, editing.issue, editing.tracker)}</p>
              <Link to={"/browse/" + editing.issue.key} target="_blank">
                Open current issue ↗
              </Link>
              <p>Review the new defaults and re-enter any overrides before staging.</p>
              {prior.draft && (
                <details>
                  <summary>Previously staged answers</summary>
                  <Answers response={prior.draft} />
                </details>
              )}
            </div>
          )}
          <WorkflowForm
            issue={editing.issue}
            tracker={editing.tracker}
            space={d.spaces.find((s) => s.id === editing.issue.space)}
            move={editing.move!}
            decision={editing.form!}
            done={() => {}}
            staged={editing.draft}
            stage={(draft) => {
              const base = effectiveAnswers(editing.form!, sharedFor(editing.issue), undefined, context(editing.issue));
              patch(prior, {
                ...editing,
                draft,
                overrides: rowOverrides(editing.form!.q, base, draft),
                checked: undefined,
                conflict: false,
                error: undefined,
                withdrawn: false,
              });
              edit(undefined);
            }}
          />
        </>
      ) : (
        <>
          {(busy || statusSummary) && <p role="status">{busy || statusSummary}</p>}
          {error && <p role="alert">{error}</p>}
          {!!common.item?.length && source && (
            <section className="iq-shared" inert={!!busy}>
              <h3>Shared answers</h3>
              <p className="muted">
                Apply answers to all {eligible.length} eligible {eligible.length === 1 ? "issue" : "issues"}. Blank fields keep each issue’s defaults.
              </p>
              {common.item.some((i) => i.linkId === "vote") && (
                <p className="muted">Motion lookup uses {source.issue.key}. Withdraw any issues outside the motion first.</p>
              )}
              {unapplied && (
                <p role="status">
                  Apply shared answers before changing rows or checking the batch.{" "}
                  <button className="button small" disabled={!!busy} onClick={() => {
                    setReset(reset + 1);
                    setUnapplied(false);
                  }}>Discard unapplied edits</button>
                </p>
              )}
              <Form
                key={reset}
                onEdit={() => setUnapplied(true)}
                questionnaire={common}
                response={shared?.qr ?? { resourceType: "QuestionnaireResponse", status: "in-progress" }}
                tracker={source.tracker}
                context={context(source.issue)}
                allowIncomplete
                submitLabel={shared ? "Update shared answers" : "Apply shared answers"}
                onSubmit={async (qr) => {
                  if (busy) return;
                  wait("Applying shared answers…");
                  try {
                    const note = qr.item?.find((i) => i.linkId === "note")?.answer?.[0]?.valueString ?? "";
                    let motionKeys: Set<string> | undefined;
                    for (const match of note.matchAll(/\[Carried motion\]\((\/pages\/[^)]+)\)/g)) {
                      const { motion } = await loadMotion(match[1], source.issue.key);
                      motionKeys = new Set(eligible.map((r) => r.issue.key));
                      const outside = eligible
                        .map((r) => r.issue.key)
                        .filter((key) => motion.withdrawn.includes(key) || !motion.issues.includes(key));
                      if (outside.length)
                        throw Error("Withdraw issues outside this motion before applying its citation: " + outside.join(", "));
                    }
                    const next = { q: common, qr, motionKeys };
                    setRows(stageUnchanged(eligible, (row) => stage(row, next)));
                    share(next);
                    setUnapplied(false);
                  } finally {
                    wait("");
                  }
                }}
              />
            </section>
          )}
          <p className="muted">Each issue saves separately. The server checks revisions and permissions again on submit.</p>
          <div className="iq-batch">
            {rows.map((row) => {
              const i = row.issue;
              const missingAnswers = missing.has(row);
              return (
                <section key={i.id}>
                  <div className="iq-line">
                    <b>{i.key}</b>
                    <small>v{i.versionId}</small>
                    <span className="iq-spacer">{row.move?.name}</span>
                    {row.saved ? (
                      <Link to={"/browse/" + i.key + "?revision=Task/" + i.id + "/_history/" + row.saved} target="_blank">
                        Saved · v{row.saved}
                      </Link>
                    ) : row.skipped ? null : (
                      <>
                        <button className="button quiet small" disabled={!!busy || unapplied} onClick={() => review(row)}>
                          {row.withdrawn ? "Restore to batch" : row.conflict ? "Review latest" : row.form ? "Revise" : "Retry"}
                        </button>
                        {!row.withdrawn && (
                          <button
                            className="button quiet small"
                            disabled={!!busy || unapplied}
                            onClick={() => patch(row, { withdrawn: true, checked: undefined })}
                          >
                            Withdraw
                          </button>
                        )}
                      </>
                    )}
                  </div>
                  <div>{i.summary}</div>
                  {row.skipped ? (
                    <small>Skipped · {row.skipped}</small>
                  ) : row.withdrawn ? (
                    <small>Withdrawn · No change</small>
                  ) : row.checked ? (
                    <p>{row.checked}</p>
                  ) : missingAnswers ? (
                    <small className="iq-needs-input">Needs answers</small>
                  ) : null}
                  {row.error && <p role="alert">{row.error}</p>}
                  {row.draft && !missingAnswers && (
                    <details>
                      <summary>Review answers</summary>
                      <Answers response={row.draft} />
                    </details>
                  )}
                </section>
              );
            })}
          </div>
          <div className="iq-actions">
            <DialogCancel disabled={!!busy}>{completed ? "Finish" : "Cancel"}</DialogCancel>
            {!!remaining.length && (
              <button className="button primary" disabled={!!busy || !ready} onClick={() => run(!checked)}>
                {checked ? "Submit " + remaining.length : "Check changes"}
              </button>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}
