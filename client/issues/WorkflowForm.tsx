import { useDialog } from "../ui/Dialog";
import { ArrowRight } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { answerText, type QuestionnaireResponse } from "../../src/forms/model";
import {
  resolutionName,
  stateName,
  taskToIssue,
  transitionsFrom,
  type Issue,
  type Space,
  type Tracker,
  type Transition,
} from "../../src/model";
import { requiredRole } from "../../src/workflow/access";
import { applyTransition, definitionItems } from "../../src/workflow/engine";
import { ApiError, read } from "../api";
import { useSnapshot } from "../useData";
import { Link, useWorkspace } from "../workspace";

import { Form, questionLabel } from "./Form";
import { State } from "./Issues";
import { RevisionReview } from "./RevisionReview";

import { SYS_ISSUE_KEY } from "../../src/model";
import { groupHistory } from "./ResponsibleGroup";
import { transition } from "./transition";

import { decisionPath, isCorrectionMove, isProposal, type DecisionForm } from "./workflowDecisions";
export async function issueByKey(key: string, signal?: AbortSignal) {
  const b = await read("Task?identifier=" + encodeURIComponent(key) + "&_count=2", signal);
  const r = b.entry?.find((e: any) => e.resource.identifier?.some((id: any) => id.value === key))?.resource;
  if (!r) throw Error("Issue unavailable. Check the key or choose a different account.");
  return taskToIssue(r);
}
async function duplicateByKey(key: string) {
  const matches = await read("Task?identifier=" + encodeURIComponent(SYS_ISSUE_KEY + "|" + key) + "&_count=2");
  const resource = matches.entry?.[0]?.resource;
  if (
    matches.entry?.length !== 1 ||
    matches.link?.some((l: any) => l.relation === "next") ||
    resource?.resourceType !== "Task" ||
    !resource.id ||
    taskToIssue(resource).key !== key
  )
    throw Error("Enter the exact key of a public issue.");
  return { reference: "Task/" + resource.id };
}
export function WorkflowForm({
  issue: opened,
  decision,
  move,
  tracker,
  space,
  done,
  stage,
  staged,
}: {
  issue: Issue;
  move: Transition;
  tracker: Tracker;
  space?: Space;
  decision: DecisionForm;
  done: (i: Issue) => void;
  staged?: QuestionnaireResponse;
  stage?: (qr: QuestionnaireResponse) => void;
}) {
  const dialog = useDialog();
  const me = useWorkspace((s) => s.me);
  const [accepted, accept] = useState<Issue>();
  const [conflict, compare] = useState<Issue>();
  const issue = accepted ?? opened;
  const spaces = useWorkspace((s) => s.spaces);
  // Keep the authored instant and key together across an ambiguous retry.
  // A changed answer or a reviewed Task version is a different operation.
  const attempt = useRef<{ signature: string; key: ReturnType<typeof crypto.randomUUID>; response: QuestionnaireResponse } | null>(
    null,
  );
  const path = decisionPath(opened, move);
  const practitioner = "Practitioner/" + me;
  const { data: person, error } = useSnapshot(practitioner, (signal) => read(practitioner, signal));
  if (error) return <p role="alert">{error}</p>;
  if (!person) return <div className="spinner" />;
  const value = { ...decision, person };
  const { q } = decision;
  if (tracker.workflowKey === "fhir-feedback" && move.code === "triage") value.q = { ...q, description: undefined };
  if (isProposal(tracker, move, issue)) {
    const labels: Record<string, string> = {
      resolution: "Proposed disposition",
      resolutiondescription: "Rationale",
      "resolutiondescription-required": "Rationale",
      appliedforversion: "Proposed version",
    };
    const item = q.item?.map((i) => (labels[i.linkId] ? { ...i, text: labels[i.linkId] } : i));
    value.q = { ...q, description: undefined, item };
  }
  const feedback = tracker.workflowKey === "fhir-feedback";
  const proposal = move && isProposal(tracker, move, issue);
  const correction = move && isCorrectionMove(tracker, move, issue);
  return (
    <>
      {move && issue && !conflict && (
        <div className="iq-flow">
          <State i={issue} />
          {!(proposal || correction) && (
            <>
              <ArrowRight />
              {stateName(tracker, move.to)}
            </>
          )}
          {issue.placement?.responsibleUnit && <small>{groupHistory(issue, spaces)}</small>}
          {space && <small>{requiredRole(tracker.key, issue.status, move, issue.placement)}</small>}
        </div>
      )}
      {tracker.key === "PSS" && issue?.type === "pss-approval" && issue.status === "review" && move && (
        <p className="iq-proposal-note">
          This records the work group’s response as <strong>{stateName(tracker, move.to)}</strong>. Resolution is a separate, optional
          tracker field.
        </p>
      )}
      {proposal && issue && move && (
        <p className="iq-proposal-note">
          Suggest an outcome for review. Voting and resolving are separate steps. The issue{" "}
          {issue.status === move.to ? "remains in" : "moves to"} <strong>{stateName(tracker, move.to)}</strong> and stays open.
        </p>
      )}
      {!conflict && feedback && move?.code.startsWith("resolve-") && (
        <p className="iq-proposal-note">
          Confirm the disposition and enter the vote from the minutes below. Check the vote date before saving.
        </p>
      )}
      {!conflict && feedback && move?.code === "triage" && (
        <p className="iq-proposal-note">
          {issue?.placement?.responsibleUnit
            ? "Accept this issue for discussion. The responsible group and individual assignee stay the same."
            : "Choose the group that will discuss this issue. The individual assignee stays the same."}
        </p>
      )}
      {!conflict && feedback && move?.code === "defer" && (
        <p className="iq-proposal-note">
          Close this issue for future consideration. Record the group’s rationale and any vote from the minutes.
        </p>
      )}
      {!conflict && feedback && move?.code === "withdraw" && (
        <p className="iq-proposal-note">
          Record the submitter’s withdrawal. Explain how they confirmed it. This closes the issue as Retracted.
        </p>
      )}
      {!conflict && feedback && move?.code === "duplicate" && (
        <p className="iq-proposal-note">
          Close this issue as Duplicate. Link to the original public issue so everyone who can read this issue can follow the link.
        </p>
      )}
      {!conflict && correction && (
        <p className="iq-proposal-note">
          Correct the recorded disposition of <strong>{resolutionName(tracker, issue?.resolution)}</strong>. The original rationale and
          vote stay in History. This correction records no new vote.
        </p>
      )}
      {!conflict && feedback && move?.code === "apply" && (
        <p className="iq-proposal-note">
          Record which specification version contains the approved change. This closes the issue and keeps its vote.
        </p>
      )}
      {!conflict && feedback && move?.code === "publish" && (
        <p className="iq-proposal-note">
          Record that the specification was published. The applied version and original vote stay unchanged.
        </p>
      )}
      {!conflict && feedback && move?.code === "unapply" && (
        <p className="iq-proposal-note">
          Return this issue to work in progress. The decision, vote and target version stay on the issue.
        </p>
      )}
      {!conflict && feedback && move?.code === "reopen" && (
        <p className="iq-proposal-note">
          The previous decision stays in History. This returns the issue to Triaged.
          {issue?.status === "duplicate" && " The current duplicate link will be removed."} Record any replacement decision separately.
        </p>
      )}
      <Form
        key={path}
        recoverable
        review={
          issue && conflict && move
            ? (resume) => (
                <RevisionReview
                  prior={issue}
                  current={conflict}
                  tracker={tracker}
                  blocked={
                    issue.placement?.responsibleUnit !== conflict.placement?.responsibleUnit
                      ? "The responsible group changed. Copy your answers before closing and check with the new group."
                      : move.code === "provide-input" && conflict.assignee !== issue.assignee
                        ? "The individual assignee changed. Copy your answer and check who should respond."
                        : correction && conflict.resolution !== issue.resolution
                          ? "The recorded disposition changed. Copy your explanation and review the latest record."
                          : conflict.space !== issue.space ||
                              conflict.status !== issue.status ||
                              !transitionsFrom(tracker, conflict.status, conflict.type).some((t) => t.code === move.code)
                            ? "This action is no longer available. Check the latest issue before continuing."
                            : undefined
                  }
                  accept={() => {
                    resume({ issue: conflict.raw, user: value.person, space: space?.raw });
                    accept(conflict);
                    compare(undefined);
                  }}
                />
              )
            : undefined
        }
        questionnaire={value.q}

        tracker={tracker}
        specifications={issue?.fields.specification}
        response={staged && staged.questionnaire === value.qr.questionnaire ? staged : value.qr}
        previousResponse={value.previousResponse}
        context={{ issue: issue?.raw, user: value.person, space: space?.raw }}
        onCancel={dialog?.requestClose}
        onEdit={dialog?.markDirty}
        submitLabel={
          stage
            ? "Stage " + issue?.key
            : correction
              ? "Save correction"
              : proposal
                ? "Save proposal"
                : feedback && move?.code.startsWith("resolve-")
                  ? "Save resolution"
                  : move?.name || "Save"
        }
        onSubmit={async (qr) => {
          if (me !== useWorkspace.getState().me) throw Error("Account changed. Reopen the form.");
          // $transition resolves display-only issue keys. Bulk staging runs the
          // extraction locally, so resolve links before the local validation too.
          const signature = JSON.stringify([me, issue?.id, issue?.versionId, move?.code, { ...qr, authored: undefined }]);
          const linkIds = new Set(
            definitionItems(value.q)
              .filter(({ target }) => target.kind === "core" && target.path === "Task.extension:issueLink")
              .map(({ item }) => item.linkId),
          );
          if (linkIds.size && signature !== attempt.current?.signature) {
            qr = structuredClone(qr);
            const resolve = async (items: QuestionnaireResponse["item"]) => {
              for (const item of items ?? []) {
                if (linkIds.has(item.linkId)) {
                  for (const answer of item.answer ?? []) {
                    const key = answer.valueReference?.display?.trim().toUpperCase();
                    if (!key || answer.valueReference?.reference) continue;
                    if (key === issue?.key) throw Error("Choose a different issue to link.");
                    if (move?.code === "duplicate") {
                      answer.valueReference = await duplicateByKey(key);
                    } else {
                      const target = await issueByKey(key);
                      answer.valueReference = { reference: "Task/" + target.id, display: target.key };
                    }
                  }
                }
                if (item.item) await resolve(item.item);
              }
            };
            await resolve(qr.item);
            if (me !== useWorkspace.getState().me) throw Error("Account changed. Reopen the form.");
          }
          if ((stage || proposal) && issue && move) {
            const result = applyTransition({
              tracker,
              transition: move,
              q: value.q,
              qr,
              issue,
              who: me,
              now: new Date().toISOString(),
              ctx: { user: value.person, space: space?.raw, issue: issue.raw },
            });
            if (result.errors.length) throw Error(result.errors.map((e) => e.message).join(" · "));
            if (proposal && !result.changes.length && !qr.item?.some((x) => x.linkId === "note" && answerText(x.answer?.[0]).trim()))
              throw Error("This proposal is already saved. Change a field or add a note to save another version.");
            if (stage) {
              stage(qr);
              return;
            }
          }
          if (me !== useWorkspace.getState().me) throw Error("Account changed. Reopen the form.");
          if (issue && move) {
            try {
              if (attempt.current?.signature !== signature)
                attempt.current = { signature, key: crypto.randomUUID(), response: structuredClone(qr) };
              const task = await transition(issue, move, attempt.current.response, false, attempt.current.key);
              if (task?.resourceType !== "Task" || task.id !== issue.id)
                throw Error("Could not confirm the save. Retry with the same answers or check the issue history.");
              done(taskToIssue(task));
            } catch (e) {
              if (
                (e instanceof TypeError && /fetch|network/i.test(e.message)) ||
                (e instanceof ApiError && (e.status === 408 || e.status >= 500))
              )
                throw Error("Could not confirm the save. Retry with the same answers or check the issue history.");
              if (e instanceof ApiError && e.status === 403)
                throw Error("You no longer have permission for this action. Copy your answers before closing.");
              if (!(e instanceof ApiError) || e.status !== 412) throw e;
              const current = taskToIssue(await read("Task/" + issue.id));
              if (
                current.id !== issue.id ||
                current.key !== issue.key ||
                current.tracker !== issue.tracker ||
                !current.versionId ||
                current.versionId === issue.versionId ||
                me !== useWorkspace.getState().me
              )
                throw e;
              compare(current);
            }
            return;
          }
        }}
      />
    </>
  );
}
function linkedMotions(text: string) {
  return text.split(/\[Carried motion\]\((\/pages\/[a-z0-9.-]+\?version=\d+&motion=[a-z0-9.-]+)\)/i).map((part, i) =>
    i % 2 ? (
      <Link key={i} to={part}>
        Carried motion
      </Link>
    ) : (
      part
    ),
  );
}
export function Answers({ response }: { response: QuestionnaireResponse }) {
  const lines = (items: QuestionnaireResponse["item"]): ReactNode =>
    items?.map((x, i) => (
      <div key={i}>
        {x.answer && (
          <p>
            <strong>{questionLabel(x)}</strong> · {linkedMotions(x.answer.map(answerText).join(", "))}
          </p>
        )}
        {lines(x.item)}
        {x.answer?.map((a, k) => (
          <div key={k}>{lines(a.item)}</div>
        ))}
      </div>
    ));
  return (
    <div>
      {lines(response.item)}
      {response.id && (
        <small>
          <a href={"/fhir/QuestionnaireResponse/" + response.id} target="_blank" rel="noreferrer">
            QuestionnaireResponse ↗
          </a>
        </small>
      )}
    </div>
  );
}
