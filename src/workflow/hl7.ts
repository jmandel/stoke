// HL7 Jira's workflows, defined once and shared: the FHIR project's "Specification Feedback" workflow
// (Jira: HL7-SPEC: Specification Feedback Workflow2), and the HTA and UTG (UP) workflows. The mirrored
// trackers FHIR, HTA and UP reference them (scripts/mirror-jira.ts); a work group can start a native
// tracker on the FHIR one. How each state and transition was derived, with its evidence, is in
// docs/workflows.md ("HL7 Jira's FHIR workflow"): the June 2026 snapshot has no change history, so the
// graph comes from HL7's documents (ballot reconciliation checklist, the CGW Jira checklist, FHIR-I and
// FMG minutes, the buttons on a captured issue page) and from what the snapshot's fields imply.

import { type FieldDef, type FieldSet, type TrackerResolution, type TrackerType, type WorkflowState } from "../model";
import { answer, fieldItem, item, noteItem, issueField, formUrl, transitionForm } from "./forms";
import type { Template } from "./templates";

const JIRA = "https://jira.hl7.org";
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "none";

/** HL7 work group codes (as Jira stores them) -> their names. */
export const WORK_GROUPS: Record<string, string> = {
  "fhir-i": "FHIR Infrastructure", fm: "Financial Management", oo: "Orders & Observations", pc: "Patient Care", cds: "Clinical Decision Support",
  cqi: "Clinical Quality Information", pher: "Public Health", pa: "Patient Administration", cgp: "Clinical Genomics", pharm: "Pharmacy",
  vocab: "Terminology Infrastructure", brr: "Biomedical Research & Regulation", sd: "Structured Documents", security: "Security",
  "au-fhir": "HL7 Australia FHIR", cic: "Clinical Interoperability Council", inm: "Infrastructure & Messaging", eu: "HL7 Europe", dev: "Devices",
  cg: "Conformance", its: "Implementable Technology Specifications", ii: "Imaging Integration", mnm: "Modeling & Methodology", pe: "Patient Empowerment",
  cbcc: "Community Based Collaborative Care", "us-realm": "US Realm Steering Committee", cimi: "Clinical Information Modeling Initiative",
  pie: "Payer/Provider Information Exchange", ehr: "Electronic Health Records", fmg: "FHIR Management Group", hss: "Human & Social Services",
  "au-core": "HL7 Australia Core", soa: "Services Oriented Architecture", hsi: "Health Standards Integration", tsmg: "Terminology Services Management Group",
  director: "HL7 Director", cgit: "Cross-Group Projects", templates: "Templates", pubs: "Publishing", hta: "HL7 Terminology Authority",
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
/** The vote, pre-filled with the last vote recorded on the issue; Resolution Vote is computed from it in Jira's text form. */
const voteItems = () => [
  item("vote", "Vote", "group", { help: "As recorded in the work group's minutes. Pre-filled with the last vote on this issue." }),
].map((g) => ({
  ...g,
  item: [
    ...(g.item ?? []),
    fieldItem(F.votemover), fieldItem(F.voteseconder),
    item("votefor", "For", "integer", { initial: issueField("votefor"), fills: "field:votefor" }),
    item("voteagainst", "Against", "integer", { initial: issueField("voteagainst"), fills: "field:voteagainst" }),
    item("voteabstain", "Abstain", "integer", { initial: issueField("voteabstain"), fills: "field:voteabstain" }),
    fieldItem(F.votedate, { initial: `${issueField("votedate")} | today()` }),
    item("votetext", "Vote as minuted", "string", { help: "Optional: the vote as the minutes word it, when that is not mover / seconder: for-against-abstain." }),
    item("resolutionvote", "Resolution Vote (as Jira writes it)", "string", {
      fills: "field:resolutionvote",
      calculated: `iif(${answer("votetext")}.exists(), ${answer("votetext")}, iif(${answer("votemover")}.exists(), ${answer("votemover")} & ' / ' & ${answer("voteseconder")} & ': ' & ${answer("votefor")}.toString() & '-' & ${answer("voteagainst")}.toString() & '-' & ${answer("voteabstain")}.toString(), ${issueField("resolutionvote")}))`,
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
  T("propose", "Propose disposition", OPEN, "triaged", "anyone", [...dispositionItems([...CHANGE, ...NO_CHANGE, "considered-for-future-use"], true), noteItem()],
    { description: "Candidate resolution information without resolving or voting, for the work group to review." }),
  T("resolve-change", "Resolve: change required", OPEN, "resolved-change-required", "members", [...dispositionItems(CHANGE, true), ...voteItems(), noteItem()],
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
  T("withdraw", "Withdraw", OPEN, "resolved-no-change", "anyone", [item("note", "Why withdraw?", "text")], { resolution: "retracted", description: "The submitter retracts the issue (Resolved - No Change, Retracted)." }),
  T("apply", "Apply", ["resolved-change-required"], "applied", "anyone", [
    fieldItem(F.appliedforversion, { required: true }), item("note", "Where (commit, page)", "text"),
  ], { description: "The approved change is made in the specification source." }),
  T("publish", "Publish", ["applied"], "published", "members", [fieldItem(F.appliedforversion, { readOnly: true }), noteItem()]),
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

// ---------- HTA and UTG (UP): states from the snapshot, moves between any two states ----------
// Neither project's workflow is documented in the sources we have, and the snapshot has no history:
// every state can move to every other ("Move to <state>"), done states with their resolution.
function mirrorOnly(key: string, name: string, project: string, states: WorkflowState[], resolutions: TrackerResolution[], types: TrackerType[], description: string): Template {
  const w = { id: `workflow-${key}`, key, name };
  const ts = [
    { code: "create", name: "Create", from: [] as string[], to: states[0].code, who: "anyone" as const, items: [
      item("summary", "Summary", "string", { required: true, fills: "Task.description", initial: "%issue.description" }),
      item("type", "Type", "choice", { fills: "Task.code", options: types.map((t) => ({ code: t.code, display: t.name })), initial: `%issue.code.coding.code | '${types[0].code}'` }),
      fieldItem(F.workgroup), item("description", "Description", "text", { fills: "Task.note", initial: "%issue.note.text" }),
    ] },
    ...states.map((s) => ({
      code: `to-${s.code}`.slice(0, 60), name: `Move to ${s.name}`, from: ["*"], to: s.code, who: "members" as const,
      items: s.category === "done"
        ? [item("resolution", "Resolution", "choice", { fills: "Task.statusReason", options: resolutions.map((r) => ({ code: r.code, display: r.name })), initial: "%issue.statusReason.coding.code" }), noteItem()]
        : [noteItem()],
    })),
  ];
  return {
    workflow: { ...w, source: `${JIRA}/projects/${project}`, description, states, resolutions, types, locked: [], transitions: ts.map(({ items: _i, ...t }) => ({ ...t, form: formUrl(key, t.code) })) },
    forms: ts.map((t) => transitionForm(w, t.code, t.name, t.items)),
    fieldSet: HL7_FIELDS,
  };
}
const any = (name: string, category: WorkflowState["category"]) => ({ code: slug(name), name, category, taskStatus: category === "done" ? "completed" : category === "new" ? "ready" : "in-progress", column: name } as WorkflowState);
export const HTA: Template = mirrorOnly("hta", "HL7 Terminology Authority", "HTA",
  [any("Submitted", "indeterminate"), any("In Progress", "indeterminate"), any("Ready for Review", "indeterminate"), any("Complete", "done"), any("Closed", "done"), any("Deferred", "done"), any("Withdrawn", "done")],
  [res("Done", "completed"), res("Won't Do", "cancelled"), res("Duplicate", "cancelled"), res("Persuasive", "completed"), res("Persuasive with Modification", "completed"), res("Considered - Question answered", "completed")],
  ["Task", "New Feature", "Bug"].map((name) => ({ code: slug(name), name, pickable: true })),
  "HL7 Jira's HTA workflow: Submitted, In Progress, Ready for Review, then Complete, Closed, Deferred or Withdrawn. Undocumented in the sources: any state may move to any other.");
export const UTG: Template = mirrorOnly("utg-proposal", "UTG proposal", "UP",
  [any("Environment Setup", "new"), any("QC Review", "new"), any("Proposal Draft", "indeterminate"), any("Submitted", "indeterminate"), any("Content Check", "indeterminate"), any("Consensus Review", "indeterminate"),
    any("Waiting for Input", "indeterminate"), any("Tabled", "indeterminate"), any("Sent For Implementation", "indeterminate"), any("Proposal Implemented", "done"), any("Change Not Needed", "done"), any("Withdrawn", "done")],
  [res("Done", "completed"), res("Won't Do", "cancelled"), res("Retracted", "cancelled"), res("Duplicate", "cancelled"), ...FHIR_RESOLUTIONS.filter((r) => ["persuasive", "persuasive-with-modification", "not-persuasive"].includes(r.code))],
  ["Change Request", "Pro Forma"].map((name) => ({ code: slug(name), name, pickable: true })),
  "HL7 Jira's UTG proposal workflow (UP): drafting, environment setup and checks, consensus review, implementation. Undocumented in the sources: any state may move to any other.");
