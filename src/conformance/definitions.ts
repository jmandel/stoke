import { collectionCode, collectionProfile, collectionResponseProfile, collectionReferenceUrl } from "../forms/collection";
import { collectionOperations, operations } from "./operations";
import {
  CREDITED_AUTHOR, CS_ISSUE_TYPE, CS_KIND, CS_LABEL, CS_LINK_TYPE, CS_RESOLUTION, CS_STATE, EXT, FIELD_TYPES, NS,
  CS_TRANSITION, PROFILE_FIELD_SET, PROFILE_ISSUE, PROFILE_TRACKER, PROFILE_WORKFLOW, ROLES, SYS_FIELD_SET_KEY, SYS_ISSUE_KEY, SYS_SOURCE, SYS_TRACKER_KEY, SYS_WORKFLOW_KEY,
  type Workflow,
} from "../model";
import { CS_LAUNCH } from "../workflow/forms";
import { PIN } from "../preferenceModel";
import { TRACK_EVENT, TRACK_LEAD, CAT_EXT_GROUP, CS_SPACE_KIND } from "../connectathon/model";
import { CAT_EXT } from "../connectathon/questionnaires";
import { EXT_FORM } from "../forms/model";
import { capacityUrl,capacities } from "../wiki/membership";
import { selectors } from "../wiki/threads";
import { CS_WIKI, EXT_PAGE, SECTION_CODES } from "../wiki/model";
import { ISSUE_FIELDS } from "../forms/extract";
import { AGENT_TOKEN_KIND, AUTH_METHODS, CS_AUTH_METHOD, CS_DEVICE_TYPE, EXT_AGENT, EXT_AUTH_METHOD } from "../agent/model";
import { CS_CHANNEL_TYPE, EXT_SUB, TOPICS, topicBasic } from "../live/topics";
import { CS_PRESENCE, PRESENCE_CONCEPTS } from "../live/presence";
import { CS_DOC, DOC_CONCEPTS } from "../live/doc";
import { communityExtensions } from "../community/contract";
import { SEARCH_PARAMS, searchParameter } from "./search-params";
import { MEETING_EXT } from "../meetings/model";
import { EXT_PROP, PROP_TYPES } from "../blocks/properties";
import { EXT_ACTION } from "../blocks/checklist";
import { EXT_MENTION } from "../blocks/model";

import { attendanceQuestionnaire } from "../wiki/attendance-fhir";

/** The issue fields a form's answers can fill (form-creates-issue, field.target). */
const CS_ISSUE_FIELD = `${NS}/CodeSystem/issue-field`;
/** Connectathon: a Group member's role in the space (member-role), and what a connectathon form is (connectathon-form). */
const CS_ROSTER = NS+"/CodeSystem/roster-capacity";
const CS_MEMBER_ROLE = `${NS}/CodeSystem/member-role`;
const CS_FORM_ROLE = `${NS}/CodeSystem/connectathon-form`;
const DATE = "2026-12-11";
const PUBLISHER = "Stoke";

/** Shared by the R4 publisher and the read-only reference. */
export function definitions(workflowsOnServer: Workflow[], {wikiOnly=false,workflowsOnly=false,labelsInUse=new Set<string>()}={}) {
  const idOf = (url: string) => url.split("/").pop()!;
  const pascal = (id: string) => id.replace(/(^|[-_ ])(\w)/g, (_, __, c) => c.toUpperCase());
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const common = (url: string, title: string, description: string) => ({
    text: { status: "generated", div: `<div xmlns="http://www.w3.org/1999/xhtml"><p><b>${esc(title)}</b></p><p>${esc(description)}</p></div>` },
    id: idOf(url), url, version: "1.0.0", name: pascal(idOf(url)), title, status: "active",
    experimental: false, date: DATE, publisher: PUBLISHER, description,
  });

  // ---- CodeSystems and their ValueSets ----
  interface Code { code: string; display: string; definition?: string; property?: any[] }
  function codeSystem(url: string, title: string, description: string, concept: Code[], extra: any = {}) {
    return { resourceType: "CodeSystem", ...common(url, title, description), caseSensitive: true, valueSet: url.replace("/CodeSystem/", "/ValueSet/"), content: "complete", count: concept.length, concept: concept.length ? concept : undefined, ...extra };
  }
  function valueSet(cs: any) {
    return {
      resourceType: "ValueSet", ...common(cs.valueSet, cs.title, `All codes from the ${cs.title} code system.`),
      compose: { include: [{ system: cs.url }] },
    };
  }

  const LINK_TYPES: Code[] = [
    { code: "blocks", display: "blocks", definition: "This issue must be finished before the target can be." },
    { code: "is blocked by", display: "is blocked by", definition: "The target must be finished before this issue can be." },
    { code: "relates to", display: "relates to", definition: "The issues are related, with no ordering." },
    { code: "duplicates", display: "duplicates", definition: "This issue reports the same thing as the target." },
    // On wiki pages (src/blocks/stamp.ts): references in the page's Markdown, resolved by the proxy.
    { code: "transcludes", display: "transcludes", definition: "On a page: ![[Page]] or ![[Page#Section]] shows the target page's section here; text is the reference as written." },
    { code: "links to", display: "links to", definition: "On a page: [[Page]] links to the target page; text is the reference as written." },
    { code: "names", display: "names", definition: "On a page: a live list names the target template or form by its title (text); the id keeps the list working after a rename." },
  ];

  // Workflow states, resolutions, issue types and transitions belong to each workflow (a Basic with code
  // workflow, shared by trackers), so their code systems are fragments: they list the codes of the
  // workflows on the server when this script last ran; a workflow may add more.
  /** Each code once, with its display and which workflows use it. */
  function trackerCodes<T extends { code: string; name: string }>(pick: (t: Workflow) => T[], extra: (x: T) => Partial<Code> = () => ({})): Code[] {
    const by = new Map<string, { x: T; keys: string[] }>();
    for (const t of workflowsOnServer) for (const x of pick(t)) { const e = by.get(x.code); if (e) { if (!e.keys.includes(t.key)) e.keys.push(t.key); } else by.set(x.code, { x, keys: [t.key] }); }
    return [...by.values()].map(({ x, keys }) => ({ code: x.code, display: x.name, definition: `${x.name} (workflows: ${keys.join(", ")})`, ...extra(x) }));
  }
  const fragment = (cs: any) => ({ ...cs, content: "fragment" });

  // Derive these systems directly from the coded options used by the R4 form.
  const attendanceSystems = attendanceQuestionnaire.item
    .flatMap(i => "item" in i ? i.item : [i])
    .flatMap(i => {
      if (!("answerOption" in i) || !Array.isArray(i.answerOption) || !i.answerOption.length) return [];
      const options: {system:string,code:string,display:string}[] = i.answerOption.map(o => o.valueCoding);
      return [codeSystem(options[0].system, i.text, "Choices for " + i.text + " on the meeting attendance form.",
        options.map(({code, display}) => ({code, display})))];
    });
  const collectionSystems = [
    codeSystem(NS + "/CodeSystem/collection-status", "Form collection status", "Configured status before evaluating the opening period.", [
      { code: "open", display: "Open during the collection period" },
      { code: "closed", display: "Closed" },
      { code: "archived", display: "Archived" },
    ]),
    codeSystem(NS + "/CodeSystem/collection-submit", "New responses", "Who can submit while the collection is open.", [
      { code: "signed-in-readers", display: "Signed-in readers of the home page" },
      { code: "disabled", display: "No new responses" },
    ]),
    codeSystem(NS + "/CodeSystem/collection-amend", "Response amendments", "Who can amend responses while the collection is open.", [
      { code: "editors", display: "Editors of the original page can save shared documents" },
      { code: "author", display: "Response author" },
      { code: "disabled", display: "No amendments" },
    ]),
    codeSystem(NS + "/CodeSystem/collection-visibility", "Response visibility", "Who can read responses to this collection.", [
      { code: "readers", display: "Readers of the home page" },
      { code: "private", display: "Response author and collection managers" },
    ]),
  ];
  const codeSystems = [
    ...collectionSystems,
    ...attendanceSystems,
    // Spaces were Basic resources with code "project" until Dec 2026; they are Groups now.
    codeSystem(CS_KIND, "Kind of Basic resource", "What a Basic resource represents in Stoke, in Basic.code.", [
      { code: collectionCode.code, display: "Form collection", definition: "A versioned form on a published wiki page, with submission, amendment and response access policies." },
      { code: "workspace-preferences", display: "Workspace preferences", definition: "Personal settings for the practitioner in Basic.author." },
      { code: "sprint", display: "Sprint", definition: "A sprint: subject is the space's Group; extensions hold its state, period and goal." },
      { code: "filter", display: "Saved filter", definition: "A saved search: code.text is its name, author its owner, and the query extension its query text." },
      { code: "tracker", display: "Tracker", definition: "A tracker (what Jira calls a project): identifier is its key prefix (issue keys are <prefix>-<n>), code.text its name; extensions hold the key counter, the workflow and field set it uses, and for a mirror its source. Issues name it with issue-tracker; spaces list the ones they use with space-tracker." },
      { code: "workflow", display: "Workflow", definition: "A workflow, shared by trackers: identifier is its key, code.text its name; extensions hold its states (category, Task.status, board column), resolutions, issue types, transitions (each with its from-states, to-state, who may make it and its form, a Questionnaire) and the fields only transitions change." },
      { code: "field-set", display: "Field set", definition: "A list of custom field definitions (key, name, type, multiple, options), shared by trackers. Issue values are issue-field extensions on the Task; a transition form's item fills field <key> with definition <base>/field/<key>." },
    ]),
    fragment(codeSystem(CS_ISSUE_TYPE, "Issue type", "Issue types, in Task.code. Each workflow lists the types it takes (workflow-type); this fragment lists those of the trackers on the server. Stoke's own trackers have epic, story, task, bug, improvement, subtask, decision (an open question to settle; Done means decided) and fill-form (a form request: Task.input holds the form's canonical, Task.owner the person asked).",
      trackerCodes((t) => t.types))),
    fragment(codeSystem(CS_RESOLUTION, "Resolution", "How an issue was resolved, in Task.statusReason. Each workflow lists its resolutions and the Task.status a done issue with each is written as (workflow-resolution).",
      trackerCodes((t) => t.resolutions, (r) => ({ property: [{ code: "task-status", valueCode: r.taskStatus }] })),
      { property: [{ code: "task-status", uri: "http://hl7.org/fhir/task-status", description: "Task.status written with this resolution", type: "code" }] })),
    // Connectathon (docs/connectathon-design.md).
    codeSystem(CS_SPACE_KIND, "Space kind", "What kind of space a Group is, in Group.code. A space without this code is an ordinary project space.", [
      { code: "event", display: "Connectathon event", definition: "A connectathon event: its landing page is a response to the Event page form (subject = the Group); its tracks point at it with part-of-event." },
      { code: "track", display: "Connectathon track", definition: "A connectathon track: part-of-event names its event; its landing page is a response to the Track page form (subject = the Group)." },
    ]),
    codeSystem(CS_ROSTER,"Roster capacity","Capacity during a recorded membership term.",Object.entries(capacities).map(([code,display])=>({code,display,definition:display+" during the specified term."}))),
    codeSystem(CS_MEMBER_ROLE, "Space member role", "A member's role in a space, in the member-role extension on Group.member.", [
      { code: "lead", display: "Lead", definition: "Leads the space (a connectathon track lead)." },
    ]),
    codeSystem(CS_FORM_ROLE, "Connectathon form", "What a Questionnaire is in the connectathon model, in the connectathon-form extension. The Stoke proxy applies per-role rules to their responses.", [
      { code: "participation", display: "Participation", definition: "A track's sign-up form: one response per participating system; only its author may change it. Its choices are the roles and scenarios on the track page, and the proxy rewrites it when that page is published." },
    ]),
    codeSystem(CS_WIKI, "Wiki page codes", "Codes for wiki pages (Composition): the page type (Composition.type), the home-page category (Composition.category) and the coded sections (Composition.section.code).", [
      { code: "thread-resolved", display: "Resolved", definition: "A resolution reply or a comment already resolved when imported." },
      { code: "thread-reopened", display: "Reopened", definition: "A reply reopening a thread." },
      { code: "thread-unplaced", display: "Detached at source", definition: "The source comment had already lost its passage." },
      { code: "archived", display: "Archived", definition: "Composition.category for a published page in an archived branch." },
      { code: "wiki-page", display: "Wiki page", definition: "Composition.type: a page in a space (subject = the space Group)." },
      { code: "wiki-template", display: "Wiki page template", definition: "Composition.type: a page that new pages in the space start from (a copy; the new page's from-template names the version)." },
      { code: "home", display: "Space home page", definition: "Composition.category: the landing page of its space (a Connectathon event or track)." },
      ...(Object.entries(SECTION_CODES) as [string, string][]).map(([code, display]) => ({ code, display, definition: `Composition.section.code: ${display}.` })),
    ]),
    codeSystem(CS_ISSUE_FIELD, "Issue field", "Issue fields a form's answers can fill (the target part of the form-creates-issue extension).",
      ISSUE_FIELDS.map((f) => ({ code: f.id, display: f.name }))),
    fragment(codeSystem(CS_STATE, "Workflow state", "An issue's workflow state, in Task.businessStatus. Each workflow defines its states (workflow-state: code, name, category, the Task.status it is written as, its board column); this fragment lists those of the workflows on the server.",
      trackerCodes((t) => t.states, (s) => ({ property: [{ code: "task-status", valueCode: s.taskStatus }, { code: "category", valueCode: s.category }] })),
      { property: [
        { code: "task-status", uri: "http://hl7.org/fhir/task-status", description: "Task.status written with this state (a done state: its resolution's)", type: "code" },
        { code: "category", description: "Status category: new, indeterminate or done", type: "code" },
      ] })),
    codeSystem(CS_LINK_TYPE, "Issue link type", "How two issues are linked, in the type part of the issue-link extension.", LINK_TYPES),
  ];
  // Labels are free text that people type, so this code system is a fragment: it lists
  // the labels in use when this script last ran, and any other code is allowed too.
  const labelCs = {
    ...codeSystem(CS_LABEL, "Issue label", "Free-text labels on issues. Any code is allowed: this fragment lists the labels in use when it was last published. Search Task?label=… to find issues with a label.",
      [...labelsInUse].sort().map((code) => ({ code, display: code }))),
    content: "fragment",
  };

  // ---- extensions ----
  type Ctx = "Communication" | "Task" | "Basic" | "Group" | "Group.member" | "Practitioner" | "Questionnaire" | "Questionnaire.item" | "QuestionnaireResponse" | "QuestionnaireResponse.item" | "Composition" | "Composition.section" | "Composition.category";
  interface ExtDef { url: string; title: string; description: string; context: Ctx | Ctx[]; max: "1" | "*"; type: string; targets?: string[]; binding?: string }
  const collectionFields: ExtDef[] = [
    { url: NS + "/StructureDefinition/collection-title", title: "Collection title", description: "Display name for this collection.", context: "Basic", max: "1", type: "string" },
    { url: NS + "/StructureDefinition/collection-home", title: "Collection home", description: "The published page governing access to this collection.", context: "Basic", max: "1", type: "Reference", targets: ["Composition"] },
    { url: NS + "/StructureDefinition/collection-questionnaire", title: "Collection questionnaire", description: "The exact Questionnaire canonical including its version for new responses.", context: "Basic", max: "1", type: "canonical", targets: ["Questionnaire"] },
    { url: NS + "/StructureDefinition/collection-period", title: "Collection period", description: "Opening and closing instants. Either bound may be omitted.", context: "Basic", max: "1", type: "Period" },
    ...collectionSystems.map((cs): ExtDef => ({ url: cs.url.replace("/CodeSystem/", "/StructureDefinition/"), title: cs.title, description: cs.description, context: "Basic", max: "1", type: "code", binding: cs.url })),
  ];
  const responseField: ExtDef = { url: collectionReferenceUrl, title: "Form collection", description: "The Basic collection owning this response.", context: "QuestionnaireResponse", max: "1", type: "Reference", targets: [collectionProfile] };
  const defs: ExtDef[] = [
    ...collectionFields, responseField,
    { url: NS + "/StructureDefinition/structured-questionnaire", title: "Structured page questionnaire", description: "Questionnaire defining the fields of the page.", context: "Composition", max: "1", type: "Reference", targets: ["Questionnaire"] },
    { url: NS + "/StructureDefinition/structured-response", title: "Structured page answers", description: "Contained answers saved with this version of the page.", context: "Composition", max: "1", type: "Reference", targets: ["QuestionnaireResponse"] },
    { url: NS + "/StructureDefinition/structured-source", title: "Structured page source", description: "Original response used to create this structured page.", context: "Composition", max: "1", type: "Reference", targets: ["QuestionnaireResponse"] },
    { url: NS + "/StructureDefinition/structured-prose", title: "Page prose", description: "The answer is editable as rich text in the page.", context: "QuestionnaireResponse.item", max: "1", type: "boolean" },
    { url: EXT.sprint, title: "Sprint", description: "The sprint (a Basic with code sprint) the issue is planned into.", context: "Task", max: "1", type: "Reference", targets: ["Basic"] },
    { url: EXT.points, title: "Story points", description: "Estimate in story points.", context: "Task", max: "1", type: "decimal" },
    { url: EXT.rank, title: "Rank", description: "Order of the issue in the backlog and on the board; lower comes first. A decimal so an issue can be placed between two others without renumbering.", context: "Task", max: "1", type: "decimal" },
    { url: EXT.label, title: "Label", description: "A label on the issue. Repeats, one per label. Searchable as Task?label=.", context: "Task", max: "*", type: "Coding" },
    { url: EXT.involved, title: "Involved in the issue", description: "Someone who took part in the issue besides its assignee and reporter: who changed it, who commented on it, who was @-mentioned in a comment. One per person; stamped by the Stoke proxy. With owner and requester it is the involves SearchParameter (Task?involves=Practitioner/<id>).", context: "Task", max: "*", type: "Reference", targets: ["Practitioner"] },
    { url: EXT.modifiedBy, title: "Last modified by", description: "The Practitioner who saved this version. Stamped by the Stoke proxy on every write; the matching Provenance resource is the full audit record.", context: "Task", max: "1", type: "Reference", targets: ["Practitioner"] },
    // A space is a Group; its name is Group.name. The URLs say "project" because spaces began as projects.
    { url: EXT.projectDesc, title: "Space description", description: "Description of the space, in Markdown.", context: "Group", max: "1", type: "markdown" },
    { url: EXT.projectLead, title: "Space lead", description: "The space's lead.", context: "Group", max: "1", type: "Reference", targets: ["Practitioner"] },
    { url: EXT.projectColor, title: "Space colour", description: "CSS colour used for the space's avatar, e.g. #6E5DC6.", context: "Group", max: "1", type: "string" },
    { url: EXT.projectSource, title: "Space source", description: "Where the space's issues came from, e.g. a GitHub repository.", context: "Group", max: "1", type: "url" },
    // Trackers and spaces are separate: a tracker owns the key prefix and numbering, a space owns the issue.
    { url: EXT.issueTracker, title: "Issue tracker", description: "The tracker (a Basic with code tracker) the issue belongs to: its key prefix, workflow, resolutions, types and fields apply. Never changes. Searchable as Task?tracker=Basic/<id>.", context: "Task", max: "1", type: "Reference", targets: ["Basic"] },
    { url: EXT.sourceAttachmentUnavailable, title: "Unavailable source attachment", description: "True if the source issue had an attachment that was not included in this import. Absence gives no assurance about attachment coverage.", context: "Task", max: "1", type: "boolean" },
    { url: EXT.issueSpace, title: "Issue space", description: "The space (Group) that owns the issue. Changes when the issue moves to another space. Searchable as Task?space=Group/<id>.", context: "Task", max: "1", type: "Reference", targets: ["Group"] },
    { url: EXT.spaceTracker, title: "Space tracker", description: "A tracker the space uses, in order: the first is where new issues in the space go by default. A space's key is not an issue key prefix. Searchable as Group?tracker=Basic/<id>.", context: "Group", max: "*", type: "Reference", targets: ["Basic"] },
    { url: EXT.trackerCounter, title: "Tracker counter", description: "Number of the last issue key handed out; the next issue is <prefix>-(counter+1). Written only by the Stoke proxy, under If-Match, in the same transaction that creates the Task (or by a mirror's import).", context: "Basic", max: "1", type: "integer" },
    { url: EXT.trackerSource, title: "Tracker source", description: "Where a mirrored tracker comes from, e.g. https://jira.hl7.org/projects/FHIR.", context: "Basic", max: "1", type: "url" },
    { url: EXT.trackerWorkflow, title: "Tracker workflow", description: "The workflow (a Basic with code workflow) the tracker's issues follow; several trackers may share one.", context: "Basic", max: "1", type: "Reference", targets: ["Basic"] },
    { url: EXT.trackerFieldSet, title: "Tracker field set", description: "The field set (a Basic with code field-set) of the tracker's issues; several trackers may share one.", context: "Basic", max: "1", type: "Reference", targets: ["Basic"] },
    { url: EXT.workflowSource, title: "Workflow source", description: "Where a mirrored workflow comes from (https://jira.hl7.org/projects/FHIR): it is maintained by its import, and the proxy refuses other changes to it and its forms.", context: "Basic", max: "1", type: "url" },
    { url: EXT.workflowDescription, title: "Workflow description", description: "What the workflow is for, in Markdown.", context: "Basic", max: "1", type: "markdown" },
    { url: EXT.workflowPage, title: "Published page submission", description: "A new issue requires a specific published wiki revision as Task.input with its Composition as Task.focus.", context: "Basic", max: "1", type: "boolean" },
    { url: EXT.workflowLocked, title: "Workflow locked field", description: "A custom field (its key) that only the workflow's transitions change: a direct edit of it is refused. Repeats.", context: "Basic", max: "*", type: "code" },
    { url: EXT.fieldSetSource, title: "Field set source", description: "Where a mirrored field set comes from (https://jira.hl7.org): maintained by its import.", context: "Basic", max: "1", type: "url" },
    { url: EXT.fieldSetDescription, title: "Field set description", description: "What the field set is for, in Markdown.", context: "Basic", max: "1", type: "markdown" },
    { url: EXT_FORM.workflow, title: "Form of a workflow", description: "On a Questionnaire: the workflow (a Basic with code workflow) one of whose transitions it is the form of. Anyone who may change the workflow may change the form (a new version, same url).", context: "Questionnaire", max: "1", type: "Reference", targets: ["Basic"] },
    { url: EXT.trackerDescription, title: "Tracker description", description: "What the tracker is for, in Markdown.", context: "Basic", max: "1", type: "markdown" },
    { url: EXT.query, title: "Query", description: "The query text of a saved filter.", context: "Basic", max: "1", type: "string" },
    { url: EXT.githubLogin, title: "GitHub login", description: "The person's GitHub login, used for @mentions and the avatar.", context: "Practitioner", max: "1", type: "string" },
    // Forms (Questionnaire) and their responses.
    { url: EXT_FORM.owner, title: "Form owner", description: "The person who owns the form: only they may edit it, add a version or delete it. Stamped by the Stoke proxy when the form is created; Questionnaire.publisher holds their name.", context: "Questionnaire", max: "1", type: "Reference", targets: ["Practitioner"] },
    { url: EXT_FORM.public, title: "Public form", description: "true: anyone with the link may submit a response without an account. The proxy records such responses with author \"Anonymous\" and a Provenance.", context: "Questionnaire", max: "1", type: "boolean" },
    { url: EXT_FORM.responseIssue, title: "Issue created from this response", description: "The issue (Task) that submitting this response created, for a form with the form-creates-issue mapping. Written only by the Stoke proxy, in the same transaction that creates the Task.", context: "QuestionnaireResponse", max: "1", type: "Reference", targets: ["Task"] },
    { url: EXT_FORM.request, title: "Form request answered", description: "The form request (a Task with code fill-form) this response answers. R4 QuestionnaireResponse.basedOn allows only CarePlan and ServiceRequest, so the link to the Task is this extension. Submitting the response moves the Task to Done.", context: "QuestionnaireResponse", max: "1", type: "Reference", targets: ["Task"] },
    // Connectathon (docs/connectathon-design.md).
    { url: PIN, title:"Workspace pin",description:"A destination pinned to the personal home page.",context:"Basic",max:"*",type:"string" },
    { url: TRACK_EVENT,title:"Track event",description:"The event page of this track, independent of its location in the tree.",context:"Composition",max:"1",type:"Reference",targets:["Composition"] },
    { url: TRACK_LEAD,title:"Track lead",description:"A lead of the Connectathon track.",context:"Composition",max:"*",type:"Reference",targets:["Practitioner"] },
    { url: CAT_EXT_GROUP.partOfEvent, title: "Part of event", description: "On a track's Group: the event (a Group with space-kind event) the track belongs to.", context: "Group", max: "1", type: "Reference", targets: ["Group"] },
    { url: capacityUrl, title:"Roster capacity", description:"Capacity on a group meeting roster during member.period.", context:"Group.member",max:"1",type:"code",binding:CS_ROSTER },
    { url: CAT_EXT_GROUP.memberRole, title: "Member role", description: "A member's role in the space, e.g. lead for a connectathon track lead.", context: "Group.member", max: "*", type: "code", binding: CS_MEMBER_ROLE },
    { url: CAT_EXT_GROUP.organizationName, title: "Organization name", description: "The person's organization as written on the source page (a connectathon lead).", context: "Practitioner", max: "1", type: "string" },
    { url: CAT_EXT.formRole, title: "Connectathon form", description: "What this form is in the connectathon model: participation (a track's sign-up form). Responses to these forms follow per-role rules in the Stoke proxy.", context: "Questionnaire", max: "1", type: "code", binding: CS_FORM_ROLE },
    // wiki pages (src/wiki/model.ts)
    { url: EXT_PAGE.markdown, title: "Section Markdown", description: "The section's text as Markdown, the source the page is edited and rendered from. Composition.section.text is generated from it.", context: "Composition.section", max: "1", type: "markdown" },
    { url: EXT_PAGE.sectionDisplay, title: "Section display", description: "How a page shows the section: `aside` puts it in the page's side column (beside the main column on wide screens, after it on phones), written in Markdown as `## Title {aside}`; the section's title is the heading without the marker. Clients may ignore it and show the section in order.", context: "Composition.section", max: "1", type: "code" },
    { url: CREDITED_AUTHOR, title: "Credited author", description: "The person credited for an imported comment after review. Communication.sender remains the recorded sender and controls editing.", context: "Communication", max: "1", type: "Reference", targets: ["Practitioner"] },
    { url: selectors.version, title: "Comment edition", description: "The Composition history URI of the quoted text or a source URI for an imported selection.", context: "Communication", max: "1", type: "uri" },
    { url: selectors.marker, title: "Marked text", description: "Text inside the source marker at export when the page has changed since the original quote.", context: "Communication", max: "1", type: "string" },
    { url: selectors.exact, title: "Comment quote", description: "Exact rendered text selected by the commenter.", context: "Communication", max: "1", type: "string" },
    { url: selectors.prefix, title: "Quote prefix", description: "Rendered text immediately before the selection.", context: "Communication", max: "1", type: "string" },
    { url: selectors.suffix, title: "Quote suffix", description: "Rendered text immediately following the selection.", context: "Communication", max: "1", type: "string" },
    { url: EXT_PAGE.archiveRoot, title: "Archived branch root", description: "Reference from the archived category to the page that was archived together with its descendants.", context: "Composition.category", max: "1", type: "Reference", targets: ["Composition"] },
    { url: EXT_PAGE.parent, title: "Parent page", description: "The page this page sits under in its space's page tree.", context: "Composition", max: "1", type: "Reference", targets: ["Composition"] },
    { url: EXT_PAGE.order, title: "Page order", description: "The page's place among its siblings in the page tree; lower comes first.", context: "Composition", max: "1", type: "decimal" },
    { url: EXT_PAGE.draftOf, title: "Draft of", description: "On a page's shared draft (status preliminary, id <page id>-draft): the page it is a draft of. Publishing copies the draft into the page as its next version; the draft stays as the shared working copy.", context: "Composition", max: "1", type: "Reference", targets: ["Composition"] },
    { url: EXT_PAGE.lineage, title: "Co-editing lineage", description: "On a page's draft: the co-editing session (its CRDT lineage) that saved this version. Stamped by the Stoke proxy from the X-Stoke-Doc-Lineage header of a PUT and removed from any other write, so open editors can tell their session's own saves from outside changes they must merge.", context: "Composition", max: "1", type: "string" },
    { url: EXT_MENTION, title: "Page mention", description: "Someone @-mentioned in the page's Markdown. Derived by the Stoke proxy on every write; Composition?mentioned=Practitioner/<id>&status=final,amended finds the pages that mention them (the Inbox).", context: "Composition", max: "*", type: "Reference", targets: ["Practitioner"] },
    { url: EXT_PAGE.fromTemplate, title: "From template", description: "The template version a page was copied from, as Composition/<id>/_history/<version> (a uri, because HAPI drops the version from stored references). Later template edits do not change the page.", context: "Composition", max: "1", type: "uri" },
  ];
  const vsOf = (cs: string) => cs.replace("/CodeSystem/", "/ValueSet/");

  /** A complex extension: named parts, each a simple value or complex itself (slices on Extension.extension by url). */
  interface Part { name: string; short: string; min: number; max: "1" | "*"; type?: string; binding?: string; parts?: Part[] }
  function partsElements(id: string, path: string, parts: Part[]): any[] {
    const out: any[] = [{ id: `${id}.extension`, path: `${path}.extension`, slicing: { discriminator: [{ type: "value", path: "url" }], rules: "closed" } }];
    for (const p of parts) {
      const sid = `${id}.extension:${p.name}`, sp = `${path}.extension`;
      out.push({ id: sid, path: sp, sliceName: p.name, short: p.short, definition: p.short, min: p.min, max: p.max });
      if (p.parts) {
        out.push(...partsElements(sid, sp, p.parts));
        out.push({ id: `${sid}.url`, path: `${sp}.url`, fixedUri: p.name }, { id: `${sid}.value[x]`, path: `${sp}.value[x]`, max: "0" });
      } else {
        out.push(
          { id: `${sid}.extension`, path: `${sp}.extension`, max: "0" },
          { id: `${sid}.url`, path: `${sp}.url`, fixedUri: p.name },
          { id: `${sid}.value[x]`, path: `${sp}.value[x]`, min: 1, type: [{ code: p.type }], ...(p.binding ? { binding: { strength: "required", valueSet: vsOf(p.binding) } } : {}) },
        );
      }
    }
    return out;
  }

  function extensionSD(d: ExtDef) {
    const valueType: any = { code: d.type, ...(d.targets ? { targetProfile: d.targets.map((t) => t.startsWith(NS + "/") ? t : `http://hl7.org/fhir/StructureDefinition/${t}`) } : {}) };
    const element: any[] = [
      { id: "Extension", path: "Extension", short: d.title, definition: d.description, min: 0, max: d.max },
      { id: "Extension.extension", path: "Extension.extension", max: "0" },
      { id: "Extension.url", path: "Extension.url", fixedUri: d.url },
      {
        id: "Extension.value[x]", path: "Extension.value[x]", min: 1, type: [valueType],
        ...(d.binding ? { binding: { strength: "required", valueSet: vsOf(d.binding) } } : {}),
      },
    ];
    if (d.url === EXT.label) element.push(
      { id: "Extension.value[x].system", path: "Extension.value[x].system", min: 1, fixedUri: CS_LABEL },
      { id: "Extension.value[x].code", path: "Extension.value[x].code", min: 1 },
    );
    return sd(d.url, d.title, d.description, [d.context].flat().map((expression) => ({ type: "element", expression })), element);
  }

  function sd(url: string, title: string, description: string, context: any[], element: any[]) {
    return {
      resourceType: "StructureDefinition", ...common(url, title, description),
      fhirVersion: "4.0.1", kind: "complex-type", abstract: false, context,
      type: "Extension", baseDefinition: "http://hl7.org/fhir/StructureDefinition/Extension", derivation: "constraint",
      differential: { element },
    };
  }

  // issue-link is complex: one "type" part (code) and one "target" part (Reference to any resource).
  const linkSD = sd(EXT.link, "Issue link", "A link from this issue to another issue or to any other resource, such as a form (blocks, is blocked by, relates to, duplicates). Repeats, one per link. Stored on one side only; the other side finds it with Task?link-target= and shows the inverse. On a wiki page (Composition) the proxy stamps one per reference in the Markdown (transcludes, links to, names), with text = the reference as written; Composition?link-target= finds the pages that refer to a page, template or form.",
    [{ type: "element", expression: "Task" }, { type: "element", expression: "Composition" }], [
      { id: "Extension", path: "Extension", short: "Issue link", definition: "A link from this issue to another one.", min: 0, max: "*" },
      { id: "Extension.extension", path: "Extension.extension", slicing: { discriminator: [{ type: "value", path: "url" }], rules: "closed" }, min: 2 },
      { id: "Extension.extension:type", path: "Extension.extension", sliceName: "type", short: "Link type", definition: "How this issue relates to the target.", min: 1, max: "1" },
      { id: "Extension.extension:type.extension", path: "Extension.extension.extension", max: "0" },
      { id: "Extension.extension:type.url", path: "Extension.extension.url", fixedUri: "type" },
      { id: "Extension.extension:type.value[x]", path: "Extension.extension.value[x]", min: 1, type: [{ code: "code" }], binding: { strength: "required", valueSet: vsOf(CS_LINK_TYPE) } },
      { id: "Extension.extension:target", path: "Extension.extension", sliceName: "target", short: "Linked issue or resource", definition: "The other issue, or any other resource.", min: 1, max: "1" },
      { id: "Extension.extension:target.extension", path: "Extension.extension.extension", max: "0" },
      { id: "Extension.extension:target.url", path: "Extension.extension.url", fixedUri: "target" },
      { id: "Extension.extension:target.value[x]", path: "Extension.extension.value[x]", min: 1, type: [{ code: "Reference" }] },
      { id: "Extension.extension:text", path: "Extension.extension", sliceName: "text", short: "The reference as written (pages)", definition: "On a page: the title, Title#Section or name as written in the Markdown, so the page resolves it by id after a rename.", min: 0, max: "1" },
      { id: "Extension.extension:text.extension", path: "Extension.extension.extension", max: "0" },
      { id: "Extension.extension:text.url", path: "Extension.extension.url", fixedUri: "text" },
      { id: "Extension.extension:text.value[x]", path: "Extension.extension.value[x]", min: 1, type: [{ code: "string" }] },
      { id: "Extension.url", path: "Extension.url", fixedUri: EXT.link },
      { id: "Extension.value[x]", path: "Extension.value[x]", max: "0" },
    ]);

  // form-creates-issue: how a submitted response becomes an issue (src/forms/extract.ts reads it).
  const createsIssueSD = sd(EXT_FORM.createsIssue, "Form creates an issue", "Legacy unscoped workspaces only. The destination space must have exactly one tracker that accepts issues without a page. Each submitted response creates an issue (Task) in that tracker in the same transaction, with fields filled from answers, templates or fixed values.",
    [{ type: "element", expression: "Questionnaire" }], [
      { id: "Extension", path: "Extension", short: "Form creates an issue", definition: "How a submitted response becomes an issue.", min: 0, max: "1" },
      ...partsElements("Extension", "Extension", [
        { name: "space", short: "Key of the destination space with a single tracker. Defaults to the form's space.", min: 0, max: "1", type: "Identifier" },
        { name: "field", short: "One issue field and where its value comes from", min: 0, max: "*", parts: [
          { name: "target", short: "The issue field", min: 1, max: "1", type: "code", binding: CS_ISSUE_FIELD },
          { name: "linkId", short: "The question whose answer fills it", min: 0, max: "1", type: "string" },
          { name: "template", short: "Text with {linkId} placeholders", min: 0, max: "1", type: "string" },
          { name: "value", short: "A fixed value, or the fallback when no mapped answer matches", min: 0, max: "1", type: "string" },
          { name: "map", short: "Answer (code or text) to issue value, e.g. build-fails -> asap", min: 0, max: "*", parts: [
            { name: "from", short: "Answer code or text", min: 1, max: "1", type: "string" },
            { name: "to", short: "Issue value", min: 1, max: "1", type: "string" },
          ] },
        ] },
        { name: "label", short: "A label every created issue gets", min: 0, max: "*", type: "string" },
        { name: "appendAnswers", short: "Append all answers to the description as a Markdown table", min: 0, max: "1", type: "boolean" },
      ]),
      { id: "Extension.url", path: "Extension.url", fixedUri: EXT_FORM.createsIssue },
      { id: "Extension.value[x]", path: "Extension.value[x]", max: "0" },
    ]);

  // import-source: where an imported record came from (src/connectathon/model.ts importSourceExt).
  const importSourceSD = sd(CAT_EXT_GROUP.importSource, "Import source", "On an imported record: the source page it was copied from (Confluence page id or URL, title, last edit) and the import date.",
    ["Group", "Practitioner", "Questionnaire", "QuestionnaireResponse", "Task", "Composition"].map((expression) => ({ type: "element", expression })), [
      { id: "Extension", path: "Extension", short: "Import source", definition: "Where an imported record came from, and when it was imported.", min: 0, max: "1" },
      ...partsElements("Extension", "Extension", [
        { name: "url", short: "Source page URL", min: 0, max: "1", type: "uri" },
        { name: "page-id", short: "Source page id (Confluence)", min: 0, max: "1", type: "string" },
        { name: "title", short: "Source page title", min: 0, max: "1", type: "string" },
        { name: "last-edited-by", short: "Who last edited the source page", min: 0, max: "1", type: "string" },
        { name: "last-edited", short: "When the source page was last edited", min: 0, max: "1", type: "dateTime" },
        { name: "imported", short: "Import date", min: 1, max: "1", type: "date" },
        { name: "note", short: "Anything else about the source", min: 0, max: "1", type: "string" },
      ]),
      { id: "Extension.url", path: "Extension.url", fixedUri: CAT_EXT_GROUP.importSource },
      { id: "Extension.value[x]", path: "Extension.value[x]", max: "0" },
    ]);

  // Page blocks (src/blocks, docs/page-blocks.md): what the proxy derives from a page's Markdown.
  const propertySD = sd(EXT_PROP, "Page property", "A page property: a \"- Key: value\" line of the page's Properties section, typed by its template's declaration when there is one (else text). Derived by the Stoke proxy from the Markdown on every write (never typed by hand); Composition?property=<base>/property/<key>|<value> searches it.",
    [{ type: "element", expression: "Composition" }], [
      { id: "Extension", path: "Extension", short: "Page property", definition: "A page property, derived from the page's Markdown.", min: 0, max: "*" },
      ...partsElements("Extension", "Extension", [
        { name: "key", short: "The key, from the label (Work group -> work-group)", min: 1, max: "1", type: "code" },
        { name: "label", short: "The label as written", min: 1, max: "1", type: "string" },
        { name: "type", short: `The declared type: ${PROP_TYPES.join(", ")}`, min: 1, max: "1", type: "code" },
        { name: "text", short: "The value as written", min: 0, max: "1", type: "string" },
        { name: "value", short: "The typed value (one per person for people)", min: 0, max: "*", type: "string" },
        { name: "index", short: "Search token: system = <base>/property/<key>, code = the normalized value", min: 0, max: "*", type: "Coding" },
        { name: "problem", short: "Why the value does not fit its type, or a soft warning", min: 0, max: "1", type: "string" },
      ]),
      { id: "Extension.url", path: "Extension.url", fixedUri: EXT_PROP },
      { id: "Extension.value[x]", path: "Extension.value[x]", max: "0" },
    ]);
  // "value" takes several types.
  for (const el of propertySD.differential.element) if (el.id === "Extension.extension:value.value[x]") el.type = ["string", "date", "dateTime", "Reference", "decimal", "uri"].map((code) => ({ code }));
  const actionSD = sd(EXT_ACTION, "Action item", "An action item: a checklist line of the page that names a person (- [ ] @anne Draft it by 2027-01-07). Derived by the Stoke proxy from the Markdown on every write; the line is the only source of truth, so ticking the box in the page is how an item changes. Composition?action-owner-done=<base>/Practitioner/<id>|false finds pages with someone's open items.",
    [{ type: "element", expression: "Composition" }], [
      { id: "Extension", path: "Extension", short: "Action item", definition: "An action item, derived from the page's Markdown.", min: 0, max: "*" },
      ...partsElements("Extension", "Extension", [
        { name: "id", short: "Stable id of the line (kept across edits)", min: 1, max: "1", type: "string" },
        { name: "text", short: "The line without its box", min: 1, max: "1", type: "string" },
        { name: "owner", short: "The first @handle that names an account", min: 0, max: "1", type: "Reference" },
        { name: "due", short: "From \"by <date>\"", min: 0, max: "1", type: "date" },
        { name: "done", short: "The box is ticked", min: 1, max: "1", type: "boolean" },
        { name: "index", short: "Search token: system = <base>/Practitioner/<owner>, code = true or false (action-owner-done)", min: 0, max: "1", type: "Coding" },
      ]),
      { id: "Extension.url", path: "Extension.url", fixedUri: EXT_ACTION },
      { id: "Extension.value[x]", path: "Extension.value[x]", max: "0" },
    ]);

  // ---- trackers: the complex parts of a tracker Basic, and an issue's custom field values ----
  const complexSD = (url: string, title: string, description: string, context: string, max: "1" | "*", parts: Part[]) => sd(url, title, description, [{ type: "element", expression: context }], [
    { id: "Extension", path: "Extension", short: title, definition: description, min: 0, max },
    ...partsElements("Extension", "Extension", parts),
    { id: "Extension.url", path: "Extension.url", fixedUri: url },
    { id: "Extension.value[x]", path: "Extension.value[x]", max: "0" },
  ]);
  const trackerSDs = [
    complexSD(EXT.workflowState, "Workflow state", "A state of the workflow, in order. An issue's Task.businessStatus is one of these codes (system workflow-state).", "Basic", "*", [
      { name: "code", short: "The state's code (Task.businessStatus)", min: 1, max: "1", type: "code" },
      { name: "name", short: "What people call it", min: 1, max: "1", type: "string" },
      { name: "category", short: "new, indeterminate or done", min: 1, max: "1", type: "code" },
      { name: "taskStatus", short: "The Task.status it is written as (a done state: its resolution's, when it has one)", min: 1, max: "1", type: "code" },
      { name: "column", short: "The board column it shows in (several states may share one; none: not on the board)", min: 0, max: "1", type: "string" },
    ]),
    complexSD(EXT.workflowResolution, "Workflow resolution", "A way an issue can be resolved (Task.statusReason, system resolution), with the Task.status a done issue so resolved is written as.", "Basic", "*", [
      { name: "code", short: "The resolution's code", min: 1, max: "1", type: "code" },
      { name: "name", short: "What people call it", min: 1, max: "1", type: "string" },
      { name: "taskStatus", short: "completed or cancelled", min: 1, max: "1", type: "code" },
    ]),
    complexSD(EXT.workflowType, "Workflow issue type", "An issue type the workflow takes (Task.code, system issue-type).", "Basic", "*", [
      { name: "code", short: "The type's code", min: 1, max: "1", type: "code" },
      { name: "name", short: "What people call it", min: 1, max: "1", type: "string" },
      { name: "pickable", short: "false: made by the app (a form request), never chosen by hand", min: 0, max: "1", type: "boolean" },
    ]),
    complexSD(EXT.workflowTransition, "Workflow transition", "A transition between states. It is made with POST Task/<id>/$transition (a Create transition, with no from-states, with POST Task/$create), answering its form: a Questionnaire whose items fill the issue (SDC definition-based extraction). The proxy checks the from-state, who may make it and the answers, writes the Task, the answers (a QuestionnaireResponse with transition-record) and a Provenance whose activity is the transition (system transition) in one transaction.", "Basic", "*", [
      { name: "code", short: "The transition's code (Provenance.activity, system transition)", min: 1, max: "1", type: "code" },
      { name: "name", short: "What people call it (Triage, Resolve, Reopen)", min: 1, max: "1", type: "string" },
      { name: "issueType", short: "Applicable issue type code. Absent for transitions shared by all types", min: 0, max: "*", type: "code" },
      { name: "from", short: "A state it starts from (* = any); none: the Create transition", min: 0, max: "*", type: "code" },
      { name: "to", short: "The state it ends in", min: 1, max: "1", type: "code" },
      { name: "who", short: `Who may make it, by their place in the issue's space: ${ROLES.join(", ")}`, min: 1, max: "1", type: "code" },
      { name: "form", short: "Its form: the canonical url of a Questionnaire (the latest active version is used)", min: 1, max: "1", type: "canonical" },
      { name: "resolution", short: "A resolution it always sets (Defer: Considered for Future Use)", min: 0, max: "1", type: "code" },
      { name: "clears", short: "What it empties: resolution, or a custom field key (Reopen clears the disposition and the vote)", min: 0, max: "*", type: "code" },
    ]),
    complexSD(EXT.fieldSetField, "Field set field", "A custom field (Work Group, Specification). Values are issue-field extensions on the Task; a form item fills it with definition <base>/field/<key>.", "Basic", "*", [
      { name: "key", short: "Its name in queries (workgroup): lower-case letters and digits", min: 1, max: "1", type: "code" },
      { name: "name", short: "Its label (Work Group)", min: 1, max: "1", type: "string" },
      { name: "type", short: FIELD_TYPES.join(", "), min: 1, max: "1", type: "code" },
      { name: "multiple", short: "true: an issue may have several values", min: 0, max: "1", type: "boolean" },
      { name: "option", short: "A choice field's allowed values", min: 0, max: "*", type: "string" },
    ]),
    complexSD(EXT.transitionRecord, "Transition record", "On a QuestionnaireResponse (subject = the Task): it is the record of a transition, written only by the proxy's $transition or $create, never changed.", "QuestionnaireResponse", "1", [
      { name: "workflow", short: "The workflow (Basic)", min: 1, max: "1", type: "Reference" },
      { name: "code", short: "The transition's code", min: 1, max: "1", type: "code" },
      { name: "from", short: "The state it left (none for a Create)", min: 0, max: "1", type: "code" },
      { name: "to", short: "The state it entered", min: 1, max: "1", type: "code" },
    ]),
    complexSD(EXT.issueField, "Issue field", "One value of one of the tracker's custom fields (its field set). Repeats: one per value. The proxy checks the key is a field of the issue's field set; Task?field=<base>/field/<key>|<token> searches it.", "Task", "*", [
      { name: "key", short: "The field's key (field-set-field key)", min: 1, max: "1", type: "code" },
      { name: "value", short: "The value, typed by the field (string, markdown, date, decimal or uri)", min: 1, max: "1", type: "string" },
      { name: "person", short: "Practitioner matched to the recorded mover or seconder name", min: 0, max: "1", type: "Reference" },
      { name: "index", short: "Search token: system = <base>/field/<key>, code = the value lower case, words joined by hyphens (dates as YYYY-MM-DD); none for long text", min: 0, max: "1", type: "Coding" },
    ]),
  ];
  /** A space's shortcuts: the links its sidebar shows above its pages (a ported Confluence space's "Space shortcuts"). */
  const shortcutSD = complexSD(EXT.spaceShortcut, "Space shortcut", "A link the space's sidebar shows under the space, above its pages, in order (Confluence's space shortcuts). Repeats, one per link. A link to a page of the space is its Stoke path (/pages/<id>); others are absolute URLs.", "Group", "*", [
    { name: "title", short: "The link's text", min: 1, max: "1", type: "string" },
    { name: "url", short: "Where it goes: an absolute URL, or a Stoke path such as /pages/<id>", min: 1, max: "1", type: "url" },
  ]);
  for (const el of trackerSDs.at(-1)!.differential.element) if (el.id === "Extension.extension:value.value[x]") el.type = ["string", "markdown", "date", "decimal", "uri"].map((code) => ({ code }));

  function collectionSlices(type: string, fields: ExtDef[], rules: "open" | "closed") {
    const path = type + ".extension";
    return [
      { id: path, path, slicing: { discriminator: [{ type: "value", path: "url" }], rules } },
      ...fields.map(({ url }) => {
        const sliceName = idOf(url).replace(/^collection-/, "");
        return { id: path + ":" + sliceName, path, sliceName, min: sliceName === "period" ? 0 : 1, max: "1", type: [{ code: "Extension", profile: [url] }] };
      }),
    ];
  }
  const collectionProfiles = [
    {
      resourceType: "StructureDefinition",
      ...common(collectionProfile, "Page form collection", "A collection anchored to a wiki page. Pages can display the same collection in multiple places."),
      fhirVersion: "4.0.1", kind: "resource", abstract: false, type: "Basic",
      baseDefinition: "http://hl7.org/fhir/StructureDefinition/Basic", derivation: "constraint",
      differential: { element: [
        { id: "Basic", path: "Basic" },
        ...collectionSlices("Basic", collectionFields, "closed"),
        { id: "Basic.code", path: "Basic.code", patternCodeableConcept: { coding: [collectionCode] } },
      ] },
    },
    {
      resourceType: "StructureDefinition",
      ...common(collectionResponseProfile, "Page form response", "A shared document or submitted response references its collection and retains the exact Questionnaire version answered."),
      fhirVersion: "4.0.1", kind: "resource", abstract: false, type: "QuestionnaireResponse",
      baseDefinition: "http://hl7.org/fhir/StructureDefinition/QuestionnaireResponse", derivation: "constraint",
      differential: { element: [
        { id: "QuestionnaireResponse", path: "QuestionnaireResponse" },
        ...collectionSlices("QuestionnaireResponse", [responseField], "open"),
        { id: "QuestionnaireResponse.identifier", path: "QuestionnaireResponse.identifier", min: 1 },
        { id: "QuestionnaireResponse.questionnaire", path: "QuestionnaireResponse.questionnaire", min: 1 },
      ] },
    },
  ];

  /** The tracker profile on Basic. */
  const trackerProfile = {
    resourceType: "StructureDefinition",
    ...common(PROFILE_TRACKER, "Tracker", "A tracker as a Basic: the key prefix in identifier, the name in code.text; extensions hold the counter, the workflow and field set it uses, and for a mirror its source."),
    fhirVersion: "4.0.1", kind: "resource", abstract: false, type: "Basic",
    baseDefinition: "http://hl7.org/fhir/StructureDefinition/Basic", derivation: "constraint",
    differential: { element: [
      { id: "Basic", path: "Basic" },
      { id: "Basic.extension", path: "Basic.extension", slicing: { discriminator: [{ type: "value", path: "url" }], rules: "open" } },
      ...([["counter", EXT.trackerCounter, 1, "1"], ["workflow", EXT.trackerWorkflow, 1, "1"], ["fieldSet", EXT.trackerFieldSet, 1, "1"],
        ["source", EXT.trackerSource, 0, "1"], ["description", EXT.trackerDescription, 0, "1"]] as const)
        .map(([name, url, min, max]) => ({ id: `Basic.extension:${name}`, path: "Basic.extension", sliceName: name, min, max, type: [{ code: "Extension", profile: [url] }] })),
      { id: "Basic.identifier", path: "Basic.identifier", slicing: { discriminator: [{ type: "value", path: "system" }], rules: "open" }, min: 1 },
      { id: "Basic.identifier:key", path: "Basic.identifier", sliceName: "key", short: "Key prefix, e.g. FHIR (unique among trackers)", min: 1, max: "1" },
      { id: "Basic.identifier:key.system", path: "Basic.identifier.system", min: 1, fixedUri: SYS_TRACKER_KEY },
      { id: "Basic.identifier:key.value", path: "Basic.identifier.value", min: 1 },
      { id: "Basic.code", path: "Basic.code", short: "kind|tracker; text = the tracker's name" },
      { id: "Basic.code.coding", path: "Basic.code.coding", min: 1, max: "1" },
      { id: "Basic.code.coding.system", path: "Basic.code.coding.system", min: 1, fixedUri: CS_KIND },
      { id: "Basic.code.coding.code", path: "Basic.code.coding.code", min: 1, fixedCode: "tracker" },
      { id: "Basic.code.text", path: "Basic.code.text", min: 1 },
    ] },
  };

  /** A profile on Basic for a shared definition (workflow, field set): key in identifier, kind in code, name in code.text, its parts in extensions. */
  const basicProfile = (url: string, title: string, description: string, kind: string, keySystem: string, slices: [string, string, number, string][]) => ({
    resourceType: "StructureDefinition", ...common(url, title, description),
    fhirVersion: "4.0.1", kind: "resource", abstract: false, type: "Basic",
    baseDefinition: "http://hl7.org/fhir/StructureDefinition/Basic", derivation: "constraint",
    differential: { element: [
      { id: "Basic", path: "Basic" },
      { id: "Basic.extension", path: "Basic.extension", slicing: { discriminator: [{ type: "value", path: "url" }], rules: "open" } },
      ...slices.map(([name, u, min, max]) => ({ id: `Basic.extension:${name}`, path: "Basic.extension", sliceName: name, min, max, type: [{ code: "Extension", profile: [u] }] })),
      { id: "Basic.identifier", path: "Basic.identifier", slicing: { discriminator: [{ type: "value", path: "system" }], rules: "open" }, min: 1 },
      { id: "Basic.identifier:key", path: "Basic.identifier", sliceName: "key", short: "Its key (unique)", min: 1, max: "1" },
      { id: "Basic.identifier:key.system", path: "Basic.identifier.system", min: 1, fixedUri: keySystem },
      { id: "Basic.identifier:key.value", path: "Basic.identifier.value", min: 1 },
      { id: "Basic.code.coding", path: "Basic.code.coding", min: 1, max: "1" },
      { id: "Basic.code.coding.system", path: "Basic.code.coding.system", min: 1, fixedUri: CS_KIND },
      { id: "Basic.code.coding.code", path: "Basic.code.coding.code", min: 1, fixedCode: kind },
      { id: "Basic.code.text", path: "Basic.code.text", min: 1 },
    ] },
  });
  const workflowProfile = basicProfile(PROFILE_WORKFLOW, "Workflow", "A workflow as a Basic, shared by trackers: states, resolutions, issue types, transitions (each a form) and the fields only transitions change.", "workflow", SYS_WORKFLOW_KEY, [
    ["state", EXT.workflowState, 1, "*"], ["resolution", EXT.workflowResolution, 0, "*"], ["type", EXT.workflowType, 1, "*"], ["transition", EXT.workflowTransition, 1, "*"],
    ["requiresPage", EXT.workflowPage, 0, "1"],
    ["locked", EXT.workflowLocked, 0, "*"], ["source", EXT.workflowSource, 0, "1"], ["description", EXT.workflowDescription, 0, "1"],
  ]);
  const fieldSetProfile = basicProfile(PROFILE_FIELD_SET, "Field set", "A field set as a Basic, shared by trackers: custom field definitions.", "field-set", SYS_FIELD_SET_KEY, [
    ["field", EXT.fieldSetField, 0, "*"], ["source", EXT.fieldSetSource, 0, "1"], ["description", EXT.fieldSetDescription, 0, "1"],
  ]);
  const transitionCs = fragment(codeSystem(CS_TRANSITION, "Transition", "A workflow transition, in Provenance.activity of the Provenance that records it (and the code part of transition-record). Each workflow defines its transitions (workflow-transition); this fragment lists those of the workflows on the server.",
    trackerCodes((w) => w.transitions.map((t) => ({ code: t.code, name: t.name })))));
  const launchCs = codeSystem(CS_LAUNCH, "Launch context", "Launch context names a transition form declares (SDC launchContext) besides SDC's own user: the expressions in its initialExpression, enableWhenExpression, calculatedExpression and answerExpression see them.", [
    { code: "issue", display: "Issue", definition: "%issue: the Task the transition is made on (for a Create, the new issue as far as it is known)." },
    { code: "space", display: "Space", definition: "%space: the Group of the space that owns the issue." },
  ]);

  // ---- the issue profile on Task ----
  const taskExts: [string, string, number, string][] = [
    ["tracker", EXT.issueTracker, 1, "1"], ["space", EXT.issueSpace, 1, "1"], ["field", EXT.issueField, 0, "*"],
    ["sprint", EXT.sprint, 0, "1"], ["storyPoints", EXT.points, 0, "1"], ["rank", EXT.rank, 0, "1"], ["label", EXT.label, 0, "*"],
    ["issueLink", EXT.link, 0, "*"], ["modifiedBy", EXT.modifiedBy, 0, "1"], ["involved", EXT.involved, 0, "*"], ["importSource", CAT_EXT_GROUP.importSource, 0, "1"],
  ];
  const issueProfile = {
    resourceType: "StructureDefinition",
    ...common(PROFILE_ISSUE, "Issue", "An issue as a Task: the key in identifier, its tracker and its owning space in extensions, the summary in description, the Markdown description in note, the workflow state in businessStatus and the type in code."),
    fhirVersion: "4.0.1", kind: "resource", abstract: false, type: "Task",
    baseDefinition: "http://hl7.org/fhir/StructureDefinition/Task", derivation: "constraint",
    differential: { element: [
      { id: "Task", path: "Task" },
      { id: "Task.extension", path: "Task.extension", slicing: { discriminator: [{ type: "value", path: "url" }], rules: "open" } },
      ...taskExts.map(([name, url, min, max]) => ({ id: `Task.extension:${name}`, path: "Task.extension", sliceName: name, min, max, type: [{ code: "Extension", profile: [url] }] })),
      { id: "Task.identifier", path: "Task.identifier", slicing: { discriminator: [{ type: "value", path: "system" }], rules: "open" }, min: 1 },
      { id: "Task.identifier:issueKey", path: "Task.identifier", sliceName: "issueKey", short: "Issue key, e.g. SIA-3", min: 1, max: "1" },
      { id: "Task.identifier:issueKey.system", path: "Task.identifier.system", min: 1, fixedUri: SYS_ISSUE_KEY },
      { id: "Task.identifier:issueKey.value", path: "Task.identifier.value", min: 1 },
      { id: "Task.identifier:source", path: "Task.identifier", sliceName: "source", short: "Where the issue was imported from, e.g. a GitHub issue URL", min: 0, max: "1" },
      { id: "Task.identifier:source.system", path: "Task.identifier.system", min: 1, fixedUri: SYS_SOURCE },
      { id: "Task.groupIdentifier", path: "Task.groupIdentifier", short: "Not used: the owning space is the issue-space extension", max: "0" },
      { id: "Task.partOf", path: "Task.partOf", short: "Epic or parent issue", max: "1" },
      { id: "Task.statusReason", path: "Task.statusReason", short: "How it was resolved (one of its tracker's resolutions)", binding: { strength: "extensible", valueSet: vsOf(CS_RESOLUTION) } },
      { id: "Task.businessStatus", path: "Task.businessStatus", short: "Workflow state (one of its tracker's)", min: 1, binding: { strength: "extensible", valueSet: vsOf(CS_STATE) } },
      { id: "Task.priority", path: "Task.priority", short: "stat, asap, urgent, routine = Highest, High, Medium, Low", min: 1 },
      { id: "Task.code", path: "Task.code", short: "Issue type (one of its tracker's)", min: 1, binding: { strength: "extensible", valueSet: vsOf(CS_ISSUE_TYPE) } },
      { id: "Task.description", path: "Task.description", short: "Summary", min: 1 },
      { id: "Task.requester", path: "Task.requester", short: "Reporter", type: [{ code: "Reference", targetProfile: ["http://hl7.org/fhir/StructureDefinition/Practitioner"] }] },
      { id: "Task.owner", path: "Task.owner", short: "Assignee", type: [{ code: "Reference", targetProfile: ["http://hl7.org/fhir/StructureDefinition/Practitioner"] }] },
      { id: "Task.note", path: "Task.note", short: "Description (Markdown)", max: "1" },
    ] },
  };

  const resources: any[] = [attendanceQuestionnaire,
    ...codeSystems, labelCs,
    ...codeSystems.map(valueSet), valueSet(labelCs),
    ...defs.map(extensionSD), linkSD, createsIssueSD, importSourceSD, propertySD, actionSD, ...trackerSDs, shortcutSD, issueProfile, trackerProfile, workflowProfile, fieldSetProfile,
    transitionCs, valueSet(transitionCs), launchCs, valueSet(launchCs),
  ];
  // ---- agent pivots (docs/agent-pivots.md): agent tokens, agent Devices, "via agent", auth method ----
  // Kept in one block so it merges cleanly with other additions above.
  {
    const kindCs: any = codeSystems.find((c: any) => c.url === CS_KIND)!;
    if (!kindCs.concept.some((c: any) => c.code === AGENT_TOKEN_KIND)) {
      kindCs.concept.push({ code: AGENT_TOKEN_KIND, display: "Agent token", definition: "An agent token: author is its owner (Practitioner), subject its Device; the agent-token extension holds the label, scope, created, expires, last used, revoked and an HMAC of the secret. Written only by the Stoke server (/auth/agent-tokens), never through /fhir." });
      kindCs.count = kindCs.concept.length;
    }
    const deviceType = codeSystem(CS_DEVICE_TYPE, "Device type", "What a Device represents in Stoke, in Device.type.", [
      { code: "agent", display: "Agent", definition: "An LLM agent acting for a person with an agent token. deviceName is the token's label, note.authorReference the person, identifier (agent-token) the token's Basic id. Provenance names it as performer, onBehalfOf the person." },
    ]);
    const authMethod = codeSystem(CS_AUTH_METHOD, "Authentication method", "How the Stoke proxy established who made a write, on Provenance.agent (auth-method extension).",
      AUTH_METHODS.map((m) => ({ code: m.code, display: m.display, definition: m.definition })));
    const simple = (url: string, title: string, description: string, context: any[], max: "1" | "*", type: any, binding?: string) => sd(url, title, description, context, [
      { id: "Extension", path: "Extension", short: title, definition: description, min: 0, max },
      { id: "Extension.extension", path: "Extension.extension", max: "0" },
      { id: "Extension.url", path: "Extension.url", fixedUri: url },
      { id: "Extension.value[x]", path: "Extension.value[x]", min: 1, type: [type], ...(binding ? { binding: { strength: "required", valueSet: vsOf(binding) } } : {}) },
    ]);
    const viaSD = simple(EXT_AGENT.via, "Written via agent", "The agent (a Device of type agent) that wrote this version for the person named elsewhere (Task modified-by, Communication.sender, QuestionnaireResponse.author); display is the token's label. Stamped by the Stoke proxy on writes made with an agent token and removed on any other write; the Provenance of the version is the full record.",
      ["Task", "Communication", "QuestionnaireResponse"].map((expression) => ({ type: "element", expression })), "1",
      { code: "Reference", targetProfile: ["http://hl7.org/fhir/StructureDefinition/Device"] });
    const authSD = simple(EXT_AUTH_METHOD, "Authentication method", "How the proxy established this agent's identity: a picked account (an unverified claim), a GitHub sign-in, an agent token, or anonymous.",
      [{ type: "element", expression: "Provenance.agent" }], "1", { code: "Coding" }, CS_AUTH_METHOD);
    const tokenSD = sd(EXT_AGENT.token, "Agent token", "The record of an agent token on a Basic (code agent-token). The secret is never stored, only an HMAC-SHA256 keyed with the server's secret.",
      [{ type: "element", expression: "Basic" }], [
        { id: "Extension", path: "Extension", short: "Agent token", definition: "The record of an agent token.", min: 0, max: "1" },
        ...partsElements("Extension", "Extension", [
          { name: "label", short: "What the person called it, e.g. Claude", min: 1, max: "1", type: "string" },
          { name: "scope", short: "form:<Questionnaire url>, issue:<Task id>, space:<Group id> or account", min: 1, max: "1", type: "string" },
          { name: "created", short: "When it was made", min: 1, max: "1", type: "dateTime" },
          { name: "expires", short: "When it stops working", min: 1, max: "1", type: "dateTime" },
          { name: "lastUsed", short: "When it was last used (updated at most every few minutes)", min: 0, max: "1", type: "dateTime" },
          { name: "revoked", short: "When it was revoked", min: 0, max: "1", type: "dateTime" },
          { name: "secretHash", short: "HMAC-SHA256 of the secret (base64url)", min: 1, max: "1", type: "string" },
        ]),
        { id: "Extension.url", path: "Extension.url", fixedUri: EXT_AGENT.token },
        { id: "Extension.value[x]", path: "Extension.value[x]", max: "0" },
      ]);
    const restoredSD = simple(EXT.restoredFrom, "Restored from", "This version restores an earlier version of the target (\"restore this version\" in the history): the relative URL Type/id/_history/n (a uri, since the FHIR server strips versions from stored references). Written only by the Stoke proxy.",
      [{ type: "element", expression: "Provenance" }], "1", { code: "uri" });
    const patchSD = sd(EXT.patch, "Patch applied", "The patch a PATCH request sent (JSON Patch or FHIRPath Patch). The proxy applied it to the version it read, checked the write rules on the result and wrote the result; this records what was asked for. Written only by the Stoke proxy.",
      [{ type: "element", expression: "Provenance" }], [
        { id: "Extension", path: "Extension", short: "Patch applied", definition: "The patch a PATCH request sent.", min: 0, max: "1" },
        ...partsElements("Extension", "Extension", [
          { name: "format", short: "json-patch or fhirpath-patch", min: 1, max: "1", type: "code" },
          { name: "document", short: "The patch document as JSON (a JSON Patch array or a Parameters resource)", min: 1, max: "1", type: "string" },
        ]),
        { id: "Extension.url", path: "Extension.url", fixedUri: EXT.patch },
        { id: "Extension.value[x]", path: "Extension.value[x]", max: "0" },
      ]);
    resources.push(deviceType, authMethod, valueSet(deviceType), valueSet(authMethod), viaSD, authSD, tokenSD, restoredSD, patchSD);
  }

  // ---- live events (docs/realtime-design.md): subscription topics, the sse channel, Subscription stamps ----
  // Topics are R4 Basics in the shape of the Subscriptions R4 Backport IG 1.2.0-ballot example
  // (Basic/r4-encounter-complete): code fhir-types|SubscriptionTopic, the R5 elements as cross-version
  // extensions. Their canonical (${NS}/SubscriptionTopic/<code>) is served by the proxy from the same
  // definitions (src/live/topics.ts); here they are stored so `GET /fhir/Basic?code=…|SubscriptionTopic` finds them.
  const topicResources: any[] = TOPICS.map((t) => topicBasic(t, { version: "1.0.0", date: DATE }));
  {
    const channel = codeSystem(CS_CHANNEL_TYPE, "Subscription channel type", "Custom channel types for Subscription.channel (backport-channel-type extension on channel.type).", [
      { code: "sse", display: "Server-sent events (Stoke $stream)", definition: "Notifications are read from GET /fhir/$stream?subscription=<id>,<id> as server-sent events (event: fhir-notification, heartbeat, gap). channel.type is rest-hook with this code in backport-channel-type; channel.endpoint is the $stream URL." },
    ]);
    const ref = (url: string, title: string, description: string, targets: string[]) => sd(url, title, description, [{ type: "element", expression: "Subscription" }], [
      { id: "Extension", path: "Extension", short: title, definition: description, min: 0, max: "1" },
      { id: "Extension.extension", path: "Extension.extension", max: "0" },
      { id: "Extension.url", path: "Extension.url", fixedUri: url },
      { id: "Extension.value[x]", path: "Extension.value[x]", min: 1, type: [{ code: "Reference", targetProfile: targets.map((t) => `http://hl7.org/fhir/StructureDefinition/${t}`) }] },
    ]);
    // Presence messages ($process-message; never stored): MessageHeader.eventCoding.
    const presence = codeSystem(CS_PRESENCE, "Presence", "Presence events, in MessageHeader.eventCoding of the message Bundles sent to POST /fhir/$process-message. The payload is a Parameters resource (who, via, subject, space, session, state, ttl, section); the Stoke proxy stamps who, via and space, fans the message out on the presence topic and never stores it.", PRESENCE_CONCEPTS);
    // Co-editing messages ($process-message; never stored): MessageHeader.eventCoding.
    const doc = codeSystem(CS_DOC, "Co-editing", "Co-editing events, in MessageHeader.eventCoding of the message Bundles sent to POST /fhir/$process-message. The payload is a Parameters resource (doc, session, lineage, base, update, state, hash); the Stoke proxy checks that the sender may write the doc, stamps who and via, fans the message out on the doc-update topic and never stores it.", DOC_CONCEPTS);
    resources.push(
      presence, valueSet(presence),
      doc, valueSet(doc),
      channel, valueSet(channel),
      ref(EXT_SUB.owner, "Subscription owner", "Who owns this Subscription: the Practitioner who created it, or display \"Anonymous\". Stamped by the Stoke proxy; only the owner may change, delete or stream it.", ["Practitioner"]),
      ref(EXT_SUB.token, "Subscription agent token", "The agent token (a Basic with code agent-token) this Subscription was created with. Stamped by the proxy; the Subscription stays inside the token's scope and stops when the token is revoked or expires.", ["Basic"]),
      sd(EXT_SUB.client, "Subscription client", "For a Subscription without an account: a keyed hash of the client's address, so the proxy can cap them per address and only that client may change or stream it. Stamped by the proxy.", [{ type: "element", expression: "Subscription" }], [
        { id: "Extension", path: "Extension", short: "Subscription client", definition: "A keyed hash of the client address.", min: 0, max: "1" },
        { id: "Extension.extension", path: "Extension.extension", max: "0" },
        { id: "Extension.url", path: "Extension.url", fixedUri: EXT_SUB.client },
        { id: "Extension.value[x]", path: "Extension.value[x]", min: 1, type: [{ code: "string" }] },
      ]),
    );
    resources.push(
      sd(
        MEETING_EXT.kind,
        "Meeting kind",
        "Category of a Stoke meeting Basic (wgm, connectathon, devdays, other).",
        [{ type: "element", expression: "Basic" }],
        [
          { id: "Extension", path: "Extension", short: "Meeting kind", definition: "Category of a meeting.", min: 0, max: "1" },
          { id: "Extension.extension", path: "Extension.extension", max: "0" },
          { id: "Extension.url", path: "Extension.url", fixedUri: MEETING_EXT.kind },
          { id: "Extension.value[x]", path: "Extension.value[x]", min: 1, type: [{ code: "code" }] },
        ],
      ),
      sd(
        MEETING_EXT.period,
        "Meeting period",
        "Start and end dates of a Stoke meeting Basic.",
        [{ type: "element", expression: "Basic" }],
        [
          { id: "Extension", path: "Extension", short: "Meeting period", definition: "Date range of a meeting.", min: 0, max: "1" },
          { id: "Extension.extension", path: "Extension.extension", max: "0" },
          { id: "Extension.url", path: "Extension.url", fixedUri: MEETING_EXT.period },
          { id: "Extension.value[x]", path: "Extension.value[x]", min: 1, type: [{ code: "Period" }] },
        ],
      ),
      sd(
        MEETING_EXT.meeting,
        "Meeting reference",
        "Reference to the meeting Basic that owns or scopes this resource (List, OrganizationAffiliation, or Questionnaire).",
        [
          { type: "element", expression: "List" },
          { type: "element", expression: "OrganizationAffiliation" },
          { type: "element", expression: "Questionnaire" },
        ],
        [
          { id: "Extension", path: "Extension", short: "Meeting reference", definition: "Reference to the owning meeting Basic.", min: 0, max: "1" },
          { id: "Extension.extension", path: "Extension.extension", max: "0" },
          { id: "Extension.url", path: "Extension.url", fixedUri: MEETING_EXT.meeting },
          { id: "Extension.value[x]", path: "Extension.value[x]", min: 1, type: [{ code: "Reference", targetProfile: ["http://hl7.org/fhir/StructureDefinition/Basic"] }] },
        ],
      ),
      sd(
        MEETING_EXT.pollSubject,
        "Meeting poll subject",
        "Session Appointment or topic Basic that a meeting poll Questionnaire is attached to.",
        [{ type: "element", expression: "Questionnaire" }],
        [
          { id: "Extension", path: "Extension", short: "Meeting poll subject", definition: "Session or topic that a poll Questionnaire is attached to.", min: 0, max: "1" },
          { id: "Extension.extension", path: "Extension.extension", max: "0" },
          { id: "Extension.url", path: "Extension.url", fixedUri: MEETING_EXT.pollSubject },
          {
            id: "Extension.value[x]",
            path: "Extension.value[x]",
            min: 1,
            type: [{
              code: "Reference",
              targetProfile: [
                "http://hl7.org/fhir/StructureDefinition/Appointment",
                "http://hl7.org/fhir/StructureDefinition/Basic",
              ],
            }],
          },
        ],
      ),
    );
  }

  // The custom SearchParameters (search-params.ts). Run this before loading data: HAPI indexes a resource when it is written.
  resources.push(...collectionProfiles, ...collectionOperations, ...communityExtensions(), ...SEARCH_PARAMS.map(searchParameter), ...operations);

  // Every canonical must resolve on this server, so the id is the last part of the URL.
  for (const r of resources) if (r.url !== `${NS}/${r.resourceType}/${r.id}`) throw new Error(`id/url mismatch: ${r.url}`);
  resources.push(...topicResources);

  const workflowDefinitions = new Set([CS_ISSUE_TYPE, CS_STATE, CS_RESOLUTION, CS_TRANSITION, EXT.workflowPage, PROFILE_WORKFLOW]);
  const wikiDefinitions = new Set([
    ...collectionSystems.flatMap(c => [c.url, c.valueSet]), ...collectionProfiles.map(c => c.url),
    ...collectionFields.map(c => c.url), responseField.url, ...collectionOperations.map(c => c.url),
    ...attendanceSystems.flatMap(c=>[c.url,c.valueSet]),capacityUrl,CS_ROSTER,vsOf(CS_ROSTER),attendanceQuestionnaire.url,CS_WIKI,vsOf(CS_WIKI),...Object.values(selectors),...Object.values(EXT_PAGE)]);
  const selected = wikiOnly ? resources.filter(r=>wikiDefinitions.has(r.url)) : workflowsOnly
    ? resources.filter(r => workflowDefinitions.has(r.url))
    : resources;
  return selected;
}
