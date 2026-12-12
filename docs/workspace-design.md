# Workspace design: issues, forms and calendar on one FHIR server

Status: decided Dec 2026 (space-first navigation; spaces become FHIR `Group`; first round = generalize + Forms; Calendar next round).

## Idea

Stoke becomes a workspace. Issues, forms and (later) calendar events are different **kinds** of object on the same FHIR server. They share one shell, one set of building blocks (comments, history, links, query, views, FHIR view, permissions) and link to each other where it makes sense.

## Shell: space-first

- A **space** (a Connectathon event or track, e.g. CATXLIV or SIA) has one sidebar with a section per app:
  - **Issues:** Board, Backlog, List.
  - **Forms:** the space's forms, their responses and form requests.
  - **Calendar:** next round.
  - **Reports.**
- Global, across spaces: **Inbox** (assigned issues, forms to fill, mentions, later meetings), **Search** (one palette and one query language over every kind), FHIR console, How it works.
- URLs: `/s/<KEY>/issues/board`, `/s/<KEY>/forms`, `/s/<KEY>/forms/<id>`, … Old `/p/<KEY>/…` URLs redirect. Issue and form detail pages keep short global URLs (`/browse/SIA-3`, `/forms/<id>`).

## Spaces are FHIR `Group`

- `Group` (`type = practitioner`, `actual = true`) with `identifier` = space key, `name`, and `member.entity` → Practitioner for membership.
- Extensions for description, lead, colour and source, and `space-tracker` → the trackers it uses (ordered; the first is where Create puts a new issue by default).
- Why: `Group` has real membership, and R4 `Questionnaire.useContext.valueReference` may point at a `Group`, so forms belong to a space natively. Issues point at their space with the `issue-space` extension; sprints keep `subject` → the space.
- A space never mints keys: issue keys belong to trackers (below). Its key is only its name in URLs (`/s/FHIRI`).

## Trackers (Dec 2026)

Decided by Josh as a clean break: no defaults that make the new model act like the old one, one migration (`scripts/migrate-trackers.ts`), the old coupling's code deleted.
- A **tracker** is a Basic (code `tracker`): key prefix and counter, and references to a shared **workflow** (states with category, Task.status and board column; resolutions; issue types; transitions, each a form) and a shared **field set** (custom fields); a mirror adds its source. Many trackers share one workflow, as Jira shares workflows across projects (docs/workflows.md, decided Dec 2026: every Connectathon track tracker on "Connectathon track", HL7's FHIR project on "FHIR specification feedback", Stoke's own on "Basic").
- An **issue** belongs to one tracker (its key's) and is owned by one space; moving it to another space keeps its key.
- **Create** picks the space, then the tracker: the space's first writable one by default, any writable tracker on request (mirrors take no new issues). Its type list is the tracker's.
- **Issue page:** Tracker (linked to `/t/<KEY>`) with the key, Space (a picker that moves the issue), the field set's fields; the transitions available from its state are named buttons in the header's action row ("Triage", "Resolve", "Defer"), each opening its form pre-filled with live validation; History shows each transition with its answers. A mirrored issue is an ordinary issue with "Discuss in Jira" as a link.
- **Board:** moving a card to another column opens the transition into that column (a choice when several lead there; refused with a note when none does).
- **Workflows** (`/workflows`, `/workflows/<key>`): the states, the transitions (from, to, who, form) and resolutions of each workflow, the trackers using it, and its forms, edited with the form builder (SDC expressions included; raw JSON for anything else). A change that removes states issues are in asks where to move them.
- **Boards** are per space and tracker; the **Issues tab** lists a space's issues across trackers (open first; the 200 most recently changed done ones behind a toggle; very large mirrored spaces show 300 rows and a link to the rest in Search). **Backlog** and sprints cover the space's writable trackers.
- **Tracker page** (`/t/<KEY>`): its key prefix and counter, source, the spaces using it with their boards, workflow, resolutions, types, fields and newest issues. Admin is minimal: a tracker changes through FHIR, under the proxy's rules.

## Kind registry

One entry per kind describes everything the generic components need:

| Field | Issues | Forms | Form responses |
|---|---|---|---|
| resource | Task (issue profile) | Questionnaire | QuestionnaireResponse |
| key / title | identifier issue-key / description | name or id / title | id / questionnaire title + author |
| status | businessStatus: its workflow's states, changed by transitions | draft, active, retired | in-progress, completed, amended |
| people | owner, requester | publisher (Practitioner), contributors | author |
| dates | authoredOn, lastModified, due | date | authored |
| space | issue-space → Group (its tracker: issue-tracker → Basic) | useContext → Group | via its Questionnaire, or the form request it answers |
| query fields | the query language as today | kind, status, title text, space | form, author, status, authored |

Generic pieces driven by the registry:
- **Comments:** Communication with `partOf` → any resource.
- **History:** `_history` plus Provenance on any resource, and one cross-type activity feed.
- **Links:** the issue-link extension's target widens to Reference(any), searchable through `link-target`.
- **FHIR view:** the same Issue / FHIR toggle, field-to-element table and Validate for every kind.
- **Detail layout:** title, status button, main area by kind, Details panel, then Comments / History / All.
- **Views:** List for any kind; Board for any kind with a status; Gallery for forms.
- **Proxy rules:** each kind declares who may create, edit and delete.

## Forms

- **Builder:** text, long text, number, decimal, date, date-time, boolean, choice (radio, dropdown, checkboxes via `repeats`), open-choice, URL, attachment-less. Also groups (sections), required, `enableWhen` (show-if), help text, item reorder, answer options or a ValueSet, preview, a draft → active → retired lifecycle, and new versions on edit once there are responses.
- **Fill:** renders any R4 Questionnaire, with `enableWhen` / `enableBehavior` and required checks. It saves a QuestionnaireResponse (in-progress drafts, completed on submit). Public fill links are allowed when the form says so; anonymous responses are recorded by the proxy as "Anonymous" with a Provenance.
- **Responses:** a table (one column per question), per-question summaries (counts for choices, a histogram for numbers, a list for text), CSV export, and validation of a response against its form with `$validate`.
- **SDC pieces we implement ourselves** (HAPI has no SDC operations): `$populate` and definition-based extraction for transition forms (docs/workflows.md; launch context, initialExpression, calculatedExpression, enableWhenExpression, answerExpression, with fhirpath.js in the browser and the proxy), the `form-creates-issue` mapping from a response to a Task, and the Task-based form request.

## Cross-integrations (this round)

1. **Bug-report form → issue:**
   - A form can be set to "create an issue in this space on submit", with a mapping from questions to summary, description, type, priority and labels.
   - The new Task links back to its QuestionnaireResponse; the response links to the Task.
   - The form page shows how many responses became issues.
2. **Ask someone to fill a form:**
   - A Task with code `fill-form`, `input` = the Questionnaire, `owner` = the person, in the space.
   - It shows on the board and in their Inbox. Submitting a response that names that Task moves it to Done. (R4 `QuestionnaireResponse.basedOn` cannot reference a Task, so the response names it in a `form-request` extension.)

Next round: Calendar (Schedule, Slot, Appointment), meetings from issues, due-date and sprint overlays, booking pages with intake forms, custom fields per issue type from a form, sprint retro forms.
