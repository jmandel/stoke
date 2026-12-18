// The custom SearchParameters Stoke relies on, published by conformance.ts.
// HAPI indexes a resource when it is written, so adding one to a loaded server needs a reindex.
import { TRACK_EVENT } from "../connectathon/model";
import { COMMUNITY, EXT, NS } from "../model";
import { EXT_PAGE } from "../wiki/model";
import { EXT_PROP } from "../blocks/properties";
import { EXT_ACTION } from "../blocks/checklist";
import { EXT_MENTION } from "../blocks/model";
import { MEETING_EXT } from "../meetings/model";

export interface SearchParamDef { id: string; base: string; code: string; type: string; expression: string; target?: string[]; description: string; component?: { id: string; expression: string }[] }
export const SEARCH_PARAMS: SearchParamDef[] = [
  { id: "composition-track-event", base: "Composition", code: "track-event", type: "reference", expression: `Composition.extension('${TRACK_EVENT}').value`, target: ["Composition"], description: "The Connectathon event page that a track belongs to" },
  {id:"composition-structured-questionnaire",base:"Composition",code:"structured-questionnaire",type:"reference",expression:`Composition.extension('${NS}/StructureDefinition/structured-questionnaire').value`,target:["Questionnaire"],description:"The Questionnaire that defines the fields of a structured wiki page"},
  {id:"basic-collection-home",base:"Basic",code:"collection-home",type:"reference",expression:`Basic.extension('${NS}/StructureDefinition/collection-home').value`,target:["Composition"],description:"The published home of a form collection"},
  {id:"basic-collection-questionnaire",base:"Basic",code:"collection-questionnaire",type:"reference",expression:`Basic.extension('${NS}/StructureDefinition/collection-questionnaire').value`,target:["Questionnaire"],description:"The current versioned questionnaire for new responses"},
  {id:"questionnaire-response-collection",base:"QuestionnaireResponse",code:"collection",type:"reference",expression:`QuestionnaireResponse.extension('${NS}/StructureDefinition/form-collection').value`,target:["Basic"],description:"The collection that owns a page response"},
  { id: "task-sprint", base: "Task", code: "sprint", type: "reference", expression: `Task.extension('${EXT.sprint}').value`, target: ["Basic"], description: "Sprint the issue is planned into" },
  // Forms belong to a space by useContext (code workflow) -> the space's Group: Questionnaire?space=Group/<id>.
  { id: "questionnaire-space", base: "Questionnaire", code: "space", type: "reference", expression: "Questionnaire.useContext.value.ofType(Reference)", target: ["Group"], description: "The space a form belongs to (useContext -> Group)" },
  { id: "task-summary", base: "Task", code: "summary", type: "string", expression: "Task.description", description: "Issue summary text" },
  { id: "task-note", base: "Task", code: "text", type: "string", expression: "Task.description | Task.note.text", description: "Summary or description text" },
  { id: "task-label", base: "Task", code: "label", type: "token", expression: `Task.extension('${EXT.label}').value`, description: "Issue label" },
  { id: "task-resolution", base: "Task", code: "resolution", type: "token", expression: "Task.statusReason", description: "How the issue was resolved (a code of its tracker's resolutions)" },
  // Trackers and spaces are separate (docs/fhir-design.md): an issue's tracker gives its key prefix and workflow, its space owns it.
  { id: "task-tracker", base: "Task", code: "tracker", type: "reference", expression: `Task.extension('${EXT.issueTracker}').value`, target: ["Basic"], description: "The tracker the issue belongs to (key prefix, workflow, fields)" },
  { id: "task-space", base: "Task", code: "space", type: "reference", expression: `Task.extension('${EXT.issueSpace}').value`, target: ["Group"], description: "The space that owns the issue" },
  { id: "task-field", base: "Task", code: "field", type: "token", expression: `Task.extension('${EXT.issueField}').extension('index').value`, description: "A custom field as key|value (value lower case, words joined by hyphens; dates as YYYY-MM-DD), e.g. field=<base>/field/workgroup|fhir-infrastructure, <base> being https://stoke.exe.xyz/fhir" },
  { id: "group-tracker", base: "Group", code: "tracker", type: "reference", expression: `Group.extension('${EXT.spaceTracker}').value`, target: ["Basic"], description: "A tracker the space uses" },
  // Shared workflows (docs/workflows.md): the trackers on a workflow or field set, and transition records by transition.
  { id: "basic-tracker-workflow", base: "Basic", code: "tracker-workflow", type: "reference", expression: `Basic.extension('${EXT.trackerWorkflow}').value`, target: ["Basic"], description: "The workflow a tracker uses (Basic?tracker-workflow=Basic/<workflow id>: the trackers sharing it)" },
  { id: "basic-tracker-field-set", base: "Basic", code: "tracker-field-set", type: "reference", expression: `Basic.extension('${EXT.trackerFieldSet}').value`, target: ["Basic"], description: "The field set a tracker uses" },
  { id: "qr-transition", base: "QuestionnaireResponse", code: "transition", type: "token", expression: `QuestionnaireResponse.extension('${EXT.transitionRecord}').extension('code').value`, description: "The transition a response records (QuestionnaireResponse?subject=Task/<id>&transition=resolve-change)" },
  { id: "task-link-target", base: "Task", code: "link-target", type: "reference", expression: `Task.extension('${EXT.link}').extension('target').value`, description: "What this issue links to (blocks, relates to, duplicates): another issue or any other resource; search it to find inward links" },
  { id: "task-due", base: "Task", code: "due", type: "date", expression: "Task.restriction.period.end", description: "Due date" },
  { id: "task-rank", base: "Task", code: "rank", type: "number", expression: `Task.extension('${EXT.rank}').value`, description: "Backlog order" },
  // Token sorts are alphabetical (asap < routine < stat < urgent), so ORDER BY priority and
  // status sort on these numbers instead.
  { id: "task-priority-order", base: "Task", code: "priority-order", type: "number", expression: "Task.priority.select(iif($this = 'stat', 1, iif($this = 'asap', 2, iif($this = 'urgent', 3, 4))))", description: "Priority as a number: 1 Highest (stat) to 4 Low (routine)" },
  // Workflows are each tracker's own, so status sorts by what every state is written as: Task.status.
  { id: "task-status-order", base: "Task", code: "status-order", type: "number", expression: "Task.status.select(iif($this = 'draft', 1, iif($this = 'in-progress' or $this = 'on-hold', 3, iif($this = 'completed' or $this = 'cancelled' or $this = 'failed' or $this = 'rejected' or $this = 'entered-in-error', 5, 2))))", description: "Status as a number from Task.status: 1 draft (backlog), 2 to do, 3 in progress, 5 done" },
  // Wiki pages and what the proxy derives from their Markdown (src/blocks, docs/page-blocks.md).
  { id: "composition-parent-page", base: "Composition", code: "parent-page", type: "reference", expression: `Composition.extension('${EXT_PAGE.parent}').value`, target: ["Composition"], description: "The page this page sits under (child pages of a page)" },
  { id: "composition-from-template", base: "Composition", code: "from-template", type: "uri", expression: `Composition.extension('${EXT_PAGE.fromTemplate}').value`, description: "The template version a page was made from (Composition/<id>/_history/<n>); from-template:below=Composition/<id>/_history/ finds every page made from a template" },
  { id: "composition-property", base: "Composition", code: "property", type: "token", expression: `Composition.extension('${EXT_PROP}').extension('index').value`, description: "A page property as key|value (value lower case, words joined by hyphens; people by Practitioner id; dates as YYYY-MM-DD), e.g. property=<base>/property/status|scheduled, <base> being https://stoke.exe.xyz/fhir" },
  { id: "composition-link-target", base: "Composition", code: "link-target", type: "reference", expression: `Composition.extension('${EXT.link}').extension('target').value`, description: "What a page refers to ([[…]], ![[…]], a template or form a live list names): search it to find the pages that refer to a page" },
  // "Who is in it" as one indexed search, not an OR of fields in the app (docs/fhir-design.md, Indexing).
  // An issue: its assignee, its reporter, and whoever changed it or commented on it or was mentioned in a
  // comment (issue-involved, stamped by the proxy). A page: its authors (every publisher and co-editor),
  // whoever it @-mentions and whoever owns one of its action items.
  { id: "task-involves", base: "Task", code: "involves", type: "reference", expression: `Task.owner | Task.requester | Task.extension('${EXT.involved}').value`, target: ["Practitioner"], description: "Someone who takes part in the issue: its assignee, its reporter, or someone who changed it, commented on it or was mentioned in a comment" },
  { id: "composition-involves", base: "Composition", code: "involves", type: "reference", expression: `Composition.author | Composition.extension('${EXT_MENTION}').value | Composition.extension('${EXT_ACTION}').extension('owner').value`, target: ["Practitioner"], description: "Someone who takes part in the page: an author (publisher or co-editor), someone it mentions, or the owner of one of its action items" },
  { id: "composition-mentioned", base: "Composition", code: "mentioned", type: "reference", expression: `Composition.extension('${EXT_MENTION}').value`, target: ["Practitioner"], description: "Someone @-mentioned in the page" },
  { id: "composition-action-owner", base: "Composition", code: "action-owner", type: "reference", expression: `Composition.extension('${EXT_ACTION}').extension('owner').value`, target: ["Practitioner"], description: "Pages with an action item for this person (open or done)" },
  { id: "composition-action-done", base: "Composition", code: "action-done", type: "token", expression: `Composition.extension('${EXT_ACTION}').extension('done').value`, description: "Pages with an action item that is done (true) or open (false)" },
  // Owner and state of the same item, correlated: a FHIR composite would be the natural form, but
  // HAPI refuses reference components, and its composite index did not keep a string owner and the
  // done flag of one repeating extension together (in a probe, owner A open + owner B done matched
  // "A done"), so each item carries an index token instead.
  { id: "composition-action-owner-done", base: "Composition", code: "action-owner-done", type: "token", expression: `Composition.extension('${EXT_ACTION}').extension('index').value`, description: "Pages with an action item for this person in this state, in the same item: action-owner-done=<base>/Practitioner/<id>|false (open) or |true (done)" },
  // Community placement. Resolve related spaces through the independently scoped Basic.
  { id: "task-responsible-unit", base: "Task", code: "responsible-unit", type: "reference", expression: `Task.extension('${COMMUNITY.responsibleUnit}').value`, target: ["Organization"], description: "Unit currently responsible for the issue" },
  { id: "group-home-unit", base: "Group", code: "home-unit", type: "reference", expression: `Group.extension('${COMMUNITY.homeUnit}').value`, target: ["Organization"], description: "Unit whose official home this space provides" },
  { id: "basic-related-space", base: "Basic", code: "related-space", type: "reference", expression: `Basic.extension('${COMMUNITY.relatedSpace}').value`, target: ["Group"], description: "Space linked to the issue named in the relationship subject" },
  // Meetings (Whova WGMs, Connectathons, DevDays — src/meetings/model.ts).
  { id: "basic-meeting-kind", base: "Basic", code: "meeting-kind", type: "token", expression: `Basic.extension('${MEETING_EXT.kind}').value`, description: "Meeting category (wgm, connectathon, devdays, other)" },
  { id: "basic-meeting-date", base: "Basic", code: "meeting-date", type: "date", expression: `Basic.extension('${MEETING_EXT.period}').value`, description: "Start and end dates of a meeting" },
  { id: "media-part-of", base: "Media", code: "part-of", type: "reference", expression: "Media.partOf", target: ["Basic", "Appointment"], description: "Meeting or session that a media item belongs to" },
  { id: "communication-about", base: "Communication", code: "about", type: "reference", expression: "Communication.about", target: ["Basic", "Appointment"], description: "Meeting or session that a communication is about" },
  { id: "questionnaire-meeting", base: "Questionnaire", code: "meeting", type: "reference", expression: `Questionnaire.extension('${MEETING_EXT.meeting}').value`, target: ["Basic"], description: "Meeting that a poll Questionnaire belongs to" },
  { id: "questionnaire-poll-subject", base: "Questionnaire", code: "poll-subject", type: "reference", expression: `Questionnaire.extension('${MEETING_EXT.pollSubject}').value`, target: ["Appointment", "Basic"], description: "Session or topic that a poll Questionnaire is attached to" },
  { id: "org-affiliation-meeting", base: "OrganizationAffiliation", code: "meeting", type: "reference", expression: `OrganizationAffiliation.extension('${MEETING_EXT.meeting}').value`, target: ["Basic"], description: "Meeting that a sponsor or exhibitor OrganizationAffiliation belongs to" },
];

export function searchParameter(sp: (typeof SEARCH_PARAMS)[number]) {
  return {
    resourceType: "SearchParameter", id: sp.id, url: `${NS}/SearchParameter/${sp.id}`,
    name: sp.code, status: "active", description: sp.description, code: sp.code,
    base: [sp.base], type: sp.type, expression: sp.expression,
    ...(sp.target ? { target: sp.target } : {}),
    ...(sp.component ? { component: sp.component.map((c) => ({ definition: `${NS}/SearchParameter/${c.id}`, expression: c.expression })) } : {}),
  };
}
