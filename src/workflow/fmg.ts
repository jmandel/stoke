// Native demo configuration derived from the two public cases in
// docs/fmg-evidence.md. These are new requests, never imported votes.
import type { FieldSet, TrackerRecord } from "../model";
import { fieldItem, item, noteItem } from "./forms";
import { build } from "./templates";

const fields: FieldSet = {
  id: "fields-fmg",
  key: "fmg",
  name: "FMG submissions",
  fields: [
    { key: "sponsor", name: "Sponsoring work group", type: "text", multiple: false },
    { key: "sponsorapproval", name: "Sponsor approval and minutes", type: "markdown", multiple: false },
    { key: "projectinsight", name: "Project Insight ID", type: "text", multiple: false },
    { key: "ballotcycle", name: "Target ballot cycle", type: "text", multiple: false },
    { key: "publicationversion", name: "Version for publication", type: "text", multiple: false },
    { key: "readiness", name: "Readiness checklist and QA evidence", type: "markdown", multiple: false },
    { key: "decisiondate", name: "Decision date", type: "date", multiple: false },
    { key: "motion", name: "Motion and vote", type: "markdown", multiple: false },
    { key: "minutes", name: "FMG minutes", type: "markdown", multiple: false },
    { key: "changes", name: "Requested changes", type: "markdown", multiple: false },
    { key: "conditions", name: "Conditions and follow-up", type: "markdown", multiple: false },
    { key: "followupevidence", name: "Evidence of completion", type: "markdown", multiple: false },
    { key: "tscreferral", name: "TSC referral", type: "markdown", multiple: false },
  ],
};
const [sponsor, approval, project, cycle, version, qa, date, motion, minutes, changes, conditions, evidence, referral] =
  fields.fields;
const proposal = "ig-proposal",
  publication = "publication-request";
const create = (type: string) => ({
  code: type === proposal ? "submit-proposal" : "submit-publication",
  issueTypes: [type],
  name: type === proposal ? "Submit IG proposal" : "Submit publication request",
  from: [],
  to: "submitted",
  who: "anyone" as const,
  items: [
    item("summary", "Title", "string", { required: true, fills: "Task.description" }),
    fieldItem(sponsor, { required: true }),
    fieldItem(approval, {
      help: "Record the sponsor’s decision date and link its minutes. For publication include final content and request approvals.",
    }),
    item("pss", "Project scope statement", "reference", {
      fills: "Task.extension:issueLink",
      linkType: "relates to",
      help: "Enter a PSS issue key if available. A Project Insight number is separate.",
    }),
    fieldItem(project),
    ...(type === proposal
      ? [fieldItem(cycle)]
      : [
          fieldItem(version),
          fieldItem(qa, { help: "Link the separate checklist, build, reconciliation and any QA exceptions." }),
        ]),
    item("due", "Requested decision by", "date", {
      fills: "Task.restriction.period.end",
      help: type === proposal ? "Allow at least three weeks before the Notice of Intent to Ballot deadline." : undefined,
    }),
    item("description", "Question for FMG", "text", { fills: "Task.note" }),
  ],
});
const record = [
  fieldItem(date, { required: true }),
  fieldItem(motion, { required: true, help: "Use the recorded outcome, including counts or unanimity as documented." }),
  fieldItem(minutes, { help: "Link the meeting record or quote its page ID." }),
];
const open = ["submitted"];
export const FMG = build(
  {
    id: "workflow-fmg",
    key: "fmg",
    name: "FMG agenda and decisions",
    requiresPage: true,
    description:
      "Each request concerns one published version. A return closes that submission. Submit revised text separately. Publication requests can be forwarded to TSC after FMG approval.",
    types: [
      { code: proposal, name: "IG proposal", pickable: true },
      { code: publication, name: "Publication request", pickable: true },
    ],
    states: [
      { code: "submitted", name: "Awaiting FMG", category: "new", taskStatus: "requested" },
      { code: "returned", name: "Changes requested", category: "done", taskStatus: "completed" },
      { code: "conditional", name: "Approved with follow-up", category: "indeterminate", taskStatus: "in-progress" },
      { code: "approved", name: "FMG approved", category: "done", taskStatus: "completed" },
      { code: "forwarded", name: "Sent to TSC", category: "done", taskStatus: "completed" },
    ],
    resolutions: [
      { code: "changes-requested", name: "Changes requested", taskStatus: "completed" },
      { code: "approved", name: "Approved", taskStatus: "completed" },
    ],
    locked: fields.fields.map((f) => f.key),
    transitions: [
      create(proposal),
      create(publication),
      {
        code: "return",
        name: "Request changes",
        from: open,
        to: "returned",
        resolution: "changes-requested",
        who: "anyone",
        items: [
          fieldItem(changes, {
            required: true,
            help: "Describe the revision needed. Submit the updated page as a new request.",
          }),
          fieldItem(minutes),
          noteItem(),
        ],
      },
      {
        code: "approve",
        name: "Record approval",
        from: open,
        to: "approved",
        resolution: "approved",
        who: "anyone",
        items: record,
      },
      {
        code: "conditional",
        name: "Record approval with follow-up",
        from: open,
        to: "conditional",
        who: "anyone",
        items: [
          ...record,
          fieldItem(conditions, { required: true, help: "Include who will address each condition, if known." }),
          item("owner", "Follow-up owner", "reference", { fills: "Task.owner" }),
        ],
      },
      {
        code: "complete",
        name: "Confirm follow-up",
        from: ["conditional"],
        to: "approved",
        resolution: "approved",
        who: "anyone",
        items: [fieldItem(evidence, { required: true }), noteItem()],
      },
      {
        code: "refer",
        name: "Record referral to TSC",
        issueTypes: [publication],
        from: ["approved"],
        to: "forwarded",
        resolution: "approved",
        who: "anyone",
        items: [
          fieldItem(referral, {
            required: true,
            help: "Link the e-vote or agenda. Referral alone does not establish TSC approval or publication.",
          }),
        ],
      },
    ],
  },
  fields
);

export const fmgTracker: TrackerRecord = {
  id: "tracker-fmg",
  key: "FMG",
  name: "FMG agenda and decisions",
  workflow: FMG.workflow.id,
  fieldSet: fields.id,
  counter: 0,
  description:
    "IG proposals and publication requests submitted in Stoke. Earlier decisions remain in the FMG minutes and approvals log.",
};
