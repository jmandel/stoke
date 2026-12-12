// The workflows and field sets Stoke ships (scripts/migrate-workflows.ts writes them; the Connectathon
// import and the Jira mirror use them):
//  - Basic: Backlog, To Do, In Progress, In Review, Done; for Stoke's own trackers (GitHub imports).
//  - Connectathon track: To do, In progress, Done; decisions are closed with Decide, which records the outcome.
//  - FHIR specification feedback: HL7 Jira's FHIR workflow (fhirFeedback.ts).
// Each is a Workflow plus one Questionnaire per transition (src/workflow/forms.ts).

import { type FieldSet, type TrackerResolution, type TrackerType, type Transition, type Workflow, type WorkflowState } from "../model";
import type { Questionnaire } from "../forms/model";
import { formUrl, item, noteItem, transitionForm, fieldItem, answer } from "./forms";

export interface Template { workflow: Workflow; forms: Questionnaire[]; fieldSet: FieldSet }

const STOKE_TYPES: TrackerType[] = [
  { code: "epic", name: "Epic", pickable: true },
  { code: "story", name: "Story", pickable: true },
  { code: "task", name: "Task", pickable: true },
  { code: "bug", name: "Bug", pickable: true },
  { code: "improvement", name: "Improvement", pickable: true },
  { code: "subtask", name: "Sub-task", pickable: true },
  // An open question to settle: the question in the summary; Decide records the outcome.
  { code: "decision", name: "Decision", pickable: true },
  // A request for someone to fill in a form (src/forms/requests.ts): Task.input is the form's canonical,
  // Task.owner the person asked. Created from a form, never picked by hand.
  { code: "fill-form", name: "Form request", pickable: false },
];
const PRIORITY_OPTIONS = [{ code: "stat", display: "Highest" }, { code: "asap", display: "High" }, { code: "urgent", display: "Medium" }, { code: "routine", display: "Low" }];

/** The Create form every native workflow starts with: summary, type, priority, description, then the workflow's own items. */
function createItems(types: TrackerType[], defaultType: string, extra: any[] = []) {
  return [
    item("summary", "Summary", "string", { required: true, fills: "Task.description", initial: "%issue.description" }),
    item("type", "Type", "choice", { required: true, fills: "Task.code", options: types.filter((t) => t.pickable).map((t) => ({ code: t.code, display: t.name })), initial: `%issue.code.coding.code | '${defaultType}'` }),
    item("priority", "Priority", "choice", { fills: "Task.priority", options: PRIORITY_OPTIONS, initial: "%issue.priority | 'urgent'" }),
    item("description", "Description", "text", { fills: "Task.note", initial: "%issue.note.text" }),
    ...extra,
  ];
}
const resolutionItem = (rs: TrackerResolution[], initial: string) =>
  item("resolution", "Resolution", "choice", { required: true, fills: "Task.statusReason", options: rs.map((r) => ({ code: r.code, display: r.name })), initial: `'${initial}'` });

function build(wf: Omit<Workflow, "transitions"> & { transitions: (Omit<Transition, "form"> & { title?: string; items: any[]; description?: string })[] }, fieldSet: FieldSet): Template {
  const workflow: Workflow = { ...wf, transitions: wf.transitions.map(({ items: _i, title: _t, description: _d, ...t }) => ({ ...t, form: formUrl(wf.key, t.code) })) };
  const forms = wf.transitions.map((t) => transitionForm(wf, t.code, t.title ?? t.name, t.items, t.description));
  return { workflow, forms, fieldSet };
}

// ---------- Basic ----------
const BASIC_STATES: WorkflowState[] = [
  { code: "backlog", name: "Backlog", category: "new", taskStatus: "draft" },
  { code: "todo", name: "To Do", category: "new", taskStatus: "ready", column: "To Do" },
  { code: "inprogress", name: "In Progress", category: "indeterminate", taskStatus: "in-progress", column: "In Progress" },
  { code: "review", name: "In Review", category: "indeterminate", taskStatus: "in-progress", column: "In Review" },
  { code: "done", name: "Done", category: "done", taskStatus: "completed", column: "Done" },
];
const BASIC_RESOLUTIONS: TrackerResolution[] = [
  { code: "done", name: "Done", taskStatus: "completed" },
  { code: "wontdo", name: "Won't do", taskStatus: "cancelled" },
  { code: "duplicate", name: "Duplicate", taskStatus: "cancelled" },
  { code: "cannotreproduce", name: "Cannot reproduce", taskStatus: "cancelled" },
];
export const BASIC_FIELDS: FieldSet = { id: "fields-none", key: "none", name: "No custom fields", description: "For trackers whose issues need no custom fields.", fields: [] };
export const BASIC: Template = build({
  id: "workflow-basic", key: "basic", name: "Basic",
  description: "Backlog, To Do, In Progress, In Review, Done. Any state can move to Done with a resolution; Done can be reopened.",
  states: BASIC_STATES, resolutions: BASIC_RESOLUTIONS, types: STOKE_TYPES, locked: [],
  transitions: [
    { code: "create", name: "Create", from: [], to: "todo", who: "anyone", title: "Create an issue", items: createItems(STOKE_TYPES, "task") },
    { code: "plan", name: "Plan", from: ["backlog"], to: "todo", who: "anyone", items: [noteItem()] },
    { code: "shelve", name: "Move to backlog", from: ["todo", "inprogress"], to: "backlog", who: "anyone", items: [noteItem()] },
    { code: "start", name: "Start", from: ["backlog", "todo", "review"], to: "inprogress", who: "anyone", items: [noteItem()] },
    { code: "review", name: "Send to review", from: ["inprogress"], to: "review", who: "anyone", items: [noteItem()] },
    { code: "stop", name: "Back to To Do", from: ["inprogress", "review"], to: "todo", who: "anyone", items: [noteItem()] },
    { code: "finish", name: "Done", from: ["backlog", "todo", "inprogress", "review"], to: "done", who: "anyone", title: "Finish", items: [resolutionItem(BASIC_RESOLUTIONS, "done"), noteItem()] },
    { code: "reopen", name: "Reopen", from: ["done"], to: "todo", who: "anyone", clears: ["resolution"], items: [noteItem("Why reopen?")] },
  ],
}, BASIC_FIELDS);

// ---------- Connectathon track ----------
const TRACK_RESOLUTIONS: TrackerResolution[] = [
  { code: "done", name: "Done", taskStatus: "completed" },
  { code: "decided", name: "Decided", taskStatus: "completed" },
  { code: "wontdo", name: "Won't do", taskStatus: "cancelled" },
  { code: "duplicate", name: "Duplicate", taskStatus: "cancelled" },
];
export const TRACK_FIELDS: FieldSet = {
  id: "fields-connectathon-track", key: "connectathon-track", name: "Connectathon track fields",
  description: "What a track's decisions record: the outcome and the decision as agreed.",
  fields: [
    { key: "outcome", name: "Outcome", type: "choice", multiple: false, options: ["Agreed", "Agreed with changes", "Rejected", "Needs more testing"] },
    { key: "decision", name: "Decision", type: "markdown", multiple: false },
    { key: "decidedon", name: "Decided on", type: "date", multiple: false },
  ],
};
const [OUTCOME, DECISION, DECIDED_ON] = TRACK_FIELDS.fields;
export const CONNECTATHON: Template = build({
  id: "workflow-connectathon-track", key: "connectathon-track", name: "Connectathon track",
  description: "To do, In progress, Done. A decision item is closed with Decide, which records the outcome; anything else with Done. Every track tracker shares this workflow.",
  states: [
    { code: "todo", name: "To do", category: "new", taskStatus: "ready", column: "To do" },
    { code: "inprogress", name: "In progress", category: "indeterminate", taskStatus: "in-progress", column: "In progress" },
    { code: "done", name: "Done", category: "done", taskStatus: "completed", column: "Done" },
  ],
  resolutions: TRACK_RESOLUTIONS, types: STOKE_TYPES, locked: ["outcome", "decision", "decidedon"],
  transitions: [
    { code: "create", name: "Create", from: [], to: "todo", who: "anyone", title: "Create an issue", items: createItems(STOKE_TYPES, "task") },
    { code: "start", name: "Start", from: ["todo"], to: "inprogress", who: "anyone", items: [noteItem()] },
    { code: "stop", name: "Back to To do", from: ["inprogress"], to: "todo", who: "anyone", items: [noteItem()] },
    {
      code: "decide", name: "Decide", from: ["todo", "inprogress"], to: "done", who: "members", resolution: "decided", title: "Record the decision",
      description: "Only the track's members (its leads and those who signed up) record decisions.",
      items: [
        fieldItem(OUTCOME, { required: true }),
        fieldItem(DECISION, { required: true, help: "As agreed, in a sentence or two." }),
        item("rationale", "Rationale", "text", { enableWhen: `${answer("outcome")}.exists() and ${answer("outcome")} != 'Agreed'`, help: "Why not simply agreed." }),
        fieldItem(DECIDED_ON, { required: true, initial: "today()" }),
      ],
    },
    { code: "finish", name: "Done", from: ["todo", "inprogress"], to: "done", who: "anyone", title: "Finish", items: [resolutionItem(TRACK_RESOLUTIONS.filter((r) => r.code !== "decided"), "done"), noteItem()] },
    { code: "reopen", name: "Reopen", from: ["done"], to: "todo", who: "anyone", clears: ["resolution"], items: [noteItem("Why reopen?")] },
  ],
}, TRACK_FIELDS);
