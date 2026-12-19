import { profileLink } from "./personLinks";
// Mapping between workspace concepts and plain FHIR R4 resources.
//
//   Space    -> Group (type=practitioner, actual=true), identifier = space key, member = Practitioner,
//               space-tracker = the trackers it uses (ordered; the first is Create's default)
//   Tracker  -> Basic (code=tracker), identifier = key prefix; counter, -> workflow, -> field set
//   Workflow -> Basic (code=workflow): states, resolutions, types, transitions (each a Questionnaire)
//   Field set-> Basic (code=field-set): custom field definitions
//   User     -> Practitioner
//   Issue    -> Task  (identifier = issue key, issue-tracker -> its tracker, issue-space -> the space that owns it)
//   Comment  -> Communication (partOf = Task, or any other resource)
//   Activity -> Task/_history (version diffs)

import { narrativeOf, paragraphs } from "./narrative";

export const BASE = "https://stoke.exe.xyz/fhir";
export const NS = "https://stoke.exe.xyz/fhir";
export const CREDITED_AUTHOR = `${NS}/StructureDefinition/credited-author`;
export const CS_KIND = `${NS}/CodeSystem/kind`;
export const CS_ISSUE_TYPE = `${NS}/CodeSystem/issue-type`;
/** Workflow state codes (Task.businessStatus): each tracker defines its own, in this one system. */
export const CS_STATE = `${NS}/CodeSystem/workflow-state`;
export const CS_LABEL = `${NS}/CodeSystem/label`;
export const CS_LINK_TYPE = `${NS}/CodeSystem/link-type`;
/** Profile every issue Task conforms to (published by scripts/conformance.ts). */
export const PROFILE_ISSUE = `${NS}/StructureDefinition/issue`;
/** Profile of a tracker Basic. */
export const PROFILE_TRACKER = `${NS}/StructureDefinition/tracker`;
/** Profiles of a workflow Basic and a field set Basic. */
export const PROFILE_WORKFLOW = `${NS}/StructureDefinition/workflow`;
export const PROFILE_FIELD_SET = `${NS}/StructureDefinition/field-set`;
/** The transition a Provenance or QuestionnaireResponse records (activity coding): <NS>/CodeSystem/transition, code = the transition's code. */
export const CS_TRANSITION = `${NS}/CodeSystem/transition`;
export const CS_RESOLUTION = `${NS}/CodeSystem/resolution`;
/** Issue keys (FHIR-123, SIA-4): unique, because tracker key prefixes are. A key never changes. */
export const SYS_ISSUE_KEY = `${NS}/sid/issue-key`;
/** Tracker key prefix (Basic.identifier). */
export const SYS_TRACKER_KEY = `${NS}/sid/tracker-key`;
/** Workflow and field set keys (Basic.identifier). */
export const SYS_WORKFLOW_KEY = `${NS}/sid/workflow-key`;
export const SYS_FIELD_SET_KEY = `${NS}/sid/field-set-key`;
/** Space key (SIA, FHIRI): Group.identifier. The URL predates spaces. */
export const SYS_SPACE_KEY = `${NS}/sid/project-key`;
export const SYS_SOURCE = `${NS}/sid/source-url`;
/** The index token's system for a custom field: <NS>/field/<key> (as page properties use <NS>/property/<key>). */
export const fieldSystem = (key: string) => `${NS}/field/${key}`;
/** Draft FHIR vocabulary for the offline Community rehearsal, separate from live EXT. */
export const COMMUNITY = {
  version: "0.1.0",
  issue: NS + "/StructureDefinition/community-issue",
  space: NS + "/StructureDefinition/community-space",
  link: NS + "/StructureDefinition/community-space-link",
  responsibleUnit: NS + "/StructureDefinition/responsible-unit",
  homeUnit: NS + "/StructureDefinition/home-unit",
  relatedSpace: NS + "/StructureDefinition/related-space",
  unitKind: NS + "/CodeSystem/unit-kind",
} as const;
export const EXT = {
  /** Retired (Dec 2026: no sprints, no ranking): a write drops them; scripts/migrate-no-sprints.ts removes them. */
  sprint: `${NS}/StructureDefinition/sprint`,
  points: `${NS}/StructureDefinition/story-points`,
  rank: `${NS}/StructureDefinition/rank`,
  link: `${NS}/StructureDefinition/issue-link`,
  /** On Task: the tracker it belongs to (Reference(Basic)); never changes. */
  issueTracker: `${NS}/StructureDefinition/issue-tracker`,
  /** On Task: the source contained an attachment omitted from the import. */
  sourceAttachmentUnavailable: `${NS}/StructureDefinition/source-attachment-unavailable`,
  /** On Task: the space that owns it (Reference(Group)); changes when the issue moves. */
  issueSpace: `${NS}/StructureDefinition/issue-space`,
  /** On Task: one custom field value (complex: key, value[x], index). */
  issueField: `${NS}/StructureDefinition/issue-field`,
  /** On Group: a tracker the space uses (Reference(Basic)), in order; the first is Create's default. */
  spaceTracker: `${NS}/StructureDefinition/space-tracker`,
  // Tracker extensions on Basic.
  trackerCounter: `${NS}/StructureDefinition/tracker-counter`,
  trackerWorkflow: `${NS}/StructureDefinition/tracker-workflow`,
  trackerFieldSet: `${NS}/StructureDefinition/tracker-field-set`,
  trackerSource: `${NS}/StructureDefinition/tracker-source`,
  trackerDescription: `${NS}/StructureDefinition/tracker-description`,
  // Workflow extensions on Basic (code workflow).
  workflowState: `${NS}/StructureDefinition/workflow-state`,
  workflowResolution: `${NS}/StructureDefinition/workflow-resolution`,
  workflowType: `${NS}/StructureDefinition/workflow-type`,
  workflowTransition: `${NS}/StructureDefinition/workflow-transition`,
  workflowPage: `${NS}/StructureDefinition/workflow-requires-page`,
  workflowLocked: `${NS}/StructureDefinition/workflow-locked-field`,
  workflowSource: `${NS}/StructureDefinition/workflow-source`,
  workflowDescription: `${NS}/StructureDefinition/workflow-description`,
  // Field set extensions on Basic (code field-set).
  fieldSetField: `${NS}/StructureDefinition/field-set-field`,
  fieldSetSource: `${NS}/StructureDefinition/field-set-source`,
  fieldSetDescription: `${NS}/StructureDefinition/field-set-description`,
  // A transition's record: on its QuestionnaireResponse (subject = the Task).
  /** On QuestionnaireResponse: the transition it records (complex: workflow Reference(Basic), code, from, to). */
  transitionRecord: `${NS}/StructureDefinition/transition-record`,
  // Space extensions on Group; the URLs predate spaces (they were Basic projects).
  projectLead: `${NS}/StructureDefinition/project-lead`,
  projectDesc: `${NS}/StructureDefinition/project-description`,
  projectColor: `${NS}/StructureDefinition/project-color`,
  projectSource: `${NS}/StructureDefinition/project-source`,
  /** On Group: a link the space's sidebar shows above its pages (complex: title, url), in order. */
  spaceShortcut: `${NS}/StructureDefinition/space-shortcut`,
  githubLogin: `${NS}/StructureDefinition/github-login`,
  label: `${NS}/StructureDefinition/label`,
  query: `${NS}/StructureDefinition/query`,
  modifiedBy: `${NS}/StructureDefinition/modified-by`,
  /**
   * On Task: someone who took part in the issue beyond its assignee and reporter (who changed it, who
   * commented on it or was @-mentioned in a comment), one per person, stamped by the proxy. With
   * owner and requester it makes the `involves` SearchParameter (one indexed search, not an OR).
   */
  involved: `${NS}/StructureDefinition/issue-involved`,
  /** On Provenance: the patch (JSON Patch or FHIRPath Patch) a PATCH request sent; parts format (code) and document (string). */
  patch: `${NS}/StructureDefinition/provenance-patch`,
  /** On Provenance: this version restores an earlier one (valueUri Type/id/_history/n; a uri because HAPI strips versions from references). */
  restoredFrom: `${NS}/StructureDefinition/restored-from`,
};

// ---------- workflows, field sets and trackers ----------
// A workflow is shared, as Jira shares workflows across projects: its states (each with a category,
// the Task.status it is written as and its board column), resolutions, issue types and transitions.
// Every transition is a form: a Questionnaire (canonical url on the transition) that defines the data
// the transition takes, pre-filled from the issue (SDC initialExpression) and extracted back into it
// (SDC definition-based extraction, src/workflow/sdc.ts). Creating an issue is the transition with
// no from-states. A field set is a shared list of custom fields. A tracker is a key prefix with its
// counter and references to one workflow and one field set, plus its source (a Jira project) when it
// is mirrored. All three are Basics (codes workflow, field-set, tracker).

/** A workflow state. `category` groups states as Jira does; `taskStatus` is the Task.status it is written as (a done state: its resolution's). */
export interface WorkflowState { code: string; name: string; category: "new" | "indeterminate" | "done"; taskStatus: string; column?: string }
/** How an issue was resolved: Task.statusReason, with the Task.status a done issue is written as. */
export interface TrackerResolution { code: string; name: string; taskStatus: "completed" | "cancelled" }
/** An issue type (Task.code). `pickable` false: made by the app (a form request), never chosen by hand. */
export interface TrackerType { code: string; name: string; pickable: boolean }
/** Who may make a transition, by their place in the issue's space: any account, its members, or its leads. */
export const ROLES = ["anyone", "members", "leads"] as const;
export type Role = (typeof ROLES)[number];
/**
 * A move between states. `from` lists the states it starts from (empty: the Create transition, which
 * makes the issue in `to`); `form` is the canonical url of its Questionnaire. `resolution`: a
 * resolution the transition always sets (Defer, Withdraw); otherwise it is whatever the form answers
 * (Task.statusReason), or kept. `clears`: what the transition empties ("resolution", or custom field
 * keys), as Jira's Reopen clears the disposition and the vote.
 */
export interface TransitionGuard {
  resolutions?: string[];
  notResolutions?: string[];
  hasFields?: string[];
  emptyFields?: string[];
  hasLinks?: IssueLink["type"][];
  emptyLinks?: IssueLink["type"][];
  resolutionChanged?: boolean;
}
/** Optional issueTypes restricts applicability independent of the actor's role. */
export interface Transition {
  issueTypes?: string[]; code: string; name: string; from: string[]; to: string; who: Role; form: string;
  resolution?: string; resolutions?: string[]; clears?: string[]; when?: TransitionGuard;
}
export const FIELD_TYPES = ["text", "markdown", "choice", "date", "number", "link", "issue"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
/** A custom field: `key` is its name in queries (`workgroup`), `name` its label ("Work Group"). */
export interface FieldDef { key: string; name: string; type: FieldType; multiple: boolean; options?: string[]; valueSet?: string }

export interface Workflow {
  id: string; versionId?: string;
  /** Short name in URLs and the query language (fhir-feedback). Unique among workflows. */
  key: string; name: string; description?: string;
  states: WorkflowState[]; resolutions: TrackerResolution[]; types: TrackerType[]; transitions: Transition[];
  /** Custom fields that change only through a transition (a direct edit is refused). Tracker permissions also apply to direct edits. */
  requiresPage?: boolean;
  locked: string[];
  /** Where it is mirrored from (https://jira.hl7.org): written by its import (scripts), never through the proxy. */
  source?: string;
  raw?: any;
}
export interface FieldSet { id: string; versionId?: string; key: string; name: string; description?: string; fields: FieldDef[]; source?: string; raw?: any }
/** A tracker as stored: a key prefix, its counter, and what it uses. */
export interface TrackerRecord {
  id: string; versionId?: string;
  /** The key prefix (FHIR, SIA): unique among trackers; issue keys are <key>-<n>. */
  key: string; name: string; description?: string;
  /** The number of the last key handed out. Only the proxy writes it (or a mirror's import). */
  counter: number;
  /** The workflow and field set it uses (Basic ids). */
  workflow: string; fieldSet: string;
  /** Where a mirrored tracker comes from (https://jira.hl7.org/projects/FHIR): for provenance, refresh and "Discuss in Jira". */
  source?: string;
  raw?: any;
}
/** A tracker with its workflow and field set joined in: what the app and the proxy work with. */
export interface Tracker extends TrackerRecord, Pick<Workflow, "states" | "resolutions" | "types" | "transitions" | "locked" | "requiresPage">, Pick<FieldSet, "fields"> {
  workflowKey: string; workflowName: string; fieldSetName: string;
}
/** A tracker whose workflow or field set is missing joins with nothing in it (the app shows it; the proxy refuses its writes). */
export function joinTracker(t: TrackerRecord, wf: Workflow | undefined, fs: FieldSet | undefined): Tracker {
  return {
    ...t, ...(wf?.requiresPage && { requiresPage: true }), states: wf?.states ?? [], resolutions: wf?.resolutions ?? [], types: wf?.types ?? [], transitions: wf?.transitions ?? [], locked: wf?.locked ?? [],
    fields: fs?.fields ?? [], workflowKey: wf?.key ?? "", workflowName: wf?.name ?? "(missing workflow)", fieldSetName: fs?.name ?? "(missing field set)",
  };
}

/** Trackers, workflows and field sets from a set of Basics (any order), the trackers joined. */
export function joinTrackers(basics: any[]): { trackers: Tracker[]; workflows: Workflow[]; fieldSets: FieldSet[] } {
  const kind = (b: any) => b?.code?.coding?.find((c: any) => c.system === CS_KIND)?.code;
  const workflows = basics.filter((b) => kind(b) === "workflow").map(basicToWorkflow);
  const fieldSets = basics.filter((b) => kind(b) === "field-set").map(basicToFieldSet);
  const trackers = basics.filter((b) => kind(b) === "tracker").map(basicToTracker)
    .map((t) => joinTracker(t, workflows.find((w) => w.id === t.workflow), fieldSets.find((f) => f.id === t.fieldSet)));
  return { trackers, workflows, fieldSets };
}
/** The search that loads every tracker, workflow and field set (few). */
export const TRACKERS_QUERY = `Basic?code=${encodeURIComponent(`${NS}/CodeSystem/kind|tracker,${NS}/CodeSystem/kind|workflow,${NS}/CodeSystem/kind|field-set`)}&_count=500`;

export const stateOf = (tr: Pick<Workflow, "states"> | undefined, code: string) => tr?.states.find((s) => s.code === code);
export const stateName = (tr: Pick<Workflow, "states"> | undefined, code: string) => stateOf(tr, code)?.name ?? code;
export const resolutionName = (tr: Pick<Workflow, "resolutions"> | undefined, code?: string) => (code ? tr?.resolutions.find((r) => r.code === code)?.name ?? code : undefined);
export const typeName = (tr: Pick<Workflow, "types"> | undefined, code: string) => tr?.types.find((t) => t.code === code)?.name ?? code;
export const isDoneState = (tr: Pick<Workflow, "states"> | undefined, code: string) => stateOf(tr, code)?.category === "done";
/** Board columns in workflow order: each column's name and the states shown in it. */
export function boardColumns(tr: Pick<Workflow, "states">): { name: string; states: WorkflowState[] }[] {
  const out: { name: string; states: WorkflowState[] }[] = [];
  for (const s of tr.states) {
    if (!s.column) continue;
    const c = out.find((x) => x.name === s.column);
    if (c) c.states.push(s); else out.push({ name: s.column, states: [s] });
  }
  return out;
}
/** The Create transitions (no from-states); the first is the default. */
export const appliesToType = (t: Transition, type?: string) => type === undefined || !t.issueTypes?.length || t.issueTypes.includes(type);
export const createTransitions = (wf: Pick<Workflow, "transitions">, type?: string) => wf.transitions.filter((t) => !t.from.length && appliesToType(t, type));
/** An issue can only be reclassified into a type whose workflow includes its current state. */
export const supportsState = (wf: Pick<Workflow, "transitions">, state: string, type: string) =>
  !wf.transitions.some(t => t.issueTypes?.length) || wf.transitions.some(t => appliesToType(t,type) && (t.to === state || t.from.includes(state)));
/** Where a new issue starts: the default Create transition's state. */
export const startState = (wf: Pick<Workflow, "transitions" | "states">) => createTransitions(wf)[0]?.to ?? wf.states[0]?.code;
/** The backlog state (a "new" state off the board), if the workflow has one. */
export const backlogState = (tr: Pick<Workflow, "states">) => tr.states.find((s) => s.category === "new" && !s.column)?.code;
/** The transitions the workflow offers from a state (Create excluded). */
export const transitionsFrom = (wf: Pick<Workflow, "transitions">, state: string, type?: string) => wf.transitions.filter((t) => appliesToType(t,type) && (t.from.includes(state) || t.from.includes("*")));
/** The status as people say it: the state's name, or for a done issue resolved otherwise than plainly ("Won't do"), the resolution. */
export function statusLabel(
  tr: Pick<Workflow, "states" | "resolutions"> | undefined,
  i: Pick<Issue, "status" | "done" | "resolution" | "placement" | "raw">,
  { stateOnly = false } = {}
) {
  const st = stateOf(tr, i.status);
  // Imported Community Tasks can be visible without their workflow definition.
  if (!st && i.status && (i.placement || (i.raw && listedTaskUnit(i.raw)))) {
    const display = i.raw?.businessStatus?.coding?.find((c: any) => c.system === CS_STATE && c.code === i.status)?.display;
    if (typeof display === "string" && display.trim()) return display.trim();
  }
  const res = !stateOnly && tr?.resolutions.find((r) => r.code === i.resolution);
  if (st?.category === "done" && res && res.name !== st.name && tr?.resolutions[0]?.code !== res.code) return res.name;
  return st?.name ?? i.status;
}

// Task.priority only has four codes; the five-level labels sit on top of them.
export type Priority = "stat" | "asap" | "urgent" | "routine";
export const PRIORITIES: { id: Priority; name: string }[] = [
  { id: "stat", name: "Highest" },
  { id: "asap", name: "High" },
  { id: "urgent", name: "Medium" },
  { id: "routine", name: "Low" },
];

/**
 * `target` is a Task id for a link to another issue, or `Type/id` for a link to any other
 * resource (a form, a response, ...). The extension stores a full Reference either way.
 */
export interface IssueLink { type: "ballot definition" | "ballot record" | "votes on" | "is voted on by" | "blocks" | "is blocked by" | "relates to" | "duplicates" | "is duplicated by"; target: string }
/** IssueLink.target -> Reference.reference, and back. */
export const linkRef = (target: string) => (target.includes("/") ? target : `Task/${target}`);
export const linkTarget = (ref: string) => (ref?.startsWith("Task/") ? ref.slice(5) : ref);
/** A link is stored once, on the issue it was made from; the other issue shows the inverse. */
export const LINK_INVERSE: Record<IssueLink["type"], IssueLink["type"]> = {
  "ballot definition":"ballot record","ballot record":"ballot definition", "votes on":"is voted on by","is voted on by":"votes on",
  blocks: "is blocked by", "is blocked by": "blocks", "relates to": "relates to", duplicates: "is duplicated by", "is duplicated by": "duplicates",
};

export interface Issue {
  id: string;
  versionId?: string;
  key: string;
  /** The tracker (Basic id): its prefix is the key's, its workflow and fields apply. */
  tracker: string;
  /** Legacy Group id. Empty once responsibility has moved to the tracker. */
  space: string;
  /** Present on Community issues. No unit means awaiting triage. */
  placement?: { responsibleUnit?: string };
  readonly sourceAttachmentUnavailable?: boolean;
  summary: string;
  description: string;
  /** Issue type code, from the tracker's types. */
  type: string;
  /** Workflow state code, from the tracker's states. */
  status: string;
  /** Task.status is completed or cancelled (a done-category state). */
  done: boolean;
  resolution?: string;
  priority: Priority;
  assignee?: string; // Practitioner id
  reporter?: string;
  labels: string[];
  /** Custom field values by field key, as written. */
  fields: Record<string, string[]>;
  points?: number;
  parent?: string; // Task id (epic or parent issue)
  links: IssueLink[];
  created: string;
  updated: string;
  resolved?: string;
  due?: string;
  source?: string;
  modifiedBy?: string;
  raw?: any;
}

export interface Space { homeUnit?: string; restricted?: boolean; authority?: import("./workflow/access").Authority; id: string; versionId?: string; key: string; name: string; description: string; lead?: string; color: string; source?: string; trackers: string[]; members: string[]; shortcuts?: Shortcut[]; raw?: any }
/** A link in a space's sidebar, above its pages (EXT.spaceShortcut). */
export interface Shortcut { title: string; url: string }
export const demoDefaultTag = { system: "urn:stoke:demo", code: "picker-default" } as const;
export interface User { id: string; name: string; login?: string; avatar?: string; email?: string; profileLinks?: string[]; demoDefault?: boolean; demoAdmin?: boolean }
/** `issue` is the Task id when the comment is on an issue; `about` is the full partOf reference. */
export interface Comment { id: string; issue: string; about: string; sender?: string; author?: string; body: string; created: string; raw?: any }

const ext = (r: any, url: string) => (r.extension || []).find((e: any) => e.url === url);
const exts = (r: any, url: string) => (r.extension || []).filter((e: any) => e.url === url);
const part = (e: any, url: string) => (e.extension || []).find((x: any) => x.url === url);
const refIdOf = (ref: string | undefined, type: string) => (ref?.startsWith(`${type}/`) ? ref.slice(type.length + 1) : undefined);
/** Tracker and legacy space ids. A home never implies issue ownership. */
export const taskTrackerId = (t: any) => refIdOf(ext(t, EXT.issueTracker)?.valueReference?.reference, "Basic");
export const taskSpaceId = (t: any) => refIdOf(ext(t, EXT.issueSpace)?.valueReference?.reference, "Group");

/** A value as a search token: lower case, words joined by hyphens (as page properties index them). */
export const fieldToken = (v: string) => v.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100);
/** "Work Group" -> "workgroup": a field's key in queries. */
export const fieldKey = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 64) || "field";

/** One custom field value as an issue-field extension: key, the typed value, and the search token. */
export function fieldExtension(def: Pick<FieldDef, "key" | "type">, value: string): any {
  const v = value.trim();
  const typed = def.type === "markdown" ? { valueMarkdown: v } : def.type === "date" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? { valueDate: v }
    : def.type === "number" && v !== "" && Number.isFinite(Number(v)) ? { valueDecimal: Number(v) } : def.type === "link" && /^https?:\/\//.test(v) ? { valueUri: v } : { valueString: v };
  const token = def.type === "markdown" ? "" : def.type === "date" ? v.slice(0, 10) : fieldToken(v);
  return {
    url: EXT.issueField,
    extension: [{ url: "key", valueCode: def.key }, { url: "value", ...typed }, ...(token ? [{ url: "index", valueCoding: { system: fieldSystem(def.key), code: token } }] : [])],
  };
}
const fieldValueText = (e: any): string => {
  const v = part(e, "value") ?? {};
  return String(v.valueString ?? v.valueMarkdown ?? v.valueDate ?? v.valueDecimal ?? v.valueUri ?? "");
};

export function votePerson(task:any,key:string,text:string):string|undefined {
  if (!task || (key!=="votemover" && key!=="voteseconder")) return;
  const field=exts(task,EXT.issueField).find((e:any)=>part(e,"key")?.valueCode===key && fieldValueText(e)===text);
  const person=field && part(field,"person")?.valueReference;
  if(person?.display===text)return person.reference?.match(/^Practitioner\/([A-Za-z0-9.-]+)$/)?.[1];
}

// Display mapping only. The engine validates the complete Task and checks
// tracker policy independently before accepting a change. Partial projections
// cannot establish that the omitted space or assignment is absent.
function placementOf(t: any) {
  if (ext(t, EXT.issueSpace) || !taskTrackerId(t) || t.groupIdentifier ||
      !t.identifier?.some((id: any) => id.system === SYS_ISSUE_KEY && id.value) ||
      t.meta?.tag?.some((tag: any) => tag.code === "SUBSETTED")) return;
  const units = exts(t, COMMUNITY.responsibleUnit);
  if (!units.length) return {};
  const id = listedTaskUnit(t);
  return id ? { responsibleUnit: id } : undefined;
}

// A projected Task can establish a positive display match. Absence on a
// projection says nothing about assignment, editing or decision rights.
export function listedTaskUnit(t: any): string | undefined {
  const units = exts(t, COMMUNITY.responsibleUnit);
  if (units.length !== 1 || ext(t, EXT.issueSpace)) return;
  return /^Organization\/([a-zA-Z0-9.-]{1,64})$/.exec(units[0].valueReference?.reference)?.[1];
}

export function taskToIssue(t: any): Issue {
  const placement = placementOf(t);
  const reason = t.statusReason?.coding?.find((c: any) => c.system === CS_RESOLUTION)?.code as string | undefined;
  const fields: Record<string, string[]> = {};
  for (const e of exts(t, EXT.issueField)) {
    const k = part(e, "key")?.valueCode;
    if (k) (fields[k] ??= []).push(fieldValueText(e));
  }
  return {
    id: t.id,
    versionId: t.meta?.versionId,
    key: t.identifier?.find((i: any) => i.system === SYS_ISSUE_KEY)?.value ?? t.id,
    tracker: taskTrackerId(t) ?? "",
    space: taskSpaceId(t) ?? "",
    ...(placement ? { placement } : {}),
    summary: t.description ?? "",
    description: t.note?.[0]?.text ?? "",
    ...(ext(t, EXT.sourceAttachmentUnavailable)?.valueBoolean === true ? { sourceAttachmentUnavailable: true } : {}),
    type: t.code?.coding?.find((c: any) => c.system === CS_ISSUE_TYPE)?.code ?? "",
    status: t.businessStatus?.coding?.find((c: any) => c.system === CS_STATE)?.code ?? "",
    done: t.status === "completed" || t.status === "cancelled",
    resolution: reason,
    priority: (t.priority ?? "urgent") as Priority,
    assignee: t.owner?.reference?.replace("Practitioner/", ""),
    reporter: t.requester?.reference?.replace("Practitioner/", ""),
    labels: exts(t, EXT.label).map((e: any) => e.valueCoding?.code),
    fields,
    modifiedBy: ext(t, EXT.modifiedBy)?.valueReference?.reference?.replace("Practitioner/", ""),
    points: ext(t, EXT.points)?.valueDecimal,
    parent: t.partOf?.[0]?.reference?.replace("Task/", ""),
    links: exts(t, EXT.link).map((e: any) => ({
      type: part(e, "type")?.valueCode,
      target: linkTarget(part(e, "target")?.valueReference?.reference),
    })),
    created: t.authoredOn ?? t.meta?.lastUpdated,
    updated: t.lastModified ?? t.meta?.lastUpdated,
    resolved: t.executionPeriod?.end,
    due: t.restriction?.period?.end,
    source: t.identifier?.find((i: any) => i.system === SYS_SOURCE)?.value,
    raw: t,
  };
}

/** The Task.status an issue is written as: its state's, or for a done state its resolution's. */
export function taskStatusOf(i: Pick<Issue, "status" | "resolution">, tr: Tracker): string {
  const st = stateOf(tr, i.status);
  if (!st) throw new Error(`${i.status} is not a state of tracker ${tr.key}`);
  if (st.category !== "done") return st.taskStatus;
  return tr.resolutions.find((r) => r.code === i.resolution)?.taskStatus ?? st.taskStatus;
}

/** The issue as a Task. Its tracker gives the Task.status of its state and the field types; the key is the proxy's to assign on create. */
export function issueToTask(i: Issue, tr: Tracker): any {
  const st = stateOf(tr, i.status);
  const done = st?.category === "done";
  const res = i.resolution ? tr.resolutions.find((r) => r.code === i.resolution) : undefined;
  const own = [EXT.sprint, EXT.points, EXT.rank, EXT.link, EXT.label, EXT.modifiedBy, EXT.issueTracker, EXT.issueSpace, EXT.issueField];
  const placement = i.placement;
  if (placement && (i.space || Object.keys(i.fields).some(k => ["workgroup", "responsibleunit"].includes(fieldKey(k)))))
    throw Error("A Community issue cannot carry legacy routing fields");
  if (!placement && i.raw && ext(i.raw, COMMUNITY.responsibleUnit))
    throw Error("Cannot serialize an ambiguous issue assignment");
  const keepExt = (i.raw?.extension || []).filter((e: any) => !own.includes(e.url) && e.url !== COMMUNITY.responsibleUnit);
  const extension = [
    { url: EXT.issueTracker, valueReference: { reference: `Basic/${i.tracker}` } },
    ...(!placement ? [{ url: EXT.issueSpace, valueReference: { reference: `Group/${i.space}` } }]
      : placement.responsibleUnit ? [{ url: COMMUNITY.responsibleUnit, valueReference: { reference: `Organization/${placement.responsibleUnit}` } }] : []),
    ...keepExt,
    ...(i.points != null ? [{ url: EXT.points, valueDecimal: i.points }] : []),
    ...i.labels.map((l) => ({ url: EXT.label, valueCoding: { system: CS_LABEL, code: l } })),
    ...Object.entries(i.fields).flatMap(([k, vs]) => {
      const def = tr.fields.find((f) => f.key === k) ?? { key: k, type: "text" as const };
      return vs.filter((v) => v.trim()).map((v) => {
        const field=fieldExtension(def,v);
        const id=votePerson(i.raw,k,v);
        if(id)field.extension.push({url:"person",valueReference:{reference:"Practitioner/"+id,display:v}});
        return field;
      });
    }),
    ...(i.modifiedBy ? [{ url: EXT.modifiedBy, valueReference: { reference: `Practitioner/${i.modifiedBy}` } }] : []),
    ...i.links.map((l) => ({ url: EXT.link, extension: [{ url: "type", valueCode: l.type }, { url: "target", valueReference: { reference: linkRef(l.target) } }] })),
  ];
  const otherIds = (i.raw?.identifier || []).filter((x: any) => x.system !== SYS_ISSUE_KEY && x.system !== SYS_SOURCE);
  if (i.source) otherIds.push({ system: SYS_SOURCE, value: i.source });
  const t: any = {
    resourceType: "Task",
    ...(i.id ? { id: i.id } : {}),
    extension,
    identifier: [...(i.key ? [{ system: SYS_ISSUE_KEY, value: i.key }] : []), ...otherIds],
    status: taskStatusOf(i, tr),
    ...(res ? { statusReason: { coding: [{ system: CS_RESOLUTION, code: res.code, display: res.name }], text: res.name } } : {}),
    businessStatus: { coding: [{ system: CS_STATE, code: i.status, display: st?.name ?? i.status }], text: st?.name ?? i.status },
    intent: "order",
    priority: i.priority,
    code: { coding: [{ system: CS_ISSUE_TYPE, code: i.type, display: typeName(tr, i.type) }] },
    description: i.summary,
    ...(i.parent ? { partOf: [{ reference: `Task/${i.parent}` }] } : {}),
    executionPeriod: { start: i.created, ...(done ? { end: i.resolved ?? new Date().toISOString() } : {}) },
    authoredOn: i.created,
    lastModified: i.updated,
    ...(i.reporter ? { requester: { reference: `Practitioner/${i.reporter}` } } : {}),
    ...(i.assignee ? { owner: { reference: `Practitioner/${i.assignee}` } } : {}),
    ...(i.due ? { restriction: { period: { end: i.due } } } : {}),
    ...(i.description ? { note: [{ text: i.description }] } : {}),
  };
  // Elements the issue fields don't cover (a form request's input and output) are kept as they are.
  for (const k of ["input", "output", "focus", "for", "basedOn"]) if (i.raw?.[k]) t[k] = i.raw[k];
  return t;
}

const statesOf = (b: any): WorkflowState[] => exts(b, EXT.workflowState).map((e: any) => ({
  code: part(e, "code")?.valueCode, name: part(e, "name")?.valueString, category: part(e, "category")?.valueCode,
  taskStatus: part(e, "taskStatus")?.valueCode, ...(part(e, "column") ? { column: part(e, "column").valueString } : {}),
}));
const parts = (e: any, url: string) => (e.extension || []).filter((x: any) => x.url === url);

function guardOf(e: any): TransitionGuard | undefined {
  const w = part(e, "when");
  if (!w) return undefined;
  const g: TransitionGuard = {};
  const list = (u: string) => parts(w, u).map((x: any) => x.valueCode).filter(Boolean);
  const resolutions = list("resolutions"), notResolutions = list("notResolutions");
  const hasFields = list("hasFields"), emptyFields = list("emptyFields");
  const hasLinks = list("hasLinks") as IssueLink["type"][], emptyLinks = list("emptyLinks") as IssueLink["type"][];
  if (resolutions.length) g.resolutions = resolutions;
  if (notResolutions.length) g.notResolutions = notResolutions;
  if (hasFields.length) g.hasFields = hasFields;
  if (emptyFields.length) g.emptyFields = emptyFields;
  if (hasLinks.length) g.hasLinks = hasLinks;
  if (emptyLinks.length) g.emptyLinks = emptyLinks;
  if (part(w, "resolutionChanged")?.valueBoolean === true) g.resolutionChanged = true;
  return Object.keys(g).length ? g : undefined;
}
function guardExt(g?: TransitionGuard) {
  if (!g) return [];
  const ex = [
    ...(g.resolutions ?? []).map((c) => ({ url: "resolutions", valueCode: c })),
    ...(g.notResolutions ?? []).map((c) => ({ url: "notResolutions", valueCode: c })),
    ...(g.hasFields ?? []).map((c) => ({ url: "hasFields", valueCode: c })),
    ...(g.emptyFields ?? []).map((c) => ({ url: "emptyFields", valueCode: c })),
    ...(g.hasLinks ?? []).map((c) => ({ url: "hasLinks", valueCode: c })),
    ...(g.emptyLinks ?? []).map((c) => ({ url: "emptyLinks", valueCode: c })),
    ...(g.resolutionChanged ? [{ url: "resolutionChanged", valueBoolean: true }] : []),
  ];
  return ex.length ? [{ url: "when", extension: ex }] : [];
}

export function basicToWorkflow(b: any): Workflow {
  return {
    id: b.id, versionId: b.meta?.versionId,
    key: b.identifier?.find((i: any) => i.system === SYS_WORKFLOW_KEY)?.value ?? b.id,
    name: b.code?.text ?? b.id,
    description: ext(b, EXT.workflowDescription)?.valueMarkdown,
    states: statesOf(b),
    resolutions: exts(b, EXT.workflowResolution).map((e: any) => ({ code: part(e, "code")?.valueCode, name: part(e, "name")?.valueString, taskStatus: part(e, "taskStatus")?.valueCode })),
    types: exts(b, EXT.workflowType).map((e: any) => ({ code: part(e, "code")?.valueCode, name: part(e, "name")?.valueString, pickable: part(e, "pickable")?.valueBoolean !== false })),
    transitions: exts(b, EXT.workflowTransition).map((e: any) => {
      const when = guardOf(e);
      return {
        code: part(e, "code")?.valueCode, name: part(e, "name")?.valueString, from: parts(e, "from").map((x: any) => x.valueCode), to: part(e, "to")?.valueCode,
        who: part(e, "who")?.valueCode ?? "anyone", form: part(e, "form")?.valueCanonical,
        ...(part(e, "resolution") ? { resolution: part(e, "resolution").valueCode } : {}),
        ...(parts(e, "resolutions").length ? { resolutions: parts(e, "resolutions").map((x: any) => x.valueCode) } : {}),
        ...(parts(e, "issueType").length ? { issueTypes: parts(e,"issueType").map((x:any)=>x.valueCode) } : {}),
        ...(parts(e, "clears").length ? { clears: parts(e, "clears").map((x: any) => x.valueCode) } : {}),
        ...(when ? { when } : {}),
      };
    }),
    ...(ext(b, EXT.workflowPage)?.valueBoolean && { requiresPage: true }),
    locked: exts(b, EXT.workflowLocked).map((e: any) => e.valueCode),
    source: ext(b, EXT.workflowSource)?.valueUrl,
    raw: b,
  };
}
function definitionText(d: { name: string; key: string; description?: string }, details:string) {
  return { ...narrativeOf([[1, d.name + " (" + d.key + ")"], ...paragraphs(d.description), [0, details]]), status: "extensions" };
}
export function workflowToBasic(w: Workflow): any {
  return {
    resourceType: "Basic", ...(w.id ? { id: w.id } : {}),
    meta: { profile: [PROFILE_WORKFLOW] },
    text: definitionText(w, w.states.map(s => s.name).join(", ")),
    identifier: [{ system: SYS_WORKFLOW_KEY, value: w.key }],
    code: { coding: [{ system: CS_KIND, code: "workflow" }], text: w.name },
    extension: [
      ...(w.description ? [{ url: EXT.workflowDescription, valueMarkdown: w.description }] : []),
      ...w.states.map((s) => ({ url: EXT.workflowState, extension: [
        { url: "code", valueCode: s.code }, { url: "name", valueString: s.name }, { url: "category", valueCode: s.category }, { url: "taskStatus", valueCode: s.taskStatus },
        ...(s.column ? [{ url: "column", valueString: s.column }] : []),
      ] })),
      ...w.resolutions.map((r) => ({ url: EXT.workflowResolution, extension: [{ url: "code", valueCode: r.code }, { url: "name", valueString: r.name }, { url: "taskStatus", valueCode: r.taskStatus }] })),
      ...w.types.map((x) => ({ url: EXT.workflowType, extension: [{ url: "code", valueCode: x.code }, { url: "name", valueString: x.name }, ...(x.pickable ? [] : [{ url: "pickable", valueBoolean: false }])] })),
      ...w.transitions.map((t) => ({ url: EXT.workflowTransition, extension: [
        { url: "code", valueCode: t.code }, { url: "name", valueString: t.name }, ...t.from.map((f) => ({ url: "from", valueCode: f })), { url: "to", valueCode: t.to },
        { url: "who", valueCode: t.who }, { url: "form", valueCanonical: t.form },
        ...(t.resolution ? [{ url: "resolution", valueCode: t.resolution }] : []),
        ...(t.resolutions ?? []).map((c) => ({ url: "resolutions", valueCode: c })),
        ...(t.issueTypes ?? []).map((c) => ({ url: "issueType", valueCode: c })),
        ...(t.clears ?? []).map((c) => ({ url: "clears", valueCode: c })),
        ...guardExt(t.when),
      ] })),
      ...(w.requiresPage ? [{url: EXT.workflowPage, valueBoolean: true}] : []),
      ...w.locked.map((k) => ({ url: EXT.workflowLocked, valueCode: k })),
      ...(w.source ? [{ url: EXT.workflowSource, valueUrl: w.source }] : []),
    ],
  };
}

const fieldsOf = (b: any): FieldDef[] => exts(b, EXT.fieldSetField).map((e: any) => ({
  key: part(e, "key")?.valueCode, name: part(e, "name")?.valueString, type: part(e, "type")?.valueCode, multiple: part(e, "multiple")?.valueBoolean === true,
  ...(parts(e, "option").length ? { options: parts(e, "option").map((x: any) => x.valueString) } : {}),
  ...(part(e, "valueSet") ? { valueSet: part(e, "valueSet").valueString } : {}),
}));
export function basicToFieldSet(b: any): FieldSet {
  return {
    id: b.id, versionId: b.meta?.versionId,
    key: b.identifier?.find((i: any) => i.system === SYS_FIELD_SET_KEY)?.value ?? b.id,
    name: b.code?.text ?? b.id,
    description: ext(b, EXT.fieldSetDescription)?.valueMarkdown,
    fields: fieldsOf(b),
    source: ext(b, EXT.fieldSetSource)?.valueUrl,
    raw: b,
  };
}
export function fieldSetToBasic(f: FieldSet): any {
  return {
    resourceType: "Basic", ...(f.id ? { id: f.id } : {}),
    meta: { profile: [PROFILE_FIELD_SET] },
    text: definitionText(f, f.fields.map(field => field.name).join(", ")),
    identifier: [{ system: SYS_FIELD_SET_KEY, value: f.key }],
    code: { coding: [{ system: CS_KIND, code: "field-set" }], text: f.name },
    extension: [
      ...(f.description ? [{ url: EXT.fieldSetDescription, valueMarkdown: f.description }] : []),
      ...f.fields.map((x) => ({ url: EXT.fieldSetField, extension: [
        { url: "key", valueCode: x.key }, { url: "name", valueString: x.name }, { url: "type", valueCode: x.type }, ...(x.multiple ? [{ url: "multiple", valueBoolean: true }] : []),
        ...(x.options ?? []).map((o) => ({ url: "option", valueString: o })),
        ...(x.valueSet ? [{ url: "valueSet", valueString: x.valueSet }] : []),
      ] })),
      ...(f.source ? [{ url: EXT.fieldSetSource, valueUrl: f.source }] : []),
    ],
  };
}

export function basicToTracker(b: any): TrackerRecord {
  return {
    id: b.id,
    versionId: b.meta?.versionId,
    key: b.identifier?.find((i: any) => i.system === SYS_TRACKER_KEY)?.value ?? b.id,
    name: b.code?.text ?? b.id,
    description: ext(b, EXT.trackerDescription)?.valueMarkdown,
    counter: ext(b, EXT.trackerCounter)?.valueInteger ?? 0,
    workflow: refIdOf(ext(b, EXT.trackerWorkflow)?.valueReference?.reference, "Basic") ?? "",
    fieldSet: refIdOf(ext(b, EXT.trackerFieldSet)?.valueReference?.reference, "Basic") ?? "",
    source: ext(b, EXT.trackerSource)?.valueUrl,
    raw: b,
  };
}

export function trackerToBasic(t: TrackerRecord): any {
  return {
    resourceType: "Basic",
    ...(t.id ? { id: t.id } : {}),
    meta: { profile: [PROFILE_TRACKER] },
    text: definitionText(t, `Workflow Basic/${t.workflow} · Field set Basic/${t.fieldSet}`),
    identifier: [{ system: SYS_TRACKER_KEY, value: t.key }],
    code: { coding: [{ system: CS_KIND, code: "tracker" }], text: t.name },
    extension: [
      ...(t.description ? [{ url: EXT.trackerDescription, valueMarkdown: t.description }] : []),
      { url: EXT.trackerCounter, valueInteger: t.counter },
      { url: EXT.trackerWorkflow, valueReference: { reference: `Basic/${t.workflow}` } },
      { url: EXT.trackerFieldSet, valueReference: { reference: `Basic/${t.fieldSet}` } },
      ...(t.source ? [{ url: EXT.trackerSource, valueUrl: t.source }] : []),
    ],
  };
}

/** Allow only safe relative paths (/foo, rejecting // and /\) or http(s):// URLs. */
export function isSafeShortcutUrl(url: string): boolean {
  const u = url.trim();
  if (!u || /[\u0000-\u001f\u007f]/.test(u)) return false;
  if (/^\/(?![/\\])/.test(u)) return true;
  if (!/^https?:\/\//i.test(u)) return false;
  try {
    const parsed = new URL(u);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** A space shortcut as its Group extension. */
export const shortcutExt = (x: Shortcut) => ({ url: EXT.spaceShortcut, extension: [{ url: "title", valueString: x.title }, { url: "url", valueUrl: x.url }] });

export function homeUnitOf(g: any): string | undefined {
  const links = exts(g, COMMUNITY.homeUnit);
  if (links.length === 1)
    return /^Organization\/([a-zA-Z0-9.-]{1,64})$/.exec(links[0].valueReference?.reference)?.[1];
}

export function groupToSpace(g: any): Space {
  return {
    id: g.id,
    versionId: g.meta?.versionId,
    key: g.identifier?.find((i: any) => i.system === SYS_SPACE_KEY)?.value,
    name: g.name ?? g.id,
    homeUnit: homeUnitOf(g),
    description: ext(g, EXT.projectDesc)?.valueMarkdown ?? "",
    lead: ext(g, EXT.projectLead)?.valueReference?.reference?.replace("Practitioner/", ""),
    color: ext(g, EXT.projectColor)?.valueString ?? "#0C66E4",
    source: ext(g, EXT.projectSource)?.valueUrl,
    trackers: exts(g, EXT.spaceTracker).map((e: any) => refIdOf(e.valueReference?.reference, "Basic")).filter(Boolean),
    members: (g.member || []).map((m: any) => m.entity?.reference?.replace("Practitioner/", "")).filter(Boolean),
    shortcuts: exts(g, EXT.spaceShortcut)
      .map((e: any) => ({ title: part(e, "title")?.valueString ?? "", url: (part(e, "url")?.valueUrl ?? "").trim() }))
      .filter((x: Shortcut) => x.title && isSafeShortcutUrl(x.url)),
    raw: g,
  };
}

/** A space as a Group: a set of Practitioners (its members), with the space's settings in extensions. */
export function spaceToGroup(s: Space): any {
  return {
    resourceType: "Group",
    ...(s.id ? { id: s.id } : {}),
    extension: [
      ...(s.homeUnit ? [{ url: COMMUNITY.homeUnit, valueReference: { reference: `Organization/${s.homeUnit}` } }] : []),
      ...(s.description ? [{ url: EXT.projectDesc, valueMarkdown: s.description }] : []),
      { url: EXT.projectColor, valueString: s.color },
      ...(s.source ? [{ url: EXT.projectSource, valueUrl: s.source }] : []),
      ...(s.lead ? [{ url: EXT.projectLead, valueReference: { reference: `Practitioner/${s.lead}` } }] : []),
      ...s.trackers.map((t) => ({ url: EXT.spaceTracker, valueReference: { reference: `Basic/${t}` } })),
      ...(s.shortcuts ?? []).filter((x) => x.title && isSafeShortcutUrl(x.url)).map(shortcutExt),
    ],
    identifier: [{ system: SYS_SPACE_KEY, value: s.key }],
    type: "practitioner",
    actual: true,
    name: s.name,
    member: s.members.map((id) => ({ entity: { reference: `Practitioner/${id}` } })),
  };
}

// Confluence supplied two placeholder labels depending on whether the
// old username survived. Keep the Practitioner for historical references.
export function workspaceAccounts(resources: any[]): User[] {
  const accounts: User[] = [];
  for (const p of resources) {
    if (p.meta?.tag?.some((t: any) => t.system === "urn:stoke:demo" && t.code === "retired")) continue;
    const user = practitionerToUser(p);
    if (p.active === false && !user.login && user.id.startsWith("cf-")) {
      const name = user.name.trim();
      if (/^Unknown User \([^()]+\)$/i.test(name) ||
          (/^unknown$/i.test(name) && /^cf-unknown(?:-[a-zA-Z0-9]{6})?$/.test(user.id))) continue;
    }
    accounts.push(user);
  }
  return accounts;
}

export function practitionerToUser(p: any): User {
  const n = p.name?.[0];
  const login: string | undefined = ext(p, EXT.githubLogin)?.valueString;
  const links = (p.telecom ?? []).filter((c:any) => c.system === "url" && c.use !== "old" &&
    !c.period && profileLink(c.value)).map((c:any) => c.value);
  return {
    id: p.id,
    name: n?.text ?? [n?.given?.join(" "), n?.family].filter(Boolean).join(" ") ?? p.id,
    login,
    // Picker placement only. Permission checks use protected grants.
    ...(p.meta?.tag?.some((t: any) => t.system === demoDefaultTag.system && t.code === demoDefaultTag.code) && { demoDefault: true }),
    ...(p.meta?.tag?.some((t: any) => t.system === "urn:stoke:demo" && t.code === "super-admin") && { demoAdmin: true }),
    avatar: p.photo?.[0]?.url ?? (login && /^[A-Za-z0-9-]{1,39}$/.test(login) ? `https://avatars.githubusercontent.com/${login}?s=96` : undefined),
    ...(links.length ? { profileLinks: links } : {}),
    email: p.telecom?.find((t: any) => t.system === "email")?.value,
  };
}

/** The import owns the historical byline. A normal edit can change other extensions. */
export function preserveCommentCredit(resource: any, current?: any) {
  const stored = current?.extension?.filter((e: any) => e.url === CREDITED_AUTHOR) ?? [];
  const next = resource.extension?.filter((e: any) => e.url !== CREDITED_AUTHOR) ?? [];
  if (stored.length || next.length) resource.extension = [...next, ...stored];
  else delete resource.extension;
}

export function commToComment(c: any): Comment {
  const sender = c.sender?.reference?.replace("Practitioner/", "");
  // A reviewed byline is display credit only. Keep the FHIR sender
  // for involvement, search by sender and permission to edit the comment.
  const credits = c.extension?.filter((e: any) => e.url === CREDITED_AUTHOR);
  const credit = credits?.length === 1 && credits[0].valueReference?.reference;
  return {
    id: c.id,
    issue: c.partOf?.[0]?.reference?.replace("Task/", ""),
    about: c.partOf?.[0]?.reference ?? "",
    sender,
    author: typeof credit === "string" && /^Practitioner\/[A-Za-z0-9.-]{1,64}$/.test(credit)
      ? credit.slice("Practitioner/".length) : sender,
    body: c.payload?.[0]?.contentString ?? "",
    created: c.sent ?? c.meta?.lastUpdated,
    raw: c,
  };
}

// ---------- who an issue involves (the `involves` SearchParameter) ----------
/** The Practitioner ids in a Task's issue-involved extensions. */
export const involvedOf = (t: any): string[] => (t?.extension || []).filter((e: any) => e.url === EXT.involved)
  .map((e: any) => String(e.valueReference?.reference ?? "").replace(/^Practitioner\//, "")).filter(Boolean);
/**
 * Add people to a Task's issue-involved (each once, in the order first seen), before its modified-by
 * stamp if it has one so earlier extensions keep their positions. True when anything was added.
 */
export function addInvolved(t: any, ids: (string | undefined)[]): boolean {
  const have = new Set(involvedOf(t));
  const add = [...new Set(ids.filter((x): x is string => Boolean(x) && /^[A-Za-z0-9.-]{1,64}$/.test(x!)))].filter((x) => !have.has(x));
  if (!add.length) return false;
  const exts = [...(t.extension || [])];
  const at = exts.findIndex((e: any) => e.url === EXT.modifiedBy);
  const items = add.map((id) => ({ url: EXT.involved, valueReference: { reference: `Practitioner/${id}` } }));
  exts.splice(at < 0 ? exts.length : at, 0, ...items);
  t.extension = exts;
  return true;
}
/** The people a comment brings into its issue: its sender and the people it @-mentions (Communication.recipient). */
export const commentPeople = (c: any): string[] => [c?.sender?.reference, ...(c?.recipient || []).map((r: any) => r?.reference)]
  .filter((r: any): r is string => typeof r === "string" && r.startsWith("Practitioner/")).map((r) => r.slice("Practitioner/".length));
