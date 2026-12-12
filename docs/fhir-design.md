# Stoke on a plain FHIR server

https://stoke.exe.xyz · FHIR API at https://stoke.exe.xyz/fhir

## Architecture

- **Storage:** an unmodified HAPI FHIR JPA server (R4, Postgres) is the only datastore. There is no application database.
- **Bun server (~590 lines):** serves the React app and proxies `/fhir` to HAPI. It adds four things FHIR doesn't have:
  - **Write rules:** only Task, Communication, Basic, Group, Questionnaire, QuestionnaireResponse and Composition (wiki pages) can be written, plus creating a Practitioner account. Each write addresses one resource by id (`POST Type`, `PUT Type/id`, `PATCH Type/id`, `DELETE Type/id`), with no conditional or bulk URLs, and every entry of a transaction Bundle is held to the same rules. A PATCH (JSON Patch with `test`, or FHIRPath Patch) is applied by the proxy to the current version and judged on the result, exactly like the PUT it becomes (`src/patch.ts`). Without an account the only write allowed is submitting a response to a public form.
    - Tasks (issues) are open to everyone, mirrored ones included. An issue is created by its workflow's Create transition (`POST Task/$create`; a plain `POST Task` is refused), and its state, resolution and the workflow's locked fields change only by a transition (`POST Task/<id>/$transition`): every transition is a form (docs/workflows.md). An issue names its tracker (never changes) and the space that owns it (may change: the issue moves). The proxy takes the key's number from the tracker's counter (below) and stamps `<prefix>-<n>`; a key never changes. State, resolution and type must be the workflow's, custom fields the field set's, and `Task.status` must be what the state (or a done state's resolution) is written as. A form request (code `fill-form`) needs `owner` and an `input` naming an existing form.
    - Only a comment's sender may edit or delete it. The exception is deleting the resource a comment is on, which takes its comments with it.
    - Sprints are open to everyone, and saved filters only to their author. Trackers: any account may create one (a new key prefix, counter 0) and change its name, description, workflow and field set (if its issues' states stay valid); its key, counter and source never change through the proxy (the importer excepted), and a tracker with issues can't be deleted. Workflows, field sets and transition forms: any account may create them or change a native one; a mirrored one (with a source) is its import's.
    - Spaces (Groups) can't be created or deleted. An update may change the members (open to everyone for now) and the trackers the space uses; nothing else may change.
    - Forms (Questionnaire): only the owner may edit, version or delete one. `url` and `version` never change in place; a new version is a new resource with the same `url`, added only by the owner. A form with responses can't be deleted (retire it).
    - Wiki pages (Composition): any account creates pages and writes a page's shared draft; a published page changes only through `$publish` (the draft becomes the page's next version, in one transaction whose Provenance names the publisher and every contributor). Space, type and category never change; author, attester, date and the narrative are stamped.
    - Responses (QuestionnaireResponse): the form must exist and be active. Only the author may update one: in-progress → completed, completed → amended. The author or the form's owner may delete it. Without an account, only a submitted (completed) response to a public form is accepted.
  - **Identity stamping:** whoever you're acting as (`X-Stoke-Acting-As`) is written into `Task` modified-by, `Communication.sender`, a saved filter's `author`, a new form's `form-owner` and `publisher`, and a response's `author` ("Anonymous" for a public form answered without an account).
  - **Issue keys:** a new issue's key comes from its tracker's counter: the proxy adds a PUT of the tracker with the counter + 1 (under `If-Match`) to the same transaction as the Task, so a failed create uses up no number; a lost race (409) rebuilds the transaction from fresh reads and retries. Two creates in one transaction take consecutive numbers.
  - **Transitions:** `$transition` and `$create` check the transition (from-state, who may make it), check the answers against its form with the same FHIRPath engine as the browser (SDC: pre-population, conditions, calculations, choices), extract them into the Task (definition-based extraction), and write the Task (If-Match), the answers (a QuestionnaireResponse with `transition-record`, subject = the Task) and one Provenance whose activity is the transition, in one transaction (docs/workflows.md).
  - **Form side effects:** when a response is submitted, the proxy adds to the same transaction (1) moving the form request it answers to its tracker's first done state and (2) for a form with the `form-creates-issue` mapping, the new issue in the space's first tracker, with its key (below).
  - **Provenance:** every write is sent to HAPI as one transaction that also creates a `Provenance` per created or updated resource (below). Clients can't write Provenance themselves.
  - **Link rewriting:** absolute URLs in responses are rewritten so paging links point back through the proxy.
  - **Read cache** (`src/readCache.ts`): answers to `GET /fhir/…` are kept in memory and shared by everyone, since reads are open and the proxy sends no identity to HAPI on a read (identity is still checked first, so a bad token is refused even for a cached answer).
    - Keyed by path and query, `Accept` and `Prefer` (XML and JSON, `_format` and `_summary` are separate answers).
    - Invalidated synchronously on every write the proxy commits, before the writer gets its response: the next read by anyone, the writer included, sees the write. What an answer depends on:
      - one resource (`Task/x`, its `_history`, `Composition?_id=x`): writes of that resource;
      - a search with filters the cache can judge (`Task?group-identifier=SIA`, `Communication?part-of=Task/x`, `Provenance?target=Task/x`, `Composition?subject=Group/a,Group/b&category=…|home&status=final,amended`, `Basic?code=…|sprint&subject=Group/g`, `QuestionnaireResponse?questionnaire=…&status=…`): writes of that type whose resource matched every one of those filters before or after the write (a resource that matched neither can't have entered, left or changed the result). Token, reference and canonical filters are judged for the parameters the app uses (`src/readCache.ts`, `PARAMS`); a filter it can't judge (a modifier, `_text`, `_lastUpdated`, any other parameter) is left out, which only widens what counts as a match. So a comment on one issue leaves every other issue's comments cached, an issue moved in one space leaves the other spaces' boards cached, and a page draft saved while co-editing (status preliminary) leaves the published-page lists and the site search cached;
      - any other search of a type (`Task?_sort=…`, `Task/_history`): any write of that type;
      The proxy knows each write's resource before (the version its rules checked) and after; a write it cannot see both sides of (its own Provenance cleanup on a delete, a form request it closes) invalidates its whole type.
    - Answers are kept gzipped only (FHIR JSON shrinks 10-20 times; the rare client without gzip gets them inflated), so the 64 MB holds about a gigabyte of JSON; entries live up to 5 minutes (the backstop catches writes made around the proxy within seconds).
    - On a miss, a search with `_count` of 100 or more is first asked unstored (`Cache-Control: no-store, max-results=<_count>`): HAPI answers it without writing the search and its result list to Postgres (`hfj_search`, `hfj_search_result`, which grew by ~500,000 rows in a load-test day before). When the result doesn't fit in that page the search is asked again as usual, with paging links.
    - The proxy's own reads for its checks (the version a write replaces, a page's space, the page a draft belongs to, the live layer's lookups, page-block stamping) go through the same cache; after a single write, HAPI's answer is kept as that resource's current version, so a co-edited draft saved every few seconds is not read back from HAPI each time. A retry after a conflict reads from HAPI.
    - A hot answer (read 3 times in the last 2 minutes) that a write drops is fetched again at once, after the write commits, so the next reader finds it or joins that request (`READ_CACHE_WARM=0` turns this off).
    - `POST <Type>/_search` with a form body is answered as the equivalent GET, through the cache (the query language sends its OR merge, a list of hundreds of ids, that way: too long for a URL).
    - Writes that bypass the proxy (admin scripts, token records) are seen by the backstop poll within about 4 s; a 60 s lifetime is the safety net for anything else.
    - Identical reads in flight share one request to HAPI (unless a write happened meanwhile). At most 64 MB (`READ_CACHE_MB`, least recently used out first; `READ_CACHE_MB=0` turns it off), no single answer above 2 MB.
    - On a miss the proxy asks HAPI with `Cache-Control: no-cache`. A client's `no-cache` (the app sends it on every read) is honoured by the cache being current; `Cache-Control: no-store` skips the cache. Responses carry `X-Stoke-Cache: hit | miss | coalesced | bypass`; `/ops/stats` has the counts.
    - Subscriptions and the live operations are never cached.
- **Browser:** all reads and writes are FHIR REST calls. The FHIR page's Traffic tab shows each one the tab made.

## The FHIR page

`/fhir` (in the account menu) is the one place the app shows raw FHIR:
- **Query:** type any read (or pick an example); the response opens in a JSON explorer whose references are links, with status, timing, headers, paging links, Raw and Copy curl. `?q=<path>` holds the request, so every reference and the **FHIR ▾** menu on any page (View as JSON, Where each field lives, Validate, Version history) is a plain link: `/fhir?q=Task/sig-23`, with `&show=validate` or `&show=fields`. The FHIR overlay can be hidden with **Show FHIR details** in the account menu; the app works the same without it.
- A resource of a known kind (issue, space, form, response, page) also gets related reads (`_history`, Provenance, comments, the kind's own searches), **Validate** (against its profile or base R4) and the field-to-element table.
- **Traffic:** every FHIR request this tab has made (the last 200), newest first, with the request and response payloads.

The server serves the app at `/fhir` only for a browser page load (GET asking for HTML, not FHIR); everything else at `/fhir` (transactions, `?_getpages=` paging links) goes to the proxy as before.

Current data (production, Dec 12): 16 Tasks in 1 tracker (SIA), 28 spaces, 2 saved filters; stoke-port (private clone) adds the HL7 Jira mirror (FHIR, HTA, UP: 51,558 issues, 91,017 comments) and 1,753 ported Confluence pages.

## Resource mappings

| Concept | FHIR | Detail |
|---|---|---|
| Issue | `Task` | One resource per issue (table below) |
| Comment | `Communication` | `partOf` → Task (or any other resource), `sender` → Practitioner, `sent`, `payload[0].contentString` (Markdown), `recipient` → each @-mentioned Practitioner |
| User / account | `Practitioner` | `name.text`, optional GitHub login (extension + identifier) and avatar in `photo`. Anyone can pick or create one; no passwords |
| Space | `Group` (`type` practitioner, `actual` true) | The organisational home: `identifier` = space key, `name`, `member.entity` → each Practitioner who reported, was assigned or commented there; extensions for description, lead, colour, source, and `space-tracker` → each tracker it uses, in order (the first is Create's default). A space key is not an issue-key prefix. |
| Tracker | `Basic` (code `tracker`, profile `tracker`) | What Jira calls a project: `identifier` = the key prefix (unique; `tracker-key` system), `code.text` = its name; extensions `tracker-counter` (the last number handed out), `tracker-workflow` → its workflow, `tracker-field-set` → its field set, and for a mirror `tracker-source`. Cuts across spaces: HL7's FHIR tracker serves every work group |
| Workflow | `Basic` (code `workflow`, profile `workflow`) | Shared by trackers, as Jira shares workflows: `workflow-state` (code, name, category new/indeterminate/done, the `Task.status` it is written as, board column), `workflow-resolution`, `workflow-type`, `workflow-transition` (code, name, from-states, to-state, who: anyone/members/leads, form: a Questionnaire canonical, a fixed resolution, what it clears), `workflow-locked-field`, and for a mirror `workflow-source` (docs/workflows.md) |
| Transition form | `Questionnaire` (`form-workflow` → the workflow) | The data a transition takes, with SDC launch context, pre-population, conditions, calculations and definition-based extraction into the issue |
| Transition record | `QuestionnaireResponse` (`transition-record`: workflow, code, from, to; subject = the Task) | The answers of one transition, by its author; written only by the proxy |
| Field set | `Basic` (code `field-set`, profile `field-set`) | Shared custom field definitions (`field-set-field`: key, name, type text/markdown/choice/date/number/link, multiple, options) |
| Sprint | `Basic` (code `sprint`) | `subject` → the space's Group; extensions for state (future/active/closed), period, goal |
| Saved filter | `Basic` (code `filter`) | `code.text` = name, `author` → Practitioner, extension holds the query text |
| Activity / history | `Task/_history` | Versions diffed in the browser ("X changed Status: To Do → In Progress") |
| Audit record | `Provenance` | One per write: `target` = the exact version written (`Task/x/_history/7`), `agent.who` = the acting Practitioner, `activity` = CREATE or UPDATE (v3-DataOperation), `recorded` = when |
| Burndown | `Task/_history?_since=<sprint start>` | Type-level history replayed day by day |
| Form | `Questionnaire` | `url` + `version` (every version is its own resource with the same `url`), `status` draft / active / retired, `title`, `useContext.valueReference` → the space's Group, `item` (questions, sections, `enableWhen`), extensions `form-owner` (→ Practitioner; `publisher` = their name), `form-public` (anonymous answers allowed) and `form-creates-issue` (below) |
| Form response | `QuestionnaireResponse` | `questionnaire` = the form's `url\|version`, `status` in-progress / completed / amended, `author` → Practitioner (or `display` "Anonymous"), `authored`, `item` answers; extension `form-request` → the request it answers, `response-issue` → the issue it created |
| Form request | `Task` (issue type `fill-form`) | An issue in the space: `owner` = the person asked, `requester` = who asked, `input` (SDC type `questionnaire`) `valueCanonical` = the form's `url\|version`; when answered: Done, with `output` (type `questionnaire-response`) → the response |
| Connectathon event | `Group` (a space) with `code` = `space-kind\|event` | Its landing page is the Event page response (below); its tracks point at it with `part-of-event`. The track list is computed from the track records, not stored |
| Connectathon track | `Group` (a space) with `code` = `space-kind\|track` | Extension `part-of-event` → the event Group; leads are `member`s with extension `member-role` = lead (Practitioners carry `organization-name`); every imported record carries `import-source` (source page URL or id, title, last edit, import date) |
| Wiki page | `Composition` (`type` wiki\|wiki-page; a template: wiki\|wiki-template) | `subject` → the space Group, `title`, `status` final (amended after a publish), `author` = everyone who wrote it, `attester` (official) = who published this version, `date`; `section[]` with `title`, optional `code` (summary, links, description, roles/role, scenarios/scenario, key-dates, properties), the Markdown in `section-markdown` and a generated `text`; derived from the Markdown on every write (docs/page-blocks.md): `page-property` per "Key: value" line of Properties (`property=<base>/property/<key>|<value>`), `action-item` per checklist line naming a person (`action-owner-done=<base>/Practitioner/<id>|false`), `issue-link` per `[[…]]`, `![[…]]` and named template or form (`link-target`), `page-mention` per @mention (`mentioned`); the Composition's own `text` is the whole page as plain text (for `_text`); `parent-page` + `page-order` for the tree; `from-template` (uri Composition/x/_history/n). The shared draft is `Composition/<id>-draft` (preliminary, `draft-of` → the page); `POST Composition/<id>/$publish` makes it the page's next version. Markdown ↔ sections: docs/realtime-design.md §6 |
| Track page / event page | The space's home page: a wiki page with `category` wiki\|home (`Composition/page-<Group id>`) | Track pages are copies of the event's Track page template; their `## Roles` and `## Scenarios` entries are the sign-up choices |
| Participation (sign-up) | `QuestionnaireResponse` (subject = track Group, `author` → Practitioner) to the track's Participation `Questionnaire` (`connectathon-form` = participation; roles and scenarios as answer options) | One per system; only its author may change or withdraw it. The participants list is made from these |
| Image (in Markdown) | `Binary` | `contentType` (image/png, jpeg, gif or webp), `data` (base64, at most 5 MB), `securityContext` → what it belongs to: `Composition/<page id>` (the page, never its draft), `Task/<id>` (a description or a new comment), `Communication/<id>` (an edited comment) or `Group/<id>` (a new issue's space). Markdown shows it as `![alt](/fhir/Binary/<id>)`; the proxy serves the bytes at that URL. Immutable; the upload's `Provenance` names the uploader. Unreferenced images are swept after a day (see Rich text) |
| Decision | `Task` (issue type `decision`) | An issue in the track space: the question in `description`, options, decision, rationale and evidence in `note`; Done = decided. `type = Decision` in a query |

**Issue → Task**

| Field | Element |
|---|---|
| Key (SIA-3, FHIR-50000) | `identifier` (issue-key system): `<tracker prefix>-<n>`, assigned by the proxy, never changes |
| Tracker | extension `issue-tracker` → `Basic/<tracker id>` (never changes); `Task?tracker=` |
| Space | extension `issue-space` → `Group/<id>`: the space that owns it; changes when the issue moves to another work group; `Task?space=` |
| Summary | `description` |
| Description | `note[0].text` (Markdown) |
| Status | `businessStatus`: one of its workflow's state codes (system `workflow-state`; Basic's: backlog, todo, inprogress, review, done). `status` is what that state is written as (Basic's: draft, ready, in-progress, in-progress, completed). Changed only by a transition |
| Resolution | `statusReason` (system `resolution`): one of its workflow's resolutions; a done issue's `status` is the resolution's (Basic's: done → completed; won't do, duplicate, cannot reproduce → cancelled). An issue may carry one before it is done (FHIR's "Resolved - change required" + Persuasive, or a proposed disposition in Triaged). Changed only by a transition |
| Type | `code`: one of its workflow's types (Basic's: epic, story, task, bug, improvement, sub-task, decision, form request; HL7 Jira's: Change Request, Technical Correction, Question, Comment) |
| Custom fields | extension `issue-field` per value: `key`, `value` (typed), `index` (Coding `<base>/field/<key>` \| the value lower case with hyphens, what `Task?field=` searches; none for long text). The keys are its field set's; the workflow's locked fields change only by a transition |
| Transitions | each a `QuestionnaireResponse` (subject = the Task, `transition-record`) and a Provenance (activity = the transition): `QuestionnaireResponse?subject=Task/<id>`, `Provenance?target=Task/<id>` |
| Priority | `priority`: stat, asap, urgent, routine shown as Highest, High, Medium, Low |
| Assignee / reporter | `owner` / `requester` → Practitioner |
| Epic or parent | `partOf` → Task |
| Created / updated / resolved / due | `authoredOn` / `lastModified` / `executionPeriod.end` / `restriction.period.end` |
| Sprint, labels, story points, rank, links (blocks, relates, duplicates), last editor | extensions |

**Trackers and spaces.** Atlassian has two containers, and so does Stoke since Dec 2026:
- A **space** (Group) is an organisational home: pages, forms, members, sprints, lists. It never mints keys.
- A **tracker** (Basic, code `tracker`) is a key prefix with its numbering, and references to a shared **workflow** and **field set** (docs/workflows.md). It cuts across spaces, as HL7's FHIR Jira project serves every work group with "Work Group" as a field. A mirrored tracker (HL7 Jira, `scripts/mirror-jira.ts`) is an ordinary tracker whose issues' history was replayed from Jira; its issues link to Jira ("Discuss in Jira").
- An issue names both: its tracker, which never changes (the key is the tracker's), and the space that owns it, which may change.
- Why a Basic: no R4 resource describes a tracker. `ActivityDefinition` (kind Task) is the nearest cousin, a definition a Task can instantiate, but none of its elements hold a workflow, a counter or field definitions, and a definition is versioned and published, not bumped on every create. Like sprints and filters, the meaning lives in extensions (published as the `tracker` profile).
- Why the space is an extension, not `Task.groupIdentifier`: `groupIdentifier` is a requisition id shared by Tasks "created in the same context" and is an Identifier (a key), not a reference. The owner is a reference to the Group, so a space can change its key (the ported Confluence spaces did) without touching its issues, and `Task?space=Group/<id>` is an indexed reference search.
- Custom field values follow the page-property pattern: a typed value plus an index token per value, one search parameter for all fields.
- The board is per space and tracker: its columns are the workflow's (each state may name a column; several states can share one; a state without one, such as Backlog, is off the board), its cards the space's issues in that tracker. A space that uses or holds issues of several trackers shows a tracker switch (`?tracker=KEY`). The space's Issues tab lists all its issues across trackers. A tracker's own page (`/t/<KEY>`) lists its spaces with their boards for it, its workflow, types, fields and newest issues; changing a tracker is a `PUT Basic/<id>` under the proxy's rules.
- Sprints stay with spaces (a team plans its own work); the backlog lists the space's issues in its writable trackers.

**Forms.**
- A space's forms are the Questionnaires whose `useContext` points at its Group. R4 has no search parameter for `useContext.valueReference`, so the browser filters `Questionnaire?_sort=-_lastUpdated` and keeps the latest version of each `url`. Responses to every version are `QuestionnaireResponse?questionnaire=<url>`; one version is `…=<url>|<version>`.
- Editing a form that has responses makes a new version: one transaction retires the old resource (with `If-Match`) and PUTs the new one (same `url`, `version` + 1), so each response keeps pointing at exactly the questions it answered.
- R4 limits `QuestionnaireResponse.basedOn` to CarePlan and ServiceRequest (HAPI enforces it), so a response names the form request it answers with the `form-request` extension.
- **Form → issue:** a form with `form-creates-issue` maps answers to the issue summary, description, type, priority and labels (`src/forms/extract.ts`). When a response to it is submitted, the proxy writes, in one transaction: the space's first tracker with its counter bumped (`If-Match`), the new Task in that tracker and space (`If-None-Exist` on its key; the type answer matched against the tracker's types by code or name) with an `issue-link` "relates to" → the response, and the response with `response-issue` → the Task (both as `urn:uuid` references that HAPI resolves). A counter conflict makes the proxy rebuild and retry. A space that uses no tracker can't have such a form (422). It works for anonymous submissions; the Provenance agent is then `display` "Anonymous". Deleting the issue drops the response's `response-issue` in the same transaction.
- **Form request:** "Ask someone to fill this" creates a `fill-form` issue in the form's space (and its active sprint), so it is on the board and in the person's Inbox (`Task?owner=…&code=…|fill-form&status:not=completed,cancelled`). Submitting a response with its `form-request` moves the Task to Done, with the response in `Task.output`, in the same transaction as the response.

A link is stored once, as an `issue-link` extension on the issue it was made from. Its target is a Reference to any resource: usually another issue, but it may be a space, a form or a response. The other side finds it with `Task?link-target={Type}/{id}` and shows the inverse ("blocks" ↔ "is blocked by", "duplicates" ↔ "is duplicated by"). Removing it from either side edits the Task that stores it, and deleting an issue removes the links to it in the same transaction.

**Conformance resources** (`scripts/conformance.ts`). Every canonical URL in the data resolves on this server: `https://stoke.exe.xyz/fhir/StructureDefinition/sprint` is `StructureDefinition/sprint`.
- CodeSystems and ValueSets: `kind` (sprint, filter, tracker, workflow, field-set), `issue-field` (what a form-creates-issue answer can fill), `link-type`, `sprint-state`, `launch-context` (`issue`, `space`: what transition forms declare besides SDC's `user`), and the fragments: `workflow-state` (each state's Task.status and category), `resolution`, `issue-type`, `transition` and `label`. States, resolutions, types and transitions belong to each workflow, and labels are free text, so those list what the server's workflows and issues use when it was published (re-run `conformance.ts` after adding a workflow).
- A StructureDefinition for each extension, with its context (Task, Basic, Group, Practitioner, Questionnaire or QuestionnaireResponse), cardinality and value type. `issue-link` is a complex extension with `type` (code, required binding) and `target` (Reference to any resource). `form-creates-issue` is complex too: `space`, then `field` (`target`, `linkId`, `template`, `value`, `map` with `from`/`to`), `label` and `appendAnswers`. So are a workflow's parts (`workflow-state`, `workflow-resolution`, `workflow-type`, `workflow-transition`), a field set's `field-set-field`, a transition's `transition-record` and an issue's `issue-field`.
- An `issue` profile on Task: the key slice on `identifier`, the `issue-tracker` and `issue-space` extensions required, `groupIdentifier` not used (max 0), extensible bindings for `businessStatus`, `statusReason` and `code` (each tracker brings its own codes), and the Task extensions as slices. A `tracker` profile on Basic: the key slice, `code` fixed to `kind|tracker`, counter, workflow and field set required; `workflow` and `field-set` profiles likewise (states, types and transitions required in a workflow).
- SearchParameters added for workflows: `Basic?tracker-workflow=Basic/<id>` and `Basic?tracker-field-set=` (the trackers sharing one), `QuestionnaireResponse?transition=<code>` (an issue's records of one transition).
- The FHIR page has **Validate** buttons for an issue that run `Task/$validate`, against the profile or against base R4, and list the OperationOutcome.

**Custom SearchParameters** (`scripts/search-params.ts`, created over REST before loading data):
- `Task.sprint`, `Task.label`, `Task.summary`, `Task.text` (`description` plus `note`, `:contains` on the first ~1,000 characters; the query language now uses `_text` instead) and `Task.resolution` (`statusReason`)
- `Task.link-target` (inward links, from any resource type), `Task.due` (`restriction.period.end`), `Task.rank`
- `Task.priority-order` and `Task.status-order`: numbers computed with FHIRPath `iif()`, because token sorts are alphabetical (`asap` < `routine` < `stat` < `urgent`). Status sorts by `Task.status` (draft, to do, in progress, done), since each tracker orders its own states
- `Task.tracker` (reference → Basic), `Task.space` (reference → Group), `Task.field` (token on `issue-field.index`: `field=<base>/field/workgroup|fhir-infrastructure`) and `Group.tracker` (the spaces that use a tracker)
- `Basic.sprint-state`. Spaces and trackers need nothing more: `Group?identifier=…/sid/project-key|SIA` and `Basic?identifier=…/sid/tracker-key|FHIR` are standard searches.

## FHIR features doing the work

- **Search:**
  - token, reference and string searches, with `:contains`, `:not` and `:missing`
  - forward chaining: `part-of:Task.identifier=SIA-11` (query `parent = SIA-11`, resolved by the server)
  - reverse chaining: `_has:Communication:part-of:sender=…` (query `commenter = x`) and `_has:Communication:part-of:recipient=…` (query `mentioned = x`)
  - `_include` and `_revinclude`
  - `_summary=count` for counts
  - `Task/_history?_since=…` polled every 7 s for the live board: it returns new versions and deletions alike (a DELETE leaves a version with no resource)
- **Query language** (`src/query.ts`):
  - A query using only AND compiles to ordinary search parameters (OR within one field becomes a comma list).
  - `NOT` is pushed down onto the clauses, and the query is expanded into an OR of AND-only branches. Each branch is an ordinary search; the proxy runs them (`GET Task/$or?branch=…&_sort=…&_count=…&_offset=…`, `src/orSearch.ts`): each branch returns only its first offset+count rows (id and the sort's element), the proxy merges, de-duplicates and sorts them, and reads only the page asked for, by id, 100 at a time. No id list travels (the earlier browser-side merge sent every id and overflowed HAPI's request size, HAPI-3069, for someone with thousands of issues). The total is exact while the branches together match at most 5,000 (their ids are read, lean, to de-duplicate), a lower bound above that, and paging stops at 1,000.
  - Only a query with more than eight branches falls back to a single `_filter` search.
  - The compiled URL is shown under the query box.
  - `text ~ "…"` is full-text search, `_text` on the issue's narrative (summary and whole description; see "Full-text search" below). `_filter` has no form for it, so inside OR it runs as its own branch. `summary ~` is `summary:contains`.
  - Trackers and spaces are separate fields: `tracker = FHIR` (the key prefix's tracker, `Task?tracker=Basic/<id>`) and `space = FHIRI` (the owning space, `Task?space=Group/<id>`); the names resolve against the trackers and spaces the browser has loaded. The old `project` is gone (it meant both); a query that says it gets an error naming the two.
  - `status`, `resolution` and `type` take the names of any tracker's states, resolutions and types (one name can be a code in several trackers); `done = true|false` is the category, whatever the workflow (`Task.status` completed or cancelled). Each tracker's custom fields are fields too, by key or by name: `workgroup = "FHIR Infrastructure"`, `"Work Group" = …` → `Task?field=<base>/field/workgroup|fhir-infrastructure`. They take `=`, `!=`, `IN`, `NOT IN` (`:missing` can't tell one field's values from another's, so no `IS EMPTY`).
- **Concurrency (field intents, `src/issuePatch.ts`):**
  - An issue edit is a minimal PATCH, not a PUT of the whole Task. Single-value fields (status, assignee, priority, type, summary, description, parent, due, sprint, points, rank) are a JSON Patch that first `test`s the elements of that field as the user saw them; a failed test is 409 naming the path. Different fields live in different elements, so two people editing different fields never conflict.
  - On a 409 the app re-reads: if the field still has the value the user saw (only an extension's position moved), it rebuilds the patch and retries; otherwise it refreshes the issue and says "Lloyd changed Status to Done while you were editing; your change wasn't applied", with "Apply mine anyway".
  - Labels and links are sets: a FHIRPath Patch adds an element, or deletes the one matching by value (`Task.extension.where(url = … and valueCoding.code = …)`). They never conflict; the proxy keeps them unique.
  - A field that was empty when the user looked is set with `add` and no test (JSON Patch cannot test for absence), so two people filling the same empty field at once is last-writer-wins.
  - The proxy writes the patched result with `If-Match` on the version it read and re-reads and re-applies on a race (up to six tries), so the client never needs If-Match for a PATCH.
  - Other whole-resource edits (sprints, comments, forms) are still a `PUT` with `If-Match: W/"version"`.
  - Issue keys come from the tracker's counter, which the proxy bumps under `If-Match` in the same transaction that creates the Task, so a failed create uses up no key; clients never write a counter or a key.
  - HAPI answers a stale `If-Match` with 409 Conflict, not the 412 the spec describes, so the app treats both as "someone else saved first".
- **Transactions:**
  - Bulk edit and completing a sprint send one Bundle of PATCH entries (a FHIRPath Patch per issue that overwrites the chosen fields and adds or removes labels by value). A bulk edit sets the chosen value whatever each issue had, so these carry no `test`.
  - Creating an issue is a Task POST; the proxy adds the tracker's counter bump to its transaction.
  - Deleting an issue removes the Task, its Communications and their Provenance together; links other issues have to it are removed by value with PATCH entries in the same Bundle.
- **History and Provenance:** server versioning provides the activity feed. The proxy adds a Provenance to the same transaction as each write. Its `target` is written as `Task/x`, and HAPI's `auto-version-references-at-path` meta extension turns it into the version being written. History works the same for any resource type: the History tab links each version to its Provenance, and `Provenance?target=Task/x` lists them.
  - A PATCH's Provenance carries the patch document (`provenance-patch` extension: format and the JSON).
  - **Compare** diffs any two versions field by field (with a line diff of the description). **Restore this version** is `PUT Type/id` with `X-Stoke-Restore-From: <versionId>`: the proxy reads that version, runs the usual rules on it (so a restore the rules forbid is refused) and records the restore in Provenance (`restored-from` = `Type/id/_history/n` as a uri, because HAPI strips versions from stored references; `entity` role source).
  - **Blame:** issue Details show who last changed each field and when (from the Task's versions: modified-by, the agent-via stamp, and the Provenance), e.g. "by Lloyd via agent (Claude) · 3h ago".
  - **Changed since you last looked:** the last version each person saw of each issue is kept in their browser (localStorage `stoke.seen.<person>.Task/<id>`); fields others (or their agents) changed since are highlighted, and those versions are tagged "new" in History.

## Indexing: derived search parameters instead of app-side ORs

A natural question ("what is Lloyd involved in?") should be one indexed search, not an OR the app or the query compiler builds over several fields: an OR is several searches and a merge, it does not page well, and every screen that asks it has to know the fields. So the answer is indexed where the data is written.

- **`involves` on Task** (`Task?involves=Practitioner/<id>`, query `involves = lloyd` or `involves = currentUser()`): `Task.owner | Task.requester | Task.extension(issue-involved).value`. issue-involved is stamped by the proxy in the same transaction as the write: whoever changes the issue (any write, transitions included), and for a comment its sender and the people it @-mentions (`Communication.recipient`), added to the Task (into the Task's own write when the transaction has one, else one more PUT of the Task, once per issue). That stamp leaves `Task.lastModified` alone, so a comment does not move the issue in "recently updated". `scripts/backfill-involves.ts` stamps existing issues from their comments, transition records, modified-by and (`--provenance`) every Provenance agent, then reindexes.
- **`involves` on Composition** (`Composition?involves=Practitioner/<id>`): `Composition.author | page-mention | action-item.owner`, extensions the proxy already stamps on every page write (authors include every publisher and co-editor). No new stamping.
- **"Updated" is `Task.lastModified`** (the standard `modified` SearchParameter), not `_lastUpdated`: `ORDER BY updated` and `updated >= -7d` compile to `modified`. The proxy sets lastModified on every change made through it (the importer: the time of the mirrored change), and an index stamp, a backfill or a migration that rewrites the resource does not change it. Mirrored issues keep Jira's own dates.

What was looked at, and what stays as it is:

| Disjunction | Now |
|---|---|
| "Involved": `assignee OR reporter OR commenter` (Inbox, the person page, People hits in search) | `involves` (one search). `assignee`, `reporter`, `commenter` and `mentioned` stay for the precise questions |
| `commenter = x`, `mentioned = x` (reverse chains `_has:Communication:part-of:sender/recipient`) | Kept: precise, one indexed search each (HAPI's `_has`) |
| Open / done (`done = false`: Task.status not completed or cancelled) | Kept: one parameter with a comma list (an OR inside one index) |
| Status names across trackers (`status = Triaged`: every tracker's code with that name) | Kept: one `business-status` parameter with a comma list |
| Text (`text ~ "…"`) | Kept: `_text` over the issue's narrative, which the proxy writes from summary and description, one index already |
| A space's forms (useContext -> Group, filtered in the browser over every form on the server) | Indexed: Questionnaire `space` SearchParameter |
| A space's issues across trackers, a tracker's across spaces | Kept: `space` and `tracker` are each one reference parameter |
| Ad-hoc ORs people write in the query language | The proxy's `Task/$or` (above): bounded, paged, no id lists |

## Rich text

**Where text lives**
- Descriptions are Markdown in `Task.note[0].text`. `Annotation.text` is FHIR's `markdown` type, so this is a true fit.
- Comments are Markdown in `Communication.payload.contentString`. In R4 that's a plain `string`, so other FHIR clients see raw Markdown with no type telling them so.
- Summaries (`Task.description`) are plain text.

**What renders**
- GitHub-flavoured Markdown: headings, emphasis, strikethrough, lists, task lists, tables, code blocks, quotes, autolinks, images by URL, and sanitized inline HTML such as `<details>` and `<kbd>`.
- Tracker references:
  - Issue keys (`SIA-3`, `FHIR-50000`: any tracker's prefix, never a space key) become chips that open the issue: the key, the summary and the status in its tracker's words (key struck through when done). Issues no loaded space holds (a mirrored Jira issue in a ported page) are fetched by key, 100 to a request.
  - In GitHub-imported spaces, `#123` resolves to the issue with that number in the space's first tracker, or to GitHub if it wasn't imported. Full GitHub issue URLs are rewritten to the imported issue when its space is loaded in the browser.
  - `@login` becomes a mention.
- Editors have Write/Preview tabs, a toolbar, and `#` / `@` autocomplete.

**Images**
- Pasting or dropping an image into any Markdown editor (wiki pages, issue descriptions, the new-issue dialog, comments) uploads it as a `Binary` and inserts `![alt](/fhir/Binary/<id>)`. While it uploads, a placeholder `![Uploading <name>…]()` marks the spot (the renderer shows it as a status); it is replaced by locating its unique text, so typing elsewhere (or a co-editor typing) doesn't disturb it. In the wiki editor both go through the shared Yjs text, so every co-editor sees them. A failed upload removes its placeholder and shows an error.
- Alt text is the file name without extension, or "Screenshot" for a clipboard image; edit it in the Markdown.
- Before uploading, the browser scales the image to at most 2000 px on its longest side and re-encodes it as WebP (or PNG, when that is smaller: screenshots with few colours). Re-encoding drops EXIF and GPS metadata. GIFs under 5 MB are uploaded as they are (they may be animated).
- `GET /fhir/Binary/<id>` answers an `<img>` or a browser tab with the bytes (`nosniff`, a sandboxing CSP, cached as immutable); asking for `application/fhir+json` gives the Binary resource.
- An hourly sweeper deletes images older than a day that no current resource refers to (anywhere in the current version of an issue, comment, page or draft, form, response, space, sprint or filter). Older versions of a page are not consulted, so an image removed from a page disappears from its history too. An image pasted into an editor that stays unsaved for more than a day can be swept before it is saved.

**Limits**
- References in prose are text, not FHIR `Reference`s. Only the explicit issue links (extension) and mentions (`Communication.recipient`) are machine-readable, and descriptions have no recipient equivalent, so mentions there aren't searchable.
- Images are the only attachments: no other file types. Images by external URL still render.
- Task-list checkboxes are read-only, except action items on a published page (a checklist line naming a person): their box ticks the line through `$tick` (docs/page-blocks.md).
- Wiki pages also have live lists, page properties, `![[Page#Section]]`, `[[Page]]`, GitHub alerts and an automatic outline: docs/page-blocks.md and `/help/pages`. There's no syntax highlighting, and other wiki markups and emoji shortcodes aren't supported.

## Running it for a Connectathon

Load-tested in Dec 2026 on a clone of production (2 vCPU, 4 GB) with ~300 accounts, all 27 tracks, ~460 issues, ~3,700 comments and edited wiki pages, and simulated Connectathon days, ramps to 500 users and a 400-person arrival spike.

- **Sizing** (`deploy/docker-compose.yml`): HAPI with a 1 GB heap and 48 request threads; Hikari pool 10; Postgres with 256 MB shared buffers. Over a Connectathon day (150 users on average, 220 at the bursts, three pages co-edited) the 2 vCPU VM was ~20% busy: HAPI ~16% of a core, Bun ~9%, Postgres ~6%; Bun's RSS stayed near 150 MB.
- **What HAPI no longer does:** store browser tabs' Subscriptions, answer reads the proxy's cache holds (87% of cacheable reads on a day; HAPI saw ~10 requests a second while the proxy answered ~130), persist searches that fit in one page, parse and index whole-page narratives on every draft save, or wait for the full-text index's disk commit; its unused features (subscription delivery, request validation, narratives, Swagger, MCP) are off. Profiled with JFR: before, 69% of HAPI's CPU was FHIR JSON parse and serialise (half of all samples in narrative XHTML) and a handful of `_filter` searches took up to minutes; the same day afterwards used about a tenth of the HAPI CPU.
- **Compression:** `/fhir` answers over 1 kB are gzipped (FHIR JSON shrinks 10-20 times). In production the server bundles the app once at startup (`src/appBundle.ts`, `Bun.build` of index.html) and keeps each file in memory with its gzip and brotli bytes: brotli when the browser accepts it, else gzip, else plain; `Vary: Accept-Encoding`; hashed files are cached as immutable, index.html is `no-cache` with an ETag. A cold load moves 417 kB instead of 1.52 MB (the JS 393 kB brotli, 469 kB gzip, 1.43 MB plain); on a 4 Mbit/s link the top bar appears after 1.1 s instead of 3.3 s. Brotli (quality 11, ~3 s) is computed off the main thread after startup; until then gzip is sent. In development (`NODE_ENV` not `production`) Bun's HTML import serves the app uncompressed, with hot reload. A venue's Wi-Fi is the first limit otherwise: in the tests the client's ~30 Mbit/s link saturated before the server did.
- **Ops numbers:** `/ops/stats` (read cache hits and misses, open streams, live Subscriptions, process memory, requests per class with server time, HAPI calls and time, SSE frames by event, unstored and retried searches; `?routes` adds per-route timings with HAPI calls and cache hits, `?heap` JS heap object counts); every /fhir answer carries `Server-Timing` (`app`, `hapi`, `cache`); HAPI's JVM and pool numbers at `localhost:8080/actuator/metrics` on the VM.

**Deploying these changes to an existing server**
1. `docker compose -f deploy/docker-compose.yml up -d` (recreates HAPI and Postgres with the new settings; data volumes are kept; ~30 s of HAPI downtime, plus the full-text reindex below).
2. Deploy the app and restart it. On its first start it deletes the browser-tab Subscriptions earlier versions stored in HAPI (one log line says how many); open tabs reconnect and make new ones in memory. Nothing else to migrate.
3. Optional, for a venue behind one NAT: `ANON_SUBSCRIPTIONS_PER_ADDRESS` (docs/security-model.md, 5b).
4. After the load round (Dec 12): step 1 again (HAPI picks up `read-sync` full-text indexing; a restart, no reindex), then step 2. Optional: `bun scripts/backfill-narratives.ts http://localhost:8080/fhir --compose "-f deploy/docker-compose.yml"` gives existing drafts their one-line narrative (and reindexes). Drafts' accumulated versions are expunged the next time each page is published (in batches; ~7 ms a version on the 2 vCPU clone).
5. Trackers (Dec 2026): deploy the app, then `bun scripts/conformance.ts http://localhost:8080/fhir` (the tracker, space and field SearchParameters and extensions), `bun scripts/migrate-trackers.ts http://localhost:8080/fhir --dry-run`, then without, then `conformance.ts` again (the workflow-state, resolution and issue-type fragments list the trackers' codes), and restart the app (read cache). Rehearsed on the Dec 12 production dump: 1 tracker (SIA, counter 16), 28 spaces, 16 issues and 2 saved filters rewritten in 1 s; a second run writes nothing. HAPI could not delete the old `ValueSet/workflow-column` there (HAPI-0389: duplicate terminology rows from the namespace rename); the migration warns and leaves it, which is harmless.

6. Workflows (Dec 2026): deploy the app, then `bun scripts/conformance.ts http://localhost:8080/fhir` (workflow and field set profiles, extensions, SearchParameters), `bun scripts/migrate-workflows.ts http://localhost:8080/fhir --dry-run`, then without, then `conformance.ts` again (the fragments list the workflows' codes), and restart the app (read cache). See docs/workflows.md and the rehearsal in TRACKER.md.

**Full-text search** (`_content`, `_text`; Hibernate Search with a local Lucene index on the `hapi-lucene` volume)
- Cost measured on the 2 vCPU clone: the index is small (1.8 MB for ~6,200 resources), HAPI's heap went from ~310 to ~350 MB, a `_content` search takes 10-40 ms, writes were no slower as the client sees them (a comment: ~70-80 ms either way), but HAPI's average request time under a Connectathon-day load rose from 14 to ~23 ms and its CPU from ~34% to ~49% of one core (indexing every page-draft save while co-editing). Reindexing all existing Tasks, comments, pages, forms and responses (~6,200) took 35 s.
- New and changed resources are indexed as they are written. Existing ones need a reindex once: `POST /fhir/$reindex` on HAPI itself (localhost:8080, not through the proxy) with a `url` parameter per type (`Task?`, `Communication?`, `Composition?`, `Questionnaire?`, `QuestionnaireResponse?`), then poll `$hapi.fhir.reindex-status?_jobId=…`.
- What HAPI indexes: `_content` covers a resource's `string` values (an issue's summary, comment text, form item and answer text, titles, coding displays), whole, however long, but not `markdown` values (an issue's description, a page's sections, a form's description) and not the narrative. `_text` covers only the top-level narrative (`Resource.text`).
- So the narrative carries the text (`src/narrative.ts`): the proxy stamps every Task (summary, then the description's paragraphs), Questionnaire (title, description) and published Composition (title, then each section's heading and paragraphs, sub-sections included) it writes, and `scripts/import-connectathon.ts` does the same. The narrative is escaped plain text in `<p>` and `<h1>`-`<h6>`: Markdown is not rendered and no HTML from it passes through. Each section of a page keeps its own narrative as before. A page's shared draft (`<id>-draft`, saved every few seconds while people co-edit) gets a one-line narrative instead of the whole page: search shows published pages only, and HAPI parses, serialises and indexes a narrative on every save and read (in a load-test day half of HAPI's CPU samples were in narrative XHTML).
- Searches: issues `Task?_text=`, pages `Composition?_text=…&status=final,amended` (drafts carry no page text in their narrative, so `_text` does not find them), forms `Questionnaire?_text=` (title, description) plus `_content` (items), comments `Communication?_content=`, people `Practitioner?name:contains=`. Words are case-insensitive and match the start of a word (`kick` finds `kickoff`); several words must all match; `"a phrase"` matches in order; `a | b` either. No stemming (`mentioning` does not find `mentions`).
- Before and after, on a copy of production: a word at the end of a 2,200-character issue description is found by `Task?_text=` but not by `_content` or `text:contains` (the old `text ~`); a word in a page's last section is found by `Composition?_text=` but not by `_content`; a word at the end of a 1,800-character comment is found by `Communication?_content=`.
- The app: the search palette (⌘K, /) runs all five searches in parallel as you type (and an issue key such as `SIA-4` jumps to the issue), grouped Issues, Pages, Comments, Forms, People, each row with a snippet around the match (`src/views/SiteSearch.tsx`). The query language's `text ~ "…"` is `Task?_text=…`; `summary ~` stays `summary:contains`. A query with `text ~` also lists the matching pages, comments, forms and people above the issues on the Search page.
- Existing resources written before the proxy stamped these narratives get them from `bun scripts/backfill-narratives.ts <HAPI base> --compose "<compose args>"` (`--dry-run` first): it writes the narrative into each resource's current version in Postgres, so no new versions and no change to `meta.lastUpdated` (which drives `updated` sorts, "changed since you last looked" and history), checks the result reads back through HAPI, and `$reindex`es Task, Composition and Questionnaire. Re-running finds nothing to change.
- A write waits until the index can see it (Hibernate Search `read-sync`: a search right after finds it), not for the index's disk commit, which happens about every second in the background; a crash can lose that last second of index, which a reindex restores. With the default (`write-sync`) each co-edit save waited ~45 ms on the commit.
- The index can be rebuilt at any time (delete the volume, reindex).

## How it worked

**Fit well**
- `Task` maps onto an issue closely. Status, owner, requester, partOf, priority, code and groupIdentifier cover most of what a board needs, and most fields are searchable out of the box.
- Versioning, `If-Match` and transactions gave concurrency safety, atomic bulk moves and full history essentially free.
- Chaining, `_has` and `_filter` made a credible query language possible with no query engine of our own. Typical searches take 0.1–0.2 s.
- Extensions plus custom SearchParameters filled the gaps (sprint, label, summary text) without changing the server.

**Friction**
- **`Basic` as a catch-all:** sprints and filters have no real FHIR home, so they're `Basic` resources whose meaning lives entirely in extensions. Projects started that way too; they are now `Group`s (spaces), which gives them real membership and lets an R4 `Questionnaire.useContext` point at one. Trackers (Dec 2026) are Basics again: a workflow and a counter have no FHIR home either.
- **Missing search parameters in R4:** there are none for `Task.description` or `Communication.about`. Summary search needed a custom parameter, and comments use `partOf` rather than the semantically better `about`.
- **Only four priority codes:** `Task.priority` can't represent five levels.
- **HAPI merges `meta.tag` on update,** so a removed label would stick. Labels moved to an extension.
- **`_filter` limits on HAPI:**
  - It has no `not(…)` and doesn't handle chaining, `_has`, `:missing`, `_lastUpdated` or `identifier`. Those clauses can only appear ANDed at the top level of a query.
  - It is slow: on ~270 Tasks an OR of two plain clauses took 0.6–1.6 s and an OR of ANDs 9–10 s, where each branch as a plain search takes 10–20 ms. The query language therefore runs OR as parallel plain searches (above).
- **HAPI defaults that needed changing:**
  - Search results are cached for 60 s, which made the board stale until caching was disabled.
  - A plain instance `_history` caches its version count for about a minute, so a re-read right after an edit came back short. The History tab adds `_since`, which is not cached.
  - Referential integrity blocks deleting a Task that comments or Provenance still reference, hence the transaction delete. Deleting an issue therefore deletes its audit records, though the Task's `_history` remains.
- **Server-assigned timestamps:** imported data can't carry real past history, so the burndown starts at import time. `Communication.sent` is client-set, which preserved GitHub timestamps but also allows backdating.
- **No server-side aggregation:** reports are computed in the browser from search results.
- **Rank isn't searchable or sortable without another custom parameter.** `ORDER BY rank` now uses one; the backlog still orders client-side.
- **Adding a SearchParameter to a loaded server needs `$reindex`:** HAPI indexes a resource only when it is written, and a no-op PUT doesn't count. The reindex job ran at about 1–2 resources a second.
- **Authorization isn't FHIR's job:** the write rules and author stamping live in the proxy. The proxy reads the stored resource before each update or delete to check who owns it.
- **Validation of free-text codes:** HAPI doesn't look codes up in a `fragment` CodeSystem, so `$validate` warns about every label.

**Verdict:** a plain FHIR server was enough to build an interactive multi-user tracker: board, backlog, sprints, search, history, comments and concurrent editing. The friction was in modelling non-clinical concepts (much of it ended up in `Basic` plus extensions) and in the gaps and performance of HAPI's `_filter`, not in core REST behaviour.
