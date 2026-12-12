# Workspace design: issues, forms and calendar on one FHIR server

Status: decided Dec 2026 (Pages · Issues modes and one issue list, after docs/ux-audit.md; spaces become FHIR `Group`; first round = generalize + Forms; Calendar next round).

## Idea

Stoke becomes a workspace. Issues, forms and (later) calendar events are different **kinds** of object on the same FHIR server. They share one shell, one set of building blocks (comments, history, links, query, views, FHIR view, permissions) and link to each other where it makes sense.

## Shell: Pages · Issues (Dec 2026, docs/ux-audit.md)

- The top bar: logo, a **Pages | Issues** switch (the mode on is filled and bold), Search (Find), Create, account. The URL decides the mode where it can: issues, trackers, searches and workflows are Issues; spaces, pages, forms and responses are Pages. Home, Inbox, people and the site pages keep the mode you were in. Switching returns to where you last were in that mode. On a phone the drawer starts with the switch.
- **A space opens on its pages** (`/s/<KEY>`), Confluence-style: its home page when it has one (the sidebar shows the pages under it), else the tree of its pages. Connectathon events and tracks are their home pages already. The space's issues are a quiet link, "Issues in this space" (the list scoped to `space = KEY`); a home page that wants them on it uses an `issues` block (never inserted automatically).
- **Pages mode** sidebar: Home, Inbox, then the spaces (each event with its tracks under it). Under the space you are in: Participants (a track), Forms, Pages; while reading a page, where it sits (its ancestors and the pages beside it), from the space's outline.
- **Issues mode** sidebar: Home, Inbox, Search issues, the trackers (key and name), then saved searches (yours, then others').
- **One issue list** (`src/views/IssueList.tsx`) for every list of issues, with different surroundings where they help:
  - a tracker (`/t/<KEY>`, `?space=` to start narrowed): its description and workflow, then its issues (`tracker = KEY`);
  - Inbox and Home: compact sections (assigned to you and open; where you are involved), then action items, forms to fill and mentions;
  - a person (`/people/<id>`), an issue's sub-tasks (`parent = KEY`), Search (`/issues`), and `issues` blocks in pages.

  The scope shows as chips you can remove (that opens the list in Search without it); your terms follow in the query language; the table is one server page at a time (sort by header, columns, CSV, bulk edit, Save search); counts per status of the scope's tracker draw after the rows. An OR query is paged by the proxy (`Task/$or`, src/orSearch.ts). There are no boards, backlogs, sprints, ranking or Reports.
- **A space's Pages** (`/s/<KEY>/pages`): a tree of every page from `Group/<id>/$outline` (one light row per page, kept by the proxy from its writes): filter as you type (matches keep the pages above them), open by level, sort by tree order or last edited, keyboard (↑↓ → ← ↵); or **By kind** (minutes by series and month, agendas, requests and proposals, decisions, the rest). No view loads a space's pages themselves.
- **Find** (⌘K, /): scoped to the space you are in by a removable chip: page titles at once from the outline (with their place), then page text and issues; without the chip, the whole site.
- URLs: `/s/<KEY>`, `/s/<KEY>/forms`, `/s/<KEY>/pages`, `/t/<KEY>`, `/issues?q=…`, `/people/<id>`. Old `/s/<KEY>/issues…`, `/s/<KEY>/reports` and `/p/<KEY>/…` go to the space's home; issue and form pages keep short global URLs (`/browse/SIA-3`, `/forms/<id>`).

## Spaces are FHIR `Group`

- `Group` (`type = practitioner`, `actual = true`) with `identifier` = space key, `name`, and `member.entity` → Practitioner for membership.
- Extensions for description, lead, colour and source, and `space-tracker` → the trackers it uses (ordered; the first is where Create puts a new issue by default).
- Why: `Group` has real membership, and R4 `Questionnaire.useContext.valueReference` may point at a `Group`, so forms belong to a space natively. Issues point at their space with the `issue-space` extension; forms are found by the `space` SearchParameter on `useContext`.
- A space never mints keys: issue keys belong to trackers (below). Its key is only its name in URLs (`/s/FHIRI`).

## Trackers (Dec 2026)

Decided by Josh as a clean break: no defaults that make the new model act like the old one, one migration (`scripts/migrate-trackers.ts`), the old coupling's code deleted.
- A **tracker** is a Basic (code `tracker`): key prefix and counter, and references to a shared **workflow** (states with category, Task.status and board column; resolutions; issue types; transitions, each a form) and a shared **field set** (custom fields); a mirror adds its source. Many trackers share one workflow, as Jira shares workflows across projects (docs/workflows.md, decided Dec 2026: every Connectathon track tracker on "Connectathon track", HL7's FHIR project on "FHIR specification feedback", Stoke's own on "Basic").
- An **issue** belongs to one tracker (its key's) and is owned by one space; moving it to another space keeps its key.
- **Create** (its first choice follows the mode) picks the space, then the tracker: in Issues mode the tracker and space on screen, else the space's first tracker. Its type list is the tracker's.
- **Issue page:** breadcrumbs "FHIR › FHIR-52952" (the tracker, then the key) and, under the title, "in <space> · Move" (moving keeps the key); the field set's fields; the transitions from its state are named buttons in the header; a status change is always a transition (its form).
- **Workflows** (`/workflows`, `/workflows/<key>`): the states, the transitions (from, to, who, form) and resolutions of each workflow, the trackers using it, and its forms, edited with the form builder (SDC expressions included; raw JSON for anything else). A change that removes states issues are in asks where to move them.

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

Next round: Calendar (Schedule, Slot, Appointment), meetings from issues, due-date overlays, booking pages with intake forms, custom fields per issue type from a form.
