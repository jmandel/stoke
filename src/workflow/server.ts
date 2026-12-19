// The proxy's side of workflows (docs/workflows.md): loading a tracker with its workflow and field
// set, the write rules for workflows, field sets and transition forms, and the operations:
//   POST Task/<id>/$transition   {transition, questionnaireResponse}       make a transition
//   POST Task/$create            {tracker, space, questionnaireResponse, transition?, issue?}  create (a Create transition)
//   GET|POST Task/<id>/$populate?transition=<code>, POST Task/$populate {tracker, space, transition?}   the pre-filled response
//   POST Basic/<id>/$update-workflow {workflow, map: [{from, to}]}        change a workflow, moving issues out of removed states
// A transition is one transaction: the Task (If-Match on the version read), its record (the
// QuestionnaireResponse, subject = the Task, transition-record = workflow, code, from, to) and one
// Provenance naming the transition (activity) with both as targets. The write rules in server.ts run
// on all of it (token scope, stamping); a direct change of state, resolution or a locked field is refused there.

import {
  appliesToType, createTransitions, supportsState, COMMUNITY, CS_ISSUE_TYPE, CS_KIND, CS_RESOLUTION, CS_STATE, CS_TRANSITION, EXT, ROLES, SYS_FIELD_SET_KEY, SYS_ISSUE_KEY, SYS_SPACE_KEY, SYS_TRACKER_KEY, SYS_WORKFLOW_KEY, basicToFieldSet, basicToTracker, basicToWorkflow, groupToSpace,
  fieldKey, fieldSystem, issueToTask, joinTracker, stateOf, taskSpaceId, taskToIssue, taskTrackerId, type FieldSet, type Issue, type Tracker, type Transition, type Workflow,
} from "../model";
import { isDecision, isProposal, isCorrection, isException, scopedAction } from "../community/decisions";
import { checkCommunityIssue } from "../engine/validation/community";
import { validateResource } from "../engine/wire";
import { scanAll } from "../scan";
import { SDC } from "../forms/sdc";
import { communityFormUrl, formUrl } from "./forms";
import { FHIR_FEEDBACK, VOTE_FIELDS } from "./hl7";
import { changeDisposition, compatibleOutcome, exceptionAvailable, exceptionForm, publicDuplicate } from "./communityExceptions";
import { createReceipt } from "./createReceipt";
import { previousNote } from "./context";
import { changedReview, hasReviewData, readReviewRequest, reviewIdentifier, reviewInputs, type ReviewRound } from "./review";
import { EXT_FORM, responseFrom, buildItems, canonicalOf, populateState, versionNumber, type QItem, type QRItem, type Questionnaire, type QuestionnaireResponse } from "../forms/model";
import { authorityFor, chairAction, restriction } from "./access";
import { applyTransition, normalizedItems, transitionSummary, allowedFrom, definitionItems, targetOf } from "./engine";

export interface WfPrincipal { practitioner?: string; method?: string; agent?: { label: string; device?: string }; time?: string }
type UnitChoice = { reference: string; display: string };

export interface WfDeps {
  /** The host checks the current actor and protected policy in the Task read's transaction. */
  communityCreate?: { tracker: Tracker };
  readPublicDuplicate?: (key: string) => Promise<any>;
  authorizeCommunityDecision?: (task: any, transition: string) => Promise<void | UnitChoice[]>;
  read(path: string): Promise<any>;
  readCached(path: string): Promise<any>;
  deny(status: number, message: string, code?: string, path?: string): Error;
  /** Check and send writes as one transaction (server.ts send). */
  send(writes: any[], p: WfPrincipal, single: boolean): Promise<Response>;
  practitionerName(id: string): Promise<string>;
}

const kindOf = (b: any) => b?.code?.coding?.find((c: any) => c.system === CS_KIND)?.code as string | undefined;
const refId = (ref: string | undefined, type: string) => (ref?.startsWith(`${type}/`) ? ref.slice(type.length + 1).split("/")[0] : undefined);
const param = (body: any, name: string) => (body?.resourceType === "Parameters" ? (body.parameter || []).find((p: any) => p.name === name) : undefined);
/** A parameter as a plain value: Parameters (valueX or resource) or a plain JSON object. */
export function arg(body: any, name: string): any {
  if (body?.resourceType !== "Parameters") return body?.[name];
  const p = param(body, name);
  if (!p) return undefined;
  if (p.resource) return p.resource;
  const k = Object.keys(p).find((x) => x.startsWith("value"));
  return k ? p[k] : undefined;
}
const outcomeOf = (errors: { linkId: string; message: string }[]) => ({
  resourceType: "OperationOutcome",
  issue: errors.map((e) => ({ severity: "error", code: "invalid", diagnostics: e.message, ...(e.linkId ? { expression: [`QuestionnaireResponse.item.where(linkId = '${e.linkId}')`] } : {}) })),
});
const json = (body: any, status: number, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/fhir+json", ...headers } });

export function standaloneCreate(tr: Tracker, t: Transition) {
  const state = stateOf(tr, t.to);
  return t.code === "create" && !t.from.length && t.who === "anyone" &&
    !tr.requiresPage && !!state && state.category !== "done" && !t.resolution;
}

export function supportedDecision(tr: Tracker, t: Transition, code: string) {
  const approved = FHIR_FEEDBACK.workflow.transitions.find(move => move.code === code);
  return tr.workflowKey === "fhir-feedback" && t.code === code && !!approved && t.to === approved.to &&
    t.from.every(state => approved.from.includes(state)) && tr.transitions.filter(move => move.code === code).length === 1 &&
    t.form === formUrl(tr.workflowKey, code) && t.resolution === approved.resolution &&
    JSON.stringify(t.issueTypes ?? []) === JSON.stringify(approved.issueTypes ?? []) &&
    JSON.stringify(t.clears ?? []) === JSON.stringify(approved.clears ?? []);
}

export function workflowServer(d: WfDeps) {
  // ---------- loading ----------
  async function workflowById(id: string): Promise<Workflow | undefined> {
    const b = id ? await d.readCached(`Basic/${id}`) : undefined;
    return kindOf(b) === "workflow" ? basicToWorkflow(b) : undefined;
  }
  /** A tracker joined with its workflow and field set; refused (422) when any is missing. */
  async function loadTracker(id: string): Promise<Tracker> {
    const b = id ? await d.readCached(`Basic/${id}`) : undefined;
    if (kindOf(b) !== "tracker") throw d.deny(422, `Basic/${id} is not a tracker`, "invalid");
    const t = basicToTracker(b);
    const [w, f] = await Promise.all([d.readCached(`Basic/${t.workflow}`), d.readCached(`Basic/${t.fieldSet}`)]);
    if (kindOf(w) !== "workflow") throw d.deny(422, `Tracker ${t.key} names workflow Basic/${t.workflow}, which is not a workflow`, "invalid");
    if (kindOf(f) !== "field-set") throw d.deny(422, `Tracker ${t.key} names field set Basic/${t.fieldSet}, which is not a field set`, "invalid");
    return joinTracker(t, basicToWorkflow(w), basicToFieldSet(f));
  }
  /** The tracker an issue names, joined. */
  async function trackerOfTask(t: any): Promise<Tracker> {
    const id = taskTrackerId(t);
    if (!id) throw d.deny(422, "An issue names its tracker: extension issue-tracker -> Basic/<tracker id>", "invalid");
    return loadTracker(id);
  }
  /** Every version of a form by url; the transition's form is its latest active version. */
  async function formOf(t: Transition): Promise<Questionnaire> {
    const url = t.form?.split("|")[0];
    const vs = ((await d.read(`Questionnaire?url=${encodeURIComponent(url ?? "")}&_count=100`))?.entry || []).map((e: any) => e.resource) as Questionnaire[];
    const q = vs.filter((x) => x.status === "active").sort((a, b) => versionNumber(a) - versionNumber(b)).pop();
    if (!q) throw d.deny(422, `The form of transition ${t.name} (${t.form}) does not exist or is not active`, "invalid");
    return q;
  }

  // The active form can revise its wording. Its authority to change the Task
  // is bounded by the shipped form for this exact action.
  function decisionTargets(t: Transition) {
    const approved = FHIR_FEEDBACK.forms.find(form => form.url === t.form);
    if (!approved) throw d.deny(422, "Unsupported Community form", "invalid");
    const fields = new Set<string>();
    let resolution = false;
    let type = false;
    for (const { target } of definitionItems(approved)) {
      if (target.kind === "field" && target.key !== "workgroup") fields.add(target.key);
      if (target.kind === "core" && target.path === "Task.statusReason") resolution = true;
      if (target.kind === "core" && target.path === "Task.code") type = true;
    }
    return { approved, fields, resolution, type };
  }
  async function actionForm(t: Transition, tr: Tracker, community: boolean, choices?: UnitChoice[]) {
    const source = await formOf(t);
    if (!community) return source;
    const q = t.code === "triage" ? withoutRouting(source, t, tr, "triage") : source;
    const { approved, fields, resolution, type } = decisionTargets(t);
    const note = (form: Questionnaire) => form.item?.find(item => item.linkId === "note");
    if (isProposal(t.code)) {
      // Help text can change. Revised forms must still collect a candidate
      // only, with no hidden or newly added vote questions.
      const expected = new Map(approved.item?.map(i => [i.linkId, i]));
      for (const item of q.item ?? []) {
        const original = expected.get(item.linkId);
        if (!original || item.type !== original.type || item.definition !== original.definition ||
            !!item.required !== !!original.required || item.item?.some(child => child.type !== "display" || child.item))
          throw d.deny(422, "Unsupported Community proposal form", "invalid");
        expected.delete(item.linkId);
      }
      if (expected.size) throw d.deny(422, "Incomplete Community proposal form", "invalid");
    }
    if (t.code === "apply" || t.code === "publish") {
      const versions = definitionItems(q).filter(({ target }) =>
        target.kind === "field" && target.key === "appliedforversion");
      const version = versions[0]?.item;
      if (versions.length !== 1 || version.linkId !== "appliedforversion" ||
          (t.code === "publish" ? !version.readOnly : !version.required || version.readOnly))
        throw d.deny(422, "This form must preserve the version requirement", "invalid");
    }
    if (!q.version || q.implicitRules || q._implicitRules || q.modifierExtension || source.url !== t.form ||
        (note(approved)?.required && (!note(q)?.required || note(q)?.type !== "text")) ||
        definitionItems(q).some(({ target }) =>
          target.kind === "field" ? !fields.has(target.key) :
          target.path === "Task.extension:issueLink" ? t.code !== "duplicate" :
          target.path === "Task.code" ? !(type && t.code === "triage") :
          !resolution || target.path !== "Task.statusReason"))
      throw d.deny(422, "This form is unavailable for a Community action", "invalid");
    if (isDecision(t.code) && (isException(t.code) || isCorrection(t.code))) {
      const projected = exceptionForm(source, approved, tr.id, t.code);
      if (!projected) throw d.deny(422, "Unsupported exception form", "invalid");
      return projected;
    }
    if (choices) {
      const group: QItem = {
        linkId: "responsible-unit", type: "reference", text: "Responsible group", required: true,
        answerOption: choices.map(valueReference => ({ valueReference })),
      };
      return { ...q, url: q.url + "-assignment", item: [group, ...(q.item ?? [])] };
    }
    return q;
  }
  async function trackerByArg(v: any): Promise<Tracker> {
    const s = typeof v === "object" ? v.reference ?? v.value : String(v ?? "");
    const id = refId(s, "Basic") ?? (s && (await d.read(`Basic?identifier=${encodeURIComponent(`${SYS_TRACKER_KEY}|${s.toUpperCase()}`)}&_elements=id`))?.entry?.[0]?.resource?.id);
    if (!id) throw d.deny(422, `No tracker ${s || "(none given)"}: give its key (SIA) or Basic/<id>`, "invalid");
    return loadTracker(id);
  }
  async function spaceByArg(v: any): Promise<any> {
    const s = typeof v === "object" ? v.reference ?? v.value : String(v ?? "");
    const id = refId(s, "Group");
    const g = id ? await d.readCached(`Group/${id}`) : s ? (await d.read(`Group?identifier=${encodeURIComponent(`${SYS_SPACE_KEY}|${s}`)}`))?.entry?.[0]?.resource : undefined;
    if (!g?.identifier?.some((i: any) => i.system === SYS_SPACE_KEY)) throw d.deny(422, `No space ${s || "(none given)"}: give its key (SIA) or Group/<id>`, "invalid");
    return g;
  }

  // ---------- context ----------
  async function launchContext(task: any, who: string | undefined, space: any) {
    const user = who ? await d.readCached(`Practitioner/${who}`) : undefined;
    if (d.communityCreate && (user?.resourceType !== "Practitioner" || user.id !== who || user.active === false))
      throw d.deny(403, "Creating account unavailable");
    return { issue: task, user: user ?? { resourceType: "Practitioner" }, space };
  }

  /** The transition the request names: by code, or for a create the workflow's first Create. */
  function pickTransition(tr: Tracker, code: string | undefined, create: boolean): Transition {
    const t = code ? tr.transitions.find((x) => x.code === code || x.name === code) : create ? tr.transitions.find((x) => !x.from.length) : undefined;
    if (!t) throw d.deny(422, code ? `Workflow ${tr.workflowName} has no transition ${code} (${tr.transitions.map((x) => x.code).join(", ")})` : "Name the transition: transition = <code>", "invalid");
    if (create !== !t.from.length) throw d.deny(422, create ? `${t.name} is not a Create transition; use POST Task/<id>/$transition` : `${t.name} creates an issue; use POST Task/$create`, "invalid");
    return t;
  }

  // A space-free Task must never fall through to the legacy role or import paths.
  // The display model alone cannot distinguish malformed or partial placement.
  function communityPlacement(task: any, id: string) {
    try {
      const placement = checkCommunityIssue(task);
      if (task.id === id && !task.implicitRules && !task._implicitRules && taskToIssue(task).placement)
        return placement;
    } catch {
      // Avoid disclosing the malformed resource or internal validator diagnostics.
    }
    throw d.deny(422, "Invalid Community issue placement", "invalid");
  }

  async function decisionContext(task: any, id: string, code: string, p: WfPrincipal) {
    const extensions = task.extension ?? [];
    if (!Array.isArray(extensions)) throw d.deny(422, "Invalid issue placement", "invalid");
    const spaces = extensions.filter(e => e?.url === EXT.issueSpace);
    const community = !spaces.length || extensions.some(e => e?.url === COMMUNITY.responsibleUnit) ||
      task.meta?.profile?.some((url: string) => url?.split("|")[0] === COMMUNITY.issue);
    const placement = community ? communityPlacement(task, id) : undefined;
    let choices: UnitChoice[] | undefined;
    if (placement) {
      if (!d.authorizeCommunityDecision || !p.practitioner || p.method === "import" || !isDecision(code))
        throw d.deny(403, "Community decision unavailable");
      const allowed = await d.authorizeCommunityDecision(task, code);
      if (!placement.responsibleUnit) {
        if (code !== "triage" || !allowed?.length) throw d.deny(403, "Community decision unavailable");
        choices = allowed;
      }
    } else if (spaces.length !== 1 || !taskSpaceId(task)) {
      throw d.deny(422, "Invalid issue space", "invalid");
    }
    const tr = await trackerOfTask(task);
    const t = pickTransition(tr, code, false);
    if (placement) {
      if (!supportedDecision(tr, t, code))
        throw d.deny(422, "Unsupported Community workflow", "invalid");
      if ((isException(code) || isCorrection(code)) && !exceptionAvailable(task, code))
        throw d.deny(409, "Unavailable for this disposition or existing vote", "business-rule");
      if (isProposal(code)) {
        const issue = taskToIssue(task);
        const state = FHIR_FEEDBACK.workflow.states.find(s => s.code === t.to);
        const reasons = task.statusReason?.coding?.filter((c: any) => c.system === CS_RESOLUTION);
        if (!scopedAction(code, issue.status) || task.status !== state?.taskStatus || issue.resolved ||
            task.businessStatus.coding?.filter((c: any) => c.system === CS_STATE).length !== 1 ||
            (task.statusReason && (reasons?.length !== 1 || !issue.resolution)) ||
            VOTE_FIELDS.some(key => issue.fields[key]?.length))
          throw d.deny(409, "Propose a disposition only on an open issue without a vote", "business-rule");
      }
      if (code === "apply" || code === "publish" || code === "unapply" || code === "not-published") {
        const issue = taskToIssue(task);
        const reasons = task.statusReason?.coding?.filter((c: any) => c.system === CS_RESOLUTION);
        const states = task.businessStatus?.coding?.filter((c: any) => c.system === CS_STATE);
        if (!scopedAction(code, issue.status) || states?.length !== 1 || reasons?.length !== 1 ||
            !changeDisposition(issue.resolution) ||
            (code === "apply" ? task.status !== "in-progress" || issue.resolved :
              code === "not-published" ? issue.status !== "published" || task.status !== "completed" || !issue.resolved :
              issue.status !== "applied" || task.status !== "completed" || !issue.resolved) ||
            (code === "publish" && !issue.fields.appliedforversion?.some(v => v.trim())))
          throw d.deny(409, "This action requires a recorded change decision in the appropriate state", "business-rule");
      }
    }
    return { tr, t, placement, choices };
  }

  // Patch only the state and fields authorized for this transition onto the
  // full Task. Keep unrelated extensions, notes and reference metadata intact.
  function decisionTask(task: any, before: Issue, after: Issue, tr: Tracker, t: Transition) {
    const { approved, fields, resolution } = decisionTargets(t);
    const reopening = t.code === "reopen";
    const correction = isCorrection(t.code);
    const setReason = resolution || Boolean(t.resolution);
    const noChangeResolution = ["resolve-no-change", "reject-fix", "answer-question", "acknowledge-comment"].includes(t.code);
    if ((correction || isException(t.code)) && !compatibleOutcome(t.code, after.resolution))
      throw d.deny(422, "This disposition requires a different workflow action", "invalid");
    if (correction && before.resolution === after.resolution)
      throw d.deny(422, "Choose a different disposition for this correction", "invalid");
    const state = FHIR_FEEDBACK.workflow.states.find(s => s.code === after.status);
    const closed = state?.category === "done";
    if (resolution) {
      const choices = approved.item?.find(item => item.linkId === "resolution")?.answerOption;
      if (!after.resolution || !choices?.some(option => option.valueCoding?.code === after.resolution))
        throw d.deny(422, "Invalid Community disposition", "invalid");
    }
    const changed = new Set([...fields].filter(key =>
      JSON.stringify(before.fields[key]) !== JSON.stringify(after.fields[key])));
    if (t.code === "apply" && (!after.fields.appliedforversion?.length || after.fields.appliedforversion.some(v => !v.trim())))
      throw d.deny(422, "Specify the version that contains the change", "invalid");
    if (t.code === "publish" && changed.has("appliedforversion"))
      throw d.deny(422, "Publishing must retain every applied version unchanged", "invalid");
    for (const key of t.clears ?? []) if (key !== "resolution") changed.add(key);
    const values = Object.fromEntries(Object.entries(after.fields).filter(([key]) => changed.has(key)));
    // Prior suggestions and votes stay attached to their historical version.
    // A correction cannot present that vote as support for a new disposition.
    if ((noChangeResolution && before.resolution) || isException(t.code) || correction) {
      for (const key of ["changecategory", "changeimpact"]) changed.add(key);
      if (t.code !== "published-resolution") changed.add("appliedforversion");
      if (t.code !== "defer" && t.code !== "defer-fix" && !noChangeResolution) changed.add("resolutiondescription");
      if (correction) for (const key of VOTE_FIELDS) changed.add(key);
    }
    const links = t.code === "duplicate" ? after.links.filter(l => l.type === "duplicates") : [];
    const decision = issueToTask({ ...after, fields: values, raw: undefined, links, labels: [] }, tr);
    const expected = closed && after.resolution
      ? FHIR_FEEDBACK.workflow.resolutions.find(r => r.code === after.resolution)
      : state;
    if (after.done !== closed || !expected || decision.status !== expected.taskStatus ||
        (setReason && !decision.statusReason) || (closed && !after.resolved) ||
        (correction && (task.status !== decision.status || after.status !== before.status)) ||
        (reopening && (after.resolution || after.resolved || Object.keys(values).length)))
      throw d.deny(422, "Invalid Community outcome", "invalid");
    const replaced = (e: any) => e.url === EXT.modifiedBy ||
      (e.url === EXT.link && (t.code === "duplicate" || (reopening && before.status === "duplicate")) &&
        e.extension?.some((part: any) => part.url === "type" && part.valueCode === "duplicates")) ||
      (e.url === EXT.issueField && changed.has(e.extension.find((part: any) => part.url === "key").valueCode));
    const next = {
      ...task,
      status: decision.status,
      ...(t.code === "triage" && decision.code && { code: decision.code }),
      ...(closed && !before.done && { executionPeriod: { ...task.executionPeriod, end: after.resolved } }),
      businessStatus: isProposal(t.code) || correction ? task.businessStatus : decision.businessStatus,
      ...(setReason && { statusReason: decision.statusReason }),
      lastModified: decision.lastModified,
      extension: [...task.extension.filter((e: any) => !replaced(e)), ...decision.extension.filter(replaced)],
    };
    if (reopening) delete next.statusReason;
    if ((reopening || t.code === "unapply") && task.executionPeriod) {
      const { end, _end, ...remaining } = task.executionPeriod;
      if (Object.keys(remaining).length) next.executionPeriod = remaining;
      else delete next.executionPeriod;
    }
    return next;
  }

  /** The response as sent, checked against the transition's current form (409 if it was filled on another version). */
  function responseFor(body: any, q: Questionnaire): QuestionnaireResponse {
    const qr = arg(body, "questionnaireResponse");
    if (qr?.resourceType !== "QuestionnaireResponse") throw d.deny(400, "Send the transition's answers as questionnaireResponse (a QuestionnaireResponse)", "invalid");
    const [url, version] = String(qr.questionnaire ?? "").split("|");
    if (d.communityCreate && url !== q.url && url.endsWith("/community-create"))
      throw d.deny(409, "The filing destination changed. Check for a saved issue before reopening the tracker form.", "conflict");
    if (url !== q.url) throw d.deny(422, `The response answers ${qr.questionnaire ?? "no form"}, not this transition's form ${canonicalOf(q)}`, "invalid");
    if (version && version !== q.version) throw d.deny(409, `The form “${q.title ?? q.url}” changed since it was loaded: version ${q.version} is current, the response is to version ${version}; reload it and fill it again`, "conflict");
    return qr;
  }

  const issueLinkItems = (q: Questionnaire) => new Set(definitionItems(q).filter(({ target }) =>
    target.kind === "core" && target.path === "Task.extension:issueLink").map(({ item }) => item.linkId));

  /** Links typed as keys (FHIR-123) become references before extraction. */
  async function resolveRefs(q: Questionnaire, qr: QuestionnaireResponse) {
    const linkItems = issueLinkItems(q);
    const visit = async (items: any[] | undefined) => {
      for (const it of items || []) {
        if (linkItems.has(it.linkId)) for (const a of it.answer || []) {
          const key = a.valueReference?.reference ? undefined : (a.valueReference?.display ?? a.valueString ?? "").trim().toUpperCase();
          if (!key) continue;
          if (d.communityCreate && !/^[A-Z][A-Z0-9]*-\d+$/.test(key))
            throw d.deny(422, "Expected a local issue key", "invalid");
          const matches = (await d.read(`Task?identifier=${encodeURIComponent(`${SYS_ISSUE_KEY}|${key}`)}&_elements=id`))?.entry;
          if (d.communityCreate && matches?.length !== 1) throw d.deny(422, "Unknown or ambiguous issue key", "invalid");
          const t = matches?.[0]?.resource;
          if (!t) throw d.deny(422, `No issue ${key}`, "invalid", `QuestionnaireResponse.item.where(linkId = '${it.linkId}')`);
          delete a.valueString;
          a.valueReference = { reference: `Task/${t.id}`, display: key };
        }
        await visit(it.item);
      }
    };
    await visit(qr.item);
  }

  /** The record of a transition: the response as the form asked it, linked to the Task and the transition. */
  function record(q: Questionnaire, state: any, ctx: any, t: Transition, tr: Tracker, from: string | undefined, subject: string, who: string | undefined, now: string, id?: string): QuestionnaireResponse {
    return {
      resourceType: "QuestionnaireResponse", ...(id ? { id } : {}), questionnaire: canonicalOf(q), status: "completed", subject: { reference: subject },
      authored: now, ...(who ? { author: { reference: `Practitioner/${who}` } } : {}),
      extension: [{ url: EXT.transitionRecord, extension: [
        { url: "workflow", valueReference: { reference: `Basic/${tr.workflow}` } }, { url: "code", valueCode: t.code },
        ...(from ? [{ url: "from", valueCode: from }] : []), { url: "to", valueCode: t.to },
      ] }],
      item: normalizedItems(q, state, ctx),
    };
  }

  function activity(t: Transition, summary: string, qrRef: string, time?: string) {
    return { coding: { system: CS_TRANSITION, code: t.code, display: t.name }, text: summary, also: qrRef, ...(time ? { recorded: time } : {}) };
  }

  // ---------- $transition ----------
  async function transition(taskId: string, body: any, p: WfPrincipal, ifMatch?: string,
    preview?: (writes: any[], summary: string) => Promise<Response>): Promise<Response> {
    if (d.communityCreate) throw d.deny(403, "Creation cannot update an existing issue");
    const who = p.practitioner;
    if (!who) throw d.deny(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) before making a transition", "login");
    const task = await d.read(`Task/${taskId}`);
    if (!task) throw d.deny(404, `Task/${taskId} does not exist`, "not-found");
    const v = ifMatch?.match(/^W\/"(.*)"$/)?.[1] ?? ifMatch;
    if (v && task.meta?.versionId !== v) {
      const i = taskToIssue(task);
      throw d.deny(409, `${i.key} has changed: version ${task.meta.versionId} is current (status ${i.status}), not ${v}; reload it`, "conflict");
    }
    const { tr, t, placement, choices } = await decisionContext(task, taskId, arg(body, "transition"), p);
    const issue = taskToIssue(task);
    if (!appliesToType(t, issue.type)) throw d.deny(409, `${t.name} is not available for ${issue.type}`, "business-rule");
    if (!allowedFrom(t, issue.status)) {
      const here = tr.transitions.filter((o) => o.from.length && allowedFrom(o, issue.status,issue.type)).map((o) => o.name);
      throw d.deny(409, `${t.name} is not available from ${stateOf(tr, issue.status)?.name ?? issue.status} (it starts from ${t.from.map((s) => stateOf(tr, s)?.name ?? s).join(", ")}); from here: ${here.join(", ") || "no transitions"}`, "business-rule");
    }
    const space = placement ? undefined : await d.readCached(`Group/${issue.space}`);
    if (!placement && p.method !== "import") {
      const responsible = space && groupToSpace(space);
      if (responsible && chairAction(tr.key, issue.status, t))
        responsible.authority = await authorityFor(responsible.id, d.read);
      const no = restriction(t, responsible, who, tr.key, issue);
      if (no) throw d.deny(403, no);
    }
    const recordId = importerRecordId(body, p);
    const q = await actionForm(t, tr, !!placement, choices);
    const qr = responseFor(body, q);
    if (placement) {
      try {
        validateResource(qr);
      } catch {
        throw d.deny(422, "Invalid action response", "invalid");
      }
      if (qr.questionnaire !== canonicalOf(q) || qr.status !== "completed" ||
          qr.subject?.reference !== `Task/${taskId}` || (qr.subject.type && qr.subject.type !== "Task") ||
          qr.implicitRules || qr._implicitRules || qr.modifierExtension)
        throw d.deny(422, "Complete the current action form for this Task", "invalid");
    }
    let assignment: UnitChoice | undefined;
    if (choices) {
      const groups = qr.item?.filter(i => i.linkId === "responsible-unit");
      const answers = groups?.[0]?.answer;
      const ref = answers?.[0]?.valueReference;
      assignment = choices.find(c => c.reference === ref?.reference);
      if (groups?.length !== 1 || answers?.length !== 1 || !assignment || !ref || Object.keys(ref).length !== 1)
        throw d.deny(422, "Choose one eligible responsible group", "invalid");
    }
    if (placement && t.code === "duplicate") {
      const targets = qr.item?.filter(i => i.linkId === "duplicateof");
      const answers = targets?.[0]?.answer;
      const ref = answers?.[0]?.valueReference;
      if (targets?.length !== 1 || answers?.length !== 1 || !ref?.reference || Object.keys(ref).length !== 1)
        throw d.deny(422, "Supply one local public Task reference", "invalid");
    } else await resolveRefs(q, qr);
    const ctx = await launchContext(task, who, space);
    const now = p.time ?? new Date().toISOString();
    const r = applyTransition({ tracker: tr, transition: t, q, qr, issue, ctx, who, now, waiveRequired: p.method === "import" });
    if (r.errors.length) return json(outcomeOf(r.errors), r.status);
    if (placement && (isCorrection(t.code) || (isException(t.code) && t.code !== "withdraw"))) {
      const choice = r.state.answers.resolution?.[0]?.valueCoding;
      const expected = FHIR_FEEDBACK.workflow.resolutions.find(o => o.code === r.issue.resolution);
      if (!expected || choice?.code !== expected.code || (choice.display && choice.display !== expected.name))
        throw d.deny(422, "Use the exact disposition from this action form", "invalid");
    }
    if (placement && (t.code === "withdraw" || isCorrection(t.code)) &&
        !r.state.answers.note?.[0]?.valueString?.trim())
      throw d.deny(422, "Provide the reason for this action", "invalid");
    if (placement && (t.code === "duplicate" || t.code === "duplicate-resolution")) {
      const links = r.issue.links.filter(l => l.type === "duplicates");
      if (links.length !== 1 || !await publicDuplicate(issue, "Task/" + links[0].target, d.readPublicDuplicate))
        throw d.deny(422, "Choose a different public issue that is not itself a duplicate", "invalid");
    }
    const next = placement ? decisionTask(task, issue, r.issue, tr, t) : issueToTask({ ...r.issue, raw: task }, tr);
    if (placement) {
      if (assignment) {
        next.extension.push({ url: COMMUNITY.responsibleUnit, valueReference: { reference: assignment.reference } });
        r.changes.push({ label: "Responsible group", from: "", to: assignment.display });
      }
      const after = communityPlacement(next, taskId);
      if (after.tracker !== placement.tracker || after.responsibleUnit !== (assignment?.reference ?? placement.responsibleUnit) ||
          after.assignee !== placement.assignee || taskToIssue(next).key !== issue.key)
        throw d.deny(422, "A decision cannot change issue identity or assignment", "invalid");
    }
    const qrUrl = recordId ? `QuestionnaireResponse/${recordId}` : `urn:uuid:${crypto.randomUUID()}`;
    const name = await d.practitionerName(who);
    const summary = transitionSummary(tr, t, r, name);
    const rec = record(q, r.state, ctx, t, tr, issue.status, `Task/${taskId}`, who, now, recordId);
    const writes = [
      { method: "PUT", type: "Task", id: taskId, resource: next, ifMatch: `W/"${task.meta.versionId}"`, transition: activity(t, summary, qrUrl, p.time) },
      recordWrite(rec, qrUrl, recordId),
    ];
    if (preview) return preview(writes, summary);
    const res = await d.send(writes, p, true);
    // Someone else changed the issue between our read and the write (HAPI's If-Match): say what it is now.
    if (res.status === 409 || res.status === 412) {
      const now = await d.read(`Task/${taskId}`);
      const i = now && taskToIssue(now);
      throw d.deny(409, `${issue.key} has changed: version ${now?.meta?.versionId} is current (status ${i?.status}), not ${task.meta.versionId}; reload it`, "conflict");
    }
    return res;
  }

  // ---------- $create ----------
  // Only a caller that has already authorized the joined tracker can opt in.
  // In particular, no request parameter turns legacy creation into this mode.
  function creationTarget(body: any, p: WfPrincipal, submit: boolean) {
    const tr = d.communityCreate!.tracker;
    if (!p.practitioner) throw d.deny(401, "Choose an account before creating an issue", "login");
    if (p.method === "import") throw d.deny(403, "Community creation does not support import");
    // The engine has already parsed the Parameters resource into these fields.
    const allowed = ["tracker", "transition", "issueType", ...(submit ? ["questionnaireResponse"] : [])];
    const invalid = () => d.deny(422, "Expected only tracker, create transition, issue type and form answers", "invalid");
    if (!body || Object.keys(body).some(k => !allowed.includes(k))) throw invalid();
    const tracker = arg(body, "tracker");
    const id = "Basic/" + tr.id;
    const matches = typeof tracker === "string"
      ? tracker === id || tracker.toUpperCase() === tr.key
      : tracker?.reference === id && (!tracker.type || tracker.type === "Basic");
    if (!matches) throw invalid();
    const code = arg(body, "transition") ?? "create";
    const t = pickTransition(tr, code, true);
    if (code !== "create" || t.code !== "create" || t.who !== "anyone")
      throw d.deny(403, "Only unrestricted issue creation is available");
    if (!standaloneCreate(tr, t))
      throw d.deny(422, "This transition does not create an open, standalone issue", "invalid");
    const type = arg(body, "issueType");
    if (type !== undefined && !tr.types.some(x => x.pickable && x.code === type)) throw invalid();
    return { tr, t };
  }

  // A versioned projection of the active create form. Never reuse its canonical
  // for a different set of required answers, or mutate the source Questionnaire.
  async function creationForm(t: Transition, tr: Tracker) {
    const q = await formOf(t);
    return d.communityCreate ? withoutRouting(q, t, tr, "create") : q;
  }
  // Never accept legacy routing fields. For first assignment actionForm
  // adds a reference constrained by both protected policies.
  function withoutRouting(q: Questionnaire, t: Transition, tr: Tracker, action: "create" | "triage"): Questionnaire {
    const [url, version] = t.form.split("|");
    if (!q.version?.trim() || q.version.includes("|") || (version && version !== q.version) ||
        q.url !== url || q.implicitRules || q._implicitRules || q.modifierExtension ||
        q.useContext?.some(c => c.valueReference?.reference?.startsWith("Group/")) ||
        !q.extension?.some(e => e.url === EXT_FORM.workflow && e.valueReference?.reference === "Basic/" + tr.workflow))
      throw d.deny(422, "This workflow needs a versioned form", "invalid");
    const routing = (key: string) => ["workgroup", "responsibleunit"].includes(fieldKey(key));
    const questions = (items: QItem[]): QItem[] => items.flatMap(item => {
      const target = targetOf(item.definition);
      if (routing(item.linkId) || (target?.kind === "field" && routing(target.key)) ||
          (target?.kind === "core" && target.path === "Task.owner")) return [];
      return [{ ...item, ...(item.item && { item: questions(item.item) }) }];
    });
    const { id, meta, text, ...source } = q;
    return {
      ...source, url: communityFormUrl(t.form, tr.id, action), item: questions(q.item ?? []),
      extension: q.extension.filter(e => !(e.url === SDC.launchContext &&
        e.extension?.some((p: any) => p.url === "name" && p.valueCoding?.code === "space"))),
    };
  }

  function checkCreateResponse(q: Questionnaire, qr: QuestionnaireResponse, who: string) {
    const invalid = () => d.deny(422, "Complete the current create form without a source or subject", "invalid");
    try { validateResource(qr); } catch { throw invalid(); }
    const hasExtensions = (obj: any): boolean => obj != null && typeof obj === "object" &&
      ("extension" in obj || "modifierExtension" in obj || Object.values(obj).some(hasExtensions));
    const author: { reference?: string; type?: string } | undefined = qr.author;
    if (qr.status !== "completed" || qr.questionnaire !== canonicalOf(q) || hasExtensions(qr) ||
        Object.keys(qr).some(k => !["resourceType", "questionnaire", "status", "author", "authored", "item"].includes(k)) ||
        (author && (author.reference !== "Practitioner/" + who || (author.type && author.type !== "Practitioner"))))
      throw invalid();
  }

  // Check the answers that will actually be recorded, including calculated
  // items. An issue link cannot reference a person, a Group or a hidden Task.
  async function checkCreateReferences(q: Questionnaire, qr: QuestionnaireResponse) {
    const links = issueLinkItems(q);
    const invalid = () => d.deny(422, "Invalid or unavailable issue reference", "invalid");
    const visit = async (items: QRItem[] = []) => {
      for (const item of items) {
        for (const answer of item.answer ?? []) {
          const ref = answer.valueReference;
          if (ref) {
            if (!links.has(item.linkId) || !/^Task\/[A-Za-z0-9.-]{1,64}$/.test(ref.reference) ||
                (ref.type && ref.type !== "Task") || ref.identifier) throw invalid();
            const task = await d.read(ref.reference);
            if (task?.resourceType !== "Task" || "Task/" + task.id !== ref.reference || !taskTrackerId(task)) throw invalid();
          }
          if (answer.item) await visit(answer.item);
        }
        if (item.item) await visit(item.item);
      }
    };
    await visit(qr.item);
  }

  async function create(body: any, p: WfPrincipal): Promise<Response> {
    if (d.communityCreate) {
      const writes = await prepareCreate(body, p);
      return writes instanceof Response ? writes : d.send(writes, p, true);
    }
    if (["reviewRound", "reviewScope", "reviewGroup", "reviewQuestion"].some(k => param(body,k) || body?.[k] !== undefined))
      return createReviews(body,p);
    const receipt = createReceipt(d, p, name => arg(body, name));
    const prior = await receipt?.replay();
    if (prior) return prior;
    const writes = await prepareCreate(body, p, undefined, receipt);
    if (writes instanceof Response) return writes;
    if (!receipt) return d.send(writes, p, true);
    try {
      const result = await d.send(writes, p, true);
      if (!result.ok) return (await receipt.replay()) ?? result;
      return result;
    } catch (e) {
      // Another submit may have won during validation or HAPI may have committed
      // and lost its response. Only the matching receipt confirms success.
      const committed = await receipt.replay();
      if (committed) return committed;
      throw e;
    }
  }

  // One request per selected Group. Use the normal Create Questionnaire,
  // permissions, versioned answers and provenance for every Task. The
  // workflow counter and all the replies' targets commit in one transaction.
  async function createReviews(body:any,p:WfPrincipal):Promise<Response>{
    if(!p.practitioner)throw d.deny(401,"Choose an account before requesting a review","login");
    let request:ReturnType<typeof readReviewRequest>;
    try{request=readReviewRequest(body)}catch(e:any){throw d.deny(422,e.message,"invalid")}
    const parent=await d.read("Task/"+request.scope.id);
    if(!parent)throw d.deny(404,"Scope statement unavailable","not-found");
    const tr=await trackerOfTask(parent);
    const scope=taskToIssue(parent);
    if(tr.key!=="PSS"||scope.type!=="project-scope-statement")throw d.deny(422,"Choose a PSS scope statement","invalid");
    if(scope.versionId!==request.scope.version)throw d.deny(409,"The scope has changed. Review the latest version before starting a round.","conflict");
    const transition=createTransitions(tr,"pss-approval")[0];
    if(!transition)throw d.deny(422,"This workflow has no approval request form","invalid");
    const q=await formOf(transition);
    const spaces=await Promise.all(request.groups.map(id=>spaceByArg("Group/"+id)));
    const groups=spaces.map(g=>({id:g.id,name:groupToSpace(g).name}));
    const round:ReviewRound={...request,groups};
    const writes:any[]=[];
    for(const [index,space] of spaces.entries()){
      const group=groups[index];
      const qr=responseFrom(q,{type:"pss-approval",summary:group.name+" review of "+scope.key,description:round.question});
      const prepared=await prepareCreate({transition:transition.code,issueType:"pss-approval",
        issue:{resourceType:"Task",status:"draft",intent:"order",partOf:[{reference:"Task/"+parent.id}],...(request.due && {restriction:{period:{end:request.due}}}),input:reviewInputs(round)},
        questionnaireResponse:qr},p,{tr,space,q});
      if(prepared instanceof Response)return prepared;
      // The zero slot is shared by every retry, even with reordered or
      // substituted groups. A duplicate fails the whole transaction.
      const task=prepared[0], value=round.id+"-"+index;
      task.resource.identifier.push({system:reviewIdentifier,value});
      writes.push({...task,ifNoneExist:"identifier="+encodeURIComponent(reviewIdentifier+"|"+value)},prepared[1]);
    }
    return d.send(writes,p,false);
  }
  async function prepareCreate(body: any, p: WfPrincipal, review?:{tr:Tracker;space:any;q:Questionnaire}, receipt?:ReturnType<typeof createReceipt>) {
    const who = p.practitioner;
    if (!who) throw d.deny(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) before creating an issue", "login");
    const community = d.communityCreate && creationTarget(body, p, true);
    // The importer may give the key and id a mirrored issue has elsewhere; nobody else.
    if ((arg(body, "key") || arg(body, "id")) && p.method !== "import") throw d.deny(403, "Only the importer gives a new issue its key or id; everyone else gets the next key of the tracker");
    const tr = community?.tr ?? review?.tr ?? await trackerByArg(arg(body, "tracker"));
    const space = community ? undefined : review?.space ?? await spaceByArg(arg(body, "space") ?? (await d.readCached(`Group?tracker=Basic/${tr.id}&_count=1`))?.entry?.[0]?.resource?.id);
    const canonical = String(arg(body,"questionnaireResponse")?.questionnaire ?? "").split("|")[0];
    const candidates = createTransitions(tr,arg(body,"issueType")).filter(x=>x.form.split("|")[0]===canonical);
    const t = community?.t ?? pickTransition(tr, arg(body, "transition") ?? (candidates.length===1 ? candidates[0].code : undefined), true);
    if (!appliesToType(t,arg(body,"issueType"))) throw d.deny(422, "Issue type does not match this Create transition", "invalid");
    const no = community || p.method === "import" ? undefined : restriction(t, groupToSpace(space), who, tr.key);
    if (no) throw d.deny(403, no);
    // The importer may give the key and id a mirrored issue has elsewhere.
    const key: string | undefined = arg(body, "key"), id: string | undefined = arg(body, "id");
    if ((key || id) && p.method !== "import") throw d.deny(403, "Only the importer gives a new issue its key or id; everyone else gets the next key of the tracker");
    const recordId = importerRecordId(body, p) ?? receipt?.id;
    const draftTask = arg(body, "issue");
    if (draftTask && draftTask.resourceType !== "Task") throw d.deny(400, "issue (the parts of the new issue its form does not fill) is a Task", "invalid");
    if (!review && hasReviewData(draftTask)) throw d.deny(422, "Use a review request to set the roster and submitted scope", "invalid");
    const draft = draftTask ? taskToIssue({ ...draftTask, identifier: [] }) : undefined;
    const q = review?.q ?? await creationForm(t, tr);
    const qr = responseFor(body, q);
    if (community) checkCreateResponse(q, qr, who);
    await resolveRefs(q, qr);
    const now = p.time ?? new Date().toISOString();
    const base: Partial<Issue> = {
      ...(draft ? { parent: draft.parent, links: draft.links, labels: draft.labels, assignee: draft.assignee, due: draft.due, points: draft.points, raw: draftTask, source: taskToIssue(draftTask).source, ...(draftTask.code ? { type: draft.type } : {}), ...(draftTask.priority ? { priority: draft.priority } : {}) } : {}),
      ...(community ? { space: "", placement: {} } : { space: space.id }), created: now, updated: now, reporter: who,
    };
    const draftAsTask = issueToTask({ id: "", key: "", tracker: tr.id, summary: "", description: "", type: t.issueTypes?.[0] ?? tr.types[0]?.code ?? "", status: t.to, done: false, priority: "urgent", labels: [], fields: {}, links: [], ...base } as Issue, tr);
    if (community) draftAsTask.meta = { profile: [COMMUNITY.issue] };
    const ctx = await launchContext(draftAsTask, who, space);
    const r = applyTransition({ tracker: tr, transition: t, q, qr, draft: base, ctx, who, now, waiveRequired: p.method === "import" });
    // A type no form offers (a form request, made by the app) comes from the draft.
    if (draft && draftTask.code && tr.types.some((x) => x.code === draft.type && !x.pickable)) r.issue.type = draft.type;
    if (r.errors.length) return json(outcomeOf(r.errors), r.status);
    if (!appliesToType(t,r.issue.type) || (arg(body,"issueType") && arg(body,"issueType")!==r.issue.type))
      throw d.deny(422,"Issue type does not match the selected form","invalid");
    if (community && (!r.issue.summary.trim() || !tr.types.some(x => x.code === r.issue.type && x.pickable)))
      throw d.deny(422, "A new issue needs a summary and a selectable type", "invalid");
    const task = issueToTask({ ...r.issue, id: "", key: key ?? "", raw: draftTask }, tr);
    if (community) {
      task.meta = { profile: [COMMUNITY.issue] };
      delete task.identifier; // The engine allocates the key in the commit.
    }
    delete task.id;
    const taskUrl = `urn:uuid:${crypto.randomUUID()}`, qrUrl = recordId ? `QuestionnaireResponse/${recordId}` : `urn:uuid:${crypto.randomUUID()}`;
    const name = await d.practitionerName(who);
    const rec = record(q, r.state, ctx, t, tr, undefined, id ? `Task/${id}` : taskUrl, who, now, recordId);
    if (community) await checkCreateReferences(q, rec);
    if (receipt) rec.identifier = receipt.identifier;
    return [
      id ? { method: "PUT", type: "Task", id, resource: { ...task, id }, transition: activity(t, transitionSummary(tr, t, r, name), qrUrl, p.time), creating: true, importKey: key }
        : { method: "POST", type: "Task", resource: task, fullUrl: taskUrl, transition: activity(t, transitionSummary(tr, t, r, name), qrUrl, p.time), creating: true, importKey: key },
      // HAPI accepts a version-zero PUT only for a new logical id. A race
      // rolls back the whole transaction including the tracker counter.
      { ...recordWrite(rec, qrUrl, recordId), ...(receipt ? { ifMatch: 'W/"0"' } : {}) },
    ];
  }
  /** The importer may give a transition's record its own id (recordId), so a replay and a bulk import write the same resources. */
  function importerRecordId(body: any, p: WfPrincipal): string | undefined {
    const id = arg(body, "recordId");
    if (id == null) return undefined;
    if (p.method !== "import") throw d.deny(403, "Only the importer gives a transition's record its id");
    if (!/^[A-Za-z0-9.-]{1,64}$/.test(String(id))) throw d.deny(400, "recordId is a resource id", "invalid");
    return String(id);
  }
  const recordWrite = (rec: QuestionnaireResponse, url: string, id?: string) =>
    id ? { method: "PUT", type: "QuestionnaireResponse", id, resource: rec, recording: true } : { method: "POST", type: "QuestionnaireResponse", resource: rec, fullUrl: url, recording: true };

  // ---------- $populate ----------
  /** The transition's form and its pre-filled response (SDC $populate), for an issue or a new one. */
  async function populate(taskId: string | undefined, body: any, p: WfPrincipal): Promise<Response> {
    let task: any, tr: Tracker, space: any, t: Transition;
    let community = false;
    let choices: UnitChoice[] | undefined;
    const selected = d.communityCreate ? undefined : arg(body, "transition");
    if (d.communityCreate) {
      if (taskId) throw d.deny(403, "Creation cannot populate an existing issue");
      ({ tr, t } = creationTarget(body, p, false));
      task = {
        resourceType: "Task", status: "draft", intent: "order", meta: { profile: [COMMUNITY.issue] },
        extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/" + tr.id } }],
      };
    } else if (taskId) {
      task = await d.read(`Task/${taskId}`);
      if (!task) throw d.deny(404, `Task/${taskId} does not exist`, "not-found");
      const context = await decisionContext(task, taskId, selected, p);
      tr = context.tr;
      t = context.t;
      community = !!context.placement;
      choices = context.choices;
      if (!community) space = await d.readCached(`Group/${taskSpaceId(task)}`);
    } else {
      tr = await trackerByArg(arg(body, "tracker"));
      space = await spaceByArg(arg(body, "space"));
      task = { resourceType: "Task", status: "draft", intent: "order" };
      const type = arg(body, "issueType");
      t = pickTransition(tr, selected ?? (type ? createTransitions(tr,type)[0]?.code : undefined), true);
    }
    const issueType = taskId ? taskToIssue(task).type : arg(body,"issueType");
    if (!appliesToType(t,issueType) || (taskId && !allowedFrom(t,taskToIssue(task).status)))
      throw d.deny(409, `${t.name} is not available for ${issueType} in this state`, "business-rule");
    if (!taskId && issueType) {
      if (!tr.types.some(x=>x.code===issueType)) throw d.deny(422,"Unknown issue type","invalid");
      task.code={coding:[{system:CS_ISSUE_TYPE,code:issueType}]};
    }
    const prior = async () => {
      if(!taskId||t.code==="tsc-vote"||(community && (t.code === "withdraw" || isCorrection(t.code))))return [];
      const history=await d.read("QuestionnaireResponse?subject=Task/"+taskId+"&_sort=-authored&_count=20");
      const previous=previousNote((history?.entry||[]).map((e:any)=>e.resource),tr.workflow,t.code);
      return previous?[{name:"previousResponse",resource:previous}]:[];
    };
    if(String(arg(body,"previousOnly"))==="true")return json({resourceType:"Parameters",parameter:await prior()},200);
    const [q,ctx,context]=await Promise.all([d.communityCreate ? creationForm(t, tr) : actionForm(t, tr, community, choices),launchContext(task,p.practitioner,space),prior()]);
    const state = populateState(q, ctx);
    const existingRes = taskId ? taskToIssue(task).resolution : undefined;
    if (community && (t.code === "defer" || t.code === "defer-fix") && existingRes !== "considered-for-future-use")
      delete state.answers.resolutiondescription;
    if (community && t.resolution && existingRes && existingRes !== t.resolution)
      delete state.answers.resolutiondescription;
    // A proposal's rationale belongs to its disposition. The opposite
    // resolution form must not suggest it as the group's explanation.
    if (community && task.statusReason &&
        ["resolve-change", "resolve-no-change", "auto-approve", "will-fix", "reject-fix"].includes(t.code) &&
        !state.answers.resolution?.length) {
      delete state.answers.resolutiondescription;
      delete state.answers["resolutiondescription-required"];
    }
    const qr: QuestionnaireResponse = { resourceType: "QuestionnaireResponse", questionnaire: canonicalOf(q), status: "in-progress", ...(taskId ? { subject: { reference: `Task/${taskId}` } } : {}), item: buildItems(q, state) };
    // On a named poll only this participant's previous answers belong in the editor.
    if (taskId && p.practitioner && tr.workflowKey==="fmg" && t.code==="tsc-vote") {
      const author="Practitioner/"+p.practitioner;
      const query=new URLSearchParams({subject:"Task/"+taskId,author,questionnaire:canonicalOf(q),_sort:"-authored",_count:"1"});
      const last=(await d.read("QuestionnaireResponse?"+query))?.entry?.[0]?.resource;
      if(last?.author?.reference===author && last.subject?.reference==="Task/"+taskId && last.questionnaire===canonicalOf(q))
        qr.item=last.item;
    }
    return json({ resourceType: "Parameters", parameter: [{ name: "response", resource: qr }, { name: "questionnaire", resource: q }, ...context] }, 200);
  }

  // ---------- rules ----------
  /** On a direct write of an issue (no transition): state, Task.status, resolution, resolved time and locked fields stay as they are. */
  function checkDirectEdit(cur: any, r: any, tr: Tracker, importer = false) {
    if(changedReview(cur,r))throw d.deny(409,"The reviewed version, group, question and roster belong to the original request. Start a new review round to change them.","business-rule");
    const a = taskToIssue(cur), b = taskToIssue(r);
    const here = tr.transitions.filter((t) => t.from.length && allowedFrom(t, a.status,a.type)).map((t) => `${t.code} (${t.name})`).join(", ");
    const via = `change it with a transition: POST Task/${cur.id}/$transition (from ${stateOf(tr, a.status)?.name ?? a.status}: ${here || "none"})`;
    // The evidence and decision on a submitted page belong to its original
    // question. Reclassifying an approval must never authorize another use.
    if (tr.requiresPage && a.type!==b.type) throw d.deny(409, "Submit a separate request for a different decision on this page.", "business-rule");
    if (!importer && a.type!==b.type && !supportsState(tr,b.status,b.type)) throw d.deny(409, `Type ${b.type} does not support state ${b.status}`, "business-rule");
    if (a.status !== b.status || r.status !== cur.status) throw d.deny(403, `An issue's status changes only through its workflow; ${via}`);
    if (a.resolution !== b.resolution) throw d.deny(403, `An issue's resolution changes only through its workflow; ${via}`);
    if ((cur.executionPeriod?.end ?? null) !== (r.executionPeriod?.end ?? null)) throw d.deny(403, `When an issue was resolved is set by its transitions; ${via}`);
    // The importer sets fields the source set outside its workflow's steps (HL7 Jira: a category on a Not Persuasive issue); never the state or resolution.
    for (const k of importer ? [] : tr.locked) {
      if (JSON.stringify(a.fields[k] ?? []) !== JSON.stringify(b.fields[k] ?? [])) throw d.deny(403, `${tr.fields.find((f) => f.key === k)?.name ?? k} is set by ${tr.workflowName}'s transitions, not edited directly; ${via}`);
    }
  }

  // Removing a state must account for every tracker using the workflow. An
  // unavailable or truncated HAPI result never means "no issues to move".
  async function checkedScan(path: string) {
    try { return await scanAll(path, d.read); }
    catch { throw d.deny(503, "Could not verify the complete set of affected records. Retry the workflow change.", "incomplete"); }
  }
  const allTrackers = async () => (await checkedScan(`Basic?code=${encodeURIComponent(`${CS_KIND}|tracker`)}&_count=500`)).map(basicToTracker);
  const stateQuery = (trackerId: string, state: string) =>
    `Task?tracker=Basic/${trackerId}&business-status=${encodeURIComponent(`${CS_STATE}|${state}`)}`;
  async function countIn(trackerId: string, state: string): Promise<number> {
    const result = await d.read(stateQuery(trackerId, state) + "&_summary=count");
    if (result?.resourceType !== "Bundle" || !Number.isSafeInteger(result.total) || result.total < 0)
      throw d.deny(503, "Could not count issues in this state. Retry the workflow change.", "incomplete");
    return result.total;
  }
  /** Issues in each of these states, over the trackers on a workflow. */
  async function issuesInStates(workflowId: string, states: string[]) {
    const out: Record<string, number> = {};
    const trackers = (await allTrackers()).filter((t: any) => t.workflow === workflowId);
    for (const s of states) for (const t of trackers) { const n = await countIn(t.id, s); if (n) out[s] = (out[s] ?? 0) + n; }
    return out;
  }

  /** Write rule for a workflow Basic. `mapping`: written by $update-workflow, which moves the issues. */
  async function workflowRule(w: any, importer: boolean) {
    const r = w.resource, cur = w.current;
    const old: Workflow | undefined = cur ? basicToWorkflow(cur) : undefined;
    if ((old?.source || (r && basicToWorkflow(r).source)) && !importer) throw d.deny(403, `${old?.name ?? "This workflow"} is mirrored from ${old?.source ?? basicToWorkflow(r).source} and maintained by its import; copy it to change it`);
    if (w.method === "DELETE") {
      const users = (await allTrackers()).filter((t: any) => t.workflow === w.id);
      if (users.length) throw d.deny(409, `Workflow ${old?.name} is used by ${users.map((t: any) => t.key).join(", ")}; it can't be deleted`, "conflict");
      return;
    }
    const wf = basicToWorkflow(r);
    if (old && wf.key !== old.key) throw d.deny(403, `A workflow's key never changes (${old.key})`);
    if (!old) {
      if (!/^[a-z][a-z0-9-]{1,40}$/.test(wf.key)) throw d.deny(422, `A workflow key is 2-41 lower-case letters, digits or hyphens (got ${wf.key})`, "invalid");
      if ((await d.read(`Basic?identifier=${encodeURIComponent(`${SYS_WORKFLOW_KEY}|${wf.key}`)}&_summary=count`))?.total) throw d.deny(409, `A workflow with key ${wf.key} already exists`, "duplicate");
    }
    // Removing a state issues are in needs a mapping ($update-workflow moves them in the same transaction).
    if (old && !w.mapping) {
      const kept = new Set(wf.states.map((s) => s.code));
      const gone = old.states.map((s) => s.code).filter((c) => !kept.has(c));
      const used = gone.length ? await issuesInStates(w.id, gone) : {};
      if (Object.keys(used).length) throw d.deny(409, `Issues are in states this change removes (${Object.entries(used).map(([s, n]) => `${s}: ${n}`).join(", ")}); move them with POST Basic/${w.id}/$update-workflow {workflow, map: [{from, to}]}`, "conflict");
    }
    const TASK_STATUS = ["draft", "requested", "received", "accepted", "rejected", "ready", "cancelled", "in-progress", "on-hold", "failed", "completed", "entered-in-error"];
    const dup = (xs: string[]) => xs.find((x, k) => xs.indexOf(x) !== k);
    if (!wf.states.length || !wf.types.length) throw d.deny(422, "A workflow needs at least one state and one issue type", "invalid");
    if (wf.states.some((s) => !s.code || !s.name || !["new", "indeterminate", "done"].includes(s.category) || !TASK_STATUS.includes(s.taskStatus))) throw d.deny(422, "Each state has a code, a name, a category (new, indeterminate, done) and a Task.status", "invalid");
    if (wf.resolutions.some((x) => !x.code || !x.name || !["completed", "cancelled"].includes(x.taskStatus))) throw d.deny(422, "Each resolution has a code, a name and a Task.status (completed or cancelled)", "invalid");
    const codes = new Set(wf.states.map((s) => s.code));
    for (const t of wf.transitions) {
      const bad = (why: string) => d.deny(422, `Transition ${t.code ?? "(no code)"}: ${why}`, "invalid");
      if (!t.code || !/^[a-z][a-z0-9-]{0,60}$/.test(t.code) || !t.name) throw bad("needs a code (lower-case letters, digits, hyphens) and a name");
      if (!codes.has(t.to)) throw bad(`goes to ${t.to ?? "nothing"}, which is not a state`);
      for (const f of t.from) if (f !== "*" && !codes.has(f)) throw bad(`starts from ${f}, which is not a state`);
      for (const type of t.issueTypes ?? []) if (!wf.types.some(x=>x.code===type)) throw bad(`unknown issue type ${type}`);
      if (!ROLES.includes(t.who)) throw bad(`who is ${ROLES.join(", ")} (got ${t.who})`);
      if (!/^https?:\/\/\S+$/.test(t.form ?? "")) throw bad("needs its form: the canonical url of a Questionnaire");
      if (t.resolution && !wf.resolutions.some((x) => x.code === t.resolution)) throw bad(`sets resolution ${t.resolution}, which the workflow does not have`);
    }
    if (!wf.transitions.some((t) => !t.from.length)) throw d.deny(422, "A workflow needs a Create transition (one with no from-states)", "invalid");
    const dd = dup(wf.states.map((s) => s.code)) ?? dup(wf.resolutions.map((x) => x.code)) ?? dup(wf.types.map((x) => x.code)) ?? dup(wf.transitions.map((t) => t.code));
    if (dd) throw d.deny(422, `${dd} appears twice in the workflow`, "invalid");
  }

  /** Write rule for a field set Basic. */
  async function fieldSetRule(w: any, importer: boolean) {
    const r = w.resource, cur = w.current;
    const old: FieldSet | undefined = cur ? basicToFieldSet(cur) : undefined;
    if ((old?.source || (r && basicToFieldSet(r).source)) && !importer) throw d.deny(403, `${old?.name ?? "This field set"} is mirrored and maintained by its import; copy it to change it`);
    if (w.method === "DELETE") {
      const users = (await allTrackers()).filter((t: any) => t.fieldSet === w.id);
      if (users.length) throw d.deny(409, `Field set ${old?.name} is used by ${users.map((t: any) => t.key).join(", ")}; it can't be deleted`, "conflict");
      return;
    }
    const fs = basicToFieldSet(r);
    if (old && fs.key !== old.key) throw d.deny(403, `A field set's key never changes (${old.key})`);
    if (!old && (await d.read(`Basic?identifier=${encodeURIComponent(`${SYS_FIELD_SET_KEY}|${fs.key}`)}&_summary=count`))?.total) throw d.deny(409, `A field set with key ${fs.key} already exists`, "duplicate");
    if (fs.fields.some((f) => !/^[a-z][a-z0-9]{0,63}$/.test(f.key ?? "") || !f.name || !["text", "markdown", "choice", "date", "number", "link"].includes(f.type))) throw d.deny(422, "Each field has a key (lower-case letters and digits), a name and a type (text, markdown, choice, date, number, link)", "invalid");
    const keys = fs.fields.map((f) => f.key);
    const dd = keys.find((x, k) => keys.indexOf(x) !== k);
    if (dd) throw d.deny(422, `${dd} appears twice in the field set`, "invalid");
    for (const f of old?.fields ?? []) {
      if (keys.includes(f.key)) continue;
      const n = (await d.read(`Task?field=${encodeURIComponent(`${fieldSystem(f.key)}|`)}&_summary=count`))?.total ?? 0;
      if (n) throw d.deny(409, `${n} issues have a value for ${f.name}; clear it on them before removing the field`, "conflict");
    }
  }

  /** Write rule for a tracker's workflow and field set references (any account may change them, if its issues stay valid). */
  async function trackerRefsRule(r: any, cur: any) {
    const t = basicToTracker(r);
    const [wb, fb] = await Promise.all([d.readCached(`Basic/${t.workflow}`), d.readCached(`Basic/${t.fieldSet}`)]);
    if (kindOf(wb) !== "workflow") throw d.deny(422, `A tracker names its workflow: tracker-workflow -> a workflow Basic (got Basic/${t.workflow || "(none)"})`, "invalid");
    if (kindOf(fb) !== "field-set") throw d.deny(422, `A tracker names its field set: tracker-field-set -> a field set Basic (got Basic/${t.fieldSet || "(none)"})`, "invalid");
    const old = cur && basicToTracker(cur);
    if (old && old.workflow !== t.workflow) {
      const next = new Set(basicToWorkflow(wb).states.map((s) => s.code));
      const prev: { code: string; name: string }[] = (await workflowById(old.workflow))?.states ?? [];
      for (const s of prev) if (!next.has(s.code) && await countIn(old.id, s.code)) throw d.deny(409, `${old.key} has issues in ${s.name}, which workflow ${basicToWorkflow(wb).name} does not have; move them first`, "conflict");
    }
  }

  /** Write rule for a transition form (a Questionnaire with form-workflow): the workflow's, so anyone who may change the workflow may change it. */
  async function workflowFormRule(w: any, importer: boolean): Promise<boolean> {
    const q = w.resource ?? w.current;
    const ref = (w.current ?? w.resource)?.extension?.find((e: any) => e.url === EXT_FORM.workflow)?.valueReference?.reference;
    if (!ref) return false;
    const wf = await workflowById(refId(ref, "Basic") ?? "");
    if (!wf) throw d.deny(422, `form-workflow must point at a workflow (got ${ref})`, "invalid");
    if (wf.source && !importer) throw d.deny(403, `The forms of ${wf.name} are mirrored and maintained by its import; copy the workflow to change them`);
    if (w.method === "DELETE" && wf.transitions.some((t) => t.form?.split("|")[0] === q.url)) throw d.deny(409, `${q.title ?? q.url} is the form of a transition of ${wf.name}; it can't be deleted`, "conflict");
    if (w.resource && w.current && w.resource.url !== w.current.url) throw d.deny(403, `A form's url cannot change (${w.current.url}); save a new version instead`);
    return true;
  }

  // ---------- $update-workflow ----------
  /** Change a workflow and move the issues of every tracker on it out of removed states, in one transaction. */
  async function updateWorkflow(id: string, body: any, p: WfPrincipal): Promise<Response> {
    if (!p.practitioner) throw d.deny(401, "Choose an account before changing a workflow", "login");
    const cur = await d.read(`Basic/${id}`);
    if (kindOf(cur) !== "workflow") throw d.deny(404, `Basic/${id} is not a workflow`, "not-found");
    const next = arg(body, "workflow");
    if (kindOf(next) !== "workflow" || next.id !== id) throw d.deny(400, `workflow is the new version of Basic/${id}`, "invalid");
    const map = new Map<string, string>();
    const expected = new Map<string, number>();
    const mappings = body?.resourceType === "Parameters"
      ? (body.parameter || []).filter((x: any) => x.name === "map").map((x: any) =>
          Object.fromEntries((x.part || []).map((y: any) => [y.name, y.valueCode ?? y.valueString ?? y.valueInteger])))
      : body?.map ?? [];
    for (const m of mappings) {
      if (map.has(m.from)) throw d.deny(422, "Give each removed state one destination.", "invalid");
      if (m.expected !== undefined) {
        if (!Number.isSafeInteger(m.expected) || m.expected < 0) throw d.deny(422, "Expected issue counts must be nonnegative integers.", "invalid");
        expected.set(m.from, m.expected);
      }
      map.set(m.from, m.to);
    }
    const before = basicToWorkflow(cur), after = basicToWorkflow(next);
    const codes = new Set(after.states.map((s) => s.code));
    const gone = before.states.map((s) => s.code).filter((c) => !codes.has(c));
    for (const [from, to] of map) if (!gone.includes(from) || !codes.has(to)) throw d.deny(422, `map ${from} -> ${to}: from is a state this change removes (${gone.join(", ") || "none"}), to a state of the new workflow`, "invalid");
    if (next.meta?.versionId && next.meta.versionId !== cur.meta.versionId)
      throw d.deny(409, "The workflow changed. Review the current version and try again.", "conflict");
    const trackers = gone.length ? (await allTrackers()).filter(t => t.workflow === id) : [];
    const writes: any[] = [{ method: "PUT", type: "Basic", id, resource: next, ifMatch: `W/"${cur.meta.versionId}"`, mapping: true }];
    const unmapped: string[] = [];
    const plan = [];
    let total = 0;
    for (const rec of trackers) for (const from of gone) {
      const count = await countIn(rec.id, from);
      const to = map.get(from);
      total += count;
      if (expected.has(from)) expected.set(from, expected.get(from)! - count);
      if (!to && count) unmapped.push(`${from} (${count} in ${rec.key})`);
      if (to && count) plan.push({ rec, from, to, count });
    }
    if ([...expected.values()].some(delta => delta !== 0))
      throw d.deny(409, "The number of affected issues changed. Refresh the impact preview and review the mapping again.", "conflict");
    if (unmapped.length) throw d.deny(422, `Issues are in states this change removes; map each to a state of the new workflow: ${unmapped.join(", ")}`, "invalid");
    if (total > 2000) throw d.deny(409, `${total} issues would move in one transaction; move them in smaller steps first`, "too-costly");
    const seen = new Set<string>();
    for (const { rec, from, to, count } of plan) {
      const tasks = await checkedScan(stateQuery(rec.id, from) + "&_count=500");
      if (tasks.length !== count) throw d.deny(409, "Issue counts changed. Review the workflow change again.", "conflict");
      const tr = joinTracker(rec, after, basicToFieldSet(await d.readCached(`Basic/${rec.fieldSet}`)));
      const toState = stateOf(after, to)!;
      for (const t of tasks) {
        const i = taskToIssue(t);
        if (!i.versionId || i.status !== from || i.tracker !== rec.id || seen.has(t.id))
          throw d.deny(409, "The affected issues changed. Review the workflow change again.", "conflict");
        seen.add(t.id);
        const moved = issueToTask({ ...i, status: to, done: toState.category === "done", resolved: toState.category === "done" ? i.resolved ?? new Date().toISOString() : undefined, raw: t }, tr);
        writes.push({ method: "PUT", type: "Task", id: t.id, resource: moved, current: t, ifMatch: `W/"${t.meta.versionId}"`, remap: { workflow: after.name, from: stateOf(before, from)?.name ?? from, to: toState.name } });
      }
    }
    return d.send(writes, p, false);
  }

  return { loadTracker, trackerOfTask, transition, create, populate, updateWorkflow, checkDirectEdit, workflowRule, fieldSetRule, trackerRefsRule, workflowFormRule };
}
