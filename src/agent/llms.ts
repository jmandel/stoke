import { liveDraftRules, passageExample, sharedDraftRules, publicationRule } from "./draftGuide";
import {simulationHost, simulationNotice} from "../simulation";
import {rosterGuide} from "../wiki/membership";
import {quarterGuide} from "../wiki/quarters";
// /llms.txt and /llms-full.txt: what an LLM agent needs to read and write Stoke.
// Shared prose comes from checked documentation sections. Resource types, search
// parameters, topics and query examples come from the implementation.
import { ballotQuery } from "../ballot/model";
import { ballotLinkTag } from "../workflow/ballot-links";
import { issueWorkflowGuide, routingNotice } from "./prompts";
import { intakeGuide, triageGuide } from "./intake";
import { communityGuide } from "./community";
import { guideBlocks } from "./guideBlocks";
import { SEARCH_PARAMS } from "../../scripts/search-params";
import { FIELDS } from "../querySuggest";
import { compileQuery, issueSearchPath, MAX_BRANCHES } from "../query";
import { FHIR_FEEDBACK } from "../workflow/hl7";
import { CS_ISSUE_TYPE, CS_KIND, CS_RESOLUTION, CS_STATE, EXT, NS, joinTracker, SYS_ISSUE_KEY, SYS_SOURCE, SYS_SPACE_KEY, SYS_TRACKER_KEY } from "../model";
import { EXT_FORM } from "../forms/model";
import { TRACK_EVENT, TRACK_LEAD } from "../connectathon/model";
import { directorySearch } from "../connectathon/directory";
import { selectors } from "../wiki/threads";
import { CS_WIKI, EXT_PAGE } from "../wiki/model";
import { DEFAULT_LIFETIME_DAYS, EXT_AGENT, TOKEN_PREFIX } from "./model";
import { ABOUT_STOKE, LLMS_SECTIONS, type LlmsSection } from "./llms-sections";
import { llmsPagesSyntax } from "../blocks/syntax";
import { BP, CS_CHANNEL_TYPE, EXT_SUB, TOPICS, topicUrl } from "../live/topics";
import { CS_PRESENCE, PRESENCE_STATES, PRESENCE_TTL, TTL_MAX, TTL_MIN } from "../live/presence";
import { MAX_IMAGE_BYTES } from "../binary/model";
export { LLMS_SECTIONS, sectionUrl, type LlmsSection } from "./llms-sections";

export interface LlmsContext {
  publicUrl: string;
  /** A read from the FHIR server (undefined when it fails). */
  read: (path: string) => Promise<any>;
  /** Resource types the proxy accepts writes for (Object.keys(RULES)). */
  writable: string[];
  githubEnabled: boolean;
  native?: boolean;
  mixed?: boolean;
  trackerIntake?: boolean;
  demo?: boolean;
}


const cached = new Map<string, { at: number; v: any }>();
async function once<T>(key: string, f: () => Promise<T>, ms = 60_000): Promise<T> {
  const c = cached.get(key);
  if (c && Date.now() - c.at < ms) return c.v;
  const v = await f();
  cached.set(key, { at: Date.now(), v });
  return v;
}

/** The server's own conformance resources (those under this namespace), listed live. */
async function conformance(ctx: LlmsContext): Promise<string> {
  const rows = await once("conformance", async () => {
    const out: string[] = [];
    for (const t of ["StructureDefinition", "CodeSystem", "ValueSet", "SearchParameter"]) {
      const b = await ctx.read(`${t}?_count=300&_elements=url,title,name,type,description`);
      for (const e of b?.entry || []) {
        const r = e.resource;
        if (!r.url?.startsWith(`${NS}/`) || r.url.startsWith(`${NS}/ValueSet/jira-`)) continue;
        const what = t === "StructureDefinition" ? (r.type === "Extension" ? "extension" : `profile on ${r.type}`) : t;
        out.push(`- ${r.url} (${what}): ${r.title ?? r.name ?? ""}`);
      }
    }
    return out.sort();
  });
  return rows.length ? rows.join("\n") : "(The FHIR server could not be reached to list them; search StructureDefinition, CodeSystem and ValueSet by url.)";
}

const eventSearch = "Composition?subject=Group/cf-fhir&status=final,amended&category:not=archived&property=" +
  encodeURIComponent(NS + "/property/connectathon-number|") + "&_elements=id,title&_count=50";
async function connectathonPages(ctx: LlmsContext): Promise<string> {
  const b = await ctx.read(eventSearch);
  return (b?.entry || []).map(({resource:r}:any) => {
    return `- Event Composition/${r.id} · ${r.title} · directory GET ${ctx.publicUrl}/fhir/${directorySearch(r.id)}`;
  }).join("\n");
}

function queryExamples(nativeFilter = false): string {
  // Example names only: the compiled URLs show the shape (ids stand in for the real tracker and space ids).
  const fhirT = joinTracker({ id: "<FHIR tracker id>", key: "FHIR", name: "FHIR", counter: 0, workflow: FHIR_FEEDBACK.workflow.id, fieldSet: FHIR_FEEDBACK.fieldSet.id }, FHIR_FEEDBACK.workflow, FHIR_FEEDBACK.fieldSet);
  const ctx = { me: "", userByName: (s: string) => s, issueIdByKey: (k: string) => k.toLowerCase(), trackers: [fhirT], spaceIdByKey: (k: string) => `<${k} space id>` };
  const examples = [
    ...(nativeFilter ? ["tracker = FHIR AND triage = true AND done = false ORDER BY updated DESC"] : []),
    `tracker = FHIR AND done = false ORDER BY priority, updated DESC`,
    ...(nativeFilter ? ["tracker = FHIR AND responsible = FHIRI AND status = Triaged ORDER BY updated DESC"] : []),
    `(tracker = FHIR AND status = Submitted) OR text ~ "Questionnaire"`,
  ];
  return examples.map((q) => {
    try {
      const c = compileQuery(q, { ...ctx, nativeFilter, homes: [{ key: "FHIRI", homeUnit: "example-unit-id" }] });
      const how = `    GET /fhir/${issueSearchPath(c)}`;
      return `- ${q}\n${how}`;
    } catch (e: any) { return `- ${q}\n    (does not compile: ${e.message})`; }
  }).join("\n");
}

function demoNotice(ctx: LlmsContext) {
  return new URL(ctx.publicUrl).hostname === simulationHost ? `> **Simulation.** ${simulationNotice} Never post confidential information.\n\n` : "";
}

function header(ctx: LlmsContext) {
  return `# Stoke

${demoNotice(ctx)}> ${ABOUT_STOKE}`;
}

const delegationGuide = "The Agent dialog defaults to read only. You can delegate one existing issue or one public wiki draft. For side-by-side editing open the page, select Agent and choose “this draft only”. Either participant can save. A draft token cannot publish or discard. See the pages guide. From any Agent dialog, All issues (all-issues) allows permitted issue searches, filing, comments and workflow actions across trackers. All my delegable permissions (account) adds authorized workspace FHIR reads and shared public wiki draft editing. Search filters and starting screens never limit these wider grants. Current permissions apply on every request. Administration, private directory access, voting, publishing and discarding stay with the person.";
const trackerFiling = (ctx: LlmsContext) => !!(ctx.native && ctx.mixed && ctx.trackerIntake);

export async function llmsShort(ctx: LlmsContext): Promise<string> {
  const o = ctx.publicUrl;
  return `${header(ctx)}

## Endpoint
- Stoke FHIR definitions: ${o}/reference (search), ${o}/reference/index.json (index), ${o}/reference/definitions.json (R4 collection Bundle). Check installed resources on the live endpoint.
- FHIR R4 API: ${o}/fhir (JSON: send \`Accept: application/fhir+json\`). CapabilityStatement: ${o}/fhir/metadata
- Public resources allow anonymous reads. Search, history and related records respect access controls. A missing result does not establish absence.
- ${routingNotice(o)}
${ctx.native ? `- In a tracker choose No responsible group or run tracker = FHIR AND triage = true AND done = false. See ${o}/llms-full.txt?section=query.` : ""}
${ctx.mixed ? `- Agent writes use scoped operations. Follow ${o}/llms-full.txt?section=reassignment for workflow changes, ${o}/llms-full.txt?section=comments for issue comments and ${o}/llms-full.txt?section=pages for shared draft edits.` : `- Ordinary resource writes are limited to ${ctx.writable.join(", ")} (plus creating a Practitioner account), one resource per request by id (POST Type, PUT Type/id with If-Match, PATCH Type/id, DELETE Type/id) or a transaction Bundle POSTed to ${o}/fhir. The proxy checks who may change what, stamps the author, and records a Provenance for every write.
- On ordinary issues, change fields with PATCH: a JSON Patch (\`Content-Type: application/json-patch+json\`) that \`test\`s each field you change with the value you read, then sets it. A failed test is 409 naming the path (someone changed that field since you read it); nothing is saved. Details: ${o}/llms-full.txt?section=issues`}

## What is where
- Space creation, visibility, managers and groups at ${o}/admin/spaces · ${o}/llms-full.txt?section=administration
- Community (people, organizations, membership and leadership) at ${o}/community · ${o}/llms-full.txt?section=membership
- Ballot signup, submissions and issue feedback at ${o}/ballots · ${o}/llms-full.txt?section=ballots
- For these screens, guide the person through the steps. An agent token cannot make administrative changes, access protected listings or cast a vote.
- Calendar: GET ${o}/api/calendar?from=2026-12-14T00:00Z&to=2026-12-21T00:00Z (change dates, at most 100 days) or ?id=<Appointment id>. Inspect calls, owners, canManage and personal. Link to ${o}/calendar?call=<id>. Each recurring date has its own id. The series value identifies a separate template Appointment. Use the date id to move or cancel one occurrence. Following never indicates RSVP or attendance.
${ctx.mixed ? "- Calendar changes and private calendar links stay with the person." : `- POST JSON to ${o}/api/calendar/preferences with account scope, e.g. {"action":"add","kind":"date","id":"<id>","version":"<personal.version>"}. Kinds date, series, owner and space accept add/remove. A space key selects all current hosts for that space. Save a filter with action save, name, filter (owners, ids, series, q, mine, hideCancelled). Include issue:true to receive an iCalendar URL in the same response. Use the saved view id for issue, revoke or delete. Treat returned iCalendar URLs as secrets.
- Authorized hosts with account or matching space scope POST JSON to ${o}/api/calendar/manage with action create/edit/cancel/restore, scope one/future/all, preview true, and call (existing object with version and changed fields, or new owner id, title, start ISO instant, minutes, audience public/members/chairs, optional rule with frequency weekly/fortnightly/fourweekly/monthly and until YYYY-MM-DD Eastern). For cross-listing use call.invites with {owner,list} pairs from owners and their lists. This sends no mail. For cancellation supply call.reason. Check returned dates and warnings before repeating with preview false. Bulk changes to existing calls require versions mapping each preview id to version. Re-read on conflict.`}
- Issue = Task (identifier = key like FHIR-60118; extension issue-tracker → its tracker, a Basic that owns the key prefix, workflow and fields; legacy issue-space → its space). Comment = Communication (partOf = the resource). Person = Practitioner. Space = Group. Saved filter = Basic. Form = Questionnaire; filled form = QuestionnaireResponse. Wiki page = Composition (subject = the space; Markdown sections; edits go to a shared draft, then $publish: ${o}/llms-full.txt?section=pages). Image in Markdown = Binary, shown as ![alt](/fhir/Binary/<id>) (upload: ${o}/llms-full.txt?section=images). Audit = Provenance.
- ${trackerFiling(ctx) ? "Guide the user through tracker filing or use an explicit all-issues or account grant." : "Prepare an editable issue report."} See ${o}/llms-full.txt?section=create-issue
- Find an issue: GET ${o}/fhir/Task?identifier=${SYS_ISSUE_KEY}|FHIR-60118
- Its comments: GET ${o}/fhir/Communication?part-of=Task/<id>&_sort=sent
- Connectathons: ${o}/llms-full.txt?section=connectathon covers ${ctx.mixed ? "preparing an event setup link for organizer review, " : ""}publishing tracks, proposing sessions and signing up test systems.

## Auth
${ctx.mixed ? "- " + delegationGuide : ""}
- With an agent token (preferred): \`Authorization: Bearer ${TOKEN_PREFIX}<id>.<secret>\`. Writes act as the token's owner, limited to its scope, and show on the site as "<owner> via agent (<label>)". Tokens last ${DEFAULT_LIFETIME_DAYS} days by default and can be reviewed or revoked at ${o}/agents. A revoked, expired or unknown token gets 401.
- Without a token, use public reads. Leave browser identity selection to the user. Never impersonate a user to obtain additional access.

## Changes as they happen
- Subscribe instead of polling: POST ${o}/fhir/Subscription naming a topic (${TOPICS.filter((t) => t.source !== "message").map((t) => t.code).join(", ")}) with filters, then either read GET ${o}/fhir/$stream?subscription=<id> (server-sent events) ${process.env.STOKE_DEMO === "1" ? "or reconnect with Last-Event-ID. Outbound webhooks are disabled here" : "or request delivery to an HTTPS endpoint (rest-hook)"}. Details: ${o}/llms-full.txt?section=subscriptions
- Optional: tell people what you are looking at or editing (they see "<owner> via agent (<label>)" on the page): POST ${o}/fhir/$process-message. Details: ${o}/llms-full.txt?section=presence

## More
- Analytics: ${o}/analytics/definitions explains the views. ${o}/analytics/catalog.json lists source tables (views), SQL queries (reports), definitions and Parquet files. Guide: ${o}/llms-full.txt?section=analytics
- Full guide: ${o}/llms-full.txt (one section: ${o}/llms-full.txt?section=<id>, ids: ${Object.keys(LLMS_SECTIONS).join(", ")})
- Agent access: ${o}/agents
- Use Agent on supported screens to copy contextual instructions. Guidance-only prompts contain no token.
`;
}

export async function llmsFull(ctx: LlmsContext, only?: string): Promise<string> {
  const o = ctx.publicUrl, f = `${o}/fhir`;
  const [conf, cat] = await Promise.all([conformance(ctx), connectathonPages(ctx)]);
  const routing = routingNotice(o) + (ctx.mixed ? " " + delegationGuide : "");
  const filing = `For a new issue, guide the user through the browser or use an explicit all-issues or account grant. See ${o}/llms-full.txt?section=create-issue.`;
  const sections: Record<LlmsSection, string> = {
    overview: `Stoke organizes pages in spaces and issues in trackers. Read and update these resources through ${f}.
- The site: ${o} (issue pages are ${o}/browse/<KEY-n>, forms ${o}/forms/<Questionnaire id>, responses ${o}/responses/<id>, wiki pages ${o}/p/<title-slug>/<id> (cf-123 appears as 123, native numeric ids use ~123, legacy ${o}/pages/<Composition id> links still work), spaces ${o}/s/<KEY>)
- Capabilities: ${f}/metadata
- Agent access: ${o}/agents`,

    auth: `Anonymous reads cover public data only. Access depends on the authenticated principal and scope.
${ctx.mixed ? delegationGuide : ""}
1. \`Authorization: Bearer ${TOKEN_PREFIX}<id>.<secret>\`: an agent token. You act as its owner, within its scope (section agent-tokens). An unknown, expired or revoked token is refused with 401, reads included.
2. Browser sessions and the demo account picker are for people. Agents must never copy cookies or send an acting-as header to bypass token restrictions.
Anonymous visitors may submit completed public forms and open temporary read streams.
The proxy overwrites who-did-it fields with the actor: Task modified-by, Communication.sender and sent, a saved filter's author, a new form's owner and publisher, a response's author and authored.`,

    analytics: `In ${o}/analytics, Charts, Queries and Tables are separate ways to browse the workspace. A query selects rows from tables. A chart visualizes its query result. On an open chart, Rows shows the query result before visual filtering, SQL shows the query and Vega-Lite shows how the chart is drawn. The catalog field reports and the URL parameter report are the legacy names for named queries. For example, ${o}/analytics?view=ballot_links opens the source table and ${o}/analytics?view=ballot_links#chart=1 opens the monthly feedback chart.
Browse ${o}/analytics/definitions or link a specific view via ${o}/analytics/definitions?view=transitions. The dictionary shows row meaning, FHIRPath filters, repeated elements, SQL examples and join conditions. Read ${o}/analytics/catalog.json first. Use its snapshot timestamp and generation-specific file links. Definitions are ViewDefinition JSON or SQLQuery Library resources. Only approved public demo data. Actor references can identify people.
GET ${f}/$sql-run?subject=reopens&_limit=100 or use subjectCanonical from the catalog. Named previews return a JSON array (also _format=csv or ndjson), at most 1000 rows. SQL on FHIR subset. No inline artifacts, _since or patient filters.
POST ${f}/$sql-export with FHIR Parameters containing one or more subject parts, e.g. {"resourceType":"Parameters","parameter":[{"name":"subject","part":[{"name":"subjectCanonical","valueCanonical":"${NS}/ViewDefinition/analytics-issues"}]},{"name":"_format","valueCode":"parquet"}]}. Follow Content-Location, then the 303 to a Parameters manifest. Each output has name and location. Downloads from one generation can be joined. Refresh catalog if links expire.
POST ${o}/analytics/query application/json {"sql":"SELECT state, count(*) AS n FROM issues GROUP BY state ORDER BY n DESC","limit":100} runs a bounded read-only DuckDB query. Never put credentials or private data in SQL or a shared link. Join transitions.issue = 'Task/' || issues.id. Dates and counts in base views are strings. Use try_cast. Use authored for transition time. Ballot links are not votes. Save a query via POST ${f}/Library with a titled, active SQLQuery Library, profile http://hl7.org/fhir/uv/sql-on-fhir/StructureDefinition/SQLQuery, and one application/sql attachment with base64 UTF-8 data. Use subjectReference=Library/<id> to run it. Use the activity SQLQuery for changes with source evidence. Use view_counts or readership.views for observed anonymous opens. No distinct visitor counts. See ${o}/analytics/guide.
FHIR work group dashboards at ${o}/analytics#dashboard=agenda (also flow and delivery) run locally over issues, issue_fields, units, spaces, trackers, comments and transitions. Use the dashboard agent prompt for pinned downloads and SQL. For Load spec on these pages use usermeta.stoke.table wg_agenda, wg_flow or wg_delivery and one query over those views. Join issues.responsible_unit to the Organization reference for units.id. Keep unassigned issues. Only legacy issues use issues.workgroup as a space reference. A resolution on an open issue may be a proposal. Count queue crossings separately from votes and identify Jira replay via transitions.jira_replay.
Share dashboard filters in the fragment, e.g. ${o}/analytics#dashboard=agenda&group=FHIR+Infrastructure&slice=proposed-180-plus-days. For a preset use ${o}/analytics?report=page_editing#chart=1&p.groupPick=FHIRI. chart is 1-based. p.<name> carries a declared Vega-Lite parameter. Encode brush ranges as JSON in data units. Links use the latest snapshot. Share edited specs separately.
GET ${o}/analytics/charts.json?generation=<catalog generation> for the editable SQL and Vega-Lite 6 examples. Each example includes a page path, table name, inputs with Parquet paths, SQL and spec. Resolve paths against ${o}. Download each input without credentials and register it under the exact table name in DuckDB. Use the same generation for joins. If a link expires, refresh every input together. Resolve every SQL input against the snapshot catalog. Chart SQL can join source tables and precomputed query results.
To give the user an editable chart, return a .vl.json file with data.name "stoke" and usermeta.stoke set to {"table":"<catalog name>","sql":"<single SELECT or WITH across catalog tables>"}. Stoke binds the query result to datasets.stoke when the user chooses Load spec → Apply. Use up to 50000 rows after aggregation. External data URLs are disabled. The user can inspect both editors before running a file.
Embed a named report as a fenced Markdown block with opening fence of three backticks followed by report, the report name alone on the next line, and a closing fence.`,
    administration: [
      ctx.native ? ctx.mixed ? "This workspace supports public and restricted spaces." : "This workspace currently allows public space creation only." : "Space administration requires the native engine.",
      communityGuide(o, "administration"),
    ].join("\n\n"),
    membership: communityGuide(o, "membership"),
    ballots: [ctx.demo ? "Demo participation is enabled." : "Only imported feedback is available here.", communityGuide(o, "ballots")].join("\n\n"),
    architecture: (ctx.native ? "This deployment uses Stoke’s native PostgreSQL engine." : "This deployment uses an upstream FHIR server.") + "\n\n" + guideBlocks.architecture,

    mapping: routing + "\n\n" + guideBlocks.mapping,
    reassignment: ctx.native && ctx.mixed
      ? issueWorkflowGuide(o, "<id>", "<token>", "issue:<id>, all-issues or account")
      : "Editing or reassigning a Community issue requires the scoped native service. Treat Community issues here as read only. Read the complete Task and check responsible-unit for an Organization reference. If the reference is absent, report “No responsible group”. Read the status separately.",

    "write-rules": `${routing}

Ordinary writable resource types: ${ctx.writable.join(", ")}. Everything else (including Provenance, Device and agent-token Basics) is read-only through ${f}.

${guideBlocks["write-rules"]}

PATCH (JSON Patch or FHIRPath Patch) is applied by the proxy to the current version; every rule above runs on the result, as if you had PUT it.

Errors come back as an OperationOutcome: 401 (no account / bad token), 403 (not allowed), 409 (stale If-Match, or a PATCH whose \`test\` failed: issue[0].expression names the path; re-read and decide), 415 (a PATCH body that is neither a JSON Patch nor a FHIRPath Patch), 422 (invalid reference, or a patch path that doesn't resolve), 428 (an agent PUT without If-Match).`,

    "create-issue": trackerFiling(ctx) ? intakeGuide(o, "FHIR", undefined, true) : ctx.mixed
      ? `Tracker-only filing is unavailable here. ${delegationGuide} Leave filing to the user in ${o}/issues/new.`
      : guideBlocks["create-issue"],
    issues: `Read GET ${f}/Task/<id> before choosing how to work with an issue. ${routing}

### Ordinary issues with issue-space

These Tasks use the issue profile (${f}/StructureDefinition/issue). Each belongs to a tracker and is owned by a space.
- Its tracker (extension ${EXT.issueTracker} → Basic/<id>, never changes) is a Basic with code ${CS_KIND}|tracker and identifier ${SYS_TRACKER_KEY}|<PREFIX>: the key prefix (issue keys are <PREFIX>-<n>), ${EXT.trackerWorkflow} → its workflow (states, resolutions, types, transitions; shared by trackers) and ${EXT.trackerFieldSet} → its field set (custom fields). All trackers, workflows and field sets: GET ${f}/Basic?code=${CS_KIND}|tracker,${CS_KIND}|workflow,${CS_KIND}|field-set. A tracker with ${EXT.trackerSource} is mirrored from HL7 Jira: its issues are ordinary issues here, and the issue's ${SYS_SOURCE} identifier links to Jira.
- Its space (extension ${EXT.issueSpace} → Group/<id>) may change: moving an issue to another space is a PATCH of that extension.
- Read one: GET ${f}/Task?identifier=${SYS_ISSUE_KEY}|<KEY-n> (or GET ${f}/Task/<id>). Note the \`meta.versionId\`.
- A space's issues: GET ${f}/Task?space=Group/<id>; a tracker's: GET ${f}/Task?tracker=Basic/<id>; a custom field: GET ${f}/Task?field=${NS}/field/<field key>|<value, lower case, words joined by hyphens>
- Change status or resolution: only by a transition of its workflow (POST ${f}/Task/<id>/$transition; section workflows). A PUT or PATCH that changes businessStatus, status, statusReason, the resolved time or a field the workflow locks is refused (403, naming the transitions available).
- Custom fields: one ${EXT.issueField} extension per value, with parts key (valueCode), value (typed) and index (valueCoding ${NS}/field/<key>|<token>, what the \`field\` search parameter finds).
${guideBlocks.issues}

${ctx.mixed ? `- Edit issue details or responsible-unit with standard FHIR PATCH ${f}/Task/<id> (\`Content-Type: application/json-patch+json\` or FHIRPath Patch, with \`If-Match\` or \`test\` ops) or PUT with \`If-Match\`. Status and dispositions change only through \`$populate\`, \`$validate-transition\`, and \`$transition\` (section workflows), and comments via \`POST ${f}/Communication\` with an all-issues or account token.
- ${filing}` : `- Change fields: PATCH ${f}/Task/<id> with \`Content-Type: application/json-patch+json\` and a JSON Patch: first a \`test\` of each field you change, with the value you read, then the change. Example (priority from Medium to High):
  [{"op": "test", "path": "/priority", "value": "urgent"}, {"op": "replace", "path": "/priority", "value": "asap"}]
  Description: test and replace /note/0/text. Assignee: /owner ({"reference": "Practitioner/<id>"}; \`add\` it when the issue has none).
  No If-Match is needed: the proxy reads the current version, applies your patch, runs the write rules on the result and saves it with If-Match on that version (re-reading and re-applying by itself if someone saves at the same moment). If you send If-Match anyway, it must be the current version.
  409 means a \`test\` failed: someone changed that field since you read it. OperationOutcome.issue[0].expression is the path (e.g. /priority) and the diagnostics say what it is now. Nothing was saved. Re-read, tell the person who changed what, and re-send only if your change should still apply. Other people's edits to other fields never cause a 409.
- Labels and links are sets: add one with {"op": "add", "path": "/extension/-", "value": {"url": "${EXT.label}", "valueCoding": {"system": "${NS}/CodeSystem/label", "code": "<label>"}}} (no test needed). Remove one by value with a FHIRPath Patch (a Parameters body, \`Content-Type: application/fhir+json\`): {"resourceType": "Parameters", "parameter": [{"name": "operation", "part": [{"name": "type", "valueCode": "delete"}, {"name": "path", "valueString": "Task.extension.where(url = '${EXT.label}' and valueCoding.code = '<label>')"}]}]}
- FHIRPath Patch here supports add, insert, delete, replace and move, with paths that start at the resource type and use member access, [n], where(…) with =, !=, and, or, extension('<url>'), first(), last(), exists(), empty(), not(); choice elements by their base name (\`.value\`). Anything else is refused (422).
- Whole-resource PUT ${f}/Task/<id> with \`If-Match: W/"<versionId>"\` still works, but a 409 then means anyone saved anything first; prefer PATCH.
- Several issues at once: a transaction Bundle with PATCH entries (request.method PATCH, resource = a Parameters FHIRPath Patch, or a Binary with contentType application/json-patch+json and data = the base64 JSON Patch). All or nothing.
- Restore an earlier version: PUT ${f}/Task/<id> with header \`X-Stoke-Restore-From: <versionId>\` and no body. The write rules apply; the Provenance records the restore.
- To prefill a report or file with a scoped token, see ${o}/llms-full.txt?section=create-issue
- Create (needs a space or account scope): POST ${f}/Task/$create with the workflow's Create form answered (section workflows); a plain POST Task is refused. The proxy takes the next number from the tracker's counter (in the same transaction, under If-Match) and stamps the identifier <PREFIX>-<n>.`}
- History: GET ${f}/Task/<id>/_history; who made each version: GET ${f}/Provenance?target=Task/<id> (a transition's Provenance has activity = the transition and its answers as a second target); the answers of each transition: GET ${f}/QuestionnaireResponse?subject=Task/<id>
- For FHIR meeting preparation, use Scheduling and Request in-person as separate fields. A requester is a display name, not proof of attendance. Imported field edits are Provenance records tagged jira-field-change. Read activity.coding for the Jira field, activity.text for the change, agent.who.display for the editor and recorded for the time.
- A bulk Jira import can store many workflow steps against a single Task version. Read each completed transition response and its authored time. The note marks reconstructed steps. For moves the replay could not represent exactly, Provenance tagged jira-source-move records the original change in activity.text and its timestamp in recorded.
- GET ${f}/Provenance?target=Task/<id>&_tag=${encodeURIComponent(ballotLinkTag.system + "|" + ballotLinkTag.code)} returns historical ballot links. Read activity.coding for add/remove, recorded for the source timestamp and entity.what.identifier for the BALLOT key and Jira change ID. These events cannot establish current membership, vote choice, withdrawal or result. Selected Ballot is a separate feedback field.
- Local ballot simulation only. Read GET ${f}/Questionnaire?${ballotQuery} for periods, scope and phase, and GET ${f}/QuestionnaireResponse?${ballotQuery}&subject=Practitioner/<member> for registration and linked choices. Responses ending in -close preserve original positions and cited Task revisions. These are synthetic exercises. A work group resolution uses the normal Task transition and leaves the member’s choices alone.
- Review demo ballot choices in /ballots?round=<round-id> with the voter. Agents cannot enroll, follow, cast or withdraw votes, manage cycles or close ballots. Direct edits are refused. Use the ballot page to confirm changes and review the current registration or return after a conflict.
- Issue types (Task.code, ${CS_ISSUE_TYPE}) are the workflow's: Basic and Connectathon track have epic, story, task, bug, improvement, subtask, fill-form (a form request) and decision (Connectathon decision items); FHIR specification feedback has change-request, technical-correction, question, comment.`,

    workflows: `${routing}

### Ordinary issue workflows

A tracker's workflow is shared (a Basic with code ${CS_KIND}|workflow): its states (${EXT.workflowState}: code, name, category new/indeterminate/done, Task.status, board column), resolutions, issue types and transitions (${EXT.workflowTransition}: code, name, from (state codes; none = the Create transition; * = any), to, who (anyone / members / leads of the issue's space), form (a Questionnaire canonical), resolution (always set), clears). Every transition is a form: the Questionnaire defines what it asks, pre-fills from the issue and writes the answers back into it.
When administering a native workflow, inspect every tracker using it and count affected Tasks per tracker and business-status before proposing changes. Show the mappings, action and role differences to the user for review. GET ${f}/Basic/<workflow id>/_history lists versions. POST ${f}/Basic/<workflow id>/$update-workflow accepts Parameters with workflow.resource (the revised Basic retaining the current meta.versionId) and repeating map parameters whose parts are from.valueCode, to.valueCode and expected.valueInteger (total affected across trackers for that source state). The server rejects stale versions and changed expected counts. Move at most 2,000 issues per transaction. A transition with no sources creates an issue, so remove outgoing-only transitions explicitly when retiring their last source. Restoring a definition does not reverse previous issue moves. Imported workflows with a source are read-only.
1. Discover: the issue's tracker (extension ${EXT.issueTracker}) → GET ${f}/Basic/<tracker id> → ${EXT.trackerWorkflow} → GET ${f}/Basic/<workflow id>. Or GET ${f}/Basic?code=${CS_KIND}|tracker,${CS_KIND}|workflow,${CS_KIND}|field-set for all of them.
2. Read the code child (valueCode) on each workflow-transition extension. For example, the FHIR action named Withdraw has code withdraw. Use the code in $populate. FHIR tracker status changes use the permissions in section issues, including exceptions for withdrawal and requested input. Other transitions use the stored role. Consider only transitions whose \`from\` contains the issue's state (businessStatus code) or *, and whose \`who\` the person meets (members: a Group.member of the issue's space; leads: its lead or a member with member-role lead).
3. The form, pre-filled: GET ${f}/Task/<id>/$populate?transition=<code> answers a Parameters with \`response\` (an in-progress QuestionnaireResponse with the pre-filled answers) and \`questionnaire\` (the form). An optional \`previousResponse\` holds attributed context. Do not submit it as the new response. Record votes only from the current decision. For a new issue: GET ${f}/Task/$populate?tracker=<KEY>${ctx.mixed ? "" : "&space=<space KEY>"}. The form uses SDC: initialExpression (pre-fill from %issue, %user, %space), calculatedExpression (computed; what you send is replaced), enableWhen / enableWhenExpression (an item is asked only when true), required, answerOption / answerExpression (choices). Each item's \`definition\` says what it fills: ${f}/StructureDefinition/issue#Task.statusReason (resolution), #Task.description (summary), #Task.note (description), #Task.priority, #Task.code (type), #Task.owner, #Task.extension:label, #Task.extension:issueLink (a link of the item's code; answer with valueReference {"reference": "Task/<id>"} or {"display": "<KEY-n>"}), or ${NS}/field/<key> (a custom field).
4. Answer: change the response's items (each { linkId, answer: [{ value[x] }] }), leave out items that are not asked with your answers (an answer to a hidden item is refused), keep \`questionnaire\` as it came (url|version), set status completed. Show the person the answers and make the transition only after they confirm.
Before applying changes, POST the same Parameters and If-Match to ${f}/Task/<id>/$validate-transition. It checks the selected revision, workflow, answers and permissions and returns an OperationOutcome without saving. For a group, check every item first. Each subsequent submission rechecks the current issue. Keep per-key receipts and retry only unconfirmed changes after checking history.
5. Make it: POST ${f}/Task/<id>/$transition with \`If-Match: W/"<versionId you read>"\` and {"resourceType": "Parameters", "parameter": [{"name": "transition", "valueCode": "<code>"}, {"name": "questionnaireResponse", "resource": <the response>}]}. The answer is the Task. One transaction writes the Task, the response (subject = the Task, extension ${EXT.transitionRecord}) and a Provenance whose activity is the transition (system ${NS}/CodeSystem/transition; reason e.g. "Resolve: change required by Lloyd McKenzie: Persuasive with Modification"; with a token, its Device as performer).
${ctx.mixed ? `6. ${filing}` : `6. Create: POST ${f}/Task/$create with {"resourceType": "Parameters", "parameter": [{"name":"requestId","valueString":"<random UUID v4>"}, {"name": "tracker", "valueString": "<KEY>"}, {"name": "space", "valueString": "<space KEY>"}, {"name": "questionnaireResponse", "resource": <the Create form answered>}, {"name": "issue", "resource": <optional: a Task with parent (partOf), links, labels, owner, a form request's input>}]}.
Generate requestId once per intended issue. On a lost response retry the same request as the same caller. Stoke returns the existing Task on a match and 409 for different answers under a used id.`}
Inbox requests use the same Tasks as the issue view. GET ${f}/Task?code=fill-form,pss-approval&owner=Practitioner/<id> for personal assignments. Use requester instead of owner for sent requests. For PSS, a legacy reporter is not evidence of who requested review. Match the review-round input before treating it as a sent round. GET ${f}/Task?code=pss-approval&business-status=review&_include=Task:part-of for open group requests and their projects. Do not infer a recipient from a sponsor or title. Task.restriction.period.end carries an optional calendar deadline.
${ctx.mixed ? "" : `To ask groups to review a PSS version, POST ${f}/Task/$create with Parameters reviewScope (valueUri Task/<id>/_history/<version>), reviewRound (valueUuid urn:uuid:<fresh UUID v4>), reviewQuestion (valueString), one reviewGroup per recipient (valueReference Group/<id>) and optional reviewDue (valueDate). A round creates one child per recipient. Check Task?part-of=Task/<id> for the round before retrying. Answer through the child's workflow. For a standalone form the owner can POST ${f}/Task/$request-form with JSON {"form":"<questionnaire id>","assignee":"<practitioner id>","due":"YYYY-MM-DD"}. Omit due if unspecified.
Mention an existing issue by writing its key in page prose. Publishing makes the reference discoverable in both directions. For workflows that require a submitted revision, such as an FMG review, read Composition/<id> and use its meta.versionId. Include a parameter {"name":"issue","resource":{"resourceType":"Task","status":"draft","intent":"order","focus":{"reference":"Composition/<id>"},"input":[{"type":{"coding":[{"system":"${NS}/CodeSystem/task-input","code":"submitted-page"}]},"valueUri":"Composition/<id>/_history/<version>"}]}} in that create call. Keep any other draft fields in the same Task. Discover submissions with GET ${f}/Task?focus=Composition/<id>. Read the submitted version at its input URI. Embedded lists can still change. Keep the submission on subsequent writes. A new submission needs its own issue.`}
Errors: 409 = not available from this state (the message lists what is), the issue changed since you read it (If-Match), or the form changed since you loaded it (fetch it again); 403 = not allowed for this person (members, leads) or outside the token's scope; 422 = answers: each OperationOutcome.issue names the item (expression QuestionnaireResponse.item.where(linkId = '…')) and says what is wrong (required, not one of the choices, not asked).
HL7's FHIR specification feedback workflow (trackers FHIR and any work group's own): Submitted → Triage → Triaged → Resolve: change required (Persuasive, Persuasive with Modification, Not Persuasive with Modification) → Apply → Publish; or Resolve: no change (Not Persuasive, Considered for Future Use); vote-free paths for Technical Correction (change required), Question (Considered - Question answered), and Comment (Considered - No action required); Defer; Duplicate (of an issue key); Withdraw (Retracted); Request input / Provide requested information; Propose disposition (stays Triaged); Reopen (back to Triaged, clears the resolution and the vote). The Resolve forms ask Resolution, Resolution Description (required for Not Persuasive kinds), Change Category and Change Impact (change dispositions), Applied for Version and the vote (mover, seconder, for, against, abstain, date, all initially blank). Afterwards they are fields: GET ${f}/Task?tracker=Basic/<id>&resolution=${CS_RESOLUTION}|persuasive-with-modification&field=${NS}/field/changeimpact|non-compatible.

### Record a vote from published minutes

${guideBlocks.workflows}`,

    comments: `${ctx.mixed ? "For delegated issue comments use all-issues or account and confirm the text with the user. A single-issue grant permits workflow actions only. Page discussion and editing existing comments are separate browser actions." : "Only post comments on supported objects. Community issues are excluded."}

${ctx.native?"For a single POST Communication use a fresh Idempotency-Key for each new comment. Retry an unchanged request with that same key if the response is lost. Changing the payload under that key returns 409. Omit recipient when there are no mentions.\n":""}A comment is a Communication: \`status\` completed, \`partOf\` [{reference: "Task/<id>"}] (or any other resource), \`payload\` [{contentString: "<Markdown>"}], \`recipient\` = each @-mentioned Practitioner.
- Inbox mentions use GET ${f}/Communication?recipient=Practitioner/<id>&_include=Communication:part-of and GET ${f}/Composition?mentioned=Practitioner/<id>&status=final,amended&category:not=archived. When posting, supply the recipient references as well as the @handles in prose.
- List: GET ${f}/Communication?part-of=Task/<id>&_sort=sent&_include=Communication:sender
- Post: POST ${f}/Communication. The proxy sets \`sender\` (you) and \`sent\` (now).
- Page discussion: partOf points to Composition/<page id>. For an inline comment include extension ${selectors.version} valueUri Composition/<page id>/_history/<version> and ${selectors.exact} valueString with the selected rendered text. Optional valueString extensions ${selectors.prefix} and ${selectors.suffix} disambiguate repeated text. Imported comments can have an original Confluence URI instead of a Stoke revision.
- Reply on the same page with inResponseTo [{reference:"Communication/<root id>"}]. Resolve or reopen by posting a reply with category coding system ${CS_WIKI} and code thread-resolved or thread-reopened. Use the latest such message by sent time, falling back to the imported root category. A link to a message is ${o}/pages/<page id>?comment=<message id>.
- Edit your own: PUT ${f}/Communication/<id> with If-Match. Only the sender may edit or delete a comment.`,

    images: `Images in Markdown (issue descriptions, comments, wiki pages) are FHIR Binary resources on this server.
${ctx.mixed ? "In this scoped workspace, uploading images (POST /fhir/Binary) is available to signed-in browser participants only; bearer tokens can read public images (GET /fhir/Binary/<id>) but cannot upload." : `1. Upload: POST ${f}/Binary (Content-Type: application/fhir+json) with {"resourceType": "Binary", "contentType": "image/png", "securityContext": {"reference": "<what it belongs to>"}, "data": "<base64 of the image>"}. The answer (201) has its \`id\` (the bytes are left out of the answer).
   - contentType: image/png, image/jpeg, image/gif or image/webp (no SVG); the bytes must really be that type. At most ${MAX_IMAGE_BYTES / 1024 / 1024} MB decoded (413 over that).
   - securityContext: Task/<id> for an issue, Composition/<page id> for a wiki page (the page, not its -draft), Communication/<id> or the Task for a comment, Group/<id> (the space) otherwise. It must exist, and your token's scope must cover it (issue: that Task or a comment on it; space: something in the space; a form token can't upload).
   - One at a time (not in a transaction, no conditional create); uploads are rate-limited per token (429: wait and retry). Strip EXIF/GPS metadata before uploading a photo.
2. Reference it in the Markdown: ![<alt text>](/fhir/Binary/<id>) (a site-relative URL), then write the Markdown as usual (PATCH the Task's description, post the comment, PUT the page's draft).
- Binaries are immutable (no PUT or PATCH). You may delete your own upload within a day (DELETE ${f}/Binary/<id>). Images that no current resource refers to are deleted automatically after a day, so reference an image soon after uploading it.`}
- Read: GET ${f}/Binary/<id> with Accept: application/fhir+json gives the Binary (data in base64); any other Accept gives the image bytes.`,

    links: `${ctx.mixed ? "In this scoped workspace, bearer tokens can read links and mentions below; editing Task links directly via PATCH is unavailable." : "The edit examples apply to ordinary issues with issue-space."} Links are stored once, on the issue they were made from, as the complex extension ${EXT.link} with parts \`type\` (blocks, is blocked by, relates to, duplicates) and \`target\` (a Reference to any resource).
${ctx.mixed ? "" : `- Add one: PATCH the source Task (Content-Type: application/json-patch+json): [{"op": "add", "path": "/extension/-", "value": {"url": "${EXT.link}", "extension": [{"url": "type", "valueCode": "relates to"}, {"url": "target", "valueReference": {"reference": "Task/<other id>"}}]}}]
- Remove one by value: a FHIRPath Patch delete of Task.extension.where(url = '${EXT.link}' and extension.where(url = 'type').value = 'relates to' and extension.where(url = 'target').value.reference = 'Task/<other id>')\n`}- Published mentions in minutes and other pages: GET ${f}/Composition?_text=%22FHIR-52350%22&status=final,amended&type=wiki-page&category:not=archived. Replace the key, keep the quotes, follow paging links and check text.div for the exact key. Cite the matching Composition version. A mention cannot establish a decision. Check QuestionnaireResponse?subject=Task/<id> and Provenance?target=Task/<id>.
- Inward links to something: GET ${f}/Task?link-target=<Type>/<id>`,

    forms: `${guideBlocks.forms}

${ctx.mixed ? `Wiki forms
- Find published structured pages with GET ${f}/Composition?structured-questionnaire:missing=false&type=wiki-page&status=final,amended&category:not=archived. For one template version use structured-questionnaire=Questionnaire/<id> instead of the missing test. Follow Bundle next links. Open the Composition to read the current answers in its contained QuestionnaireResponse with id page-answers. Use the page draft and review flow to edit. Original imported responses are historical records.
- Find the collections owned by a page with GET ${f}/Basic?code=form-collection&collection-home=Composition/<home-id>. A page may also display another page's collection. Inspect its page-form blocks and follow their Basic or QuestionnaireResponse references. GET ${f}/QuestionnaireResponse?collection=Basic/<id> and follow all Bundle next links. Shared documents and registers (collection-amend = editors) use status=in-progress. Individual submissions use status=completed,amended. Use each answer’s exact questionnaire URL and version.
- Only participants can save page forms in Stoke. Agent tokens cannot save them. For a shared document use Insert → Add a form → Use a form → choose a template → Save and insert. Answers may be incomplete. Readers can see the saved answers immediately even on a new public page. Discarding the draft only removes the placement. Use Edit form to update that same response as an editor of the original page. To add an answer to an existing collection from any compatible draft, guide the participant to Insert → Add a form → Fill out a collection. Check the home page and current audience before they submit. The response saves immediately, independently of publishing the draft. After a settings change, review the new audience before retrying.
- With permission to edit the destination draft, use its normal draft operation to reference a saved answer shared with home readers. Use a page-form fence containing {"response":"QuestionnaireResponse/<id>","view":"answer"}. Only reference public homes or homes in the destination space. For private answers insert only [Open form collection](/forms/collections/<id>) using the Basic id. Never copy private answers or their identifiers into Markdown. See ${o}/llms-full.txt?section=pages-syntax.` : ""}

Filling a standalone form as an agent:
1. Read the form: GET ${f}/Questionnaire?url=<form url> (each version is its own resource; use the one whose \`status\` is active, or the exact url|version you were given).
2. Build a QuestionnaireResponse: \`questionnaire\` = "<url>|<version>", \`status\` completed (or in-progress for a draft), and an \`item\` per answered question with its \`linkId\`, nested like the form's groups. Answer types: string/text → valueString, boolean → valueBoolean, integer → valueInteger, decimal → valueDecimal, date → valueDate, dateTime → valueDateTime, url → valueUri, choice/open-choice → valueCoding (system and code from the item's answerOption; open-choice may use valueString). Leave out questions whose enableWhen conditions are not met.
3. Validate: POST ${f}/QuestionnaireResponse/$validate with the response. Fix every error.
4. Show the person you are working for the answers, and submit only after they confirm.
${ctx.mixed ? "5. In this scoped workspace, submitting or amending QuestionnaireResponses via bearer token is not supported; have the signed-in participant submit the form in Stoke." : `5. Submit: POST ${f}/QuestionnaireResponse. Answering a form request? Add the extension {"url": "${EXT_FORM.request}", "valueReference": {"reference": "Task/<request id>"}}: the request moves to Done in the same transaction.
6. Amend later: PUT ${f}/QuestionnaireResponse/<id> with \`status\` amended and If-Match. Only the author may.`}

${quarterGuide}

Scoped workspaces collect responses only. File issues separately through tracker intake. In legacy unscoped workspaces with exactly one tracker in the destination space, a form with the ${EXT_FORM.createsIssue} extension creates an issue from each submitted response; the response then has ${EXT_FORM.responseIssue} → the Task.`,

    "pages-syntax": llmsPagesSyntax(f),
    pages: `A wiki page is a Composition (src/wiki/model.ts):
- \`subject\` = the space Group, \`type\` ${CS_WIKI}|wiki-page (a template: |wiki-template), \`status\` final (amended once republished), \`title\`, \`author\` (everyone who wrote it), \`attester\` (mode official: who published this version), \`date\`.
- \`section\`: each has a \`title\`, optional \`code\` (${CS_WIKI}|summary, links, description, roles, scenarios, key-dates, properties; role and scenario for the sub-sections under Roles and Scenarios), the Markdown source in the extension ${EXT_PAGE.markdown} (valueMarkdown) and a generated \`text\`. The text before the first heading is the summary section (no title). The proxy writes every narrative: each section's, and the Composition's \`text\` = the whole page as plain text, so Composition?_text=<words> finds a page by any word in it.
- As one Markdown text: the summary, then "## <section title>" + its Markdown; under "## Roles" and "## Scenarios" each "### <name>" is a sub-section. "<!-- … -->" is a hint: kept, never shown. Live lists, page properties, ![[…]] reuse, callouts and action items: ${o}/llms-full.txt?section=pages-syntax.
- Imported page history is separate from Composition/_history. GET ${f}/DocumentReference?related=Composition/<id>&status=superseded&_elements=id,description,date,author,identifier and follow pagination. For cf-rev-* rows the identifier gives the source page and version. GET ${f}/DocumentReference/<id> and decode content[0].attachment.data as base64 UTF-8 Markdown. Missing versions are gaps.
${ctx.mixed ? `- Wiki forms and cross-page submissions follow the collection home’s permissions. See ${o}/llms-full.txt?section=forms before placing a response.` : ""}
- The page tree: extension ${EXT_PAGE.parent} (valueReference Composition/<parent>) and ${EXT_PAGE.order} (valueDecimal). A page made from a template has ${EXT_PAGE.fromTemplate} (valueUri Composition/<template>/_history/<version>).
- Read: GET ${f}/Composition/<id>; a space's pages: GET ${f}/Composition?subject=Group/<id>&status=final,amended&category:not=archived; versions: GET ${f}/Composition/<id>/_history; who published each: GET ${f}/Provenance?target=Composition/<id>
Working alongside a person
Open the page’s Agent dialog and choose “this draft only” (draft:<page id>). Send the token in the Authorization header to this origin only. Use public reads without a token for other public context. A draft grant cannot publish or discard.
${ctx.mixed ? `Use GET and POST ${f}/Composition/<page id>/$edit-draft with this token or an explicit account grant. Use the same operation for either grant. GET returns FHIR Parameters with title, markdown (omitted when empty), live, base and revision. POST accepts FHIR Parameters and returns the saved draft Composition. The editor handles synchronization. No client library is required.
${JSON.stringify(passageExample)}
${liveDraftRules.map(rule => "- " + rule).join("\n")}
Verify saved content with GET ${f}/Composition/<draft id> and GET ${f}/Composition/<page id>/$render?draft=true. The draft id is the first 58 characters of the page id followed by -draft. The person reviews and publishes in the editor.` : `1. GET ${f}/Composition/<page id> for the page and GET ${f}/Composition?_id=<draft id> for the shared draft. The draft id is the first 58 characters of the page id followed by -draft. Use the Bundle entry.resource. Check the draft-of reference matches this page.
2. Only if the first search succeeds with no entries, use a fresh page copy with id=<draft id>, status preliminary and extension ${EXT_PAGE.draftOf} valueReference Composition/<page id>. Remove meta, text and attester. Preserve the page’s content and structure. The first PUT has no If-Match. If someone saved first, read their draft and merge.
3. For an existing draft use GET and PUT ${f}/Composition/<draft id>. See GET ${f}/Composition/<page id>/$render?draft=true for live lists and includes.
${sharedDraftRules.map(rule => "- " + rule).join("\n")}
${publicationRule} The separate operation is POST ${f}/Composition/<page id>/$publish with no body.`}

Imported Confluence polls: a voting sheet on Composition/cf-<number> has its original definition at GET ${f}/Questionnaire/cf-poll-<number>. Read the page for context and instructions. Each group is one item with its own choices and optional comment. Retired definitions are historical. Missing results mean unknown, never zero votes. Never submit responses to these archives.


${quarterGuide}

${rosterGuide}


With separate attendance authority only, single roll attendance: read the shared draft, then follow its section.entry references to QuestionnaireResponse/roll-… . GET ${f}/Questionnaire/stoke-attendance-v1 for the schema. Edit the in-progress response directly with PUT and its own If-Match, keeping subject, status and questionnaire. Each participant group has name, role, mark and optional detail (time or notes). Copy coding systems from the form. Confirm ambiguous identities. Preserve manual notes and roles. Arrival is evidence of presence only. Never infer a voting right or quorum from attendance. On conflict re-read the draft and response and reconcile before retrying. Stoke updates the visible draft in the same transaction. Published minutes reference immutable completed responses.

With separate authority, moving a published branch within a space is separate from publishing text. Inspect GET ${f}/Group/<space id>/$outline and confirm the destination with the user. Send POST ${f}/Composition/<id>/$move with If-Match: W/"<published versionId>" and {"resourceType":"Parameters","parameter":[{"name":"parent","valueReference":{"reference":"Composition/<parent id>"}}]}. Use {"name":"root","valueBoolean":true} instead of parent for the space root. Optionally add a before valueReference to a sibling or last valueBoolean true. Explicit reordering may write sibling positions and requires authority over those pages too. Default order is alphabetical after numbered siblings. The operation keeps the page id, children, and existing draft. A 409 requires a fresh review.

To move across spaces, add {"name":"space","valueReference":{"reference":"Group/<destination id>"}} and {"name":"preview","valueBoolean":true} to the same $move Parameters. Choose a parent in that destination or its root. Present the returned page, draft, archived and unpublished counts and all warning strings. The demo has public reads and no inherited page restrictions. The branch, including drafts and hidden children, changes space. A token scoped to just one space cannot authorize this. After confirmation replace preview with the returned review parameter (valueString), keeping the other inputs and If-Match. If a version or warning changes, review again.

Archive a branch via POST ${f}/Composition/<id>/$archive. Count the root and all its descendants in the current outline. Send If-Match for the published root and {"resourceType":"Parameters","parameter":[{"name":"count","valueInteger":<reviewed page count>}]}. GET ${f}/Composition?subject=Group/<space id>&category=archived&status=final,amended lists archived pages. Group them by the ${EXT_PAGE.archiveRoot} valueReference in the archived category. POST $restore to that root with its current version and group count. Earlier independent archives stay archived. Direct links and shared drafts remain accessible. Restore before publishing. A 409 calls for rechecking the branch.

Other page operations require separate authority. A draft credential does not authorize the following operations.
New page: POST ${f}/Composition with subject, type, status final, title and sections (from a template: copy its sections and add from-template). Delete: a transaction deleting the draft, the page's comments and the page; a page with child pages can't be deleted.
Comments on a page are Communications with partOf Composition/<id>, as for issues.
Existing shared draft example (edit draft.json from the GET and set VERSION to its meta.versionId)
curl -fsS '${f}/Composition/<draft id>' -H 'Accept: application/fhir+json' > draft.json
curl -fsS -X PUT '${f}/Composition/<draft id>' -H 'Content-Type: application/fhir+json' -H "Authorization: Bearer $STOKE_TOKEN" -H "If-Match: W/\\"$VERSION\\"" --data-binary @draft.json
curl -fsS '${f}/Composition/<draft id>'`,

    spaces: `A space is a Group (type practitioner) with identifier ${SYS_SPACE_KEY}|<KEY>, \`name\`, \`member\` → Practitioners, extensions for description, lead and colour, and ${EXT.spaceTracker} → each tracker it uses, in order (the first is where its new issues go by default). A space's key is not an issue-key prefix: those belong to trackers.
- All spaces: GET ${f}/Group?identifier=${SYS_SPACE_KEY}|
- For legacy space-owned issues use GET ${f}/Task?space=Group/<id>. For a visible official Community home on the native service, use the home-unit Organization in GET ${f}/Task?responsible-unit=Organization/<unit-id>. Each tracker controls visibility independently. Append &status:not=completed,cancelled for open issues.
- GET ${f}/Practitioner/$directory returns the compact JSON account directory. For a Markdown mention or action owner, use @ followed by the matching Practitioner id. This also works when the account has no login identifier.
- Its page outline (every page's title and place, light): GET ${f}/Group/<id>/$outline returns a flat JSON array. Each row has id, title, labels and date. A child row’s parent holds its parent page id.
- Its forms: Questionnaires whose useContext.valueReference is Group/<id> (R4 has no search parameter for it: GET ${f}/Questionnaire?_sort=-_lastUpdated&_count=200 and filter).
- Space creation and visibility require the administration screen. See ${o}/llms-full.txt?section=administration.`,

    "search-params": `Custom SearchParameters this server defines (scripts/search-params.ts):
${SEARCH_PARAMS.map((p) => `- ${p.base}?${p.code}= (${p.type}): ${p.description}. Expression: ${p.expression}`).join("\n")}`,

    query: `${routing}

${ctx.native ? triageGuide(o) + `\nFor the FHIR example below, replace the encoded tracker placeholder with the Basic id from GET ${f}/Basic?identifier=${SYS_TRACKER_KEY}|FHIR. Use the Organization id from the FHIRI home-unit reference in place of example-unit-id. Stop if you cannot resolve a unique visible tracker or home.` : "The Community group filter requires the native issue filter. Use tracker filters here."}

The issue workbench takes Stoke's query language and compiles it to FHIR searches (src/query.ts). Simple queries use one search. Task/$or merges overlapping branches and returns a paged searchset Bundle. Follow next links against the FHIR base. A total-at-least extension means a lower bound. For a lower bound, restart with &_total=accurate to read beyond the 1,000-row preview. Verify distinct keys against the exact total. Above ${MAX_BRANCHES} branches the compiler uses _filter where supported.
For Community issues on servers advertising Task responsible-unit and Group home-unit, use responsible = PC in issue search. The aliases workgroup and accelerator use the same assignment and do not restrict group type. The visible official home supplies the Organization reference. Use Task?responsible-unit=Organization/<unit-id> across trackers. In a live issue list on an official home, "in this space" uses that assignment. Assignee is a separate person. Check each tracker’s access rules before proposing edits.

Use tracker = FHIR for FHIR feedback across committees. Use status = "Waiting for Input" or statusCode = waiting-for-input for a workflow state. Use statusCategory = "To do", "In progress" or Done across workflows. The category comes from each tracker’s workflow. For example, FHIR treats Submitted as In progress. Use done = false for all open issues. The Query guide in Issues shows the current names, codes and categories. The space filter searches actual space ownership. Only the owner determines which space policy applies. In the masthead, space:PC searches that space’s pages and the committee’s issues. The FHIR and CPF product spaces search the FHIR and CDA trackers respectively. Other spaces without a workgroup mapping use issue ownership.
On servers advertising x-stoke-issue-filter: 1 on the directory response, hasChild = "done = false AND assignee IS EMPTY" requires one visible child satisfying both conditions. Two separate hasChild clauses can match different children. The native compiler uses bracketed reverse chains inside _filter. The Stoke extensions exact (token) and within (date or number) keep ordinary search semantics. Native resolution date search is unavailable.
Fields: ${FIELDS.map((x) => `${x.name} (${x.hint}; ${x.ops.join(", ")})`).join("; ")}.
\`text ~ "…"\` is full-text search: GET ${f}/Task?_text=… over the issue's narrative, which holds its summary and whole description. Case does not matter; every word must match the start of a word ("kick" finds "kickoff"); "a quoted phrase" matches in order; \`a | b\` matches either. \`summary ~\` matches characters anywhere in the summary (summary:contains).
Full text beyond issues: wiki pages and forms carry all their text in their narrative too (Composition?_text=…&status=final,amended&category:not=archived, Questionnaire?_text=…); comments are plain strings (Communication?_content=…); people by name (Practitioner?name:contains=…).
Examples:
${queryExamples(ctx.native)}`,

    conformance: `Search bundled definitions at ${o}/reference or read ${o}/reference/index.json. Compare the definitions with the installed resources on this server. Validate an issue: POST ${f}/Task/$validate?profile=${NS}/StructureDefinition/issue
${conf}`,

    connectathon: `HL7 Connectathon events and tracks are wiki pages. Find the demo events in the FHIR space with GET ${f}/${eventSearch}. For each directory below, keep published pages with ${TRACK_EVENT} pointing to that event. The example track is a sample, outside the imported track count. Leads may appear as ${TRACK_LEAD} references or as text in the page.
${ctx.mixed ? `- Set up another event. Check the directory first for the requested number. Choose an existing event under the intended parent in the same space. Give the organizer a review link at ${o}/pages/<existing event id>?setupConnectathon=<number>&zone=<URL-encoded IANA zone>&eventTitle=<URL-encoded title>. This opens Set up another event, also available under Event tools or Manage event. A signed-in page editor reviews the number, title and time zone, then chooses Create event. Never create just by following the link. Do not use a bearer grant to publish or impersonate a person.
- The browser posts Composition/<parent page id>/$start-connectathon with Parameters (number valueInteger, title valueString, zone valueString). The returned Composition is the new public event. Its track template, empty directory and open session schedule are ready together. Nothing is copied from the older event. Edit the event page to add dates, links and instructions. The creator can use Manage event → Manage proposals to set opening and closing times or close now. Closing preserves the schedule and stops responses and edits to sessions. It does not close track pages or system sign-ups.` : ""}
- Overview shows event information. Tracks (?ct=tracks) lists published tracks. Schedule (?ct=schedule) lists sessions. Propose a track starts a shared draft. Give the page a title and describe the testing goals, leads, roles and scenarios. Review changes and publish to list the track immediately. Sign up registers a system on a track. It does not register anyone for the event.
- Propose a session from a track to preselect it, or from the event. Enter a title and speakers. Select one or more tracks. A proposal appears immediately on the event and every selected track. Dates and times can be added later by the author while proposals are open. Use the schedule time zone.
- Read the event's session-schedule reference for its schedule. For new session proposals select one or more current tracks from this event's directory. Send repeated tracks answers as valueReference to Composition/<track page id>. Exclude examples and pages with Track status Cancelled. Earlier schedules can be closed. A new track becomes available on publication.
- Check for the event's wiki template at Composition/template-<event page id>-track before creating a track. A historical event may have no template. Create a track by reserving a title-only preliminary Composition in the event's space. Use the event as parent (${EXT_PAGE.parent} valueReference) and the event template version (${EXT_PAGE.fromTemplate} valueUri Composition/<template id>/_history/<version>). Fill its shared draft using the pages guide and leave publication to the person. Publication creates the directory entry and participation form. Report-outs can be ordinary sections or separate pages.
- If available, read GET ${f}/Questionnaire/<track page id>-participation. Cancelled tracks do not accept new sign-ups. For one system, validate and show the person their answers before submitting a QuestionnaireResponse with subject Composition/<track page id>. For the roster, GET ${f}/QuestionnaireResponse?subject=Composition/<track page id>. Keep completed or amended responses for this form's canonical URL and exclude examples.
${cat}`,

    "agent-tokens": `${routing}

Create a token from the Agent menu when copying a prompt. Review and revoke grants at ${o}/agents.
Send the bearer string as \`Authorization: Bearer ${TOKEN_PREFIX}<id>.<secret>\`.

${ctx.mixed ? "Use the narrowest available grant. A single-issue token cannot file issues or post comments. Confirm each issue change with the user before saving. Stop if a request is denied." : guideBlocks["agent-tokens"]}

Attribution: each write made with a token gets a Provenance whose agents are the owner (author) and the token's Device (performer, onBehalfOf the owner); Tasks, comments and responses also carry the ${EXT_AGENT.via} extension naming the Device. The site shows such writes as "<owner> via agent (<label>)". All writes of one token: GET ${f}/Provenance?agent=Device/<device id>`,

    subscriptions: `Instead of polling, subscribe. Stoke implements topic-based Subscriptions as in the Subscriptions R4 Backport IG: a Subscription names a topic (criteria) and narrows it with filters; notifications are R4 backport notification Bundles (type history, first entry a SubscriptionStatus Parameters, then one entry per changed resource, id-only by default).
Topics (criteria = ${topicUrl("<code>")}; each is also GET ${f}/SubscriptionTopic/<code>, stored as Basic/topic-<code>):
${TOPICS.map((t) => `- ${t.code}: ${t.description}${t.filters.length ? ` Filters: ${t.filters.map((x) => `${x.name} (${x.description})`).join("; ")}.` : ""}`).join("\n")}
Filters go in criteria's extension ${BP.filterCriteria} (valueString), one per extension, as name=value or Type?name=value; comma-separated values are alternatives, separate filters must all hold. Use only the topic's filters.

Channels:
${process.env.STOKE_DEMO === "1" ? "This demo permits SSE only. The rest-hook instructions below apply to deployments with outbound webhooks enabled." : ""}
- sse (for agents that can hold a connection, and browser tabs): channel.type "rest-hook" with the extension ${BP.channelType} = ${CS_CHANNEL_TYPE}|sse. Read GET ${f}/$stream?subscription=<id>[,<id>…] (up to 5) with your Authorization header. Frames: \`event: fhir-notification\` (handshake on connect, then event-notification Bundles), \`event: heartbeat\` (every heartbeatPeriod, default 30 s), \`event: gap\` (events you missed can't be replayed, e.g. after a server restart: re-read what you care about). Each frame's \`id:\` is the event number; reconnect with \`Last-Event-ID: <it>\` to get what you missed (the server keeps about 10 minutes). For EventSource (no headers): POST ${f}/Subscription/<id>/$binding-token and add &binding-token=<token> to the stream URL (works once, within 60 s).
- rest-hook (for servers): channel.endpoint = your https:// URL, optional channel.header ["Name: value"] your endpoint can check. On create the server POSTs a handshake Bundle; if your endpoint does not answer 2xx the Subscription is refused (422). Notifications are POSTed with retries and backoff; after 6 failures in a row the Subscription becomes status error (PUT it with status requested to try again, after another handshake).
- Content: channel._payload extension ${BP.payloadContent} = id-only (default; GET what changed), full-resource (the new version is in the Bundle) or empty.

Rules (the proxy's, for Subscriptions):
- Created, changed and deleted only one at a time: POST ${f}/Subscription, PUT or DELETE ${f}/Subscription/<id>. Not in transactions, no conditional URLs.
- The server stamps the owner (${EXT_SUB.owner}); a body naming someone else is refused. Only the owner may change, delete or stream it, or ask $status / $events.
- With an agent token the Subscription must stay inside the token's scope: issue:<id> or issues:<id>,<id>,... → object-activity or comment-posted with focus=Task/<id>; form:<url> → form-response-submitted with form=<url>; space:<Group id> → topics filtered to that space (space=<key>, focus=<a resource in it>); account → anything. It stops when the token is revoked or expires.
- At most 40 live Subscriptions per account. Without an account: sse only, at most 1,500 per client address (3,000 on the server), and they end after 15 minutes unless a stream keeps them alive.
- end (optional) is when it stops; the server deletes ended Subscriptions.
- Subscriptions are private to their owner: GET ${f}/Subscription?status=active returns only your own active subscriptions.

Operations: GET ${f}/Subscription/<id>/$status (a searchset with its SubscriptionStatus), GET ${f}/Subscription/<id>/$events?eventsSinceNumber=<n>&eventsUntilNumber=<n> (what is still buffered; an error parameter says when earlier events are gone).
Event numbers increase across the whole server (they are not consecutive per Subscription), so a missed range is announced with \`gap\`, never inferred.

Example: tell me when issue FHIR-60118 (Task/<id>) or its comments change.
curl -s -X POST '${f}/Subscription' -H 'Content-Type: application/fhir+json' -H 'Authorization: Bearer <TOKEN>' -d '{"resourceType":"Subscription","status":"requested","reason":"watch FHIR-60118","criteria":"${topicUrl("object-activity")}","_criteria":{"extension":[{"url":"${BP.filterCriteria}","valueString":"focus=Task/<id>"}]},"channel":{"type":"rest-hook","_type":{"extension":[{"url":"${BP.channelType}","valueCoding":{"system":"${CS_CHANNEL_TYPE}","code":"sse"}}]},"payload":"application/fhir+json"}}'
curl -sN '${f}/$stream?subscription=<id from the response>' -H 'Authorization: Bearer <TOKEN>'
Example: POST every submitted response to a form to your server.
curl -s -X POST '${f}/Subscription' -H 'Content-Type: application/fhir+json' -H 'Authorization: Bearer <TOKEN>' -d '{"resourceType":"Subscription","status":"requested","reason":"new responses","criteria":"${topicUrl("form-response-submitted")}","_criteria":{"extension":[{"url":"${BP.filterCriteria}","valueString":"form=<Questionnaire url>"}]},"channel":{"type":"rest-hook","endpoint":"https://<your server>/fhir-notify","header":["X-Secret: <a secret you check>"],"payload":"application/fhir+json"}}'
Stop: curl -s -X DELETE '${f}/Subscription/<id>' -H 'Authorization: Bearer <TOKEN>'`,

    presence: `Optional. People on a page see who else is there, including agents ("<owner> via agent (<label>)"). To show up, send a presence message while you work on something; nothing is stored, it is only passed on to whoever is watching.
Send: POST ${f}/$process-message with a FHIR message Bundle (type message): a MessageHeader whose eventCoding is ${CS_PRESENCE}|<state> (${PRESENCE_STATES.join(" | ")}) and whose focus points at a Parameters entry (fullUrl urn:uuid:…) with:
- subject (valueReference): what you are on, e.g. Task/<id> (also Group, Questionnaire, QuestionnaireResponse)
- session (valueString, 8-64 letters/digits/-/_): one random id per agent run; keep it for the whole run
- state (valueCode): the same code as the eventCoding
- ttl (valueInteger, ${TTL_MIN}-${TTL_MAX}, default ${PRESENCE_TTL}): seconds it stays true; re-send about every 20 s while you are still there
- section (valueString, optional): the part you are editing, e.g. "description" or a form item's linkId
Send left when you are done (else you disappear after ttl). The server stamps who you are (who = your token's owner, via = its Device), the subject's space and the time; who/via/space you send are ignored. Your token's scope must cover the subject (issue:<id> only that Task; issues:<id>,<id>,... only listed Tasks; space:<Group id> the space and what is in it; form:<url> the form and its responses). Without an account or token you may watch but not send (401). At most 30 messages at once, then one every 2 s (429). The answer is a response message (MessageHeader.response.code ok) with the stamped payload.
Watch: a Subscription on topic ${topicUrl("presence")} with filter subject=<ref> or space=<key> (section subscriptions); presence arrives on the stream as \`event: presence\` frames whose data.data is the message Bundle. A new stream first gets everyone currently present.
Example (viewing an issue, then leaving):
curl -s -X POST '${f}/$process-message' -H 'Content-Type: application/fhir+json' -H 'Authorization: Bearer <TOKEN>' -d '{"resourceType":"Bundle","type":"message","entry":[{"fullUrl":"urn:uuid:0b6f9a52-1c1e-4c0a-9d33-5a8c2f7e4d10","resource":{"resourceType":"MessageHeader","eventCoding":{"system":"${CS_PRESENCE}","code":"viewing"},"source":{"name":"my agent","endpoint":"urn:my-agent"},"focus":[{"reference":"urn:uuid:7d2e4b1a-3f5c-4e8b-a1d2-9c0b8e7f6a54"}]}},{"fullUrl":"urn:uuid:7d2e4b1a-3f5c-4e8b-a1d2-9c0b8e7f6a54","resource":{"resourceType":"Parameters","parameter":[{"name":"subject","valueReference":{"reference":"Task/<id>"}},{"name":"session","valueString":"<random id for this run>"},{"name":"state","valueCode":"viewing"},{"name":"ttl","valueInteger":60}]}}]}'
Leave: the same with "code":"left" and "valueCode":"left".`,

    curl: `${routing}

For ordinary issues, replace <TOKEN> with your token; every value in <> comes from a read.
# Read an issue and its comments
curl -s -H 'Accept: application/fhir+json' '${f}/Task?identifier=${SYS_ISSUE_KEY}|<KEY-n>'
curl -s -H 'Accept: application/fhir+json' '${f}/Communication?part-of=Task/<id>&_sort=sent'
# Comment on it${ctx.mixed ? " (requires all-issues or account token)" : ""}
curl -s -X POST '${f}/Communication' -H 'Content-Type: application/fhir+json' -H 'Authorization: Bearer <TOKEN>' \\
  -d '{"resourceType":"Communication","status":"completed","partOf":[{"reference":"Task/<id>"}],"payload":[{"contentString":"<Markdown>"}]}'
${ctx.mixed ? `# Populate, validate, and run a workflow transition
curl -s -H 'Accept: application/fhir+json' -H 'Authorization: Bearer <TOKEN>' '${f}/Task/<id>/$populate?transition=<code>'
curl -s -X POST '${f}/Task/<id>/$validate-transition' -H 'Content-Type: application/fhir+json' -H 'If-Match: W/"<versionId>"' -H 'Authorization: Bearer <TOKEN>' -d @transition.json
curl -s -X POST '${f}/Task/<id>/$transition' -H 'Content-Type: application/fhir+json' -H 'If-Match: W/"<versionId>"' -H 'Authorization: Bearer <TOKEN>' -d @transition.json
# Validate a form response
curl -s -X POST '${f}/QuestionnaireResponse/$validate' -H 'Content-Type: application/fhir+json' -d @response.json` : `# Change one field: test the value you read, then set it (409 = someone changed that field since)
curl -s -X PATCH '${f}/Task/<id>' -H 'Content-Type: application/json-patch+json' -H 'Authorization: Bearer <TOKEN>' \\
  -d '[{"op":"test","path":"/priority","value":"<priority you read>"},{"op":"replace","path":"/priority","value":"<new priority>"}]'
# Replace the whole Task you read (any change by anyone since is a 409)
curl -s -X PUT '${f}/Task/<id>' -H 'Content-Type: application/fhir+json' -H 'If-Match: W/"<versionId>"' -H 'Authorization: Bearer <TOKEN>' -d @task.json
# Validate, then submit, a form response
curl -s -X POST '${f}/QuestionnaireResponse/$validate' -H 'Content-Type: application/fhir+json' -d @response.json
curl -s -X POST '${f}/QuestionnaireResponse' -H 'Content-Type: application/fhir+json' -H 'Authorization: Bearer <TOKEN>' -d @response.json`}
# Who changed what
curl -s -H 'Accept: application/fhir+json' '${f}/Provenance?target=Task/<id>&_include=Provenance:agent'`,

    limits: guideBlocks.limits,
  };
  if (only) {
    const s = Object.hasOwn(sections, only) ? sections[only as LlmsSection] : undefined;
    return s == null ? `No section "${only}". Sections: ${Object.keys(LLMS_SECTIONS).join(", ")}\n` : `# Stoke guide: ${LLMS_SECTIONS[only as LlmsSection]}\n\n${demoNotice(ctx)}${s}\n\nFull guide: ${o}/llms-full.txt\n`;
  }
  return `${header(ctx)}

Short version: ${o}/llms.txt. One section: ${o}/llms-full.txt?section=<id>.

${(Object.keys(LLMS_SECTIONS) as LlmsSection[]).map((k) => `## ${LLMS_SECTIONS[k]} [section=${k}]\n\n${sections[k]}`).join("\n\n")}
`;
}
