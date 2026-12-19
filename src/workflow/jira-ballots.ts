import type {
  FieldDef,
  FieldSet,
  WorkflowState,
  Transition,
  TrackerResolution,
} from "../model";
import type { Template } from "./templates";
import { FHIR_RESOLUTIONS } from "./hl7";
import { item, fieldItem, noteItem, formUrl, transitionForm } from "./forms";
import diagrams from "./jira-diagrams.json";

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-$/, "");
const jira = "https://jira.hl7.org";
const definition = [
  ["11704", "ballotcycle", "Ballot cycle"],
  ["11704-child", "ballotproduct", "Ballot product"],
  ["11810", "reconciled", "Reconciled"],
  ["11604", "ballotcategory", "Ballot Category"],
  ["10900", "ballotopens", "Ballot Open Datetime"],
  ["10901", "ballotcloses", "Ballot Close Datetime"],
  ["12105", "productfamily", "Product Family"],
  ["11302", "specification", "Specification"],
  ["11706", "specificationlocation", "Specification Location"],
  ["11610", "approvalstatus", "Approval Status"],
  ["11606", "eligible", "Voters - Total Eligible"],
  ["11607", "affirmative", "Voters - Affirmative"],
  ["11608", "negative", "Voters - Negative"],
  ["11609", "abstain", "Voters - Abstain"],
  ["11806", "orgparticipation", "Organizational Participation"],
];
const baldefExtra = [
  ["", "relatedartifacts", "Related Artifact(s)"],
  ["", "relatedpages", "Related Page(s)"],
];
const ballotShared = [
  ["11810", "reconciled", "Reconciled"],
  ["11302", "specification", "Specification"],
];
const submission = [
  ["10601", "organization", "Organization"],
  ["11805", "orgcategory", "Organization Category"],
  ["10519", "ballotvote", "Vote - Ballot"],
  ["11603", "votesameas", "Vote Same As"],
];
const vote = [
  ["10521", "itemvote", "Vote - Item"],
  ["11604", "ballotcategory", "Ballot Category"],
];
// Deduplicated Jira customfield id -> field key list for replay.ts.
export const ballotFields = [...new Map([...definition, ...submission, ...vote].map((f) => [f[0], f])).values()];
const resolutions: TrackerResolution[] = [
  ...FHIR_RESOLUTIONS,
  ...["Done", "Cannot Reproduce", "Declined"].map((name) => ({
    code: slug(name),
    name,
    taskStatus: "completed" as const,
  })),
];
const submissionResolutions = resolutions.filter((r) => r.code === "done");
const counts = ["eligible", "affirmative", "negative", "abstain"];
function template(project: "BALDEF" | "BALLOT"): Template {
  const isDef = project === "BALDEF";
  const key = project.toLowerCase();
  const source = jira + "/projects/" + project;
  const wf = {
    key,
    id: "workflow-" + key,
    name: isDef ? "Ballot definitions" : "Ballot submissions and votes",
  };
  const field = (f: string[]): FieldDef => ({
    key: f[1],
    name: f[2],
    type: counts.includes(f[1]) ? "number" : f[1] === "votesameas" ? "issue" : "text",
    multiple: ["productfamily", "specification", "relatedartifacts", "relatedpages"].includes(f[1]),
  });
  const fieldSet: FieldSet = {
    id: "fields-" + key,
    key,
    name: wf.name,
    source,
    fields: (isDef ? [...definition, ...baldefExtra] : [...submission, ...vote, ...ballotShared]).map(field),
  };
  const states = new Map<string, WorkflowState>();
  const transitions: Transition[] = [];
  const forms: Template["forms"] = [];
  const types = [];
  for (const graph of diagrams.filter((g) => g.projects.includes(project))) {
    const type = slug(graph.types[0]);
    types.push({ code: type, name: graph.types[0], pickable: isDef });
    for (const s of graph.states) {
      const code = slug(s.name);
      states.set(code, {
        code,
        name: s.name,
        column: s.name,
        category: s.category as WorkflowState["category"],
        taskStatus:
          s.category === "done"
            ? code === "closed"
              ? "completed"
              : "cancelled"
            : code === "draft"
            ? "draft"
            : "in-progress",
      });
    }
    for (const e of graph.edges) {
      const to = slug(e.to),
        from = e.from ? [slug(e.from)] : [];
      const code = type + "-" + e.id + (from.length ? "-" + from[0] : "");
      const name = e.from ? e.name : "Create " + graph.types[0].toLowerCase();
      const inputs = isDef
        ? definition
        : type === "ballot-vote"
        ? vote
        : submission;
      const items = e.from
        ? []
        : [
            item("summary", "Summary", "string", {
              required: true,
              fills: "Task.description",
              initial: "%issue.description",
            }),
            item("type", "Type", "choice", {
              fills: "Task.code",
              options: [{ code: type, display: graph.types[0] }],
              initial: "%issue.code.coding.code",
            }),
            item("description", "Description", "text", {
              fills: "Task.note",
              initial: "%issue.note.text",
            }),
          ];
      for (const f of inputs) {
        const tally =
          counts.includes(f[1]) ||
          ["approvalstatus", "orgparticipation"].includes(f[1]);
        if (
          !e.from ||
          (isDef
            ? tally
              ? ["Re-Tabulate", "Close ballot", "Lock"].includes(name)
              : name === "Remaining Elements"
            : true)
        )
          items.push(fieldItem(field(f)));
      }
      if (!isDef)
        items.push(
          item("resolution", "Resolution", "choice", {
            fills: "Task.statusReason",
            options: (type === "ballot-submission" ? submissionResolutions : resolutions).map((r) => ({
              code: r.code,
              display: r.name,
            })),
            initial: "%issue.statusReason.coding.code",
          })
        );
      items.push(noteItem());
      transitions.push({
        code,
        name,
        from,
        to,
        issueTypes: [type],
        who: "leads",
        form: formUrl(key, code),
      });
      forms.push(
        transitionForm(
          wf,
          code,
          name,
          items,
          "Record the Jira ballot state and values. No external vote is cast or tally calculated."
        )
      );
    }
  }
  return {
    forms,
    fieldSet,
    workflow: {
      ...wf,
      source,
      types,
      states: [...states.values()],
      transitions,
      resolutions: isDef ? [] : resolutions,
      locked: fieldSet.fields.map((f) => f.key),
      description:
        "Published Jira transitions for ballot records. Participation and tallying are managed separately.",
    },
  };
}
export const BALLOT = template("BALLOT");
export const BALDEF = template("BALDEF");
