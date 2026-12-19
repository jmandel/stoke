import { isCorrectionTransition, isProposalTransition } from "../../src/workflow/preferred";
import { DispositionEvidence, dispositionKeys } from "./Disposition";
import { commToComment, resolutionName, votePerson } from "../../src/model";
import { PersonLink } from "./PersonLink";
import {feedbackPrefill} from "../../src/workflow/feedback";
import {IssuePages} from "./IssuePages";
import {issueKeyPattern} from "../../src/wiki/issueMentions";
import {useViewCount} from "../useViewCount";
import {pageUrl} from "../../src/wiki/urls";
import {isLegacyWiki} from "../../src/port/legacyWiki";
import { WorkflowImpact } from "./WorkflowImpact";
import {Publication,useDeadline} from "./Publication";
import {pollBlock} from "../../src/workflow/poll";
import { describeStep, issueHistory } from "./history";
import { Rounds, ReviewContext } from "./Reviews";
import { groupedReviews, reviewOf } from "../../src/workflow/review";
import { pageInputs, parseSubmittedPage, isSubmittedVersion, type SubmittedPage } from "../../src/wiki/submission";
import { IssuePage, PageChoice, versionUrl } from "../process/PageIssues";
import { useData, useLiveDetail, useSnapshot } from "../useData";
import { useDirectory } from "./useDirectory";
import { useSpaceAdminAccess } from "../useSpaceAdminAccess";
import { ReadFailure } from "../ReadFailure";
import { useShallow } from "zustand/react/shallow";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  Eye,
  Workflow,
  FileText,
  Check,
  ArrowRight,
  ChevronRight,
  ChevronDown,
  Edit3,
  ExternalLink,
  History,
  Link2,
  MessageSquare,
  UserRound,
} from "lucide-react";
import {
  appliesToType,
  createTransitions,
  startState,
  supportsState,
  typeName,
  issueToTask,
  PRIORITIES,
  stateName,
  statusLabel,
  taskToIssue,
  transitionsFrom,
  type Issue,
  type Space,
  type Tracker,
  type Transition,
} from "../../src/model";
import { onNotice, watchObject } from "../../src/live/client";
import { permitted, requiredRole, restriction } from "../../src/workflow/access";
import { dispositionHeading, preferredActions, proposedAction } from "../../src/workflow/preferred";
import { applyTransition, checkGuard, definitionItems } from "../../src/workflow/engine";
import { answerText, questions, type Questionnaire, type QuestionnaireResponse } from "../../src/forms/model";
import { issueTargetFor } from "../../src/agent/targets";
import { useWorkspace, layer, Link, go, identify, notify, pin } from "../workspace";
import { changedFields, FIELD_LABEL } from "../../src/issuePatch";
import { ApiError, all, read, write, instanceHistory, scopedWorkspace, trackerCreateEnabled } from "../api";

import { FormRequest } from "../forms/Forms";
import { AgentButton } from "../Agent";
import { filingTarget } from "../../src/agent/intake";
import { IssueComments, useIssueComments } from "./IssueComments";
import { Markdown } from "../Markdown";
import { Ballot } from "../process/Panels";
import { Attachments } from "../Attachments";
import { RevisionReview } from "./RevisionReview";
import { Form, PriorNote, questionLabel } from "./Form";
import { bulkEditWarning, completeSelection, isProjection } from "./listing";
import { viewPath, field, user } from "./query";
import { State, IssueRows } from "./Issues";
import { Sheet } from "./tools";

import { beginCreate, trackerForm, trackerLaunch } from "./trackerCreate";
import { COMMUNITY, CS_ISSUE_TYPE, EXT, SYS_ISSUE_KEY } from "../../src/model";
import { ResponsibleGroup } from "./ResponsibleGroup";
import { cleared, loadEdit, resolveEdit, reviewEdit, type EditDraft, type EditField, type EditForm, type EditReview } from "./editIssue";
import { groupHistory } from "./reassignment";
import { guard, params, qrParam, transition } from "./transition";

async function issueByKey(key: string, signal?: AbortSignal) {
  const b = await read("Task?identifier=" + encodeURIComponent(key) + "&_count=2", signal);
  const r = b.entry?.find((e: any) => e.resource.identifier?.some((id: any) => id.value === key))?.resource;
  if (!r) throw Error("Issue unavailable. Check the key or choose a different account.");
  return taskToIssue(r);
}
async function duplicateByKey(key: string) {
  const matches = await read("Task?identifier=" + encodeURIComponent(SYS_ISSUE_KEY + "|" + key) + "&_count=2");
  const resource = matches.entry?.[0]?.resource;
  if (matches.entry?.length !== 1 || matches.link?.some((l: any) => l.relation === "next") ||
      resource?.resourceType !== "Task" || !resource.id || taskToIssue(resource).key !== key)
    throw Error("Enter the exact key of a public issue.");
  return { reference: "Task/" + resource.id };
}
function isProposal(t: Tracker, m: Transition, issue?: Issue) {
  return issue?.status === m.to && isProposalTransition(t, m);
}
function isCorrectionMove(t: Tracker, m: Transition, issue?: Issue) {
  return issue?.status === m.to && isCorrectionTransition(t, m);
}
type DecisionForm = { q: Questionnaire; qr: QuestionnaireResponse; previousResponse?: QuestionnaireResponse };

function formContents(parameters: any): DecisionForm {
  const get = (name: string) => parameters.parameter.find((x: any) => x.name === name)?.resource;
  return { q: get("questionnaire"), qr: get("response"), previousResponse: get("previousResponse") };
}

function decisionPath(issue: Issue, move: Transition) {
  return "Task/" + issue.id + "/$populate?transition=" + encodeURIComponent(move.code);
}

function TriageAccess({ tracker }: { tracker: string }) {
  const { trackerRules, error, retry } = useSpaceAdminAccess();
  const canSwitch = useWorkspace(s => s.demoPicker && !s.signedIn);
  return (
    <div className="iq-triage-access">
      <span>This account can’t triage this issue.</span>
      {error && <ReadFailure retry={retry}>Couldn’t check access to tracker rules.</ReadFailure>}
      {trackerRules && <Link to={"/admin/spaces?view=rules&tracker=" + encodeURIComponent(tracker) + "&action=triage"}>Who can triage?</Link>}
      {canSwitch && <button className="button small" onClick={() => layer("account")}>Switch account</button>}
    </div>
  );
}

type DecisionAccess = DecisionForm | "denied" | "unavailable" | "failed";
function decisionLabel(tracker: Tracker, issue: Issue, move: Transition) {
  return isCorrectionMove(tracker, move, issue) ? "Correct disposition" :
    isProposal(tracker, move, issue) && issue.resolution ? "Edit proposal" : move.name;
}

// The action bar and map share the same server-authorized forms. A group
// home, the imported workflow and the account picker cannot grant access.
async function decisionAccess(issue: Issue, move: Transition, signal: AbortSignal): Promise<DecisionAccess> {
  try {
    const form = formContents(await read(decisionPath(issue, move), signal));
    const { q, qr } = form;
    if (q?.resourceType !== "Questionnaire" || !q.url || !q.version || qr?.resourceType !== "QuestionnaireResponse" || qr.subject?.reference !== "Task/" + issue.id ||
        qr.questionnaire !== q.url + "|" + q.version || qr.status !== "in-progress")
      return "failed";
    return form;
  } catch (e) {
    if (e instanceof ApiError && e.status === 403) return "denied";
    if (e instanceof ApiError && [401, 404, 409, 422].includes(e.status)) return "unavailable";
    return "failed";
  }
}

function useWorkflowDecisions(issue: Issue, tracker: Tracker, moves: Transition[], ready: boolean) {
  const revision = useWorkspace(s => s.revision);
  // useSnapshot scopes by actor. Keep approvals bound to the version we saw,
  // and let each action become available independently.
  const key = ready && moves.length ? JSON.stringify([
    issue.id, issue.versionId, tracker.workflow, revision, moves.map(m => m.code),
  ]) : "";
  const { data } = useSnapshot<Map<string, DecisionAccess>>(key, async (signal, publish) => {
    const results = new Map<string, DecisionAccess>();
    await Promise.all(moves.map(async move => {
      results.set(move.code, await decisionAccess(issue, move, signal));
      publish(new Map(results));
    }));
    return results;
  });
  return data;
}

function WorkflowForm({
  issue: opened,
  decision,
  move,
  tracker,
  space,
  done,
  cancel,
  stage,
  staged,
  creation,
  page,
  pageTitle,
}: {
  pageTitle?: string;
  page?: SubmittedPage;
  creation?: { type: string; transition: Transition; parent?: string };
  issue?: Issue;
  move?: Transition;
  tracker: Tracker;
  space?: Space;
  decision?: DecisionForm;
  done: (i: Issue) => void;
  cancel: () => void;
  staged?: QuestionnaireResponse;
  stage?: (qr: QuestionnaireResponse) => void;
}) {
  const me = useWorkspace((s) => s.me);
  const [accepted, accept] = useState<Issue>();
  const [conflict, compare] = useState<Issue>();
  const issue = accepted ?? opened;
  const spaces = useWorkspace(s => s.spaces);
  if (!space && !(issue && move && decision)) throw Error("Missing issue context.");
  // Keep the authored instant and key together across an ambiguous retry.
  // A changed answer or a reviewed Task version is a different operation.
  const attempt = useRef<{ signature: string; key: ReturnType<typeof crypto.randomUUID>; response: QuestionnaireResponse } | null>(null);
  const [requestId] = useState(() => crypto.randomUUID());
  const path =
    issue && move
      ? decisionPath(issue, move)
      : "Task/$populate?" +
        new URLSearchParams({
          tracker: tracker.key,
          space: space!.key,
          ...(creation ? { transition: creation.transition.code, issueType: creation.type } : {}),
        });
  const { data: value, error } = useSnapshot(path, async (signal) => {
    const [form, person] = await Promise.all([
      decision ?? read(path, signal).then(formContents),
      read("Practitioner/" + me, signal),
    ]);
    const { q, qr } = form;
    if (pageTitle && q.item?.some((x: any) => x.linkId === "summary" && x.type === "string")) {
      const summary = qr.item?.find((x: any) => x.linkId === "summary");
      if (!summary?.answer?.length) {
        const answer = [{ valueString: pageTitle }];
        if (summary) summary.answer = answer;
        else (qr.item ??= []).push({ linkId: "summary", answer });
      }
    }
    if (decision && tracker.workflowKey === "fhir-feedback" && move?.code === "triage") return { ...form, person, q: { ...q, description: undefined } };
    if (decision && move && isProposal(tracker, move, issue)) {
      const labels: Record<string, string> = {
        resolution: "Proposed disposition", resolutiondescription: "Rationale",
        "resolutiondescription-required": "Rationale", appliedforversion: "Proposed version",
      };
      const item = q.item?.map(i => labels[i.linkId] ? { ...i, text: labels[i.linkId] } : i);
      return { ...form, person, q: { ...q, description: undefined, item } };
    }
    return { ...form, person };
  });
  if (error) return <p role="alert">{error}</p>;
  if (!value) return <div className="spinner" />;
  const feedback = tracker.workflowKey === "fhir-feedback";
  const hasValueSet = tracker.fields.some((f) => !!f.valueSet);
  const proposal = move && isProposal(tracker, move, issue);
  const correction = move && isCorrectionMove(tracker, move, issue);
  const launch = new URLSearchParams(location.search);
  const draft = { resourceType: "Task", status: "draft", intent: "order" };
  return (
    <>
      {move && !decision && restriction(move, space, me,tracker.key,issue) && <p role="alert">{restriction(move, space, me,tracker.key,issue)}</p>}
      {move && issue && !conflict && (
        <div className="iq-flow">
          <State i={issue} />
          {!(decision && (proposal || correction)) && <><ArrowRight />{stateName(tracker, move.to)}</>}
          {issue.placement?.responsibleUnit && <small>{groupHistory(issue, spaces)}</small>}
          {space && <small>{requiredRole(tracker.key,issue.status,move)}</small>}
        </div>
      )}
      {tracker.key === "PSS" && issue?.type === "pss-approval" && issue.status === "review" && move && (
        <p className="iq-proposal-note">
          This records the work group’s response as <strong>{stateName(tracker, move.to)}</strong>. Resolution is a separate, optional tracker
          field.
        </p>
      )}
      {proposal && issue && move && (
        <p className="iq-proposal-note">
          Suggest an outcome for review. Voting and resolving are separate steps.
          {" "}The issue {issue.status === move.to ? "remains in" : "moves to"}{" "}
          <strong>{stateName(tracker, move.to)}</strong> and stays open.
        </p>
      )}
      {!conflict && feedback && move?.code.startsWith("resolve-") && (
        <p className="iq-proposal-note">Confirm the disposition and enter the vote from the minutes below. Check the vote date before saving.</p>
      )}
      {!conflict && feedback && move?.code === "triage" && (
        <p className="iq-proposal-note">{issue?.placement?.responsibleUnit
          ? "Accept this issue for discussion. The responsible group and individual assignee stay the same."
          : "Choose the group that will discuss this issue. The individual assignee stays the same."}</p>
      )}
      {!conflict && feedback && move?.code === "defer" && (
        <p className="iq-proposal-note">Close this issue for future consideration. Record the group’s rationale and any vote from the minutes.</p>
      )}
      {!conflict && feedback && move?.code === "withdraw" && (
        <p className="iq-proposal-note">Record the submitter’s withdrawal. Explain how they confirmed it. This closes the issue as Retracted.</p>
      )}
      {!conflict && feedback && move?.code === "duplicate" && (
        <p className="iq-proposal-note">Close this issue as Duplicate. Link to the original public issue so everyone who can read this issue can follow the link.</p>
      )}
      {!conflict && correction && (
        <p className="iq-proposal-note">Correct the recorded disposition of <strong>{resolutionName(tracker, issue?.resolution)}</strong>. The original rationale and vote stay in History. This correction records no new vote.</p>
      )}
      {!conflict && feedback && move?.code === "apply" && (
        <p className="iq-proposal-note">Record which specification version contains the approved change. This closes the issue and keeps its vote.</p>
      )}
      {!conflict && feedback && move?.code === "publish" && (
        <p className="iq-proposal-note">Record that the specification was published. The applied version and original vote stay unchanged.</p>
      )}
      {!conflict && feedback && move?.code === "unapply" && (
        <p className="iq-proposal-note">Return this issue to work in progress. The decision, vote and target version stay on the issue.</p>
      )}
      {!conflict && feedback && move?.code === "reopen" && (
        <p className="iq-proposal-note">The previous decision stays in History. This returns the issue to Triaged.{issue?.status === "duplicate" && " The current duplicate link will be removed."} Record any replacement decision separately.</p>
      )}
      <Form
        key={path}
        recoverable={!!decision}
        review={issue && conflict && move ? resume => (
          <RevisionReview prior={issue} current={conflict} tracker={tracker}
            blocked={issue.placement?.responsibleUnit !== conflict.placement?.responsibleUnit
              ? "The responsible group changed. Copy your answers before closing and check with the new group."
              : decision && move.code === "provide-input" && conflict.assignee !== issue.assignee
              ? "The individual assignee changed. Copy your answer and check who should respond."
              : decision && correction && conflict.resolution !== issue.resolution
              ? "The recorded disposition changed. Copy your explanation and review the latest record."
              : conflict.space !== issue.space || (decision && conflict.status !== issue.status) || !transitionsFrom(tracker, conflict.status, conflict.type).some(t=>t.code===move.code)
              ? "This action is no longer available. Check the latest issue before continuing."
              : decision ? undefined : restriction(move, space, me, tracker.key, conflict) || undefined}
            accept={() => {
              resume({ issue: conflict.raw, user: value.person, space: space?.raw });
              accept(conflict);
              compare(undefined);
            }}
          />
        ) : undefined}
        questionnaire={value.q}
        externalType={!!creation}
        feedback={!issue && !move && hasValueSet ? feedbackPrefill(launch) : undefined}
        tracker={tracker}
        specifications={issue?.fields.specification}
        response={staged && staged.questionnaire === value.qr.questionnaire ? staged : value.qr}
        previousResponse={value.previousResponse}
        context={{ issue: issue?.raw || draft, user: value.person, space: space?.raw }}
        onCancel={cancel}
        submitLabel={
          stage
            ? "Stage " + issue?.key
            : decision && correction ? "Save correction"
            : proposal
              ? "Save proposal"
              : feedback && move?.code.startsWith("resolve-")
                ? "Save resolution"
                : move?.name || creation?.transition.name || "Create issue"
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
                    if (decision && move?.code === "duplicate") {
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
          let parent: Issue | undefined;
          if (creation?.parent) {
            parent = await issueByKey(creation.parent);
            if (parent.tracker !== tracker.id || parent.type !== "project-scope-statement")
              throw Error("Choose a PSS project scope statement as the parent.");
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
              if ((e instanceof TypeError && /fetch|network/i.test(e.message)) || (e instanceof ApiError && (e.status === 408 || e.status >= 500)))
                throw Error("Could not confirm the save. Retry with the same answers or check the issue history.");
              if (decision && e instanceof ApiError && e.status === 403)
                throw Error("You no longer have permission for this action. Copy your answers before closing.");
              if (!(e instanceof ApiError) || e.status !== 412) throw e;
              const current = taskToIssue(await read("Task/" + issue.id));
              if (current.id !== issue.id || current.key !== issue.key || current.tracker !== issue.tracker ||
                  !current.versionId || current.versionId === issue.versionId || me !== useWorkspace.getState().me) throw e;
              compare(current);
            }
            return;
          }
          if (!space) throw Error("Choose a space.");
          const task = await write(
                  "POST",
                  "Task/$create",
                  params([
                    { name: "requestId", valueString: requestId },
                    { name: "tracker", valueString: tracker.key },
                    { name: "space", valueString: space.key },
                    ...(creation
                      ? [
                          { name: "transition", valueCode: creation.transition.code },
                          { name: "issueType", valueCode: creation.type },
                        ]
                      : []),
                    ...(parent || page
                      ? [
                          {
                            name: "issue",
                            resource: {
                              ...draft,
                              ...(parent && { partOf: [{ reference: "Task/" + parent.id }] }),
                              ...(page && pageInputs(page)),
                            },
                          },
                        ]
                      : []),
                    qrParam(qr),
                  ]),
                );
          done(taskToIssue(task));
        }}
      />
    </>
  );
}
export function CreateIssue() {
  return trackerCreateEnabled() ? <TrackerCreateIssue /> : <SpaceCreateIssue />;
}

function TrackerCreateIssue() {
  const { trackers, me, refresh } = useDirectory();
  const href = useWorkspace(s => s.href);
  const query = new URL(href, location.origin).searchParams;
  const { options, target, error, invalid } = trackerLaunch(trackers, query);
  const tracker = target?.tracker;
  const issueType = target?.types.length ? query.get("type") || target.types[0].code : undefined;
  const valid = !issueType || target?.types.some(t => t.code === issueType);
  const path = me && tracker && valid ? "Task/$populate?" + new URLSearchParams({
    tracker: tracker.key, transition: "create", ...(issueType && { issueType }),
  }) : "";
  const form = useSnapshot(path, async signal => {
    const [payload, user] = await Promise.all([read(path, signal), read("Practitioner/" + me, signal)]);
    return { ...trackerForm(target!, payload), user };
  });
  const [saving, save] = useState(false);
  const active = useRef(false);
  useEffect(() => () => { active.current = false; }, []);
  const [retry, setRetry] = useState<ReturnType<typeof beginCreate>>();
  const retryButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (retry && !saving) {
      retryButton.current?.focus({ preventScroll: true });
      retryButton.current?.scrollIntoView({ block: "center" });
    }
  }, [retry, saving]);
  const [message, warn] = useState("");
  const submit = async (send: ReturnType<typeof beginCreate>) => {
    if (active.current) return;
    if (me !== useWorkspace.getState().me) throw Error("Account changed. Reopen the form.");
    active.current = true;
    save(true);
    try {
      const issue = await send();
      if (!active.current || me !== useWorkspace.getState().me || href !== useWorkspace.getState().href) return;
      if (!issue) {
        setRetry(() => send);
        warn("Couldn’t confirm creation. Retry the same request to check for a saved issue.");
        return;
      }
      refresh();
      notify("Created " + issue.key);
      go("/browse/" + issue.key);
    } catch (e: any) {
      if (!retry) throw e;
      warn(e.message);
    } finally {
      active.current = false;
      save(false);
    }
  };
  return (
    <div className="iq-create">
      <div className="iq-line"><Link to="/issues">Issues</Link> <ChevronRight /> New
        <span className="iq-spacer" />
        {tracker && form.data && !retry && <AgentButton target={filingTarget(tracker.key, issueType)} disabled={saving} />}
      </div>
      <h1>Create issue</h1>
      {!me ? <button className="button primary" onClick={() => identify()}>Choose account to create</button> :
        error ? <p role="alert">{error} <Link to="/issues/new">Choose tracker</Link></p> :
        !options?.length ? <p>No trackers available for issue creation.</p> :
        <div className="iq-fields">
          <label>Tracker
            <select className="input" value={tracker?.key || ""} disabled={saving || !!retry}
              onChange={e => go("/issues/new?tracker=" + encodeURIComponent(e.target.value), true)}>
              <option disabled value="">Choose a tracker</option>
              {options.map(({ tracker: t }) => <option key={t.id} value={t.key}>{t.key} · {t.name}</option>)}
            </select>
          </label>
          {target && issueType && <label>Issue type
            <select className="input" value={valid ? issueType : ""} disabled={saving || !!retry}
              onChange={e => go("/issues/new?" + new URLSearchParams({tracker: target.tracker.key, type: e.target.value}), true)}>
              <option disabled value="">Choose an issue type</option>
              {target.types.map(t => <option key={t.code} value={t.code}>{t.name}</option>)}
            </select>
          </label>}
        </div>}
      {me && invalid && <p role="alert">The requested tracker is unavailable for issue creation.</p>}
      {me && tracker && <>
        <p>Access follows the {tracker.key} tracker. This issue starts without a responsible group.</p>
        {form.error ? <p role="alert">{form.error}</p> : !valid ? <p role="alert">Choose an available issue type.</p> :
          !form.data ? <div className="spinner" /> :
          <Form key={path} questionnaire={form.data.q} response={form.data.qr} recoverable
            context={{ user: form.data.user, issue: {
              resourceType: "Task", status: "draft", intent: "order", meta: { profile: [COMMUNITY.issue] },
              extension: [{url: EXT.issueTracker, valueReference: {reference: "Basic/" + tracker.id}}],
              ...(issueType && { code: {coding: [{system: CS_ISSUE_TYPE, code: issueType}]} }),
            } }}
            externalType={!!issueType} feedback={tracker.fields.some((f) => !!f.valueSet) ? feedbackPrefill(query) : undefined}
            tracker={tracker}
            submitLabel="Create issue" onCancel={() => go("/issues")}
            onSubmit={qr => submit(beginCreate(tracker, issueType, qr))}
            review={retry ? () => <div>
              <p role="alert">{message}</p>
              <button ref={retryButton} type="button" className="button primary" disabled={saving} onClick={() => submit(retry)}>Retry creation</button>
            </div> : undefined}
          />}
      </>}
    </div>
  );
}

function SpaceCreateIssue() {
  const { trackers, spaces: allSpaces, me, refresh } = useDirectory();
  const spaces = allSpaces.filter(s => !s.restricted);
  const href = useWorkspace((s) => s.href);
  const url = new URL(href, location.origin);
  const fromPage = url.searchParams.has("page");
  const page = fromPage ? parseSubmittedPage("Composition/" + url.searchParams.get("page") + "/_history/" + (url.searchParams.get("version") || "")) : undefined;
  const submission = useSnapshot(page?.uri || "", async signal => {
    const c = await read(page!.uri, signal);
    if (!isSubmittedVersion(c, page!)) throw Error("Choose a published page version.");
    return c;
  });
  const eligible = trackers.filter((t) => t.types.some(y=>y.pickable) && t.transitions.some((x) => !x.from.length));
  const [tracker, setT] = useState(url.searchParams.get("tracker") || (fromPage ? "" : "FHIR"));
  const [space, setS] = useState(url.searchParams.get("space") || "");
  const [issueType, setType] = useState(url.searchParams.get("type") || "");
  const [parent, setParent] = useState(url.searchParams.get("parent") || "");
  const tr = eligible.find((t) => t.key === tracker) || (fromPage ? undefined : eligible[0]);
  const typed = tr && createTransitions(tr).some((t) => t.issueTypes?.length);
  const options = typed ? tr.types.filter((t) => t.pickable && createTransitions(tr, t.code).length) : [];
  const chosen = options.find((t) => t.code === issueType) || options[0];
  const creator = tr && chosen && createTransitions(tr, chosen.code)[0];
  const child = tr?.key === "PSS" && creator?.code === "create-review";
  const choices = spaces.filter((s) => tr && s.trackers.includes(tr.id));
  const sp = spaces.find((s) => s.key === space) || choices.find((s) => s.key === "FHIRI") || choices[0] || spaces[0];
  if (!sp || allSpaces.some(s => s.key === space && s.restricted)) return (
    <div className="iq-create">
      <h1>Create issue</h1>
      <p>Choose a public space to file an issue.</p>
      {sp && <button className="button" onClick={() => {
        url.searchParams.delete("space");
        setS("");
        go(url.pathname + url.search, true);
      }}>Choose space</button>}
    </div>
  );
  return (
    <div className="iq-create">
      <div className="iq-line">
        <Link to="/issues">Issues</Link> <ChevronRight /> New
      </div>
      <h1>Create issue</h1>
      {fromPage && (!page || submission.error ? <p role="alert">{submission.error || "Invalid page version."}</p> :
        <div className="iq-source-page">
          <span>Submitted page</span>
          <Link to={versionUrl(page)}>{submission.data?.title || "Page"} · Version {page.version}</Link>
          <small>Later edits won’t change the submitted text.</small>
        </div>
      )}
      <div className="iq-fields">
        <label>
          Tracker
          <select
            className="input"
            value={tr?.key || ""}
            onChange={(e) => {
              setT(e.target.value);
              const next = eligible.find(t => t.key === e.target.value);
              const owners = spaces.filter(s => next && s.trackers.includes(next.id));
              if (next?.requiresPage && owners.length === 1) setS(owners[0].key);
              else if (!fromPage) setS("");
              setType("");
              setParent("");
            }}
          >
            {fromPage && <option value="" disabled>Choose a tracker</option>}
            {eligible.map((t) => (
              <option key={t.id} value={t.key}>
                {t.key} · {t.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Responsible space
          <select className="input" value={sp?.key} onChange={(e) => setS(e.target.value)}>
            {[...choices, ...spaces.filter((s) => !choices.includes(s))].map((s) => (
              <option key={s.id} value={s.key}>
                {s.name} · {s.key}
              </option>
            ))}
          </select>
        </label>
        {creator && (
          <label>
            Issue type
            <select className="input" value={chosen.code} onChange={(e) => setType(e.target.value)}>
              {options.map((t) => (
                <option key={t.code} value={t.code}>
                  {t.name}
                </option>
              ))}
            </select>
            <small>Starts in {stateName(tr, creator.to)}</small>
          </label>
        )}
        {child && (
          <label>
            Parent scope statement
            <input className="input" placeholder="PSS key (optional)" value={parent} onChange={(e) => setParent(e.target.value.toUpperCase())} />
            {chosen?.code==="pss-approval"&&<small>This creates a standalone request. To pin a scope version and roster, open {/^PSS-\d+$/.test(parent.trim())?<Link to={"/browse/"+parent.trim()}>{parent.trim()}</Link>:"the scope statement"} and choose Start review round.</small>}
          </label>
        )}
      </div>
      {tr?.requiresPage && !fromPage && sp ? (
        <PageChoice tracker={tr.key} space={sp.key} type={chosen?.code} />
      ) : me && tr && sp && (!fromPage || submission.data) ? (
        <WorkflowForm
          page={page}
          pageTitle={submission.data?.title}
          creation={creator ? { type: chosen.code, transition: creator, parent: child ? parent.trim() : undefined } : undefined}
          tracker={tr}
          space={sp}
          cancel={() => go(page ? versionUrl(page) : "/issues")}
          done={(i) => {
            refresh();
            notify("Created " + i.key);
            go("/browse/" + i.key);
          }}
        />
      ) : !me ? (
        <button className="button primary" onClick={() => identify()}>
          Choose account to create
        </button>
      ) : null}
    </div>
  );
}

function FollowIssue({ code }: { code: string }) {
  const key = "issue:" + code;
  const following = useWorkspace(s => s.pins.includes(key));
  const [busy, setBusy] = useState(false);
  const label = following ? "Unfollow issue" : "Follow issue in Inbox";
  return (
    <button className="icon-button" title={label} aria-label={label} aria-pressed={following} disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          if (await pin(key, !following)) notify(following ? "Removed from followed issues" : "Following " + code + " in Inbox");
        } finally { setBusy(false); }
      }}>
      <Eye />
    </button>
  );
}

export function Detail({ code, compact = false, snapshot, revision = null }: { code: string; compact?: boolean; snapshot?: Issue; revision?: string | null }) {
  const d = useDirectory();
  // A projected row can supply the heading immediately, but never an edit form.
  const fixed = revision !== null;
  const [settled, settle] = useState(!compact);
  // Subscribe and revalidate when the reader stops stepping through rows.
  const pendingPreview = !settled && !!snapshot;
  const live = useLiveDetail(fixed || pendingPreview ? "" : code, (s) => issueByKey(code, s));
  const past = useSnapshot(fixed ? code + "#" + revision : "", async (signal) => {
    if (!revision || !/^Task\/[A-Za-z0-9.-]{1,64}\/_history\/[0-9]+$/.test(revision))
      throw Error("Invalid issue revision.");
    const record = taskToIssue(await read(revision, signal));
    if (record.key !== code || revision !== "Task/" + record.id + "/_history/" + record.versionId)
      throw Error("This revision does not match the linked issue.");
    return record;
  });
  const { data: loaded, error } = fixed ? past : live;
  const [saved, remember] = useState<Issue>();
  const i = saved?.key === code && (!loaded || Number(saved.versionId) > Number(loaded.versionId)) ? saved : loaded || snapshot;
  // Skip secondary requests and expensive Markdown parsing while stepping through results.
  useViewCount(!error && !fixed && settled && i?.key===code && i.id ? "Task/"+i.id : undefined);
  useEffect(() => {
    if (!compact) return;
    const timer = setTimeout(() => settle(true), 125);
    return () => clearTimeout(timer);
  }, [compact]);
  useEffect(() => {
    if (!i || fixed || pendingPreview) return;
    const target = "Task/" + i.id;
    const off = watchObject(target);
    const stop = onNotice((n) => {
      if (n.slot === "gap" || (n.slot === "object" && n.refs.some((r) => r === target || r.startsWith(target + "/")))) d.refresh();
    });
    return () => {
      stop();
      off();
    };
  }, [i?.id, fixed, pendingPreview]);
  const [edit, setEdit] = useState<Issue>(),
    [move, setMove] = useState<{ issue: Issue; move: Transition; decision: DecisionForm; actor: string }>();
  const [info, details] = useState(false);
  if (error && !loaded)
    return (
      <div className="iq-empty">
        <p role="alert">{error}</p>
        {!fixed && <button className="button small" onClick={d.refresh}>Retry</button>}{" "}
        <Link to="/issues">Back to issues</Link>
      </div>
    );
  if (!i) return <div className="spinner" />;
  const tr = d.trackers.find((t) => t.id === i.tracker);
  const sp = d.spaces.find((s) => s.id === i.space);
  if (!tr) return <p>Tracker unavailable.</p>;
  if (isProjection(i)) {
    if (loaded) return <p role="alert">Could not load the complete issue. Refresh and try again.</p>;
    return (
      <article className="iq-detail iq-mini" aria-busy="true">
        <header className="iq-line">
          <Link to={"/t/" + tr.key}>{tr.key}</Link>
          <ChevronRight />
          <Link className="mono" to={"/browse/" + i.key}>{i.key}</Link>
        </header>
        <h1>{i.summary}</h1>
        <div className="iq-flow"><State i={i} /></div>
      </article>
    );
  }
  const refreshWarning = error && (
    <p role="alert">Couldn’t refresh this issue. Showing the last loaded version.{" "}
      <button className="button small" type="button" onClick={d.refresh}>Retry</button>
    </p>
  );
  const currentPath = "/browse/" + i.key;
  const path = currentPath + (fixed ? "?revision=" + revision : "");
  const editable = async () => {
    if (await identify()) setEdit(i);
  };
  const scope = tr.key === "PSS" && i.type === "project-scope-statement";
  const heading = dispositionHeading(tr, i);
  const proposed = heading === "Proposed disposition";
  const fields = tr.fields.filter((f) => f.key !== "workgroup" && i.fields[f.key]?.length && !(heading && dispositionKeys.has(f.key)));
  const facts = (!compact || info) && (
    <aside className="iq-facts">
      <div className="iq-line">
        <h3>Details</h3>
      </div>
      <dl>
        <dt>Assignee</dt>
        <dd className="iq-person">
          <PersonLink id={i.assignee} avatar fallback="Unassigned"/>
        </dd>
        <dt>Reporter</dt>
        <dd className="iq-person">
          <PersonLink id={i.reporter} avatar/>
        </dd>
        <dt>Priority</dt>
        <dd>{field(i, "priority", d)}</dd>
        <dt>Type</dt>
        <dd>{field(i, "type", d)}</dd>
        {!i.placement && <>
          <dt>Space</dt>
          <dd>{sp ? <Link to={"/s/" + sp.key}>{sp.name}</Link> : i.space}</dd>
        </>}
        <dt>Labels</dt>
        <dd>{i.labels.length ? i.labels.map((v,n)=><span key={v}>{n?", ":""}<Link to={viewPath("labels = "+JSON.stringify(v)+" ORDER BY updated DESC")}>{v}</Link></span>) : "—"}</dd>
        {i.resolution && !heading && (
          <>
            <dt>Disposition</dt>
            <dd>{field(i, "resolution", d)}</dd>
          </>
        )}
        {["due", "created", "updated", "resolved"].map(
          (k) =>
            field(i, k, d) && (
              <div className="iq-dl" key={k}>
                <dt>{k}</dt>
                <dd>{new Date(field(i, k, d)).toLocaleDateString()}</dd>
              </div>
            ),
        )}
      </dl>
      {fields.length > 0 && (
        <>
          <h3>Tracker fields</h3>
          <dl>
            {fields.map((f) => (
              <div key={f.key} className="iq-dl">
                <dt>{proposed && f.key === "appliedforversion" ? "Proposed version" : f.name}</dt>
                <dd>{f.type === "markdown" ? <Markdown text={i.fields[f.key].join("\n")} /> : f.type==="link"||f.key==="relatedurl"?i.fields[f.key].map((value,n)=><div key={n}>
                  {isLegacyWiki(value)?value+" (defunct wiki)":/^https?:\/\/[^\s]+$/i.test(value)&&URL.canParse(value)?<a href={value} target="_blank" rel="noreferrer">{value}</a>:value}
                </div>):["votemover","voteseconder"].includes(f.key)?i.fields[f.key].map((value,n)=>{
                  const id=votePerson(i.raw,f.key,value);
                  return <div key={n}><PersonLink id={id} display={value}/></div>
                }) : f.type === "issue" ? i.fields[f.key].map((value, n) => (
                  <div key={n}>{/^[A-Z][A-Z0-9_]*-\d+$/.test(value)
                    ? <Link to={"/browse/" + value + (/^BALLOT-\d+$/.test(value) ? "?tab=ballot" : "")}>{value}</Link>
                    : value}</div>
                )) : f.valueSet || ["specification","relatedartifacts","organization","orgcategory","raisedinversion","relatedpages","ballotcycle","ballotproduct"].includes(f.key) ?
                  i.fields[f.key].map((value,n)=><div key={n}><Link title={"Find issues for "+value} to={viewPath("tracker = "+tr.key+" AND "+f.key+" = "+JSON.stringify(value)+" ORDER BY updated DESC",["key","summary","status","resolution","updated"])}>{value}</Link></div>)
                  : i.fields[f.key].map(value=>isLegacyWiki(value) ? value+" (defunct wiki)" : value).join(", ")}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
      <a href={"/fhir/" + (revision ?? "Task/" + i.id)} target="_blank" rel="noreferrer" className="iq-more">
        Task · version {i.versionId} <ExternalLink />
      </a>
    </aside>
  );
  return (
    <article className={"iq-detail" + (compact ? " iq-mini" : " page-frame")}>
      {!edit && !move && refreshWarning}
      <header className="iq-line">
        <Link to={"/t/" + tr.key}>{tr.key}</Link>
        <ChevronRight />
        <Link className="mono" to={path}>
          {i.key}
        </Link>
        <span className="iq-spacer" />
        {!fixed && <FollowIssue code={i.key} />}
        <button
          className="icon-button"
          title="Copy issue link"
          onClick={() =>
            navigator.clipboard.writeText(!compact && new URLSearchParams(location.search).has("tab") ? location.href : location.origin + path).then(
              () => notify("Link copied"),
              () => notify("Could not copy link", "error"),
            )
          }
        >
          <Link2 />
        </button>
        {fixed ? <Link className="button small" to={currentPath}>Open current issue</Link> : (
          <>
            {i.placement && loaded && settled && scopedWorkspace && d.me && i.versionId &&
              <CommunityEdit key={JSON.stringify([d.me, i.id])} issue={i} done={remember} />}
            {!i.placement && (
              <button className="button small quiet" aria-label="Edit" title="Edit issue" onClick={editable}>
                <Edit3 /> Edit
              </button>
            )}
            <AgentButton
              target={issueTargetFor({ task: i.raw, key: i.key, summary: i.summary, tracker: tr, spaceKey: sp?.key, spaceId: i.space })}
            />
          </>
        )}
      </header>
      {!fixed && i.parent && <Reference type={i.type==="ballot-vote"?"Ballot submission":"Parent"} id={i.parent} />}
      <h1>{i.summary}</h1>
      {fixed ? (
        <div className="iq-flow">
          <strong>Snapshot · revision {i.versionId}</strong>
          <span>{statusLabel(tr, i, { stateOnly: true })}</span>
          <small>Read only · Issue fields at this revision</small>
          {i.placement && <ResponsibleGroup issue={i} />}
        </div>
      ) : (
        <>
          <IssuePage task={i.raw} />
          <ReviewContext issue={i} />
          <WorkflowBar key={i.id} issue={i} tracker={tr} space={sp} ready={!!loaded && settled}
            done={loaded ? remember : undefined}
            openForm={(move, decision) => setMove({ issue: i, move, decision, actor: d.me })} />
          {tr.workflowKey==="fmg"&&i.type==="publication-request"&&<Publication issue={i}/> }
        </>
      )}
      {fixed && <Disposition issue={i} tracker={tr} />}
      <div className="iq-body">
        <div className="iq-story">
          {compact && (
            <>
              <button className="iq-option" aria-expanded={info} onClick={() => details(!info)}>
                <UserRound />
                <span className="iq-spacer">{i.placement && !i.assignee ? "No individual assignee" : user(d, i.assignee)}</span>
                <small>{info ? "Hide details" : "Show details"} <ChevronDown /></small>
              </button>
              {info && facts}
            </>
          )}
          {!fixed && <FormRequest issue={i} />}
          {!fixed && scope && settled && <LinkedRequests issue={i} />}
          {(fixed || i.description!==reviewOf(i.raw)?.question)&&<>
            <h3>Description</h3>
            {!settled && i.description?.length > 3000
              ? <p className="muted" aria-busy="true">Loading description…</p>
              : i.description ? <Markdown text={i.description} /> : <p className="muted">No description.</p>}
          </>}
          {i.sourceAttachmentUnavailable && (
            <p className="muted">An attachment from the original issue is unavailable in this import.</p>
          )}
          {!fixed && settled && (
            <>
              <Ballot issue={i} />
              <Attachments subject={"Task/" + i.id} />
              <IssueLinks key={i.id} issue={i} scope={scope} compact={compact} />
              <Discussion key={i.id} issue={i} compact={compact} />
            </>
          )}
        </div>
        {!compact && facts}
      </div>
      {edit && !i.placement && <Edit issue={edit} tracker={tr} close={() => setEdit(undefined)} warning={refreshWarning} />}
      {move && !fixed && move.issue.id === i.id && move.actor === d.me && (
        <Sheet className="iq-form-sheet" width={630} title={decisionLabel(tr, move.issue, move.move)} close={() => setMove(undefined)}>
          {refreshWarning}
          <WorkflowForm
            issue={move.issue}
            decision={move.decision}
            move={move.move}
            tracker={tr}
            space={sp}
            cancel={() => setMove(undefined)}
            done={(next) => {
              const status = stateName(tr, next.status);
              const result = next.status === move.issue.status ? "remains " + status : "moved to " + status;
              remember(next);
              setMove(undefined);
              notify(move.move.code==="tsc-vote"?"Vote saved · "+i.key:(isProposal(tr, move.move, i) ? "Proposal saved" : i.key + " updated") + " · " + result);
              d.refresh();
            }}
          />
        </Sheet>
      )}
    </article>
  );
}

/** A Task.partOf link proves a request belongs to a scope. It does not
 * establish the roster, a common review round or a reviewed revision. */
function LinkedRequests({ issue }: { issue: Issue }) {
  const d = useDirectory();
  const { data: children, error } = useData("linked-" + issue.id, async (signal) => {
    const rows = await all("Task?part-of=Task/" + issue.id + "&_count=100", signal);
    return rows.map(taskToIssue).sort((a, b) => Number(a.done) - Number(b.done) || a.key.localeCompare(b.key, undefined, { numeric: true }));
  });
  const { separate: data, rounds } = groupedReviews(children ?? []);
  const approvals = data?.filter((i) => i.type === "pss-approval") ?? [];
  const waiting = approvals.filter((i) => i.status === "review");
  const outcomes = ["agreed", "disagreed", "opted-out", "done"]
    .map((status) => ({ status, count: approvals.filter((i) => i.status === status).length }))
    .filter((x) => x.count);
  return (
    <section className="iq-linked">
      <Rounds issue={issue} rounds={rounds} />
      {error ? (
        <p role="alert">{error}</p>
      ) : !children ? (
        <p className="muted">Loading requests…</p>
      ) : data.length > 0 && (
        <>
          <h4>Requests without a recorded round</h4>
          <div className="iq-review-totals">
            <b>
              {approvals.length} linked approval{approvals.length === 1 ? "" : "s"}
            </b>
            {waiting.length > 0 && (
              <Link to={viewPath("key IN ("+waiting.map(i=>i.key).join(", ")+")", ["key", "summary", "status"])}>
                {waiting.length} awaiting response
              </Link>
            )}
            {outcomes.map((x) => (
              <span key={x.status}>
                {x.count} {x.status === "opted-out" ? "opted out" : x.status}
              </span>
            ))}
          </div>
          {data.length > 0 && (
            <>
              <div className="iq-linked-rows">
                {data.map((i) => (
                  <Link key={i.key} className="iq-linked-row" to={"/browse/" + i.key}>
                    <span className="mono">{i.key}</span>
                    <span>
                      {i.type !== "pss-approval" && <small>{field(i, "type", d)} · </small>}
                      {i.summary}
                    </span>
                    <State i={i} />
                  </Link>
                ))}
              </div>
              <Link className="iq-more" to={viewPath("key IN ("+data.map(i=>i.key).join(", ")+")", ["key", "summary", "type", "status"])}>
                All {data.length} linked issues
              </Link>
            </>
          )}
          <small>Counts cover linked requests only. The parent link does not identify a review round or scope revision.</small>
        </>
      )}
    </section>
  );
}
function IssueLinks({issue,scope,compact}:{issue:Issue;scope:boolean;compact:boolean}) {
  const section=useRef<HTMLElement>(null);
  const [ready,load]=useState(!compact);
  const href=useWorkspace(s=>s.href);
  const target=new URL(href,location.origin).searchParams.get("tab");
  useEffect(()=>{
    if (!compact && (target==="pages" || target==="links")) section.current?.scrollIntoView({block:"start"});
  },[compact,target]);
  // Don't start full-text searches while stepping through offscreen previews.
  useEffect(()=>{
    if (ready) return;
    const observer=new IntersectionObserver(entries=>{
      if (entries.some(e=>e.isIntersecting)) load(true);
    });
    observer.observe(section.current!);
    return ()=>observer.disconnect();
  },[ready]);
  return <section ref={section} className="iq-links">
    <h3>Links</h3>
    {issue.links.map((l,n)=><Reference key={n} type={l.type} id={l.target}/>)}
    {ready && !scope && issue.type!=="ballot-submission" && <IssueRows query={"parent = "+issue.key} limit={6} heading="Subtasks" />}
    {ready && issueKeyPattern.test(issue.key) && <IssuePages issueKey={issue.key}/>}
    {!ready && <span/>}
  </section>;
}

function Reference({ type, id }: { type: string; id: string }) {
  const path = id.includes("/") ? id : "Task/" + id;
  const { data: value, error } = useData(path, (s) => read(path, s));
  if (error || !value)
    return (
      <p>
        {type} · {id}
      </p>
    );
  if (value.resourceType !== "Task")
    return (
      <p>
        {type} · <Link to={pageUrl(value)}>{value.title || id}</Link>
      </p>
    );
  const i = taskToIssue(value);
  return (
    <p>
      {type} ·{" "}
      <Link to={"/browse/" + i.key} title={i.summary}>
        {i.key} {i.type==="ballot-definition"?i.fields.ballotcycle?.[0]:i.summary}
      </Link>
    </p>
  );
}

// Keep the opened form independent of later permission probes and live changes.
// The server still checks the original actor, Task version and authority on save.
function CommunityEdit({ issue, done }: { issue: Issue; done: (next: Issue) => void }) {
  const { me, refresh } = useDirectory();
  const { data, error } = useData(issue.id + "#" + issue.versionId, signal => loadEdit(issue, me, signal));
  const [form, open] = useState<EditForm>();
  return <>
    {data && <button className="button small quiet" aria-label="Edit" title="Edit issue" onClick={() => open(data)}>
      <Edit3 /> Edit
    </button>}
    {error && !form && <button className="button small quiet" title="Couldn’t check edit access" onClick={refresh}>Retry edit check</button>}
    {form && issue.id === form.issue.id && form.actor === me &&
      <IssueEditSheet form={form} current={issue} done={done} close={() => open(undefined)} />}
  </>;
}

function IssueEditSheet({ form: opened, current, done, close }: {
  form: EditForm; current: Issue; done: (next: Issue) => void; close: () => void;
}) {
  const { me, users, refresh } = useDirectory();
  const [review, update] = useState<EditReview>({ form: opened, draft: opened.initial, conflicts: [] });
  const { form, draft, conflicts } = review;
  const [stale, markStale] = useState(false);
  const [loading, load] = useState(false);
  const reviewController = useRef<AbortController | null>(null);
  useEffect(() => () => reviewController.current?.abort(), []);
  const reviewStatus = useRef<HTMLParagraphElement>(null);
  const [pending, retain] = useState<ReturnType<EditForm["begin"]>>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const alert = useRef<HTMLParagraphElement>(null);
  const people = useId();
  const who = draft.assignee;
  const locked = busy || loading || !!pending || !!conflicts.length;
  const changed = stale || Number(current.versionId) > Number(form.issue.versionId);
  const currentActor = () => me === form.actor && me === useWorkspace.getState().me;
  const patch = (value: Partial<EditDraft>) => {
    update({ ...review, draft: { ...draft, ...value } });
    fail("");
  };
  const clear = (field: "description" | "assignee" | "labels", text: string) => form.canClear(field) &&
    <label className="iq-check">
      <input type="checkbox" checked={!!draft.clear[field]} onChange={e => patch({ clear: { ...draft.clear, [field]: e.target.checked } })}/>
      {text}
    </label>;
  function report(message: string) {
    fail(message);
    requestAnimationFrame(() => alert.current?.focus());
  }
  async function reviewLatest() {
    if (locked || !currentActor()) return;
    const controller = new AbortController();
    reviewController.current = controller;
    load(true);
    fail("");
    try {
      const next = await reviewEdit(form, draft, controller.signal);
      if (!currentActor() || controller.signal.aborted) return;
      update(next);
      markStale(false);
      refresh();
      requestAnimationFrame(() => reviewStatus.current?.focus());
    } catch (e) {
      if (currentActor() && !controller.signal.aborted)
        report(e instanceof ApiError && [401,403,404].includes(e.status)
          ? "Edit access is no longer available. Your draft is still here."
          : e instanceof TypeError ? "Couldn’t load the latest issue. Your draft is still here." : (e as Error).message);
    } finally { load(false); }
  }
  function display(value: EditDraft, field: EditField) {
    if (cleared(value,field)) return field === "assignee" ? "Unassign" : "Clear " + field;
    if (field === "type") return form.types.find(t => t.code === value.type)?.name || opened.types.find(t => t.code === value.type)?.name || value.type;
    if (field === "priority") return PRIORITIES.find(p => p.id === value.priority)?.name || value.priority;
    if (field === "assignee" && users.has(value.assignee)) return users.get(value.assignee)?.name + " · " + value.assignee;
    return value[field] || "Empty";
  }
  async function save() {
    if (busy || loading || conflicts.length || (changed && !pending) || !currentActor()) return;
    let submit = pending;
    if (!submit) {
      if (!draft.clear.assignee && who && who !== form.initial.assignee && !users.has(who))
        return report("Select an account ID from the directory.");
      try { submit = form.begin(draft); }
      catch (e) { return report((e as Error).message); }
    }
    wait(true);
    fail("");
    try {
      const next = await submit();
      if (!currentActor()) return;
      if (!next) throw Error("Unconfirmed edit");
      done(next);
      close();
      refresh();
      notify("Saved " + next.key);
    } catch (e) {
      if (!currentActor()) return;
      if (!(e instanceof ApiError) || e.status >= 500 || [408,429].includes(e.status)) {
        retain(() => submit);
        report("Couldn’t confirm the save. Retry the same changes or check the issue history.");
      } else {
        retain(undefined);
        if ([409,412].includes(e.status)) markStale(true);
        else report([401,403,404].includes(e.status) ? "You no longer have access to edit this issue. Your draft is still here." : e.message);
      }
    } finally { wait(false); }
  }
  function dismiss() {
    if (busy) return;
    if (pending) refresh();
    close();
  }
  return (
    <Sheet className="iq-form-sheet" title={"Edit " + form.issue.key} width={670} close={dismiss}>
      <form className="iq-form" onSubmit={e => { e.preventDefault(); void save(); }}>
        {form !== opened && (
          <section className="iq-reviewed-scope">
            <p role="status" tabIndex={-1} ref={reviewStatus}>
              Reviewing version {form.issue.versionId}. {conflicts.length
                ? "Choose a value for each field that changed in both drafts."
                : "Your edits are here alongside the latest changes. Nothing has been saved yet."}
            </p>
            {conflicts.map(field => {
              const label = field === "labels" ? "Labels" : field === "type" ? "Type" : FIELD_LABEL[field];
              const blocked = field === "type" && !form.types.some(t => t.code === draft.type)
                ? "This type is no longer available for the issue’s current state."
                : field === "description" && draft.clear.description && !form.canClear(field)
                  ? "The new description has other notes or metadata. It can no longer be cleared."
                  : "";
              return <fieldset key={field} aria-label={label + " conflict"}>
                <legend><strong>{label}</strong></legend>
                <div className="iq-fields">
                  <div>
                    <small>Your draft</small>
                    <p>{display(draft, field)}</p>
                    <button type="button" className="button small" disabled={!!blocked}
                      onClick={() => update(resolveEdit(review, field, "mine"))}>Keep mine</button>
                    {blocked && <p>{blocked}</p>}
                  </div>
                  <div>
                    <small>Latest</small>
                    <p>{display(form.initial, field)}</p>
                    <button type="button" className="button small"
                      onClick={() => update(resolveEdit(review, field, "latest"))}>Use latest</button>
                  </div>
                </div>
              </fieldset>;
            })}
          </section>
        )}
        <fieldset className="iq-editor" disabled={locked}>
          <label>
            Summary
            <input data-initial-focus className="input" required value={draft.summary} onChange={e => patch({summary:e.target.value})}/>
          </label>
          <div>
            <label>
              Description
              <textarea className="input" rows={6} disabled={draft.clear.description} value={draft.description}
                onChange={e => patch({description:e.target.value})}/>
            </label>
            {clear("description","Clear description")}
          </div>
          <div className="iq-fields">
            <div>
              <label>
                Assignee
                <input className="input" type="search" list={people} value={who} placeholder="Unassigned"
                  disabled={draft.clear.assignee} onChange={e => patch({assignee:e.target.value})}/>
              </label>
              <datalist id={people}>{[...users.values()]
                .filter(u => [u.id,u.name,u.login].some(s => s?.toLowerCase().includes(who.toLowerCase())))
                .slice(0,70).map(u => <option key={u.id} value={u.id}>{u.name}</option>)}</datalist>
              {users.has(who) && !draft.clear.assignee && <small>{users.get(who)?.name}</small>}
              {clear("assignee","Unassign")}
            </div>
            {form.types.length > 1 && <label>
              Type
              <select className="input" value={draft.type} onChange={e => patch({type:e.target.value})}>
                {form.types.map(t => <option key={t.code} value={t.code}>{t.name}</option>)}
              </select>
            </label>}
            <label>
              Priority
              <select className="input" value={draft.priority} onChange={e => patch({priority:e.target.value})}>
                {PRIORITIES.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          </div>
          <div>
            <label>
              Labels
              <textarea className="input" rows={2} disabled={draft.clear.labels} placeholder="One label per line"
                value={draft.labels} onChange={e => patch({labels:e.target.value})}/>
            </label>
            {clear("labels","Clear labels")}
          </div>
        </fieldset>
        {error && <p tabIndex={-1} ref={alert} role="alert">{error}</p>}
        <div className="iq-actions">
          {changed && !pending && !busy && !conflicts.length && <>
            <span role="alert" className="iq-spacer">This issue changed. Your draft is still here.</span>
            <button className="button" type="button" disabled={loading} onClick={reviewLatest}>
              {loading ? "Checking…" : "Review latest"}
            </button>
          </>}
          <button className="button quiet" type="button" disabled={busy} onClick={dismiss}>{pending ? "Check issue" : "Cancel"}</button>
          <button className="button primary" type="submit" disabled={busy || loading || !!conflicts.length || (changed && !pending)}>{busy ? "Saving…" : pending ? "Retry save" : "Save"}</button>
        </div>
      </form>
    </Sheet>
  );
}

function Edit({ issue: i, tracker: t, close, warning }: { issue: Issue; tracker: Tracker; close: () => void; warning?: ReactNode }) {
  const d = useDirectory();
  const editableFields = t.fields.filter(f => f.key !== "workgroup" && !t.locked.includes(f.key));
  const authority=d.spaces.find(space=>space.id===i.space)?.authority;
  const text=!["FHIR","CDA"].includes(t.key)||permitted(authority,d.me,"edit-text");
  const assign=!["FHIR","CDA"].includes(t.key)||permitted(authority,d.me,"assign-group");
  const [current, update] = useState(i),
    [assignee, set] = useState(i.assignee || ""),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const [link, connect] = useState(""),
    [labels, tag] = useState(i.labels.join(", "));
  const patch = (p: Partial<Issue>) => update({ ...current, ...p });
  async function save() {
    if (busy) return;
    wait(true);
    try {
      const owner = assignee.trim()
        ? d.users.get(assignee) || [...d.users.values()].find((u) => u.name === assignee || u.login === assignee)
        : undefined;
      if (assignee.trim() && !owner) throw Error("Select a person from the directory or leave assignee blank.");
      const next = {
        ...current,
        assignee: owner?.id,
        labels: [
          ...new Set(
            labels
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean),
          ),
        ],
        modifiedBy: d.me,
        updated: new Date().toISOString(),
      };
      if (link.trim()) {
        const target = await issueByKey(link.trim().toUpperCase());
        if (target.id === i.id) throw Error("Choose a different issue.");
        next.links = [...next.links, { target: target.id, type: "relates to" }];
      }
      await write("PUT", "Task/" + i.id, issueToTask(next, t), guard(i));
      notify("Saved " + i.key);
      close();
      d.refresh();
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet className="iq-form-sheet" title={"Edit " + i.key} width={670} close={close}>
      {warning}
      <form
        className="iq-editor"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        {!text && <small>Only a co-chair of the responsible group or an issue administrator can edit the submitted text and assignment.</small>}
        <label>
          Summary
          <input className="input" readOnly={!text} required value={current.summary} onChange={(e) => patch({ summary: e.target.value })} />
        </label>
        <label>
          Description
          <textarea rows={6} readOnly={!text} className="input" value={current.description} onChange={(e) => patch({ description: e.target.value })} />
        </label>
        <div className="iq-fields">
          <label>
            Assignee
            {assign ? <PersonInput value={assignee} set={set} /> : <input className="input" readOnly value={d.users.get(assignee)?.name||assignee||"Unassigned"} />}
          </label>
          <label>
            Responsible space
            <select className="input" disabled={!assign} value={current.space} onChange={(e) => patch({ space: e.target.value })}>
              {d.spaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          {!t.requiresPage && t.types.some((x) => x.pickable && x.code === current.type) && (
            <label>
              Type
              <select className="input" value={current.type} onChange={(e) => patch({ type: e.target.value })}>
                {t.types
                  .filter((x) => x.pickable && supportsState(t, current.status, x.code))
                  .map((x) => (
                    <option key={x.code} value={x.code}>
                      {x.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <label>
            Priority
            <select className="input" value={current.priority} onChange={(e) => patch({ priority: e.target.value as Issue["priority"] })}>
              {PRIORITIES.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Due date
            <input className="input" type="date" value={current.due || ""} onChange={(e) => patch({ due: e.target.value || undefined })} />
          </label>
          <label>
            Labels, separated by commas
            <input className="input" value={labels} onChange={(e) => tag(e.target.value)} />
          </label>
          <label>
            Link related issue
            <input placeholder="Issue key" className="input" value={link} onChange={(e) => connect(e.target.value)} />
          </label>
        </div>
        {!!editableFields.length && <details>
          <summary>Tracker fields</summary>
          {editableFields.map((f) => {
              const setValues = (v: string) => patch({ fields: { ...current.fields, [f.key]: v.split("\n") } });
              const v = current.fields[f.key]?.join("\n") || "";
              return (
                <label key={f.key}>
                  {f.name}
                  {f.multiple ? " · one per line" : ""}
                  {f.options?.length && !f.multiple ? (
                    <select className="input" value={v} onChange={(e) => setValues(e.target.value)}>
                      <option value="">None</option>
                      {f.options.map((o) => (
                        <option key={o}>{o}</option>
                      ))}
                    </select>
                  ) : (
                    <textarea
                      className="input"
                      value={v}
                      rows={f.multiple || f.type === "markdown" ? 3 : 1}
                      onChange={(e) => setValues(e.target.value)}
                    />
                  )}
                </label>
              );
            })}
        </details>}
        {error && <p role="alert">{error}</p>}
        <div className="iq-actions">
          <button className="button quiet" type="button" onClick={close}>
            Cancel
          </button>
          <button className="button primary" disabled={busy}>
            Save changes
          </button>
        </div>
      </form>
    </Sheet>
  );
}
function PersonInput({ value, set }: { value: string; set: (x: string) => void }) {
  const users = useWorkspace((s) => s.users);
  return (
    <>
      <input className="input" type="search" list="iq-directory" value={value} onChange={(e) => set(e.target.value)} placeholder="Unassigned" />
      <datalist id="iq-directory">
        {[...users.values()]
          .filter((u) => (u.name + " " + u.login + " " + u.id).toLowerCase().includes(value.toLowerCase()))
          .slice(0, 70)
          .map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
            </option>
          ))}
      </datalist>
    </>
  );
}

function Discussion({ issue: i, compact }: { issue: Issue; compact: boolean }) {
  const d = useDirectory();
  const href = useWorkspace(s=>s.href);
  const requested = compact ? null : new URL(href,location.origin).searchParams.get("tab");
  type Tab = "discussion" | "history";
  const [localTab,choose] = useState<Tab>("discussion");
  const tab = compact ? localTab : requested==="history" ? requested : "discussion";
  const tabs = useRef<HTMLDivElement>(null);
  const initial = useRef(!compact && tab!=="discussion");
  useEffect(()=>{
    if (!initial.current) return;
    initial.current=false;
    tabs.current?.scrollIntoView({block:"start"});
  },[]);
  function setTab(next:Tab) {
    if (compact) return choose(next);
    const url=new URL(location.href);
    if (next==="discussion") url.searchParams.delete("tab");
    else url.searchParams.set("tab",next);
    go(url.pathname+url.search,true);
  }
  const history = tab === "history";
  const target = "Task/" + i.id;
  const [search, filter] = useState("");
  const { data: records, error: historyError } = useData(history ? target + "-records" : "", async (s) => {
    const [changes, forms] = await Promise.all([
      all("Provenance?target=" + target + "&_count=200", s),
      all("QuestionnaireResponse?subject=" + target + "&_count=200", s),
    ]);
    return issueHistory(target, changes, forms);
  });
  const tracker = d.trackers.find(t => t.id === i.tracker);
  const links = records?.links.filter(link =>
    ("ballot " + link.key + " " + (link.action === "add" ? "added" : "removed") + " " + link.history).toLowerCase().includes(search.trim().toLowerCase()));
  const { data: value, error } = useData(history ? target + "-versions" : "", (s) =>
    instanceHistory(target, s),
  );
  const comments = useIssueComments(target);
  const versions = history ? (value ?? []).map(taskToIssue) : [];
  const timeline = history ? [
    ...versions.map((version,n) => ({
      at: records?.native.get(version.versionId || "")?.recorded || version.updated,
      version, prev: versions[n+1],
    })),
    ...(records?.timeline ?? []),
    ...(comments.data ?? []).map(commToComment).map(comment => ({at:comment.created,comment})),
  ].sort((a,b) => Date.parse(b.at) - Date.parse(a.at)) : [];
  return (
    <div className="iq-notes">
      <div ref={tabs} className="iq-line iq-note-tabs">
        <button className="button quiet" aria-pressed={tab==="discussion"} onClick={() => setTab("discussion")}>
          <MessageSquare />
          Discussion
        </button>
        <button className="button quiet" aria-pressed={history} onClick={() => setTab("history")}>
          <History />
          History
        </button>
      </div>
      <div hidden={tab!=="discussion"}><IssueComments key={target} issue={i} comments={comments} visible={tab==="discussion"} /></div>
      {error && <p role="alert">{error}</p>}
      {history && (
        <input
          className="input"
          type="search"
          value={search}
          onChange={(e) => filter(e.target.value)}
          placeholder="Filter history and comments"
        />
      )}
      {history && <Link to={"/analytics?target="+target}>Activity history</Link>}
      {history && historyError && <p role="alert">{historyError}</p>}
      {history && (!value || !records) && !error && !historyError && <p role="status">Loading history…</p>}
      {history && comments.error && <p role="alert">{comments.error}</p>}
      {timeline.map(entry => {
        if ("deletion" in entry) {
          const {id, version, author, display} = entry.deletion;
          const label = "Deleted version " + version;
          if (search && !(label + " " + (author ? user(d, author) : display)).toLowerCase().includes(search.toLowerCase())) return null;
          return <div key={"deletion-"+id} className="iq-history-comment">
            <b>{label}</b><br/>
            <small>{author ? <PersonLink id={author}/> : display} · {new Date(entry.at).toLocaleString()}</small>
          </div>;
        }
        if ("comment" in entry) {
          const c = entry.comment;
          if (search && !["comment",user(d,c.author),c.body].join(" ").toLowerCase().includes(search.toLowerCase())) return null;
          return <details key={"comment-"+c.id} className="iq-history-comment">
            <summary>
              <b>Comment</b> · {c.body.length > 180 ? c.body.slice(0,180).replace(/\s+\S*$/, "")+"…" : c.body}
              <br/><small><PersonLink id={c.author}/> · {new Date(c.created).toLocaleString()}</small>
            </summary>
            <Link to={"/browse/"+i.key+"?comment="+c.id}>Open in discussion</Link>
            <Markdown text={c.body} recipients={c.raw?.recipient}/>
          </details>;
        }
        if ("version" in entry) {
          const {version, prev} = entry;
          const event = records?.native.get(version.versionId || "");
          const person = event?.systemAgent || user(d, version.modifiedBy || version.reporter);
          const keys = [
            "summary",
            "description",
            "status",
            "assignee",
            "labels",
            "priority",
            "reporter",
            "type",
            "resolution",
            "due",
            "space",
            ...(version.placement || prev?.placement ? ["Responsible group"] : []),
            "links",
            ...new Set([...Object.keys(version.fields), ...Object.keys(prev?.fields || {})].map((f) => "field:" + f)),
          ];
          const text = (x: Issue, key: string) =>
            key === "Responsible group" ? groupHistory(x, d.spaces) :
            key === "status" && x.placement ? statusLabel(d.trackers.find(t => t.id === x.tracker), x, { stateOnly: true }) :
            key === "description" ? x.description : key === "links" ? x.links.map((l) => l.type + " " + l.target).join(", ") : field(x, key, d);
          const changes = keys.flatMap((k) => {
            const from = prev ? text(prev, k) : "",
              to = text(version, k);
            if (from === to || (!prev && !to)) return [];
            const label = d.trackers.find((t) => t.id === version.tracker)?.fields.find((f) => "field:" + f.key === k)?.name ||
              (k === "status" ? "Status" : k === "resolution" ? "Resolution" : k);
            return [{ label, from, to }];
          });
          const label =
            (event?.form || event?.systemAgent ? event?.label?.replace(/^scripts\/[\w.-]+:\s*/, "") : undefined) || (!prev ? (i.id.startsWith("jira-") ? "Imported snapshot" : "Created issue") : changes.map((c) => c.label).join(", ") || "Edited issue");
          if (search && !(person + " " + label + " " + JSON.stringify([changes,event?.form?.item])).toLowerCase().includes(search.toLowerCase())) return null;
          return (
            <details key={version.versionId}>
              <summary>
                <b>
                  v{version.versionId} · {label}
                </b>
                <br />
                <small>
                  {event?.systemAgent || <PersonLink id={version.modifiedBy || version.reporter}/>} · {new Date(event?.recorded || version.updated).toLocaleString()}
                </small>
              </summary>
              {changes.map(({ from, to, label }) => (
                <p key={label}>
                  <strong>{label} </strong>{" "}
                  {from && (
                    <>
                      <del>{from}</del> →{" "}
                    </>
                  )}
                  {to || "Cleared"}
                </p>
              ))}
              {event?.form && (
                <details>
                  <summary>Submitted answers</summary>
                  <Answers response={event.form} />
                </details>
              )}
            </details>
          );
        }
        if ("edit" in entry) {
          const { id, field, text, author, history, at } = entry.edit;
          if (search && ![field, text, author, history].join(" ").toLowerCase().includes(search.toLowerCase())) return null;
          return (
            <section key={id} className="iq-replay iq-source-change">
              <b>{field}</b> · {text}
              <br />
              <small>{author} · Jira {history} · <time dateTime={at}>{new Date(at).toLocaleString()}</time></small>
            </section>
          );
        }
        if ("original" in entry) {
          const { from, to, history, at } = entry.original;
          if (search && ![from,to,history,"original Jira change"].join(" ").toLowerCase().includes(search.toLowerCase())) return null;
          return (
            <section key={history} className="iq-replay iq-source-change">
              <b>Original Jira change</b> · {from} → {to}
              <br />
              <small>Jira {history} · <time dateTime={at}>{new Date(at).toLocaleString()}</time></small>
            </section>
          );
        }
        const step = entry.step;
        const {action, path} = describeStep(step, tracker);
        const person = user(d, step.author);
        if (search && ![person, action, path, step.code, JSON.stringify(step.form.item)].join(" ").toLowerCase().includes(search.toLowerCase())) return null;
        return (
          <details className="iq-replay" key={step.form.id}>
            <summary>
              <b>{action}</b> · {path}
              {step.inferred && <strong> · Reconstructed</strong>}
              <br />
              <small><PersonLink id={step.author}/> · Jira · {step.form.authored && new Date(step.form.authored).toLocaleString()}</small>
            </summary>
            <Answers response={step.form} />
          </details>
        );
      })}
      {history && links && links.length > 0 && (
        <details className="iq-ballot-log" key={search ? "match" : "all"} open={!!search}>
          <summary><b>Ballot link history · {links.length} {links.length === 1 ? "change" : "changes"}</b></summary>
          <p>These are historical link changes. A vote can be linked and later removed.</p>
          {links.map(link => (
            <div key={link.history + link.action + link.key} title={"Jira change " + link.history}>
              <a href={"https://jira.hl7.org/browse/" + link.key} target="_blank" rel="noreferrer">{link.key}</a>
              <span>{link.action === "add" ? "Added" : "Removed"}</span>
              <time dateTime={link.at}>{new Date(link.at).toLocaleString()}</time>
            </div>
          ))}
        </details>
      )}

    </div>
  );
}

type BulkProps = { items: Issue[]; close: () => void; finish: () => void };
export function Bulk(props: BulkProps) {
  const { items, close } = props;
  const projected = items.some(isProjection);
  const key = projected ? JSON.stringify(items.map(i => [i.id, i.versionId])) : "";
  const { data, error } = useSnapshot(key, signal =>
    completeSelection(items, path => read(path, signal)));
  const complete = projected ? data : items;
  const warning = complete && bulkEditWarning(complete);
  if (complete && !warning) return <BulkEditor {...props} items={complete} />;
  return (
    <Sheet title={"Review " + items.length + " issues"} close={close} width={580}>
      {warning ? <p>{warning}</p> : error ? <p role="alert">{error}</p> : <p role="status">Loading selected revisions…</p>}
    </Sheet>
  );
}

function BulkEditor({ items, close, finish }: BulkProps) {
  const d = useDirectory();
  const [mode, choose] = useState("label"),
    [value, set] = useState(""),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const [review, inspect] = useState(false);
  const tracker = (i: Issue) => d.trackers.find((t) => t.id === i.tracker)!;
  const t = tracker(items[0]);
  const moves = items.every((i) => i.tracker === t.id)
    ? transitionsFrom(t, items[0].status, items[0].type).filter((m) =>
        items.every((i) => !checkGuard(m, i) && !pollBlock(i,m.code,Date.now()) && transitionsFrom(t, i.status, i.type).some((o) => o.code === m.code)),
      )
    : [];
  const move = moves.find((m) => mode === "tx/" + m.code);
  const mayAssign=items.every(i=>!["FHIR","CDA"].includes(tracker(i).key)||permitted(d.spaces.find(s=>s.id===i.space)?.authority,d.me,"assign-group"));
  const blocked = move
    ? items.filter((i) =>
        restriction(
          move,
          d.spaces.find((s) => s.id === i.space),
          d.me,t.key,i,
        ),
      )
    : [];
  const person = value.trim() ? d.users.get(value) || [...d.users.values()].find((u) => u.name === value || u.login === value) : undefined;
  const ready = mode === "priority" ? !!value : mode === "assignee" ? !value || !!person : !!value.trim();
  async function apply() {
    if (!ready || !d.me || busy) return;
    wait(true);
    try {
      const entry = items.map((i) => {
        const patch =
          mode === "label"
            ? { labels: [...new Set([...i.labels, value.trim()])] }
            : mode === "priority"
              ? { priority: value as Issue["priority"] }
              : { assignee: person?.id };
        const resource = issueToTask({ ...i, ...patch, updated: new Date().toISOString(), modifiedBy: d.me }, tracker(i));
        return { resource, request: { method: "PUT", url: "Task/" + i.id, ifMatch: guard(i)["If-Match"] } };
      });
      await write("POST", "", { resourceType: "Bundle", type: "transaction", entry });
      notify("Updated " + items.length + " issues");
      finish();
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  const operation = mode === "label" ? "Add label" : mode === "priority" ? "Set priority" : "Assign to";
  const preview =
    mode === "assignee" ? person?.name || "Unassigned" : mode === "priority" ? PRIORITIES.find((p) => p.id === value)?.name : value;
  if (move && review) return <BatchTransition items={items} move={move} tracker={t} close={() => inspect(false)} finish={finish} />;
  return (
    <Sheet className="iq-filter-sheet" title={"Review " + items.length + " issues"} close={() => !busy && close()} width={580}>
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
              <option value="label">Add label</option>
              <option value="priority">Set priority</option>
              <option value="assignee" disabled={!mayAssign}>Assign</option>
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
            {move ? (
              <p>Review each form before submitting.</p>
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
            Your current role does not allow this action on {blocked.map((i) => i.key).join(", ")}. The server checks each issue again at
            submission.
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
            <button className="button primary" disabled={move ? !!blocked.length : !ready} onClick={() => inspect(true)}>
              {move ? "Review forms" : "Preview edit"}
            </button>
          )}
        </div>
      </div>
    </Sheet>
  );
}
function revisionChanges(prior: Issue, current: Issue, tracker: Tracker) {
  const labels = changedFields(prior, current).map(k => FIELD_LABEL[k]);
  for (const {key, name} of tracker.fields)
    if (JSON.stringify(prior.fields[key]) !== JSON.stringify(current.fields[key])) labels.push(name);
  if (JSON.stringify(prior.labels) !== JSON.stringify(current.labels)) labels.push("Labels");
  if (JSON.stringify(prior.links) !== JSON.stringify(current.links)) labels.push("Links");
  return labels.length ? "Changed fields include " + labels.join(", ") + "." : "Check the latest issue and workflow before continuing.";
}
function BatchTransition({ items: selection, close, finish, move, tracker }: BulkProps & { move: Transition; tracker: Tracker }) {
  const d = useDirectory();
  const [step, set] = useState(0);
  // Capture each revision at selection. Only explicit restaging can advance it.
  const [items, replace] = useState(selection);
  const [latest, compare] = useState<Issue>();
  type Row = { conflict?: boolean; draft?: QuestionnaireResponse; withdrawn?: boolean; checked?: string; error?: string; saved?: string };
  const [rows, update] = useState<Record<string, Row>>({});
  const [busy, wait] = useState<"checking" | "saving" | "reading" | "">("");
  const current = latest ?? items[step];
  const space = current && d.spaces.find((s) => s.id === current.space);
  const completed = items.filter((i) => rows[i.id]?.saved).length;
  const excluded = items.filter((i) => rows[i.id]?.withdrawn).length;
  const pending = items.filter((i) => !rows[i.id]?.saved && !rows[i.id]?.withdrawn);
  const checked = pending.every((i) => rows[i.id]?.checked);
  const ready = pending.length > 0 && pending.every((i) => rows[i.id]?.draft && !rows[i.id]?.conflict);
  function patch(id: string, change: Row) {
    update((prev) => ({ ...prev, [id]: { ...prev[id], ...change } }));
  }
  function next(change: Row) {
    if (latest && change.draft) replace(items.map(i => i.id === latest.id ? latest : i));
    compare(undefined);
    patch(current.id, { ...change, error: undefined, checked: undefined, conflict: !change.draft && rows[current.id]?.conflict });
    const remaining = items.findIndex((i) => i.id !== current.id && !rows[i.id]?.draft && !rows[i.id]?.withdrawn);
    set(remaining < 0 ? items.length : remaining);
  }
  async function review(index: number) {
    const prior = items[index];
    if (!rows[prior.id]?.conflict) return set(index);
    wait("reading");
    try {
      const fresh = taskToIssue(await read("Task/" + prior.id));
      if (fresh.id !== prior.id || fresh.key !== prior.key || fresh.tracker !== tracker.id)
        throw Error("Could not confirm the current issue.");
      const available = transitionsFrom(tracker, fresh.status, fresh.type).some(t => t.code === move.code);
      if (!available) throw Error(move.name + " is no longer available in " + stateName(tracker, fresh.status) + ". Review its history before continuing.");
      const denied = checkGuard(move, fresh) || restriction(move, d.spaces.find(s => s.id === fresh.space), d.me, tracker.key, fresh);
      if (denied) throw Error(denied);
      compare(fresh);
      set(index);
    } catch (e: any) {
      patch(prior.id, {error:e.message});
    } finally { wait(""); }
  }
  async function run(preview: boolean) {
    if (!ready || busy || !d.me || (!preview && !checked)) return;
    wait(preview ? "checking" : "saving");
    try {
      for (const i of pending) {
        if (d.me !== useWorkspace.getState().me) break;
        patch(i.id, { checked: undefined, error: undefined });
        try {
          const result = await transition(i, move, rows[i.id].draft!, preview);
          if (preview) {
            if (result?.resourceType !== "OperationOutcome" || result.issue?.[0]?.severity !== "information")
              throw Error("Could not confirm this change.");
            patch(i.id, { checked: result.issue[0].diagnostics || "Ready" });
          } else {
            if (result?.id !== i.id || !result.meta?.versionId) throw Error("Check the issue history before retrying.");
            patch(i.id, { saved: result.meta.versionId });
          }
        } catch (e: any) {
          patch(i.id, { error: e.message, conflict: e instanceof ApiError && [409, 412].includes(e.status) });
        }
      }
    } finally {
      wait("");
    }
  }
  function leave() {
    if (busy) return;
    if (completed) finish();
    else close();
  }
  return (
    <Sheet className="iq-form-sheet" title={move.name + " · " + (current ? step + 1 + " of " + items.length : "Review")} close={leave} width={680}>
      {current ? (
        <>
          <div className="iq-line">
            <b>{current.key}</b>
            <small>v{current.versionId}</small>
            <span className="iq-spacer" />
            <button className="button small" onClick={() => next({ withdrawn: true })}>Withdraw from batch</button>
          </div>
          {latest && <div className="iq-proposal-note">
            <strong>Review v{items[step].versionId} → v{latest.versionId}</strong>
            <p>{revisionChanges(items[step], latest, tracker)}</p>
            <Link to={"/browse/" + latest.key} target="_blank">Open current issue ↗</Link>
            <p>Review your answers and stage again to use this revision.</p>
            <details><summary>Previously staged answers</summary><Answers response={rows[current.id].draft!} /></details>
          </div>}
          <p>{current.summary}</p>
          {space ? <WorkflowForm
            key={current.id}
            issue={current}
            tracker={tracker}
            space={space}
            move={move}
            done={() => {}}
            cancel={rows[current.id]?.draft ? () => {compare(undefined); set(items.length)} : leave}
            staged={rows[current.id]?.draft}
            stage={(draft) => next({ draft, withdrawn: false })}
          /> : <p role="alert">Unknown space. Withdraw this issue or reload the selection.</p>}
        </>
      ) : (
        <>
          <p role="status">
            {completed} saved · {excluded} withdrawn · {pending.length} pending
            {busy === "reading" && " · Loading latest revision…"}
            {busy === "checking" && " · Checking revisions, permissions and answers…"}
          </p>
          <p className="muted">Each issue saves separately. The server checks revisions and permissions again when you submit.</p>
          <div className="iq-batch">
            {items.map((i, n) => {
              const row = rows[i.id];
              return (
                <section key={i.id}>
                  <div className="iq-line">
                    <b>{i.key}</b>
                    <small>v{i.versionId}</small>
                    <span className="iq-spacer" />
                    {row.saved ? (
                      <Link to={"/browse/" + i.key + "?revision=Task/" + i.id + "/_history/" + row.saved} target="_blank">Saved · v{row.saved}</Link>
                    ) : row.withdrawn ? (
                      <button className="button quiet small" disabled={!!busy} onClick={() => review(n)}>Restore to batch</button>
                    ) : (
                      <>
                        <button className="button quiet small" disabled={!!busy} onClick={() => review(n)}>{row.conflict ? "Review latest" : "Revise"}</button>
                        <button className="button quiet small" disabled={!!busy} onClick={() => patch(i.id, { withdrawn: true, checked: undefined })}>Withdraw</button>
                      </>
                    )}
                  </div>
                  <div>{i.summary}</div>
                  {row.withdrawn ? <small>Withdrawn · No change</small> : row.error ? <p role="alert">{row.error}</p>
                    : row.checked ? <p>{row.checked}</p> : null}
                  {row.draft && <details><summary>Review answers</summary><Answers response={row.draft} /></details>}
                </section>
              );
            })}
          </div>
          <div className="iq-actions">
            <button className="button quiet" disabled={!!busy} onClick={leave}>{completed ? "Finish" : "Cancel"}</button>
            {!!pending.length && (
              <button className="button primary" disabled={!!busy || !ready} onClick={() => run(!checked)}>
                {busy === "saving" ? "Saving…" : busy ? "Checking…" : !checked ? "Check changes" : "Submit " + pending.length + (pending.length === 1 ? " change" : " changes")}
              </button>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}
function linkedMotions(text: string) {
  return text.split(/\[Carried motion\]\((\/pages\/[a-z0-9.-]+\?version=\d+&motion=[a-z0-9.-]+)\)/i)
    .map((part, i) => i % 2 ? <Link key={i} to={part}>Carried motion</Link> : part);
}
function Answers({ response }: { response: QuestionnaireResponse }) {
  const lines = (items: QuestionnaireResponse["item"]): ReactNode =>
    items?.map((x, i) => (
      <div key={i}>
        {x.answer && (
          <p>
            <strong>{questionLabel(x)}</strong> · {linkedMotions(x.answer.map(answerText).join(", "))}
          </p>
        )}
        {lines(x.item)}
        {x.answer?.map((a, k) => <div key={k}>{lines(a.item)}</div>)}
      </div>
    ));
  return (
    <div>
      {lines(response.item)}
      {response.id && <small><a href={"/fhir/QuestionnaireResponse/"+response.id} target="_blank" rel="noreferrer">QuestionnaireResponse ↗</a></small>}
    </div>
  );
}

type FlowProps = { issue: Issue; tracker: Tracker };
type WorkflowActions = {
  form: (move: Transition) => DecisionForm | undefined;
  reason: (move: Transition) => string;
  pick: (move: Transition) => void;
};

function Disposition({ issue: i, tracker: t, actions }: FlowProps & { actions?: WorkflowActions }) {
  const heading = dispositionHeading(t, i);
  if (!heading) return null;
  const proposed = heading === "Proposed disposition";
  return (
    <section className="iq-proposal" data-disposition={proposed ? "proposed" : "recorded"}>
      <h3>{heading} <strong>{resolutionName(t, i.resolution)}</strong></h3>
      <DispositionEvidence issue={i} />
      {i.fields.resolutiondescription?.length ? <Markdown text={i.fields.resolutiondescription.join("\n")} /> : null}
      {proposed && actions && <ProposalActions issue={i} tracker={t} actions={actions} />}
    </section>
  );
}

function editProposal(t: Tracker, i: Issue) {
  return transitionsFrom(t, i.status, i.type).find(m => isProposal(t, m, i));
}
function ProposalActions({ issue: i, tracker: t, actions }: FlowProps & { actions: WorkflowActions }) {
  const edit = editProposal(t, i);
  const next = proposedAction(t, i);
  const previous = edit && actions.form(edit)?.previousResponse;
  return (
    <>
      <div className="iq-proposal-buttons">
        {next && actions.form(next) && (
          <button className="button small primary" onClick={() => actions.pick(next)}>
            <ArrowRight />
            {next.name}
          </button>
        )}
        {edit && actions.form(edit) && (
          <button className="button quiet small" onClick={() => actions.pick(edit)}>
            <Edit3 />
            Edit proposal
          </button>
        )}
      </div>
      {(next?.code.startsWith("resolve-") || next?.code === "defer") && (
        <small>
          Review the disposition and record the work group’s vote from the minutes in the resolution form.
        </small>
      )}
      {next?.code === "duplicate" && <small>Identify the original issue to mark this one as a duplicate.</small>}
      {next?.code === "withdraw" && <small>Withdrawal closes the issue as retracted.</small>}
      {!next && <small>This disposition has no direct resolution action. Review the workflow for next steps.</small>}
      {previous && <PriorNote response={previous} />}
    </>
  );
}
function WorkflowBar({ issue: i, tracker: t, space, ready, done, openForm }: FlowProps & {
  space?: Space;
  ready: boolean;
  done?: (next: Issue) => void;
  openForm: (move: Transition, form: DecisionForm) => void;
}) {
  const { me, refresh } = useDirectory();
  const [open, show] = useState(false),
    [map, inspect] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  useDeadline(i.fields.pollend?.[0]);
  const moves = transitionsFrom(t, i.status, i.type);
  const access = useWorkflowDecisions(i, t, moves, ready && !!me && !!i.versionId);
  const reason = (move: Transition): string => {
    if (!me) return "Choose an account";
    const blocked = checkGuard(move, i);
    if (blocked) return blocked;
    const result = access?.get(move.code);
    if (!result) return "Checking…";
    if (result === "failed") return "Check failed";
    if (typeof result === "string") return "Unavailable";
    // Older space workflows also restrict actions by membership and poll time.
    return pollBlock(i, move.code, Date.now()) || (space && restriction(move, space, me, t.key, i)) || "";
  };
  const form = (move: Transition) => {
    const result = access?.get(move.code);
    return typeof result === "object" && !reason(move) ? result : undefined;
  };
  const proposed = dispositionHeading(t, i) === "Proposed disposition";
  const next = proposed ? proposedAction(t, i) : undefined;
  const edit = proposed ? editProposal(t, i) : undefined;
  const onCard = (m: Transition) => m.code === next?.code || m.code === edit?.code;
  const top = preferredActions(t, i).filter(m => !onCard(m) && form(m));
  const extra = moves.filter(m => !onCard(m) && form(m) && !top.some(x => x.code === m.code));
  const failed = moves.filter(m => access?.get(m.code) === "failed");
  const actions = { form, reason, pick: choose };
  useEffect(() => {
    if (!open) return;
    const popup = menu.current?.querySelector<HTMLElement>("[role=menu]");
    if (popup) {
      const frame = popup.closest(".iq-preview")?.getBoundingClientRect();
      const bounds = popup.getBoundingClientRect();
      const dx = Math.max(0, (frame?.left || 0) + 12 - bounds.left) + Math.min(0, (frame?.right || window.innerWidth) - 12 - bounds.right);
      popup.style.transform = "translateX(" + dx + "px)";
      popup.style.maxHeight = "min(430px," + Math.max(150, window.innerHeight - bounds.top - 12) + "px)";
    }
    const dismiss = (e: Event) => {
      if (!menu.current?.contains(e.target as Element)) show(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    menu.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);
  function choose(m: Transition) {
    const current = form(m);
    if (!current) return;
    show(false);
    inspect(false);
    openForm(m, current);
  }
  function view() {
    show(false);
    inspect(true);
  }
  return (
    <>
      <div className={"iq-flow" + (top.length > 1 ? " iq-choices" : "")}
        aria-busy={!!me && !!moves.length && access?.size !== moves.length}>
        <div className="iq-workflow-state">
          <State i={i} label={dispositionHeading(t,i) ? stateName(t,i.status) : undefined} />
          <button className="button quiet small" onClick={view}>
            <Workflow />
            View workflow
          </button>
        </div>
        {!!top.length && (
          <span className="iq-primary-moves">
            {top.map((m) => (
              <button
                className="button small"
                key={m.code}
                title={m.name + " → " + stateName(t, m.to)}
                onClick={() => choose(m)}
              >
                {decisionLabel(t, i, m)}
              </button>
            ))}
          </span>
        )}
        {!me && !!moves.length && (
          <button className="button small" onClick={() => identify()}>
            Choose account
          </button>
        )}
        {extra.length > 0 && (
          <div className="iq-move-anchor" ref={menu}>
            <button
              ref={anchor}
              className="button small quiet"
              aria-haspopup="menu"
              aria-expanded={open}
              aria-controls={open ? menuId : undefined}
              onClick={() => show(!open)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  show(true);
                }
              }}
            >
              More actions
              <ChevronDown />
            </button>
            {open && (
              <div
                id={menuId}
                role="menu"
                aria-label="Workflow actions"
                className="iq-moves"
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    show(false);
                    anchor.current?.focus();
                    return;
                  }
                  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
                  e.preventDefault();
                  const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
                  const active = buttons.indexOf(document.activeElement as HTMLButtonElement);
                  buttons[
                    e.key === "Home"
                      ? 0
                      : e.key === "End"
                        ? buttons.length - 1
                        : (active + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length
                  ].focus();
                }}
              >
                <p className="eyebrow">From {stateName(t, i.status)}</p>
                {extra.map((m) => (
                  <button role="menuitem" aria-label={decisionLabel(t, i, m)} aria-describedby={menuId + m.code} key={m.code} onClick={() => choose(m)}>
                    <span>
                      {decisionLabel(t, i, m)}
                      <small id={menuId + m.code}>→ {stateName(t, m.to)}</small>
                    </span>
                    <ChevronRight />
                  </button>
                ))}
                <button role="menuitem" onClick={view}>
                  <Workflow />
                  View workflow
                </button>
              </div>
            )}
          </div>
        )}
        <div className="iq-metadata">
          {i.type && t.types.length > 1 && <span className="iq-type-badge">{typeName(t, i.type)}</span>}
          {i.placement && <ResponsibleGroup issue={i} done={done} />}
        </div>
        {map && <WorkflowMap issue={i} tracker={t} actions={actions} close={() => inspect(false)} />}
      </div>
      {access?.get("triage") === "denied" && <TriageAccess tracker={t.key} />}
      {!!failed.length && <div role="alert" className="iq-membership">
        Couldn’t load {failed.map(m => m.name).join(", ")}.
        <button className="button small" onClick={refresh}>Retry</button>
      </div>}
      <Disposition issue={i} tracker={t} actions={actions} />
    </>
  );
}

export function WorkflowMap({ issue: i, tracker: t, actions, close }: {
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
    <Sheet className="iq-workflow" title={i && t.types.length > 1 ? t.workflowName + " · " + typeName(t, i.type) : t.workflowName} width={960} close={close}>
      <div className="iq-line iq-view-choice">
        <strong className="mono">{i?.key ?? t.key}</strong>
        {i ? <State i={i} /> : t.types.length > 1 && view !== "impact" && (
          <select aria-label="Issue type" value={selectedType} onChange={e => {
            setType(e.target.value);
            select(createTransitions(t, e.target.value || undefined)[0]?.to ?? "");
            limit("");
          }}>
            <option value="">All issue types</option>
            {t.types.map(y => <option key={y.code} value={y.code}>{y.name}</option>)}
          </select>
        )}
        <span className="iq-spacer" />
        <small>
          {view === "impact" ? t.states.length : states.length} states · {view === "impact" ? t.transitions.length : t.transitions.filter((m) => appliesToType(m, type)).length} transitions
        </small>
        <div className="iq-states">
          <button aria-pressed={view === "actions"} onClick={() => setView("actions")}>
            Actions
          </button>
          <button aria-pressed={view === "diagram"} onClick={() => {
            if (all) select(i?.status ?? createTransitions(t, type)[0]?.to ?? "");
            limit("");
            setView("diagram");
          }}>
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
      {view === "impact" ? <WorkflowImpact tracker={t} /> : view === "matrix" ? (
        <>
          <p className="muted">
            Rows show the source, columns show the destination. Choose a count to inspect actions. The diagonal shows actions that keep the same
            state.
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
            {view === "actions" && <button aria-pressed={all} onClick={() => selectSource("*")}>
              All states
            </button>}
            {groups.map((s) => (
              <button key={s.code} aria-pressed={focus === s.code} onClick={() => { select(s.code); limit(""); }}>
                {s.name}
                {s.code === i?.status && <b>Current</b>}
              </button>
            ))}
          </div>
          {view === "diagram" ? (
            <div className="iq-map iq-diagram">
              <p className="muted">Follow a destination to explore its next steps. Choose an action to inspect the route.</p>
              <div className="iq-paths">
                <strong>{groups.find(s => s.code === focus)?.name}</strong>
                <div>
                  {states.map(state => {
                    const moves = from(focus).filter(m => m.to === state.code);
                    return moves.length > 0 && <div className="iq-path" key={state.code}>
                      <button onClick={() => selectSource(focus, state.code)}>
                        {moves.map(m => <span key={m.code}>{m.name}</span>)}
                      </button>
                      <ArrowRight aria-hidden />
                      <button disabled={focus === state.code} onClick={() => select(state.code)}>
                        {state.name}{focus === state.code && " (same state)"}
                      </button>
                    </div>;
                  })}
                  {!from(focus).length && <p>No outgoing actions from this state.</p>}
                </div>
              </div>
            </div>
          ) : <>
          <div className="iq-map-help">
            {destination ? (
              <button onClick={() => limit("")}>To {stateName(t, destination)} · Clear destination ×</button>
            ) : (
              i ? "Choose a source state. Only available actions in the current state can run. The server rechecks on submit."
                : "Choose a source state to inspect its transitions. Open an issue to see which actions you can take."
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
                  {i ? <><th>Your access</th><th>Form</th></> : <th>Issue types</th>}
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
                        {form && actions && i ? (
                          <button className="button small" onClick={() => actions.pick(m)}>
                            {decisionLabel(t, i, m)}
                            <ArrowRight />
                          </button>
                        ) : (
                          m.name
                        )}
                      </td>
                      <td>{stateName(t, m.to)}</td>
                      {!i ? <td>{m.issueTypes?.length ? m.issueTypes.map(code => typeName(t,code)).join(", ") : "All"}</td> : <>
                      <td>{current && actions ? actions.reason(m) || "Available" : "—"}</td>
                      <td>
                        {!form ? "—" :
                          <button className="button quiet small" title={"Inspect " + m.name + " form"} onClick={() => preview(m)}>
                            <FileText />
                            Inspect
                          </button>}
                      </td>
                      </>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!rows.length && <p>No outgoing actions from this state.</p>}
          </div>
          </>}
        </>
      )}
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
      {q.id && <a className="iq-more" href={"/fhir/Questionnaire/" + q.id} target="_blank" rel="noreferrer">
        FHIR definition <ExternalLink />
      </a>}
    </Sheet>
  );
}
