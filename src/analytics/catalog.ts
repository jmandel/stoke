// Published analytical contracts. Each entry describes a single row grain.
// Keep repeats in separate views so independent arrays never multiply one another.
// ids are FHIR logical ids. References retain their type, e.g. Task/123.
import {
  COMMUNITY,
  CS_ISSUE_TYPE,
  CS_RESOLUTION,
  CS_STATE,
  EXT,
  NS,
  SYS_FIELD_SET_KEY,
  SYS_ISSUE_KEY,
  SYS_SPACE_KEY,
  SYS_TRACKER_KEY,
  SYS_WORKFLOW_KEY,
} from "../model";
import { operationSystem, participantSystem } from "../provenance";
import { CS_WIKI, EXT_PAGE } from "../wiki/model";
import { capacityUrl, rosterSystem } from "../wiki/membership";
import { EXT_ACTION } from "../blocks/checklist";
import { EXT_PROP } from "../blocks/properties";
import { TRACK_EVENT, TRACK_LEAD } from "../connectathon/model";

export type View = {
  name: string;
  title: string;
  description: string;
  resource: string;
  history?: boolean;
  where?: string;
  forEach?: string;
  columns: Record<string, string>;
  child?: Record<string, string>;
};

const ext = (url: string) => `extension('${url}')`;
const value = (url: string) => ext(url) + ".value";
const ref = (url: string) => value(url) + ".reference";
const identifier = (system: string) => `identifier.where(system='${system}').value`;
const code = (element: string, system: string) => `${element}.coding.where(system='${system}').code`;
const tr = ext(EXT.transitionRecord);
const currentField=(key:string)=>`${ext(EXT.issueField)}.where(extension('key').value='${key}').extension('value').value`;
const issue = { resource: "Task", where: identifier(SYS_ISSUE_KEY) + ".exists()" };
const published = {
  resource: "Composition",
  where: `(status='final' or status='amended') and ${ext(
    EXT_PAGE.draftOf
  )}.empty() and type.coding.where(system='${CS_WIKI}' and (code='wiki-page' or code='wiki-template')).exists() and category.coding.where(system='${CS_WIKI}' and code='archived').empty()`,
};
// The importer writes a single bounded leading comment. Emit only fixed
// categories from it. Never export the original hint, author or page text.
const hint = `section.first().extension('${EXT_PAGE.markdown}').value.first().substring(0,1500)`;
const prefix = "^<!-- Ported from Confluence [^>]*[.] Port: ";
const mark = (pattern: string) => `${hint}.matches('${prefix}${pattern}')`;
const completed = "(status='completed' or status='amended')";
const links = { forEach: ext(EXT.link), child: { relation: value("type"), target: ref("target") } };
const basic = (system: string) => ({ resource: "Basic", where: identifier(system) + ".exists()" });

// Only structured, non-prose fields from the HL7 tracker mapping are eligible.
// In particular, resolution descriptions, requestors, URLs and free-form notes stay out.
const hl7Fields = [
  "workgroup",
  "specification",
  "raisedinversion",
  "appliedforversion",
  "relatedartifacts",
  "scheduling",
  "selectedballot",
  "grouping",
  "changecategory",
  "changeimpact",
  "proposaltype",
  "osgvoterrequirementmet",
];
const allowedKeys = hl7Fields.map((k) => "'" + k + "'").join(" | ");
const answer = (name: string) => `item.where(linkId='${name}').answer.value`;
const formBase = NS + "/Questionnaire/";
const form = { resource: "Questionnaire", where: "(status='active' or status='retired')" };
const wgm = `questionnaire.startsWith('${formBase}wgm-') and questionnaire.endsWith('|1')`;
const ballot = `questionnaire.startsWith('${formBase}ballot-')`;
const signup = `questionnaire.startsWith('${formBase}') and questionnaire.contains('-participation|')`;
const ballotAction = code("activity", NS + "/CodeSystem/jira-link-change");
const ballotKey = "entity.where(what.identifier.system='https://jira.hl7.org/browse').what.identifier.value";
const jiraChange = "entity.where(what.identifier.system='https://jira.hl7.org/changelog').what.identifier.value";
const jiraMove = code("activity", "https://jira.hl7.org/status");
const jiraField = code("activity", "https://jira.hl7.org/customfield");
const pageInput = `input.where(type.coding.where(system='${NS}/CodeSystem/task-input' and code='submitted-page').exists())`;

export const views: View[] = [
  {
    name: "issues",
    title: "Issues",
    ...issue,
    description:
      "One current issue per Task. The optional responsible_unit references an Organization. The workgroup column holds a Group only for legacy issues. Assignments reflect the current snapshot. State is the workflow code. Resolution can be a proposal on open issues. Resolved is Task completion, not necessarily the decision date. Flags describe current fields without requesters or free text.",
    columns: {
      id: "id",
      issue_key: identifier(SYS_ISSUE_KEY),
      title: "description",
      tracker: ref(EXT.issueTracker),
      responsible_unit: ref(COMMUNITY.responsibleUnit),
      workgroup: ref(EXT.issueSpace),
      state: code("businessStatus", CS_STATE),
      task_status: "status",
      issue_type: code("code", CS_ISSUE_TYPE),
      resolution: code("statusReason", CS_RESOLUTION),
      priority: "priority",
      parent: "partOf.first().reference",
      assignee: "owner.reference",
      reporter: "requester.reference",
      created: "authoredOn",
      updated: "lastModified",
      resolved: "executionPeriod.end",
      due: "restriction.period.end",
      in_person_requested: currentField("requestinperson")+".exists()",
      disposition_text_present: currentField("resolutiondescription")+".exists()",
      vote_record_present: currentField("resolutionvote")+".exists()",
      vote_date: currentField("votedate")+".first()",
    },
  },
  {
    name: "transitions",
    title: "Workflow history",
    resource: "QuestionnaireResponse",
    description:
      "One recorded issue action, including actions that leave state unchanged. Authored is the event time. Replay can include reconstructed steps.",
    where: `${completed} and ${tr}.exists() and subject.reference.startsWith('Task/')`,
    columns: {
      id: "id",
      issue: "subject.reference",
      workflow: tr + "." + ref("workflow"),
      action: tr + "." + value("code"),
      from_state: tr + "." + value("from"),
      to_state: tr + "." + value("to"),
      authored: "authored",
      actor: "author.reference",
      jira_replay: "id.startsWith('jr-')",
      inferred: `id.startsWith('jr-') and item.where(linkId='note').answer.value.where(matches('^(Synthesised from the HL7 Jira snapshot|Bridging Jira.s move|Jira created this issue in )')).exists()`,
      questionnaire: "questionnaire",
    },
  },
  {
    name: "pages",
    title: "Pages and templates",
    ...published,
    description:
      "One published, unarchived page or template. Parent links describe the page tree. Meeting date covers structured minutes only.",
    columns: {
      id: "id",
      version_id: "meta.versionId",
      title: "title",
      space: "subject.reference",
      parent: ref(EXT_PAGE.parent),
      page_type: code("type", CS_WIKI),
      space_home: `category.coding.where(system='${CS_WIKI}' and code='home').exists()`,
      updated: "date",
      template_version: value(EXT_PAGE.fromTemplate),
      meeting_date: "event.first().period.start",
      meeting_zone: value(EXT_PAGE.meetingZone),
      track_event: ref(TRACK_EVENT),
    },
  },
  {
    name: "page_imports",
    title: "Confluence import quality",
    ...published,
    description: "One currently published Confluence page retaining its conversion note. Grades describe original conversion, not later edits. Flags cover visible notes only. The importer caps long notes, so flagged counts are lower bounds.",
    where: `${published.where} and id.startsWith('cf-') and ${mark("(exact|approximate|lossy|dropped)")} `.trim(),
    columns: {
      page_id: "id",
      grade: `iif(${mark("exact")}, 'exact', iif(${mark("approximate")}, 'approximate', iif(${mark("lossy")}, 'lossy', 'dropped')))`,
      linked_image: mark("[^>]*image:link-only"),
      missing_media: mark("[^>]*(image:missing|attachment:missing|image:unknown-source)"),
      jira_fallback: mark("[^>]*macro:jira-query( ×[0-9]+)? [(]lossy[)]"),
    },
  },
  {
    name: "issue_labels",
    title: "Issue labels",
    ...issue,
    description: "One label assignment. Combine with the workgroup and dates to interpret reused labels.",
    columns: { issue_id: "id" },
    forEach: ext(EXT.label),
    child: { label: "value.code" },
  },
  {
    name: "issue_links",
    title: "Issue relationships",
    ...issue,
    ...links,
    description: "One explicit outgoing link. The parent reference lives on issues.",
    columns: { issue_id: "id" },
  },
  {
    name: "page_labels",
    title: "Page labels",
    ...published,
    description:
      "One lower-case label token from the Labels property, limited to letters, digits, dots, underscores and dashes.",
    columns: { page_id: "id" },
    forEach: `${ext(
      EXT_PROP
    )}.where(extension('key').value='labels').extension('text').value.select(split(',')).select(trim().lower()).where(matches('^[a-z0-9_.-]{1,128}$'))`,
    child: { label: "$this" },
  },
  {
    name: "page_links",
    title: "Page references",
    ...published,
    ...links,
    description:
      "One resolved outgoing reference recorded on a published page. Includes transclusions and named resources.",
    columns: { page_id: "id" },
  },
  {
    name: "page_actions",
    title: "Action items",
    ...published,
    description:
      "One checklist item recorded on a page. Count outstanding assignments without exporting the item text.",
    columns: { page_id: "id" },
    forEach: ext(EXT_ACTION),
    child: { action_id: value("id"), owner: ref("owner"), due: value("due"), done: value("done") },
  },
  {
    name: "page_properties",
    title: "Page property usage",
    ...published,
    description:
      "One property per page with its declared type and number of typed values. No prose or property values.",
    columns: { page_id: "id" },
    forEach: ext(EXT_PROP),
    child: {
      property_key: value("key"),
      property_type: value("type"),
      value_count: ext("value") + ".count()",
      has_problem: ext("problem") + ".exists()",
    },
  },
  {
    name: "comments",
    title: "Discussion activity",
    resource: "Communication",
    description: "One completed page or issue discussion entry, including replies. No message text.",
    where:
      "status='completed' and (partOf.first().reference.startsWith('Task/') or partOf.first().reference.startsWith('Composition/'))",
    columns: {
      id: "id",
      about: "partOf.first().reference",
      author: "sender.reference",
      sent: "sent",
      reply_to: "inResponseTo.first().reference",
      thread_action: `category.coding.where(system='${CS_WIKI}' and (code='thread-resolved' or code='thread-reopened')).first().code`,
      inline_quote: ext(NS + "/StructureDefinition/comment-quote") + ".exists()",
    },
  },
  {
    name: "units",
    title: "Community groups",
    resource: "Organization",
    where: "type.coding.where(system='" + COMMUNITY.unitKind + "').exists()",
    description: "One public Community organization per row. Join issues.responsible_unit to its Organization reference. A group's home space is independent of issue responsibility.",
    columns: { id: "id", title: "name", kind: "type.coding.where(system='" + COMMUNITY.unitKind + "').code" },
  },
  {
    name: "spaces",
    title: "Spaces",
    resource: "Group",
    where: identifier(SYS_SPACE_KEY) + ".exists()",
    description: "One workspace Group per space. A space can use multiple trackers.",
    columns: { id: "id", space_key: identifier(SYS_SPACE_KEY), title: "name" },
  },
  {
    name: "space_trackers",
    title: "Trackers by space",
    resource: "Group",
    where: identifier(SYS_SPACE_KEY) + ".exists()",
    description: "One legacy tracker link on a space. Use issues.responsible_unit for Community issue ownership.",
    columns: { space_id: "id" },
    forEach: ext(EXT.spaceTracker),
    child: { tracker: "value.reference" },
  },
  {
    name: "membership",
    title: "Membership terms",
    resource: "Group",
    where: identifier(rosterSystem) + ".exists()",
    description:
      "One appointment on an explicit roster, with inclusive end date. These terms do not establish attendance or tracker permissions.",
    columns: { space_id: identifier(rosterSystem) },
    forEach: "member",
    child: { person: "entity.reference", role: value(capacityUrl), starts: "period.start", ends: "period.end" },
  },
  {
    name: "trackers",
    title: "Trackers",
    ...basic(SYS_TRACKER_KEY),
    description: "One tracker and its current shared workflow and field set.",
    columns: {
      id: "id",
      tracker_key: identifier(SYS_TRACKER_KEY),
      title: "code.text",
      workflow: ref(EXT.trackerWorkflow),
      field_set: ref(EXT.trackerFieldSet),
    },
  },
  {
    name: "workflows",
    title: "Workflows",
    ...basic(SYS_WORKFLOW_KEY),
    description: "One current workflow definition. Historical transition records can refer to retired definitions.",
    columns: { id: "id", workflow_key: identifier(SYS_WORKFLOW_KEY), title: "code.text" },
  },
  {
    name: "workflow_states",
    title: "Workflow states",
    ...basic(SYS_WORKFLOW_KEY),
    description: "One state per workflow, including its category and corresponding FHIR Task status.",
    columns: { workflow_id: "id" },
    forEach: ext(EXT.workflowState),
    child: {
      state: value("code"),
      title: value("name"),
      category: value("category"),
      task_status: value("taskStatus"),
    },
  },
  {
    name: "workflow_actions",
    title: "Workflow actions",
    ...basic(SYS_WORKFLOW_KEY),
    description:
      "One configured action per workflow. Permission to perform it also depends on source state, issue and actor.",
    columns: { workflow_id: "id" },
    forEach: ext(EXT.workflowTransition),
    child: {
      action: value("code"),
      title: value("name"),
      to_state: value("to"),
      role: value("who"),
      questionnaire: value("form"),
      resolution: value("resolution"),
    },
  },
  {
    name: "field_definitions",
    title: "Custom field definitions",
    ...basic(SYS_FIELD_SET_KEY),
    description: "One custom field definition in a field set. Join to a tracker using its field_set reference.",
    columns: { field_set_id: "id" },
    forEach: ext(EXT.fieldSetField),
    child: { field_key: value("key"), title: value("name"), field_type: value("type"), repeating: value("multiple") },
  },
  {
    name: "issue_fields",
    title: "HL7 issue fields",
    ...issue,
    description:
      "One value of a selected structured HL7 field, including specification, workgroup, artifact, version, scheduling and selected ballot. Values can repeat.",
    columns: { issue_id: "id" },
    forEach: `${ext(EXT.issueField)}.where(extension('key').value in (${allowedKeys}))`,
    child: { field_key: value("key"), field_value: value("value") + ".ofType(string)" },
  },
  {
    name: "submitted_pages",
    title: "Submitted revisions",
    ...issue,
    description:
      "One exact page revision submitted with a workflow issue. The version reference is preserved even when the page subsequently changes.",
    columns: { issue_id: "id", page: "focus.reference" },
    forEach: pageInput,
    child: { page_version: "value" },
  },
  {
    name: "issue_votes",
    title: "Workgroup vote tallies",
    resource: "QuestionnaireResponse",
    description:
      "One structured tally recorded in an issue transition. A single motion can affect several issues. Unparsed vote text is excluded.",
    where: `${completed} and ${tr}.exists() and subject.reference.startsWith('Task/')`,
    columns: { transition_id: "id", issue: "subject.reference", authored: "authored" },
    forEach: "item.where(linkId='vote' and item.where(linkId='votefor').answer.exists())",
    child: {
      votes_for: answer("votefor"),
      votes_against: answer("voteagainst"),
      abstentions: answer("voteabstain"),
      vote_date: answer("votedate"),
    },
  },
  {
    name: "page_versions",
    title: "Page versions",
    ...published,
    history: true,
    description:
      "One retained, published Composition version for a currently public page or template. Includes structural edits. Earlier imported revisions may be unavailable.",
    columns: {
      page_id: "id",
      version_id: "meta.versionId",
      space: "subject.reference",
      parent: ref(EXT_PAGE.parent),
      updated: "date",
      stored: "meta.lastUpdated",
      published: "attester.where(mode='official').first().time",
      author_count: "author.count()",
    },
  },
  {
    name: "track_leads",
    title: "Connectathon track leads",
    ...published,
    description: "One recorded lead reference on a track page. Leads named only in prose are not counted.",
    columns: { track_id: "id", event: ref(TRACK_EVENT) },
    forEach: ext(TRACK_LEAD),
    child: { lead: "value.reference" },
  },
  {
    name: "track_participation",
    title: "Connectathon sign-ups",
    resource: "QuestionnaireResponse",
    description:
      "One submitted participation response per system. A participant may register multiple systems. Contact details and endpoints are excluded.",
    where: `${completed} and ${signup}`,
    columns: {
      id: "id",
      track: "subject.reference",
      questionnaire: "questionnaire",
      participant: "author.reference",
      authored: "authored",
      example: answer("example"),
      role_count: "item.where(linkId='roles').answer.count()",
    },
  },
  {
    name: "forms",
    title: "Published forms",
    ...form,
    description:
      "One active or retired Questionnaire version. Compare URL and version with questionnaire on responses.",
    columns: {
      id: "id",
      title: "title",
      canonical_url: "url",
      form_version: "version",
      status: "status",
      workflow: ref(NS + "/StructureDefinition/form-workflow"),
      role: value(NS + "/StructureDefinition/connectathon-form"),
      starts: "effectivePeriod.start",
      ends: "effectivePeriod.end",
    },
  },
  {
    name: "form_spaces",
    title: "Form scope",
    ...form,
    description: "One space attached to an active or retired Questionnaire. A form may be reused across spaces.",
    columns: { form_id: "id" },
    forEach: "useContext.where(code.code='workflow' and value.reference.startsWith('Group/'))",
    child: { space: "value.reference" },
  },
  {
    name: "form_responses",
    title: "Form submissions",
    resource: "QuestionnaireResponse",
    description:
      "One completed or amended standalone form response with any linked request or resulting issue. No answers or respondents. Workflow, attendance and ballot records have dedicated tables.",
    where: `${completed} and ${tr}.empty() and (${ballot}).not() and (${wgm}).not() and questionnaire!='${formBase}stoke-attendance-v1|1'`,
    columns: {
      id: "id",
      questionnaire: "questionnaire",
      status: "status",
      authored: "authored",
      request: ref(NS + "/StructureDefinition/form-request"),
      issue: ref(NS + "/StructureDefinition/response-issue"),
    },
  },
  {
    name: "attendance_snapshots",
    title: "Attendance in current minutes",
    ...published,
    description:
      "One published attendance roll linked to the current page revision. Join to attendance by roll reference to omit superseded rolls.",
    columns: { page_id: "id", version_id: "meta.versionId" },
    forEach: "repeat(section).entry.where(reference.startsWith('QuestionnaireResponse/roll-'))",
    child: { roll: "reference" },
  },
  {
    name: "attendance",
    title: "Minutes attendance",
    resource: "QuestionnaireResponse",
    description:
      "One anonymous participant row per published attendance snapshot. Role and mark reflect recorded minutes. Join attendance_snapshots for the current record.",
    where: `${completed} and questionnaire='${formBase}stoke-attendance-v1|1' and subject.reference.startsWith('Composition/')`,
    columns: { roll_id: "id", page: "subject.reference", authored: "authored", quorum: answer("decision") + ".code" },
    forEach: "item.where(linkId='participant')",
    child: { role: answer("role") + ".code", mark: answer("mark") + ".code" },
  },
  {
    name: "wgm_sessions",
    title: "WGM sessions",
    ...form,
    description:
      "One session in a workgroup schedule. Session identifiers encode the day and quarter within that schedule.",
    where: `${form.where} and url.startsWith('${formBase}wgm-')`,
    columns: {
      form_id: "id",
      schedule: "url & '|' & version",
      space: "useContext.where(code.code='workflow').first().value.reference",
    },
    forEach: "item.where(type='group')",
    child: { session_id: "linkId", title: "text" },
  },
  {
    name: "wgm_attendance",
    title: "WGM attendance",
    resource: "QuestionnaireResponse",
    description:
      "One recorded mark per person and session on a live workgroup roll, without participant identifiers. Split quarters can have multiple marks across groups. Missing marks do not mean absence.",
    where: `(status='in-progress' or ${completed}) and ${wgm}`,
    columns: { schedule: "questionnaire" },
    forEach: "item",
    child: { session_id: "linkId", mark: `item.answer.value.where(system='${NS}/CodeSystem/attendance-mark').code` },
  },
  {
    name: "issue_edits",
    title: "Issue edits",
    resource: "Provenance",
    description: "One single-target Task update receipt. The author reference is absent when no author is recorded or visible.",
    where: `target.count() = 1 and target.first().reference.startsWith('Task/') and activity.coding.where(system='${operationSystem}' and code='UPDATE').exists()`,
    columns: {
      id: "id",
      issue: "target.first().reference.replaceMatches('/_history/.*$', '')",
      revision: "target.first().reference",
      recorded: "recorded",
      actor: `agent.where(type.coding.where(system='${participantSystem}' and code='author').exists()).single().who.reference`,
    },
  },
  {
    name: "jira_moves",
    title: "Original Jira status changes",
    resource: "Provenance",
    description:
      "One preserved source change where replay needed extra steps or a different workflow. These are supporting records for transitions. Do not add the two counts together.",
    where: `${jiraMove}.exists() and ${jiraChange}.exists()`,
    columns: {
      id: "id",
      issue: "target.first().reference",
      recorded: "recorded",
      history_id: jiraChange,
      from_state: "entity.where(what.identifier.system='https://jira.hl7.org/status').what.identifier.value",
      to_state: jiraMove,
    },
  },
  {
    name: "jira_field_changes",
    title: "Scheduling and in-person request history",
    resource: "Provenance",
    description:
      "One recorded change to Scheduling (11401) or Request in-person (11000). Omits requesters and old and new text.",
    where: `${jiraField} in ('11401' | '11000') and ${jiraChange}.exists()`,
    columns: {
      id: "id",
      issue: "target.first().reference",
      recorded: "recorded",
      history_id: jiraChange,
      field_code: jiraField,
    },
  },
  {
    name: "ballot_links",
    title: "Imported ballot links",
    resource: "Provenance",
    description:
      "One Jira ballot link addition or removal. These events establish neither current links nor voting positions.",
    where: `${ballotAction} in ('add' | 'remove') and ${ballotKey}.startsWith('BALLOT-')`,
    columns: {
      id: "id",
      issue: "target.first().reference",
      recorded: "recorded",
      action: ballotAction,
      ballot_key: ballotKey,
      history_id: jiraChange,
    },
  },
  {
    name: "ballot_rounds",
    title: "Ballot rounds",
    ...form,
    description: "One Stoke ballot round, separate from the historical Jira link events.",
    where: `${form.where} and url.startsWith('${formBase}ballot-')`,
    columns: {
      id: "id",
      round_ref: "url & '|' & version",
      title: "title",
      phase: `code.where(system='${NS}/CodeSystem/ballot').code`,
      opens: "effectivePeriod.start",
      closes: "effectivePeriod.end",
    },
  },
  {
    name: "ballot_feedback",
    title: "Ballot feedback references",
    resource: "QuestionnaireResponse",
    description:
      "One referenced feedback revision per submission. Count closing snapshots separately from live links. Positions and voter identifiers are excluded.",
    where: `${completed} and ${ballot}`,
    columns: { round_ref: "questionnaire", at_close: "id.endsWith('-close')" },
    forEach: "item.where(linkId='comment')",
    child: { issue: answer("issue") + ".reference", revision: answer("revision") },
  },
];
