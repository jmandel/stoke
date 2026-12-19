import { transitionsFrom, type Issue, type Tracker, type Transition } from "../../src/model";
import { isCorrectionTransition, isProposalTransition, preferredActions, proposedAction } from "../../src/workflow/preferred";
import type { Questionnaire, QuestionnaireResponse } from "../../src/forms/model";
import { read } from "../api";

export function isProposal(t: Tracker, m: Transition, issue?: Issue) {
  return issue?.status === m.to && isProposalTransition(t, m);
}
export function isCorrectionMove(t: Tracker, m: Transition, issue?: Issue) {
  return issue?.status === m.to && isCorrectionTransition(t, m);
}
export type DecisionForm = { q: Questionnaire; qr: QuestionnaireResponse; previousResponse?: QuestionnaireResponse };

export function formContents(parameters: any): DecisionForm {
  const get = (name: string) => parameters.parameter.find((x: any) => x.name === name)?.resource;
  return { q: get("questionnaire"), qr: get("response"), previousResponse: get("previousResponse") };
}

export function decisionPath(issue: Issue, move: Transition) {
  return "Task/" + issue.id + "/$populate?transition=" + encodeURIComponent(move.code);
}

export function decisionLabel(tracker: Tracker, issue: Issue, move: Transition) {
  return isCorrectionMove(tracker, move, issue)
    ? "Correct disposition"
    : isProposal(tracker, move, issue) && issue.resolution
      ? "Edit proposal"
      : move.name;
}

export type WorkflowActions = {
  form: (move: Transition) => DecisionForm | undefined;
  reason: (move: Transition) => string;
  inspect?: (move: Transition) => void;
  pick: (move: Transition) => void;
};

export function discoverActions(tracker: Tracker, issue: Issue) {
  return {
    moves: transitionsFrom(tracker, issue.status, issue.type),
    preferred: preferredActions(tracker, issue),
    proposed: proposedAction(tracker, issue),
  };
}

export async function populateDecision(
  issue: Issue,
  move: Transition,
  signal: AbortSignal,
  load: (path: string, signal: AbortSignal) => Promise<any> = read,
) {
  const form = formContents(await load(decisionPath(issue, move), signal));
  const { q, qr } = form;
  if (
    q?.resourceType !== "Questionnaire" ||
    !q.url ||
    !q.version ||
    qr?.resourceType !== "QuestionnaireResponse" ||
    qr.subject?.reference !== "Task/" + issue.id ||
    qr.questionnaire !== q.url + "|" + q.version ||
    qr.status !== "in-progress"
  )
    throw Error("Could not verify the action form for " + issue.key + ".");
  return form;
}

// One scope per mounted action bar. Rejections never poison a retry.
export function decisionCache(load: (path: string, signal: AbortSignal) => Promise<any> = read) {
  let scope = "";
  let controller = new AbortController();
  const pending = new Map<string, Promise<DecisionForm>>();
  function reset() {
    controller.abort();
    controller = new AbortController();
    pending.clear();
  }
  function select(issue: Issue, move: Transition, actor: string) {
    const key = JSON.stringify([issue.id, issue.versionId, actor]);
    if (scope !== key) {
      reset();
      scope = key;
    }
    const hit = pending.get(move.code);
    if (hit) return hit;
    const { signal } = controller;
    const result = populateDecision(issue, move, signal, load)
      .then((form) => {
        signal.throwIfAborted();
        return form;
      })
      .catch((error) => {
        if (!signal.aborted) pending.delete(move.code);
        throw error;
      });
    pending.set(move.code, result);
    return result;
  }
  return { select, reset };
}
