// HL7 Jira's workflows, defined once and shared: the FHIR project's "Specification Feedback" workflow
// (Jira: HL7-SPEC: Specification Feedback Workflow2), and the HTA and UTG (UP) workflows. The mirrored
// trackers FHIR, HTA and UP reference them (scripts/mirror-jira.ts); a work group can start a native
// tracker on the FHIR one. How each state and transition was derived, with its evidence, is in
// docs/workflows.md ("HL7 Jira's FHIR workflow"): the June 2026 snapshot has no change history, so the
// graph comes from HL7's documents (ballot reconciliation checklist, the CGW Jira checklist, FHIR-I and
// FMG minutes, the buttons on a captured issue page) and from what the snapshot's fields imply.

import { type FieldDef, type FieldSet, type TrackerResolution, type TrackerType, type Transition, type WorkflowState } from "../model";
import { answer, fieldItem, item, noteItem, issueField, formUrl, transitionForm } from "./forms";
import type { Template } from "./templates";

const JIRA = "https://jira.hl7.org";
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "none";

/** HL7 work group codes (as Jira stores them) -> their names. */
export const WORK_GROUPS: Record<string, string> = {
  "fhir-i": "FHIR Infrastructure", fm: "Financial Management", oo: "Orders & Observations", pc: "Patient Care", cds: "Clinical Decision Support",
  cqi: "Clinical Quality Information", pher: "Public Health", pa: "Patient Administration", cgp: "Cross-Group Projects", pharm: "Pharmacy",
  vocab: "Terminology Infrastructure", brr: "Biomedical Research & Regulation", sd: "Structured Documents", security: "Security",
  "au-fhir": "HL7 Australia FHIR", cic: "Clinical Interoperability Council", inm: "Infrastructure & Messaging", eu: "HL7 Europe", dev: "Devices",
  cg: "Clinical Genomics", its: "Implementable Technology Specifications", ii: "Imaging Integration", mnm: "Modeling & Methodology", pe: "Patient Empowerment",
  cbcc: "Community-Based Care and Privacy", "us-realm": "US Realm Steering Committee", cimi: "Clinical Information Modeling Initiative",
  pie: "Payer/Provider Information Exchange", ehr: "Electronic Health Records", fmg: "FHIR Management Group", hss: "Human & Social Services",
  "au-core": "HL7 Australia AU Core", "au-tsc": "HL7 Australia Technical Steering Committee",
  "au-ereq": "HL7 Australia AU eRequesting Work Group", soa: "Services Oriented Architecture", hsi: "Health Standards Integration", tsmg: "Terminology Services Management Group",
  director: "HL7 Director", cgit: "Conformance", templates: "Templates", pubs: "Publishing", hta: "HL7 Terminology Authority",
  cdamg: "CDA Management Group", fgb: "FHIR Governance Board",
};

// ---------- the shared field set: HL7 Jira's custom fields ----------
const f = (key: string, name: string, type: FieldDef["type"], multiple = false, options?: string[]): FieldDef => ({ key, name, type, multiple, ...(options ? { options } : {}) });
export const HL7_FIELDS: FieldSet = {
  id: "fields-hl7-jira", key: "hl7-jira", name: "HL7 Jira fields", source: JIRA,
  description: "HL7 Jira's custom fields for specification feedback (Work Group, Specification, artifacts, disposition, vote), shared by the mirrored FHIR, HTA and UP trackers and any tracker on the FHIR specification feedback workflow. The vote is structured (mover, seconder, for, against, abstain, date); Resolution Vote keeps Jira's text form (\"Mover / Seconder: 10-0-1\").",
  fields: [
    f("workgroup", "Work Group", "choice", false, Object.values(WORK_GROUPS).sort()),
    f("specification", "Specification", "choice", true),
    f("raisedinversion", "Raised in Version", "choice", true),
    f("appliedforversion", "Applied for Version", "choice", true),
    f("relatedartifacts", "Related Artifact(s)", "choice", true),
    f("relatedpages", "Related Page(s)", "choice", true),
    f("relatedsections", "Related Section(s)", "text"),
    f("relatedurl", "Related URL", "link"),
    f("selectedballot", "Selected Ballot", "choice", true),
    f("grouping", "Grouping", "choice", true),
    f("scheduling", "Scheduling", "choice", true),
    f("requestinperson", "Request in-person", "choice", true),
    f("changecategory", "Change Category", "choice", false, ["Clarification", "Correction", "Enhancement"]),
    f("changeimpact", "Change Impact", "choice", false, ["Non-substantive", "Compatible, substantive", "Non-compatible"]),
    f("resolutiondescription", "Resolution Description", "markdown"),
    f("resolutionvote", "Resolution Vote", "text"),
    f("votemover", "Vote mover", "text"),
    f("voteseconder", "Vote seconder", "text"),
    f("votefor", "Votes for", "number"),
    f("voteagainst", "Votes against", "number"),
    f("voteabstain", "Abstentions", "number"),
    f("votedate", "Vote Date", "date"),
    f("proposaltype", "Proposal Type", "choice"),
    f("osgvoterrequirementmet", "OSGVoter Requirement Met", "choice", false, ["Yes", "No"]),
  ],
};
const F = Object.fromEntries(HL7_FIELDS.fields.map((x) => [x.key, x])) as Record<string, FieldDef>;
const VOTE_FIELDS = ["resolutionvote", "votemover", "voteseconder", "votefor", "voteagainst", "voteabstain", "votedate"];

// ---------- FHIR: Specification Feedback ----------
const st = (name: string, category: WorkflowState["category"], taskStatus: string): WorkflowState => ({ code: slug(name), name, category, taskStatus, column: name });
/** HL7 Jira's categories: no FHIR status is "to do"; Resolved - change required is not done until Applied. */
export const FHIR_STATES: WorkflowState[] = [
  st("Submitted", "indeterminate", "requested"),
  st("Triaged", "indeterminate", "accepted"),
  st("Waiting for Input", "indeterminate", "on-hold"),
  st("Resolved - change required", "indeterminate", "in-progress"),
  st("Applied", "done", "completed"),
  st("Published", "done", "completed"),
  st("Resolved - No Change", "done", "completed"),
  st("Deferred", "done", "completed"),
  st("Duplicate", "done", "cancelled"),
];
const res = (name: string, taskStatus: TrackerResolution["taskStatus"]): TrackerResolution => ({ code: slug(name), name, taskStatus });
/** The dispositions, as HL7 Jira writes them. Those that lead to a change are completed; the rest close the request without one. */
export const FHIR_RESOLUTIONS: TrackerResolution[] = [
  res("Persuasive", "completed"), res("Persuasive with Modification", "completed"), res("Not Persuasive with Modification", "completed"),
  res("Not Persuasive", "cancelled"), res("Considered - Question answered", "completed"), res("Considered - No action required", "completed"),
  res("Considered for Future Use", "cancelled"), res("Retracted", "cancelled"), res("Duplicate", "cancelled"),
  // Older dispositions still on issues (Jira's histories: Not Related on 53, Won't Do on 4).
  res("Not Related", "cancelled"), res("Won't Do", "cancelled"),
];
const CHANGE = ["persuasive", "persuasive-with-modification", "not-persuasive-with-modification"];
const NO_CHANGE = ["not-persuasive", "considered-question-answered", "considered-no-action-required"];
/** Resolved - No Change also holds Considered for Future Use (76 issues in the snapshot). Retracted is the Withdraw transition's. */
const NO_CHANGE_ALL = [...NO_CHANGE, "considered-for-future-use"];
const NOT_PERSUASIVE = ["not-persuasive", "not-persuasive-with-modification"];
const FHIR_TYPES: TrackerType[] = ["Change Request", "Technical Correction", "Question", "Comment"].map((name) => ({ code: slug(name), name, pickable: true }));
const options = (codes: string[]) => codes.map((c) => ({ code: c, display: FHIR_RESOLUTIONS.find((r) => r.code === c)!.name }));
const inList = (codes: string[]) => `(${codes.map((c) => `'${c}'`).join(" | ")})`;

/** Where the issue is: the work group, specification and artifacts, pre-filled from the issue. */
const placeItems = (required: boolean) => [
  fieldItem(F.workgroup, { required }), fieldItem(F.specification, { required }), fieldItem(F.relatedartifacts), fieldItem(F.relatedpages),
];
/** A vote belongs to one decision. Previous votes remain in the history. */
const voteItems = () => [
  item("vote", "Vote", "group", { help: "Enter this decision’s vote from the work group minutes. Earlier votes remain in history." }),
].map((g) => ({
  ...g,
  item: [
    ...(g.item ?? []),
    fieldItem(F.votemover, {initial:undefined}), fieldItem(F.voteseconder, {initial:undefined}),
    item("votefor", "For", "integer", { fills: "field:votefor" }),
    item("voteagainst", "Against", "integer", { fills: "field:voteagainst" }),
    item("voteabstain", "Abstain", "integer", { fills: "field:voteabstain" }),
    fieldItem(F.votedate, {initial:undefined}),
    item("votetext", "Vote as minuted", "string", { help: "Optional: the vote as the minutes word it, when that is not mover / seconder: for-against-abstain." }),
    item("resolutionvote", "Resolution Vote (as Jira writes it)", "string", {
      fills: "field:resolutionvote",
      calculated: `iif(${answer("votetext")}.exists(), ${answer("votetext")}, iif(${answer("votemover")}.exists(), ${answer("votemover")} & ' / ' & ${answer("voteseconder")} & ': ' & ${answer("votefor")}.toString() & '-' & ${answer("voteagainst")}.toString() & '-' & ${answer("voteabstain")}.toString(), {}))`,
    }),
  ],
}));
const changeChosen = `${answer("resolution")}.where(code in ${inList(CHANGE)}).exists()`;
/** The disposition: Resolution, its description (required for the Not Persuasive kinds), category, impact, version. */
const dispositionItems = (codes: string[], withChange: boolean) => [
  item("resolution", "Resolution", "choice", { required: true, fills: "Task.statusReason", options: options(codes), initial: `%issue.statusReason.coding.where(code in ${inList(codes)}).code` }),
  // R4 SDC has no conditional "required": two items fill the description, one required for the Not Persuasive kinds.
  item("resolutiondescription-required", "Resolution Description", "text", { required: true, fills: "field:resolutiondescription", initial: issueField("resolutiondescription"),
    enableWhen: `${answer("resolution")}.where(code in ${inList(NOT_PERSUASIVE)}).exists()`, help: "Required for Not Persuasive dispositions: why, for the submitter." }),
  item("resolutiondescription", "Resolution Description", "text", { fills: "field:resolutiondescription", initial: issueField("resolutiondescription"),
    enableWhen: `${answer("resolution")}.where(code in ${inList(NOT_PERSUASIVE)}).exists().not()` }),
  ...(withChange ? [fieldItem(F.changecategory, { enableWhen: changeChosen }), fieldItem(F.changeimpact, { enableWhen: changeChosen }), fieldItem(F.appliedforversion, { enableWhen: changeChosen })] : []),
];

const FHIR_KEY = "fhir-feedback";
const OPEN = ["submitted", "triaged", "waiting-for-input"];
const RESOLVED = ["resolved-change-required", "resolved-no-change", "applied", "published", "deferred", "duplicate"];
const wf = { id: "workflow-fhir-feedback", key: FHIR_KEY, name: "FHIR specification feedback" };
const T = (code: string, name: string, from: string[], to: string, who: "anyone" | "members" | "leads", items: any[], more: { resolution?: string; clears?: string[]; title?: string; description?: string } = {}) =>
  ({ code, name, from, to, who, form: formUrl(FHIR_KEY, code), items, ...more });
const fhirTransitions = [
  T("create", "Create", [], "submitted", "anyone", [
    item("summary", "Summary", "string", { required: true, fills: "Task.description", initial: "%issue.description" }),
    item("type", "Type", "choice", { fills: "Task.code", options: FHIR_TYPES.map((t) => ({ code: t.code, display: t.name })), initial: "%issue.code.coding.code | 'change-request'" }),
    ...placeItems(true), fieldItem(F.raisedinversion), fieldItem(F.relatedsections), fieldItem(F.relatedurl),
    item("description", "Description", "text", { required: true, fills: "Task.note", initial: "%issue.note.text", help: "What is wrong or missing, and what you propose." }),
  ], { title: "Submit specification feedback" }),
  T("triage", "Triage", ["submitted"], "triaged", "members", [...placeItems(true), fieldItem(F.grouping), noteItem()],
    { description: "The work group accepts the issue for discussion and checks where it belongs." }),
  T("request-input", "Request input", ["submitted", "triaged"], "waiting-for-input", "members", [item("note", "What input is needed, from whom?", "text", { required: true })],
    { description: "Waiting for Input: Jira sends the submitter reminders." }),
  T("provide-input", "Provide requested information", ["waiting-for-input"], "triaged", "anyone", [item("note", "The information", "text", { required: true })]),
  // 210 issues went from Waiting for Input back to Submitted.
  T("back-to-submitted", "Back to Submitted", ["waiting-for-input"], "submitted", "anyone", [noteItem()]),
  // Any disposition may be proposed, Duplicate and Retracted included (105 and 78 issues were so marked while Triaged).
  T("propose", "Propose disposition", OPEN, "triaged", "anyone", [...dispositionItems(FHIR_RESOLUTIONS.map((r) => r.code), true), noteItem()],
    { description: "Candidate resolution information without resolving or voting, for the work group to review." }),
  // Jira's histories: a disposition proposed while still Submitted (482 + 235 + 62 …) or Waiting for Input, without moving it.
  T("propose-submitted", "Propose disposition", ["submitted"], "submitted", "anyone", [...dispositionItems(FHIR_RESOLUTIONS.map((r) => r.code), true), noteItem()],
    { title: "Propose disposition (stays Submitted)" }),
  T("propose-waiting", "Propose disposition", ["waiting-for-input"], "waiting-for-input", "anyone", [...dispositionItems(FHIR_RESOLUTIONS.map((r) => r.code), true), noteItem()],
    { title: "Propose disposition (stays Waiting for Input)" }),
  // Also straight from a no-change, duplicate or deferred disposition (59, 22, 20 in the histories).
  T("resolve-change", "Resolve: change required", [...OPEN, "resolved-no-change", "duplicate", "deferred"], "resolved-change-required", "members", [...dispositionItems(CHANGE, true), ...voteItems(), noteItem()],
    { title: "Resolve (change required)", description: "Persuasive, Persuasive with Modification or Not Persuasive with Modification, as voted. Technical corrections may be approved without a vote." }),
  T("resolve-no-change", "Resolve: no change", OPEN, "resolved-no-change", "members", [...dispositionItems(NO_CHANGE_ALL, false), ...voteItems(), noteItem()],
    { title: "Resolve (no change)" }),
  T("defer", "Defer", [...OPEN, "resolved-change-required", "applied"], "deferred", "members", [
    // Jira's data: Deferred is Considered for Future Use (369), sometimes Not Persuasive (23) or Retracted (2).
    item("resolution", "Resolution", "choice", { required: true, fills: "Task.statusReason", options: options(["considered-for-future-use", "not-persuasive", "retracted"]), initial: "'considered-for-future-use'" }),
    item("resolutiondescription", "Resolution Description", "text", { fills: "field:resolutiondescription", initial: issueField("resolutiondescription") }), ...voteItems(), noteItem(),
  ], { description: "Considered for future use (FMG re-dispositions unapplied changes this way after a publication)." }),
  T("duplicate", "Duplicate", [...OPEN, "resolved-change-required", "resolved-no-change", "applied", "deferred"], "duplicate", "anyone", [
    item("duplicateof", "Duplicate of", "reference", { required: true, fills: "Task.extension:issueLink", linkType: "duplicates", help: "The issue key, e.g. FHIR-12345." }),
    // Jira keeps an earlier disposition on a duplicate; a fresh one is resolved Duplicate.
    item("resolution", "Resolution", "choice", { fills: "Task.statusReason", options: options(FHIR_RESOLUTIONS.map((r) => r.code)), initial: "%issue.statusReason.coding.code | 'duplicate'" }),
    noteItem(),
  ]),
  // A duplicate's or a published issue's disposition corrected without reopening (Jira: 280 duplicates, 82 published).
  T("duplicate-resolution", "Change resolution", ["duplicate"], "duplicate", "members", [
    item("resolution", "Resolution", "choice", { fills: "Task.statusReason", options: options(FHIR_RESOLUTIONS.map((r) => r.code)), initial: "%issue.statusReason.coding.code" }), noteItem(),
  ]),
  T("published-resolution", "Change resolution", ["published"], "published", "members", [
    item("resolution", "Resolution", "choice", { required: true, fills: "Task.statusReason", options: options(FHIR_RESOLUTIONS.map((r) => r.code)), initial: "%issue.statusReason.coding.code" }), noteItem(),
  ]),
  T("withdraw", "Withdraw", OPEN, "resolved-no-change", "anyone", [item("note", "Why withdraw?", "text")], { resolution: "retracted", description: "The submitter retracts the issue (Resolved - No Change, Retracted)." }),
  // Applied straight from Triaged (1,612: a disposition proposed, then applied) and again from Published (4).
  T("apply", "Apply", ["resolved-change-required", "triaged", "published"], "applied", "anyone", [
    fieldItem(F.appliedforversion, { required: true }), item("note", "Where (commit, page)", "text"),
  ], { description: "The approved change is made in the specification source." }),
  T("publish", "Publish", ["applied"], "published", "members", [fieldItem(F.appliedforversion, { readOnly: true }), noteItem()]),
  // Applied (576) or Published (23) back to Resolved - change required: the change is not (fully) in, the disposition stands.
  // Also from a no-change, deferred or duplicate disposition left as it was (about 70 issues in the histories; the rest re-disposed with Resolve).
  T("unapply", "Back to change required", ["applied", "published", "resolved-no-change", "deferred", "duplicate"], "resolved-change-required", "members", [item("note", "What is still to do?", "text")]),
  T("reopen", "Reopen", RESOLVED, "triaged", "members", [
    item("note", "Why reopen?", "text", { required: true, help: "Reopening needs a motion of the work group (and enough people on the call)." }),
    item("motion", "Motion to reopen", "string", { help: "As minuted, e.g. Grahame Grieve / Yunwei Wang: 16-0-1." }),
  ], { clears: ["resolution", ...VOTE_FIELDS], description: "Back to Triaged for a new disposition: the resolution and the vote are cleared; the resolution description is kept." }),
];
export const FHIR_FEEDBACK: Template = {
  workflow: {
    ...wf, source: `${JIRA}/projects/FHIR`,
    description: "HL7 Jira's FHIR specification feedback workflow: submit, triage, resolve with a disposition and a vote (change required or no change), apply, publish; defer, duplicate, withdraw, request input; reopen back to Triaged.",
    states: FHIR_STATES, resolutions: FHIR_RESOLUTIONS, types: FHIR_TYPES,
    locked: ["resolutiondescription", "changecategory", "changeimpact", "appliedforversion", ...VOTE_FIELDS],
    transitions: fhirTransitions.map(({ items: _i, title: _t, description: _d, ...t }) => t),
  },
  forms: fhirTransitions.map((t) => transitionForm(wf, t.code, t.title ?? t.name, t.items, t.description)),
  fieldSet: HL7_FIELDS,
};

// ---------- HTA, UTG (UP) and PSS: the graphs HL7 Jira's change histories show ----------
// Mined from the December 2026 export (jira/export-history.ts: every issue's changelog): each move
// between two states that happened, with how often ([from, to, count]; self-moves, which are field
// edits, left out). A transition per target state, from every state an issue actually came from;
// names from Jira's own transition buttons where the export saw them (PSS), plain otherwise.
type Edge = [string, string, number];
function observed(key: string, name: string, project: string, o: {
  states: WorkflowState[]; resolutions: TrackerResolution[]; types: TrackerType[]; description: string;
  /** Create transitions: the state each kind of issue starts in (the first is the default). */
  creates: { code: string; name: string; to: string; issueTypes?: string[] }[];
  edges: Edge[]; names: Record<string, string>;
}): Template {
  const w = { id: `workflow-${key}`, key, name };
  const code = (n: string) => slug(n);
  const createItems = (types: TrackerType[]) => [
    item("summary", "Summary", "string", { required: true, fills: "Task.description", initial: "%issue.description" }),
    item("type", "Type", "choice", { fills: "Task.code", options: types.map((t) => ({ code: t.code, display: t.name })), initial: `%issue.code.coding.code | '${types[0].code}'` }),
    fieldItem(F.workgroup), item("description", "Description", "text", { fills: "Task.note", initial: "%issue.note.text" }),
  ];
  const targets = [...new Set(o.edges.map(([, to]) => code(to)))];
  // Every step may set, change or clear the resolution, as Jira's do (reopening clears it; a few set it on
  // the way, e.g. Sent For Implementation with Persuasive); it is pre-filled with the issue's.
  const resolutionItem = () => item("resolution", "Resolution", "choice", { fills: "Task.statusReason", options: o.resolutions.map((r) => ({ code: r.code, display: r.name })), initial: "%issue.statusReason.coding.code" });
  const ts = [
    ...o.creates.map((c) => ({ code: c.code, name: c.name, from: [] as string[], to: code(c.to), who: "anyone" as const, ...(c.issueTypes ? {issueTypes:c.issueTypes}:{}), items: createItems(o.types.filter(t=>!c.issueTypes||c.issueTypes.includes(t.code))) })),
    ...targets.map((to) => {
      const s = o.states.find((x) => x.code === to)!;
      const from = [...new Set(o.edges.filter(([f, t]) => code(t) === to && code(f) !== to).map(([f]) => code(f)))];
      return {
        code: `to-${to}`.slice(0, 60), name: o.names[to] ?? `Move to ${s.name}`, from, to, who: "members" as const, items: [resolutionItem(), noteItem()],
      };
    }),
    // Resolved items whose resolution was set or changed afterwards, without moving (UP: 63 Proposal Implemented, 43 Change Not Needed).
    ...o.states.filter((s) => s.category === "done").map((s) => ({ code: `resolution-${s.code}`.slice(0, 60), name: "Change resolution", from: [s.code], to: s.code, who: "members" as const, items: [resolutionItem(), noteItem()] })),
  ];
  return {
    workflow: { ...w, source: `${JIRA}/projects/${project}`, description: o.description, states: o.states, resolutions: o.resolutions, types: o.types, locked: [], transitions: ts.map(({ items: _i, ...t }) => ({ ...t, form: formUrl(key, t.code) })) },
    forms: ts.map((t) => transitionForm(w, t.code, t.name, t.items)),
    fieldSet: HL7_FIELDS,
  };
}
const any = (name: string, category: WorkflowState["category"]) => ({ code: slug(name), name, category, taskStatus: category === "done" ? "completed" : category === "new" ? "ready" : "in-progress", column: name } as WorkflowState);

export const HTA: Template = observed("hta", "HL7 Terminology Authority", "HTA", {
  states: [any("Submitted", "indeterminate"), any("Triaged", "indeterminate"), any("Waiting for Input", "indeterminate"), any("In Progress", "indeterminate"), any("Ready for Review", "indeterminate"),
    any("Resolved - change required", "indeterminate"), any("Complete", "done"), any("Closed", "done"), any("Deferred", "done"), any("Withdrawn", "done")],
  resolutions: [res("Done", "completed"), res("Won't Do", "cancelled"), res("Duplicate", "cancelled"), res("Persuasive", "completed"), res("Persuasive with Modification", "completed"), res("Considered - Question answered", "completed")],
  types: ["Task", "New Feature", "Bug"].map((name) => ({ code: slug(name), name, pickable: true })),
  description: "HL7 Jira's HTA workflow, as its change histories show it: Submitted, triaged or started, Ready for Review, then Complete (most), Closed, Deferred or Withdrawn; closed and withdrawn items are sometimes picked up again.",
  creates: [{ code: "create", name: "Create", to: "Submitted" }],
  names: { "in-progress": "Start", triaged: "Triage", "ready-for-review": "Ready for review", complete: "Complete", closed: "Close", withdrawn: "Withdraw", deferred: "Defer", "waiting-for-input": "Request input", submitted: "Back to Submitted", "resolved-change-required": "Resolve: change required" },
  edges: [
    ["Submitted", "In Progress", 96], ["Ready for Review", "Complete", 76], ["In Progress", "Ready for Review", 75], ["Triaged", "Ready for Review", 29], ["Submitted", "Triaged", 14],
    ["In Progress", "Withdrawn", 6], ["Ready for Review", "Closed", 5], ["Triaged", "Waiting for Input", 5], ["Closed", "In Progress", 3], ["Waiting for Input", "Ready for Review", 3],
    ["Resolved - change required", "Triaged", 3], ["Waiting for Input", "Triaged", 2], ["Triaged", "Resolved - change required", 2], ["Ready for Review", "Deferred", 1], ["Triaged", "In Progress", 1],
    ["Submitted", "Deferred", 1], ["Withdrawn", "Submitted", 1], ["In Progress", "Deferred", 1], ["Deferred", "In Progress", 1],
  ],
});

export const UTG: Template = observed("utg-proposal", "UTG proposal", "UP", {
  states: [any("Environment Setup", "new"), any("QC Review", "new"), any("Proposal Draft", "indeterminate"), any("Submitted", "indeterminate"), any("Triaged", "indeterminate"), any("Content Check", "indeterminate"),
    any("Consensus Review", "indeterminate"), any("Meeting Needed", "indeterminate"), any("Waiting for Input", "indeterminate"), any("Tabled", "indeterminate"), any("Sent For Implementation", "indeterminate"),
    any("Queued for Next Implementation", "indeterminate"), any("Proposal Implemented", "done"), any("Change Not Needed", "done"), any("Withdrawn", "done")],
  resolutions: [res("Done", "completed"), res("Won't Do", "cancelled"), res("Retracted", "cancelled"), res("Duplicate", "cancelled"), ...FHIR_RESOLUTIONS.filter((r) => ["persuasive", "not-persuasive", "considered-no-action-required", "considered-for-future-use"].includes(r.code))],
  types: ["Change Request", "Pro Forma"].map((name) => ({ code: slug(name), name, pickable: true })),
  description: "HL7 Jira's UTG proposal workflow (UP), as its change histories show it: environment setup, drafting, submission, content check, consensus review (or QC review), implementation; proposals go back to drafting from most steps, and can be withdrawn or found not needed.",
  creates: [{ code: "create", name: "Create", to: "Environment Setup" }],
  names: { "proposal-draft": "Back to drafting", submitted: "Submit", "content-check": "Content check", "consensus-review": "Consensus review", "qc-review": "QC review", "sent-for-implementation": "Send for implementation",
    "queued-for-next-implementation": "Queue for implementation", "proposal-implemented": "Implemented", withdrawn: "Withdraw", "change-not-needed": "Change not needed", "waiting-for-input": "Request input", tabled: "Table", triaged: "Triage", "meeting-needed": "Meeting needed" },
  edges: [
    ["Proposal Draft", "Submitted", 702], ["Submitted", "Content Check", 508], ["Environment Setup", "Proposal Draft", 500], ["Sent For Implementation", "Queued for Next Implementation", 303],
    ["Queued for Next Implementation", "Proposal Implemented", 302], ["Content Check", "Consensus Review", 281], ["Content Check", "QC Review", 212], ["QC Review", "Sent For Implementation", 195],
    ["Submitted", "Proposal Draft", 185], ["Consensus Review", "Sent For Implementation", 176], ["Consensus Review", "Proposal Draft", 83], ["Sent For Implementation", "Proposal Implemented", 67],
    ["Content Check", "Proposal Draft", 62], ["Proposal Draft", "Withdrawn", 55], ["Environment Setup", "Waiting for Input", 42], ["Waiting for Input", "Proposal Draft", 24], ["Waiting for Input", "Change Not Needed", 23],
    ["Environment Setup", "Change Not Needed", 20], ["QC Review", "Content Check", 17], ["Proposal Draft", "Waiting for Input", 16], ["Consensus Review", "Tabled", 15], ["Content Check", "Sent For Implementation", 14],
    ["Triaged", "Content Check", 14], ["Tabled", "Consensus Review", 13], ["Consensus Review", "Withdrawn", 13], ["Proposal Draft", "Content Check", 13], ["Consensus Review", "Content Check", 13],
    ["Sent For Implementation", "Consensus Review", 7], ["Proposal Draft", "Change Not Needed", 5], ["Submitted", "Consensus Review", 4], ["Submitted", "Triaged", 4], ["Content Check", "Change Not Needed", 4],
    ["Change Not Needed", "Content Check", 4], ["Environment Setup", "Content Check", 2], ["Sent For Implementation", "Content Check", 2], ["Environment Setup", "Consensus Review", 2], ["Triaged", "Waiting for Input", 1],
    ["Consensus Review", "Meeting Needed", 1], ["Meeting Needed", "Withdrawn", 1], ["Sent For Implementation", "Waiting for Input", 1], ["Withdrawn", "Change Not Needed", 1], ["Submitted", "Change Not Needed", 1],
    ["Change Not Needed", "Waiting for Input", 1], ["Sent For Implementation", "Change Not Needed", 1], ["Tabled", "Proposal Draft", 1],
  ],
});

// In the December export the 168 proposals and 168 scopes all start in
// Draft. All 735 approvals and 16 normative notifications start in Review.
// Some states (e.g. Agreed) also occurred on a different kind of issue.
// Attach type constraints to the moves, never to a person's role.
const scope="project-scope-statement", proposal="project-proposal", approval="pss-approval", notification="normative-notification";
const pssBase = observed("pss", "Project Scope Statement", "PSS", {
  states: [any("Draft", "new"), any("QC Review", "new"), any("In Review", "indeterminate"), any("Triage", "indeterminate"), any("TSC Exec", "indeterminate"), any("WG Final Check", "indeterminate"),
    any("WG Approval", "indeterminate"), any("Consensus-Review", "indeterminate"), any("TSC Review", "indeterminate"), any("Review", "indeterminate"),
    any("Accepted", "done"), any("Approved", "done"), any("Agreed", "done"), any("Disagreed", "done"), any("Opted-Out", "done"), any("Done", "done"), any("Rejected", "done"), any("Archive", "done")],
  resolutions: [res("Done", "completed"), res("Won't Do", "cancelled"), res("Retracted", "cancelled")],
  types: ["Project Scope Statement", "Project Proposal", "PSS Approval", "Normative Notification"].map((name) => ({ code: slug(name), name, pickable: true })),
  description: "Project proposals start in Draft and go through QC Review, In Review and Triage. Project scope statements go through WG Approval, consensus review and TSC Review. Work groups respond to individual PSS Approval requests. Normative notifications have their own completion step.",
  creates: [{ code: "create", name: "Create", to: "Draft", issueTypes:[scope,proposal] }, { code: "create-review", name: "Ask a work group to review", to: "Review", issueTypes:[approval,notification] }],
  names: { "qc-review": "Submit", review: "Ready for review", agreed: "Agree", disagreed: "Disagree", "opted-out": "Opt out", approved: "Approve", rejected: "Reject", "in-review": "Edit", accepted: "Accept",
    "wg-approval": "WG approval", "consensus-review": "Consensus review", "tsc-review": "TSC review", "tsc-exec": "TSC Exec", triage: "Triage", draft: "Back to draft", done: "Done", archive: "Archive", "wg-final-check": "WG final check" },
  edges: [
    ["Review", "Agreed", 1007], ["Consensus-Review", "TSC Review", 251], ["In Review", "Triage", 229], ["Draft", "QC Review", 221], ["QC Review", "In Review", 218], ["Triage", "Accepted", 216],
    ["Draft", "WG Approval", 215], ["WG Approval", "Consensus-Review", 182], ["TSC Review", "Approved", 180], ["TSC Review", "Consensus-Review", 61], ["Agreed", "Review", 52], ["Review", "Done", 32],
    ["Review", "Disagreed", 32], ["Disagreed", "Review", 30], ["Review", "Opted-Out", 25], ["WG Approval", "Draft", 19], ["Draft", "Approved", 13], ["WG Approval", "QC Review", 12], ["Draft", "Archive", 11],
    ["Draft", "In Review", 10], ["WG Approval", "Approved", 10], ["QC Review", "Consensus-Review", 9], ["Approved", "Draft", 8], ["Approved", "Consensus-Review", 7], ["In Review", "TSC Exec", 6],
    ["Triage", "TSC Exec", 6], ["TSC Review", "Agreed", 6], ["Agreed", "Approved", 6], ["Approved", "WG Approval", 6], ["Triage", "In Review", 5], ["TSC Exec", "In Review", 4], ["In Review", "QC Review", 4],
    ["Consensus-Review", "WG Approval", 4], ["Disagreed", "Agreed", 4], ["Consensus-Review", "Draft", 4], ["Draft", "Consensus-Review", 3], ["TSC Exec", "Approved", 2], ["Approved", "In Review", 2],
    ["Triage", "WG Final Check", 2], ["WG Final Check", "In Review", 2], ["TSC Exec", "Rejected", 2], ["Rejected", "Disagreed", 2], ["In Review", "Draft", 2], ["TSC Exec", "Accepted", 2],
    ["TSC Exec", "Disagreed", 2], ["Approved", "TSC Review", 2], ["Consensus-Review", "Approved", 2], ["Agreed", "Disagreed", 2], ["Accepted", "In Review", 1], ["Archive", "Draft", 1],
    ["QC Review", "WG Approval", 1], ["TSC Review", "Draft", 1], ["QC Review", "Approved", 1],
  ],
});

// A single shared form can serve several transitions. Group the source
// states only when the same types can make that move. Changelog paths
// are supplemented by the actual captured buttons for PSS-1942 and
// PSS-1709. Empty button samples are not evidence that a move is forbidden.
function pssRoutes(t:Transition):Transition[]{
  if(!t.from.length)return [t];
  const states:Record<string,string[]>={
    [scope]:["draft","wg-approval","qc-review","consensus-review","tsc-review","approved","agreed","archive","rejected"],
    [proposal]:["draft","qc-review","in-review","triage","tsc-exec","wg-final-check","accepted","approved","rejected","disagreed"],
    [approval]:["review","agreed","disagreed","opted-out","done"],
    [notification]:["review","done"],
  };
  const sources=[...t.from];
  if(t.to==="rejected"&&t.code==="to-rejected")sources.push("tsc-review");
  if(t.to==="review")sources.push("opted-out");
  const groups=new Map<string,Transition>();
  for(const from of sources){
    const issueTypes=Object.keys(states).filter(type=>{
      if(!states[type].includes(from)||!states[type].includes(t.to))return false;
      // The scopes' QC path is from WG Approval. Proposal submission
      // starts in Draft, and older proposals reached Approved via TSC Exec.
      if(from==="draft"&&t.to==="qc-review")return type===proposal;
      if((from==="draft"||from==="qc-review")&&t.to==="approved")return type===scope;
      if(from==="approved"&&t.to==="draft")return type===scope;
      return true;
    });
    if(!issueTypes.length)throw Error("Unclassified PSS transition "+from+" → "+t.to);
    const key=issueTypes.join(",");
    if(!groups.has(key))groups.set(key,{...t,code:groups.size?t.code+"-"+issueTypes[0]:t.code,from:[],issueTypes});
    groups.get(key)!.from.push(from);
  }
  return [...groups.values()];
}
export const PSS:Template={ ...pssBase, workflow:{
  ...pssBase.workflow,
  transitions:[
    ...pssBase.workflow.transitions.flatMap(pssRoutes),
    // PSS-1688 and PSS-1690 clear a resolution in Consensus-Review.
    // PSS-2652 sets one while a notification remains in Review. Reuse
    // the existing resolution form instead of manufacturing a vote.
    { ...pssBase.workflow.transitions.find(t=>t.code==="resolution-approved")!,code:"resolution-consensus-review",from:["consensus-review"],to:"consensus-review",issueTypes:[scope] },
    { ...pssBase.workflow.transitions.find(t=>t.code==="resolution-done")!,code:"resolution-review",from:["review"],to:"review",issueTypes:[notification] },
  ],
}};
