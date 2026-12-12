# Design space: how Stoke could model structured work

Status: exploration for Josh to compare and choose (Dec 12, 2026). Nothing here is built unless it says "today". Phone version: http://woodear.angler-snares.ts.net:8796/design-space.html

**What this is.** Five different ways Stoke could model proposals, meetings, votes, action items and tickets. Each is told through the same six stories, so they can be compared. The requirements come from HL7's Confluence (47,307 pages) and Jira (FHIR, HTA, UP, PSS: 55,308 issues with changelogs) exports, queried on Dec 12, 2026. The queries are listed in the appendix.

**Short answer.** Recommended: a hybrid. Authors keep three nouns: Pages, Issues and Forms. Admins get one concept, a **type**. A type defines the fields, the forms, how the item reads, and an optional workflow. Votes become records of their own, so block votes, e-votes and minuted motions share one shape. Minutes get attendance and motion lines, the way action items work today. See section 9; the decisions Josh needs to make are in section 10.

---

## 1. What HL7 actually does: requirements

★ marks the requirements that matter most: the high-volume ones, or the ones a process cannot run without. Counts come from the exports (appendix).

### Lifecycle and approvals

| # | Requirement | Evidence | ★ |
|---|---|---|---|
| R1 | Named, shared workflows; only allowed moves | 218,231 status changes across 53,269 FHIR issues. Four Jira workflows (FHIR, HTA, UP, PSS); every FHIR work group uses the same one | ★ |
| R2 | A transition captures data (disposition, reason, impact, vote) | Resolution Description 45,987 issues, Change Category 40,436, Change Impact 35,930, Vote Date 37,813 | ★ |
| R3 | Document-shaped proposals with a lifecycle | 198 IG proposals, 186 resource proposals, 28 profile proposals. State is kept in labels: IG approved 159, pending 32. The index shows no states. The proposal template has 19 headings, including "Committee Approval Date" and "FMG Notes" | ★ |
| R4 | Fan-out sign-off by several groups | 735 "PSS Approval" sub-tasks under 139 PSSs (about 5 each). Review → Agreed 1,007 moves, Disagreed 32, Opted-Out 25. FHIR-I minutes: "make a comment starting with 'FHIR-I has reviewed'" | ★ |
| R5 | Revise after approval; reopen | Deferred → Triaged 1,441 moves, Resolved-change required → Triaged 1,088. Resolution description reworded after the vote on 11,414 Published issues. IG proposals average 7.1 versions | |
| R6 | Approvals chained across bodies | Publication requests (a form plugin on 607 pages) ask for the WG vote, then the management group's, then a TSC e-vote ("Publication Request 1/2" polls) | |

### Structured fields

| # | Requirement | Evidence | ★ |
|---|---|---|---|
| R7 | Typed fields per tracker, searchable | Specification on 53,269 issues, Work Group 52,620, Related Page(s) 31,416. 137 fields in use. PSS has about 30 fields of its own | ★ |
| R8 | Typed facts on pages, rolled up | `details` (page properties) on 3,589 pages, `detailssummary` on 158. In the Connectathon 44 table, 5 of 10 columns are empty because of key typos | ★ |
| R9 | One-time submissions with no lifecycle | ConfiForms WGM attendance on 780 pages (one checkbox per quarter-slot). Connectathon sign-ups are in SurveyMonkey today; Stoke's track sign-ups are forms | |
| R10 | Status chips on documents | `status-handy` on 2,220 pages ("Approved" 1,956; TSC 1,318 pages), set by hand | |

### Votes

| # | Requirement | Evidence | ★ |
|---|---|---|---|
| R11 | Minuted motions: mover, seconder, for-against-abstain | Resolution Vote on 36,679 FHIR issues (36,609 in n-n-n form). 8,042 minutes pages mention a motion | ★ |
| R12 | Block votes (one vote, many issues) | Grouping on 23,074 issues, changed 78,701 times (Block-Vote-1 alone: 2,217 issues). 9 of the 25 saved filters are block-vote lists. 4,054 pages mention a block vote | ★ |
| R13 | Named e-votes with options and a window | The `vote` macro: 2,365 votes on 743 pages (TSC 355). Options: affirmative / negative / abstain / refer to telecon | |
| R14 | Weighted or constituency consensus | UP: OSG voters by family, Required Votes, Super Voters, "Requirement Met" on 186 issues. A saved filter, "VoterConsensusReviewMissing" | |
| R15 | Quorum recorded | About 925 checkbox lines read "Quorum (Co-Chair + N) Met" | |

### Action items

| # | Requirement | Evidence | ★ |
|---|---|---|---|
| R16 | Action items in the page, with owner and due date | 22,798 real action items on 5,709 pages. 37% name an owner, 4% a due date, 58% are ticked | ★ |
| R17 | "My action items" across pages; stale ones | 1,345 open items with an owner sit on pages untouched since mid-2025. Task reports on 354 pages; the CDS index still shows tasks from 2023 | ★ |
| R18 | Carry forward | 1,102 pages say "carried forward" or "carried over" | |

### Meeting records

| # | Requirement | Evidence | ★ |
|---|---|---|---|
| R19 | Minutes from a per-group template | 13,219 pages labelled meeting-notes; about 19,160 minutes pages in all. 45 copies of the "WGM minutes/agenda local" templates | ★ |
| R20 | Attendance and quorum | 19,817 minutes pages list attendees. 345,910 empty checkboxes in table cells, 91% of all Confluence "tasks", are attendance grids. `conference-call-attendance` on 390 pages | ★ |
| R21 | Agenda built from tracker queries | Jira embeds on 5,990 minutes and agenda pages (41,412 single-issue, 5,275 JQL embeds site-wide). Jira's Scheduling field: NextCall 1,002, FutureCall 415, quarter codes (WedQ1) | ★ |
| R22 | Approve the previous minutes; standard boilerplate | About 11,900 minutes pages approve earlier minutes. The antitrust statement is pasted into 6,905 pages; `include` is used on only 299 | |

### Rollups and indexes

| # | Requirement | Evidence | ★ |
|---|---|---|---|
| R23 | An index table of pages of one kind | `detailssummary` 158, `contentbylabel` 475, `children` 1,341. The Connectathon table shows 25 rows for 26 tracks (one label missing) | ★ |
| R24 | Per-WG queues and saved searches | 25 saved filters. Work Group is set on 95% of issues. Minutes link the "FHIR-I Urgent" and "Waiting for Input" filters | ★ |
| R25 | Ballot reconciliation | Selected Ballot on 8,592 issues from 1,601 ballots. Outstanding Negatives 4,769. In-person discussion requested on 5,892 | |
| R26 | Counts per row | Sign-ups per track; positive and negative votes; Stoke's count columns (today) | |

### Templates

| # | Requirement | Evidence | ★ |
|---|---|---|---|
| R27 | "Create from template" on an index page | `create-from-template` on 2,648 pages (DVP 1,293); 296 templates | ★ |
| R28 | Templates that do not drift | The track template lacks fields that 24 and 21 track pages have. 53 copies of the "Decision" / "Decision log" templates. 32,465 placeholders left on 10,549 pages | |

### Cross-links

| # | Requirement | Evidence | ★ |
|---|---|---|---|
| R29 | Live links between pages and items | Jira embeds on 8,908 pages. Related Page(s) on 31,416 issues. Only 28 of 198 IG proposals mention their PSS, as prose | ★ |
| R30 | Cite the vote that approved something | Publication requests ask for the WG minutes URL; the FAST Consent request leaves it blank. Reopen motions live in minutes text | |

### Permissions and roles

| # | Requirement | Evidence | ★ |
|---|---|---|---|
| R31 | Role-gated transitions (WG members, FMG, TSC) | Jira permission schemes. Josh's account sees transitions in only 4 of 11 UP states | ★ |
| R32 | Read restrictions on some pages | 174 pages (19 restricted themselves, 155 by inheritance). Template details are refused (403) in 14 spaces | |
| R33 | Owned by a group, not a person | Work Group on 95% of FHIR issues; Assignee on 14% | |

### Notifications, history, agents, discussion

| # | Requirement | Evidence | ★ |
|---|---|---|---|
| R34 | Ask someone; reminders; tell a group | "Waiting for Input … will send reminders" (the CGW checklist). Notify WorkGroups field 33. "Please notify tscpm@HL7.org" on publication requests. Review requests made by comment convention (R4) | |
| R35 | Full history: who moved what, when | 52,588 FHIR changelogs. Confluence pages average 7.3 versions; on 28% the last editor is not the creator | ★ |
| R36 | Agents and AI notetakers | 1,621 pages mention AI-notetaker consent. Stoke has scoped agent tokens today | |
| R37 | Discussion happens on work items | Jira: 94,019 comments, on 69% of FHIR issues. Confluence: 7,789 comments, on 4.6% of pages | |

**Three patterns in this data shape every model:**
- **Structure hides in convention.** Labels are used as state, a lozenge as approval, the Grouping field as a block-vote list, and comments as sign-offs. Each convention breaks silently: a missing label drops a track, a key typo empties a column.
- **Meetings are where decisions happen**, yet a meeting has no structure. The vote that approves a change sits in minutes prose, and the item it approves cannot point at it.
- **Volume is lopsided.** Tickets: 55,000, with 94,000 comments. Lifecycle documents: hundreds. Meetings: about 19,000. Real action items: about 23,000. Attendance checkboxes: 345,000. A model must keep tickets cheap and make documents rich.

---

## 2. The models at a glance

| | Model | Thesis | Author nouns | Truth for a proposal lives in |
|---|---|---|---|---|
| A | Three nouns | Write in Pages, track in Issues, collect with Forms. An issue can read like a document | Page, Issue, Form | Task fields (from its forms) |
| B | One record | One thing, a record, made of typed fields, a body, comments and history, with an optional workflow. Everything else is a preset type | Record (shown by type name: "IG proposal") | The record (Task or QR, chosen by type) |
| C | Pages with databases | Everything is a page. A collection is pages that share a schema. Status is a property with rules | Page, Collection, Property, View | Composition properties |
| D | Issues-centric | Anything with structure or state is a tracker item. Pages are prose plus live lists | Page, Item | Task fields |
| E | Meetings as the spine | Meetings are first-class. Decisions, votes and action items are records made in a meeting, which then live on | Meeting, Decision/Vote, Action (plus a base model) | Base model, linked to the meeting that decided it |

E is a layer: it needs A, B or D underneath for tickets and documents. It is listed separately because it changes the stories the most.

**What Stoke has today** (main, Dec 12):
- Issues: Task, on shared workflows. Every transition is a Questionnaire with SDC. `$transition` and `$create`; transition records; field sets.
- Pages: Composition, with properties, action-item lines, live lists with `count()`, and transclusion. `{aside}` exists on a branch.
- Forms: Questionnaire/QR, with form requests and bug-report → issue.
- Indexes and history: proxy-stamped index extensions, Provenance on every write, agent tokens.

**Not built:** render templates, Edit forms, per-state edit rules, votes as records, meetings, an `involves` index, and notifications beyond the Inbox and live updates.

---

## 3. Model A: three nouns (Pages, Issues, Forms)

**Thesis:** write in Pages, track in Issues, collect with Forms. Workflows, forms and render templates are configuration.

### UX

- **Nouns:** Page (writing), Issue (anything that moves through states), Form (fill once). Plus three page syntaxes authors already have: `- Key: value` properties, `- [ ] @who … by date` action items, and list blocks.
- **Navigation:** as today: a space with Pages · Issues, one issue list with scope chips, and Find.
- **Create:** one Create menu: New page (pick a template), New issue (pick a tracker; its Create form opens), Fill out (pick a form).
- **A proposal is an issue that reads like a document.** The tracker has a Create form (the proposal form), an Edit form (edits outside transitions), rules per state ("Draft: any co-author edits; Submitted: only through Revise"), and a **render template**: Markdown with `{{field}}` placeholders, so the issue page shows headings and prose rather than a field grid.
- **Review:** transition buttons in the header ("Submit to FMG", "Approve", "Request changes", "Revise"). Each opens its form, pre-filled.

```text
IGP-12 · FHIR IG proposal          ◐ FMG review
SMART Imaging Access
[Approve] [Request changes] [Edit] [Agent▾]
────────────────────────────────────────────
Sponsor   FHIR Infrastructure
Lead      @jmandel     PSS  PSS-2803 ● Approved
Realm     uv           FHIR R4, R5
## Scope of coverage
SMART Imaging Access defines the application-
facing interface for …
## Maintenance plan
…
────────────────────────────────────────────
History · Comments (3) · Versions (7)
```

### Types and flows

| Thing | FHIR | Notes |
|---|---|---|
| Page | Composition | Properties, action items, links and mentions stamped as extensions (today) |
| Issue | Task (issue profile) | `businessStatus` = state; fields in `issue-field` (today) |
| Tracker, workflow, field set | Basic | Today |
| Transition form, Create form, Edit form | Questionnaire (SDC) | Edit form: new |
| Transition record | QuestionnaireResponse | Today; a Revise or Edit leaves one too |
| Render template | Composition (category template) with `{{field}}` | New; the tracker points at it |
| Form, response | Questionnaire, QR | Today |
| Action item | `action-item` extension on the page | Today |

- **Truth:** the Task's fields. The render template is display only.
- **Derived:** page properties and action items (stamped).
- **Search:** issue lists use field tokens. Page lists use property tokens. "My work" is three searches (issues, action items, form requests).

### Stories in brief

- **Connectathon:** the event and track pages come from templates, sign-ups are Forms, decisions are Decision issues, and the report-out is a Form. Today's build, plus a report form.
- **IG proposal:** an issue in the IGP tracker, rendered as a document. FMG approves with a transition. The vote goes in the transition form.
- **Minutes:** a page from the group's template. Action items are lines; "My action items" is the Inbox. A vote is a line of text, or a transition on the issue it decides.
- **FHIR feedback:** as today.
- **PSS sign-off:** "Ask work groups" creates sub-task issues, one per WG.
- **Publication request:** an issue with a 31-field Create form. The WG vote is typed into the form.

### Coverage

Strong on R1–R3, R7, R16–17, R23–24, R27, R31, R35. Weak on:
- votes beyond one issue (R12 block votes, R13 e-votes, R14 consensus), which stay fields on each issue;
- meetings (R20 attendance, R21 agenda, R30 citing the vote): page text only.

### Cognitive load

- **Authors:** 3 nouns and 3 page syntaxes. They must choose between page and issue for borderline things, such as a decision log, a track or a report-out.
- **Admins: 8 concepts.** Space, tracker, workflow, field set, transition form, Edit form, page template, render template. Two kinds of template and two kinds of typed data (page properties, issue fields).

### Performance, FHIR, migration

- **Performance:** proven. 55,308 mirrored issues as Tasks (946,764 resources). Count columns cost 16 ms at HAPI.
- **FHIR fit:** each kind uses the resource that fits it (Task for work, Composition for documents, QR for answers).
- **Migration from Stoke:** small: Edit form, per-state rules, render template.
- **Migration from Confluence and Jira:** Jira, done. IG proposals: parse 198 pages by their 19 headings into Create-form answers, with labels → state. TSC decisions (`details` + `status-handy`) → Decision issues.

### Risks

- Two systems for typed data and two for templates. Authors keep asking "page or issue?".
- Votes stay copied as text on every issue they touch.

---

## 4. Model B: one record

**Thesis:** there is one thing, a record. It has typed fields from a schema, a body, comments and history, and optionally a workflow. "Page", "issue", "proposal", "minutes" and "sign-up" are presets.

### UX

- **Nouns:** none to learn beyond the type names people already use. "New ▸ IG proposal / Change request / Minutes / Page / Sign-up". Every record page has the same shape: title, state (if it has a workflow), fields shown by its layout, body, then Comments · History.
- **Create:** pick a type. Its Create form opens; a plain page type has an empty form and opens the editor.
- **Edit:** fields through the type's Edit form, the body in the editor. Which of these is allowed depends on the state.
- **Index:** every type has a list view with its fields as columns; any page can embed one.

```text
New ▸  ┌──────────────────────────────┐
       │ Page                          │
       │ Minutes (FHIR-I)              │
       │ IG proposal          IGP      │
       │ Change request       FHIR     │
       │ Publication request  PUB      │
       │ Track sign-up (form)          │
       └──────────────────────────────┘
```

### Types and flows

- **Type** = one Basic (`record-type`): name, key prefix (optional), schema (a Questionnaire whose items name fields), Create and Edit forms (subsets of the schema), layout (a template with `{{field}}`), workflow (optional), edit rules per state, who may create, and storage shape.
- This merges today's tracker, field set, page template and form into one admin concept.
- **Storage by shape** (hidden from authors):

| Shape | When | FHIR |
|---|---|---|
| Ticket | has a workflow, short body | Task (today's issue) |
| Document | long body, maybe a workflow | Composition, plus a Task with `focus` = the Composition when the type has a workflow |
| Submission | no workflow | QuestionnaireResponse |

- **Truth:** fields live where the shape puts them (Task fields, QR answers, Composition properties). One stamped index, `record-field`, is the same token on every shape, so a list of "anything with sponsor = FHIR-I" is one search per shape.
- **Search:** a list names a type, so it knows which resource to search. Mixed-type lists are one search per resource type (at most three), never ORs inside one type.

### Stories in brief

- **Connectathon:** types Track (document shape with workflow Proposed → Accepted → Reported), Sign-up (submission) and Decision (ticket). The event index is the Track list.
- **IG proposal:** the IG proposal type, document shape with a workflow. The Composition holds the long text; its Task carries state.
- **Minutes:** the Minutes type (document, no workflow), with action items as lines.
- **FHIR feedback:** the Change request type, ticket shape.
- **PSS sign-off:** the PSS sign-off type (ticket), as children.
- **Publication request:** a type, ticket shape with the 31 fields.

### Coverage

The same as A for R1–R10, with better R8/R23: one field system, so rollups never hit key typos, since keys come from the schema. Votes and meetings are no better than in A unless a Vote type is added. B makes that easy, as it is just a type.

### Cognitive load

- **Authors:** 1 noun, plus type names they already know. Fewest choices: the type decides.
- **Admins: 3 concepts** (space, type, workflow). But one type has about 10 settings, and the storage shape is a setting with consequences.

### Performance, FHIR, migration

- **Performance:** the same as A per shape.
- **FHIR fit:** a document with a workflow becomes a Composition plus a Task (`focus`). That is the FHIR workflow pattern ("a Task acts on a focus resource"), but it doubles writes for those types (hundreds, not tens of thousands).
- **Migration from Stoke:** medium. Trackers, field sets, page templates and forms all become types (one script); `/t/<KEY>` and `/workflows` become type pages.
- **Migration from Confluence:** `details` keys → schema fields, per template.

### Risks

- "Everything optional" can give one generic screen that is neither a good document nor a good ticket.
- The hidden storage shape leaks: in the FHIR view, in agents, and in what "edit" means.
- Changing a type's shape later is a migration.

---

## 5. Model C: pages with databases

**Thesis:** everything is a page. A collection is a set of pages that share a property schema. A lifecycle is a status property with rules. Issues are just a collection.

### UX

- **Nouns:** Page, Collection, Property, View (table, board, list). Familiar to Notion users.
- **Create:** "New" inside a collection makes a page with its properties at the top.
- **Lifecycle:** changing Status opens the rule's form if the rule asks for one ("Approved needs Approval date and Vote").
- **Rollups:** a view of a collection, embeddable anywhere.

```text
IG proposals  (collection · 198)    [+ New]
View: Table ▾  Filter: Status ≠ Retracted
┌───────────────────┬─────────┬──────┬─────┐
│ Title             │ Status  │ WG   │ PSS │
├───────────────────┼─────────┼──────┼─────┤
│ SMART Imaging …   │◐ Review │FHIR-I│2803 │
│ HL7 Europe ECG    │● Appr.  │ OO   │ –   │
│ …                 │         │      │     │
└───────────────────┴─────────┴──────┴─────┘
```

### Types and flows

| Thing | FHIR |
|---|---|
| Page (every row) | Composition |
| Collection | a parent Composition with a schema (a template that declares properties), or a Basic |
| Property | stamped `page-property` (today) |
| Status rules | a new extension on the collection: allowed moves, required properties, who |
| Change record | Provenance plus a page version (no QR record) |
| FHIR feedback (53k) | 53k Compositions |

- **Truth:** page properties, parsed from Markdown and stamped.
- **Search:** property tokens.

### Stories in brief

- **Connectathon:** tracks are a collection under the event; sign-ups are a collection too, or stay forms.
- **IG proposal:** a page in the IG proposals collection, with a Status rule.
- **Minutes:** a collection per series. Action items are lines.
- **FHIR feedback:** a 53k-page collection; dispositions and votes as properties.
- **PSS sign-off:** child pages, one per WG.
- **Publication request:** a page with 31 properties.

### Coverage

- **Strong:** R3, R8, R10, R19, R23, R27, R28 (one schema per collection).
- **Weak:** R2 and R11 (a transition's data is just more properties, with no per-step record), R12 (block votes), R31 (rules on a property are less clear than transitions), R35 (history is page versions, not steps).
- **Lost:** the Jira mirror's replayed transitions.

### Cognitive load

- **Authors:** 4 nouns, but a familiar pattern.
- **Admins: 3 concepts** (schema, status rules, views). Rules grow into a workflow engine anyway.

### Performance, FHIR, migration

- **Performance:** heavy. Each Composition carries Markdown sections and narrative. Stamped extensions measured 1.6–1.75 MB per 500 lean pages, so 53k pages is about 180 MB for one lean scan. Lists must stay server-paged on property tokens.
- **FHIR fit:** poor for work items. Composition status is only preliminary / final / amended, so work state moves into custom extensions, and Task's owner, businessStatus and workflow meaning are lost.
- **Migration from Stoke:** large. The workflow engine is re-hosted on properties; the mirror and its 946,764 resources are rebuilt.
- **Migration from Confluence:** easiest (`details` → properties).

### Risks

- Re-inventing workflow on a property, and making tickets slow and fat to make documents neat.
- Throws away what Stoke has proven at 55k issues.

---

## 6. Model D: issues-centric

**Thesis:** anything with structure or state is a tracker item. Pages are prose plus live lists. There are no page properties, and forms are trackers whose items have only a Create step.

### UX

- **Nouns:** Page and Item (two).
- **Forms:** a form is a tracker's Create form. A submission is an item with a key (SIGNUP-41).
- **Action items:** typing `- [ ] @anne Draft charter by Jan 7` in a page makes an item ACT-512 and replaces the line with its chip, which shows its status.
- **Track metadata:** lives on a Track item, and the track page shows it in a header block.

```text
## Action items
- ☐ ACT-512 Draft the charter  @anne · Jan 7
- ☑ ACT-498 Send survey        @bob
+ type "- [ ] @who what by date" to add
```

### Types and flows

| Thing | FHIR |
|---|---|
| Page | Composition (prose, list blocks, transclusion; no properties, no action-item extensions) |
| Item | Task (every kind: change request, proposal, action, sign-up, decision, track) |
| Form | a tracker's Create Questionnaire; each submission is a Task plus its Create record (QR) |
| Tracker, workflow, field set | Basic (today) |

- **Truth:** Task fields everywhere. One kind of typed data.
- **Search:** field tokens; `?owner=me` for all "my" things, with no OR.

### Stories in brief

- **Connectathon:** a Track tracker (one item per track, its page linked); Sign-up tracker; Decision items; a report-out tracker.
- **IG proposal:** an item.
- **Minutes:** a page whose action lines become ACT items. A vote is a Decision item.
- **FHIR feedback:** as today.
- **PSS sign-off:** child items.
- **Publication request:** an item.

### Coverage

- **Strong:** R1, R2, R7, R16 and R17 (action items are real items with owners), R24, R33, R35.
- **Weak:** R8 and R23 for prose pages (no properties, so track pages need a companion item), R9 (a sign-up with a key and a workflow is overkill), R20 (attendance as items is absurd: 345,910 checkboxes).

### Cognitive load

- **Authors:** 2 nouns. But every structured fact needs a tracker, so small things grow into trackers.
- **Admins: 5 concepts** (space, tracker, workflow, field set, transition form), with many more trackers.

### Performance, FHIR, migration

- **Performance:** fine. 22,798 action items and a few thousand sign-ups as Tasks are small next to 55k issues. But each costs a key, a Create record and a Provenance.
- **FHIR fit:** good, Task-heavy.
- **Migration from Stoke:** medium. Page properties and action items become items; Forms become trackers (QR → Task).
- **Migration from Confluence:** `details` pages → items (parse); 22,798 action items → Tasks; attendance stays page tables.

### Risks

- Tracker sprawl, and items with keys for trivial things.
- Pages lose the lightweight typed facts Josh already approved (page properties, action lines).

---

## 7. Model E: meetings as the spine

**Thesis:** a meeting is first-class. It has an agenda built from queries, attendance and minutes. Decisions, votes and action items are records made in the meeting. They live on independently and link back.

### UX

- **Nouns added to a base model:** Meeting, and Motion (a vote). Action items stay page lines.
- **A meeting series** (FHIR-I weekly) has a minutes template, a roster (a Group), and an agenda made of queries: issues in "Ready for vote", issues scheduled `NextCall`, PSSs awaiting this WG, and open actions from the series.
- **During the meeting:**
  - tick attendance from the roster; quorum is computed;
  - record a motion: **Motion ▸** picks the subject (an issue, a block-vote list, a proposal), mover, seconder and tally;
  - on "Carried", the motion's effect runs: issues are transitioned and the proposal is approved, each citing the motion.
- **After:** the series page lists every decision, and every item shows "Decided at FHIR-I 2026-11-16, motion 3".

```text
FHIR-I call · 2026-11-16          Present 14 ✓ quorum
Agenda   ▸ Approve minutes 11-09   ✓ by consent
         ▸ PSS review (3 waiting)
         ▸ Block vote 6 (12 issues)
────────────────────────────────────────────
Motion 2  Block vote 6 → Persuasive
  Moved Grieve · Second Wang   16-0-1  Carried
  12 issues resolved ✓   [view]
Actions  ☐ @gino Ask AU about WGM by Nov 23
```

### Types and flows

| Thing | FHIR | Notes |
|---|---|---|
| Meeting | Composition (type minutes; `event.period`; `event.detail` → Appointment when scheduled) | Minutes stay a page |
| Series | Basic (`meeting-series`): template, roster Group, agenda queries | |
| Attendance | `attendee` extension stamped from an `## Attendance` block (like action items) | Not Encounter: Encounter carries clinical meaning |
| Motion / vote | QuestionnaireResponse of a shipped Motion form: `subject` = the issue, proposal or List; mover, seconder, for/against/abstain, outcome; extension `meeting` → the minutes | |
| Block vote | List (`mode` snapshot) of Tasks; the Motion's subject | |
| Effect of a motion | `$apply-motion`: each subject's transition, its record naming the Motion; in chunks of transactions | |
| E-vote | a form request Task (`fill-form`, `restriction.recipient` = the voting Group, `restriction.period` = the window); one QR per voter; the tally is a count | Reuses today's form requests |
| Action item | page line (today), plus a `series` scope for carry-forward | |

- **Search:** `?subject=` on Motion QRs ("every vote on FHIR-123"); `attendee` token; `meeting` reference.

### Stories in brief

- **Connectathon:** the kickoff is a meeting; track decisions are motions or Decision items made in it.
- **IG proposal:** FMG's motion approves it, and the proposal links to that motion.
- **Minutes:** the best of the models: attendance, quorum, motions, carry-forward.
- **FHIR feedback:** block votes are one motion over a List.
- **PSS sign-off:** each WG's sign-off is a motion with subject = its sign-off item.
- **Publication request:** the WG approval is a link to the motion. Nothing is copied.

### Coverage

- **Adds:** R11–R15, R18, R20–R22, R30. These are the gaps every other model leaves.
- **Needs** a base model for everything else.

### Cognitive load

- **Authors:** +2 nouns (Meeting, Motion), learned only by chairs and secretaries.
- **Admins:** +1 (series).

### Performance, FHIR, migration

- **Performance:** cheap. About 19k meetings and their motions are fewer resources than today's transition records. A block vote over 2,217 issues needs chunked transactions.
- **FHIR fit:** good (Composition.event, Appointment, QR, List).
- **Migration from Stoke:** additive.
- **Migration from Confluence:** best effort. Attendance "x" marks and `n-n-n` tallies can be parsed (8,042 pages mention motions), but expect gaps.

### Risks

- It takes discipline from secretaries. If people keep typing votes as prose, the structure is empty.
- `$apply-motion` is a powerful bulk write and needs care (preview, undo by Reopen).

---

## 8. The stories, step by step

Each story is told once, with what people do. Then a table shows how each model holds it.

### S1. Running a Connectathon

1. **Event setup (HL7 staff):** creates the Connectathon 45 space with its key dates and a "Propose a track" button.
2. **Propose a track (a lead):** clicks the button and fills in Type, WG, Leads, spec, Zulip and a kickoff window; then writes Description, Roles and Scenarios.
3. **Accept (staff, after the Nov 6 deadline):** marks tracks accepted. Tracks with a missing kickoff date are flagged.
4. **Sign-ups (participants):** "Sign up" on the track picks roles from the track's Roles section.
5. **Kickoff (lead):** holds the call. Decisions made there (D1–D10 in SMART Imaging) are recorded.
6. **Report-out (lead):** fills the FMG report: artifacts, systems, FMM 2 evidence (required when target FMM ≥ 2).
7. **FMG:** accepts the FMM evidence or asks for more.
8. **Event rollup (anyone):** one table: track, leads, kickoff, sign-ups, decisions open, report status. 26 of 26 rows, no empty columns.

| | Track | Sign-up | Decision | Report-out | Rollup |
|---|---|---|---|---|---|
| A | page from template, with properties | Form | Decision issue | Form, or an issue with a Review step | `pages` list with `count()` columns |
| B | Track type (document + workflow) | Sign-up type (submission) | Decision type | Report type (FMM rules in the form) | the Track type's list |
| C | page in the Tracks collection | collection, or form | page in Decisions | page with FMM properties | collection view |
| D | Track item, plus a prose page | Sign-up item | Decision item | Report item | items list |
| E | (base) + the kickoff meeting | (base) | motion in the kickoff minutes | (base) | (base) + decisions per track |

**What changes most:** whether accepting a track (step 3) is a state, as in B, D and C's rule, or a property someone edits (A, as built).

### S2. Submitting and managing an IG proposal

1. **Draft (Josh):** New ▸ IG proposal. The form asks the 19 template headings: title, realm, sponsor and contributing WGs, lead, scope, content location, FHIR versions, maintenance plan, descriptions, parties, implementations, sources, scenarios, relationships, timelines, and the PSS link.
2. **Co-authors (two others):** edit while in Draft. Edits are field-level, and conflicts are shown.
3. **Submit:** a transition to FMG review. FMG is told (Inbox, plus a notification).
4. **FMG review:** FMG adds notes (today a "FMG Notes" heading in the page, written by FMG) and votes in a call: "Moved X / Second Y, 7-0-0".
5. **Approve or Request changes:** Approve records the date and the vote; Request changes sends it back to Draft with a reason.
6. **Revise after approval:** a change to the title or the realm needs a Revise transition with a reason. FMG sees "revised since approval".
7. **Index:** all proposals, with state, sponsor, approval date and PSS status, replace today's label cloud. A missing PSS is visible.
8. **PSS link:** PSS-2803 is a live chip with the PSS's own state.

| | Truth | Long text | Edit rules | FMG vote | Index |
|---|---|---|---|---|---|
| A | Task fields from the Create form | fields shown by the render template | per-state Edit form | in the Approve form | issues list |
| B | same, or Composition + Task | Composition body | the type's rules per state | in the Approve form, or a Vote type | the type's list |
| C | page properties + body | page body | status rule locks properties | properties | collection view |
| D | Task fields | fields | per-state Edit form | in the Approve form | items list |
| E | (base) | (base) | (base) | a Motion in the FMG minutes; Approve cites it | (base) + a "decided at" column |

### S3. Tracking todos in meeting minutes

1. **Secretary:** New ▸ FHIR-I minutes (2026-11-23). The template brings the antitrust statement (transcluded, not pasted), the roster, the agenda queries and last week's open actions.
2. **During the call:** ticks attendance; approves last week's minutes; discusses issues; records a motion; types `- [ ] @gino Ask AU about the WGM by 2026-11-30`.
3. **After the call:** Gino sees the item in Inbox ▸ Action items and ticks it from there (`$tick`).
4. **Next week:** the new minutes show the still-open items from the series, with no copying.
5. **Chair, monthly:** "open actions in FHIR-I, oldest first". Stale ones (1,345 in Confluence today) are visible.

| | Action item | Carry forward | Decisions and votes | Attendance |
|---|---|---|---|---|
| A | page line (today) | `actions` list `from template "FHIR-I minutes" AND done = false` (today) | text, or a transition on the issue | text table |
| B | same | same | text, or a Vote record | a Minutes field (people) |
| C | same | same | properties | a property |
| D | ACT item | items list | Decision item | text table |
| E | page line | series scope | Motion record with effects | stamped attendees + quorum |

### S4. FHIR spec feedback

1. **Submit (anyone):** Create form: spec, WG, related pages, description. (`$create`, today.)
2. **Triage (WG member):** Triage; or Request input (the submitter gets an Inbox item and reminders).
3. **Disposition:** someone proposes a disposition. The WG moves it into a block-vote list (today: Grouping = Block-Vote-6).
4. **Vote:** in the call, one motion over the list: "Persuasive, 16-0-1".
5. **Resolve:** each issue gets Resolved-change required with the vote. (Today: one transition per issue, the vote typed each time.)
6. **Apply, Publish:** the editor applies; the publication bulk-moves Applied → Published.
7. **Reopen:** a motion to reopen (needs a vote; FHIR-I minutes "Motion to reopen … 16-0-1").
8. **Ballot reconciliation view:** `ballot = "2025-Sep Extensions" show key, commenter, ballot vote, disposition, outstanding negative, resolution vote`, with counts of negatives withdrawn.
9. **Per-WG queues:** saved searches per WG ("FHIR-I Urgent", "Waiting for Input"), shown in the minutes agenda.

| | Block vote | Vote stored | Queue |
|---|---|---|---|
| A | Grouping field; one transition per issue | fields on each issue (today) | saved search |
| B | same, or a Vote record per issue | same | type list |
| C | property; bulk edit | properties | view |
| D | Grouping field | fields | saved search |
| E | List + one Motion; `$apply-motion` resolves all | Motion record; each issue's record cites it | agenda query |

### S5. PSS review by work groups

1. **Project lead:** drafts the PSS (PSS type: about 30 fields; Draft → WG Approval → Consensus Review → TSC Review → Approved, the current path in the changelogs).
2. **"Ask work groups to review":** a transition that names WGs and creates one sign-off child per WG (today 735 such sub-tasks, about 5 per PSS).
3. **Each WG:** its minutes agenda shows "PSSs awaiting FHIR-I". It votes Agree, Disagree or Opt out. This replaces "make a comment starting with 'FHIR-I has reviewed'".
4. **PSS page:** shows the rollup "4 of 5 agreed, 1 waiting".
5. **TSC:** reviews and approves (TSC Review → Approved).

| | Sign-off | WG queue | Rollup on the PSS |
|---|---|---|---|
| A, D | child issue per WG | issues list on the minutes template | `count(issues where parent = this AND state = Agreed)` |
| B | Sign-off type (ticket) | type list | the same count |
| C | child page per WG | collection view | count of child pages |
| E | child + the WG's Motion as its record | agenda query | the same, with links to the motions |

### S6. Publication request

1. **Editor:** New ▸ Publication request. The form asks about 31 fields: ballot tallies, the reconciliation link, and so on. The WG approval is picked from the WG's recorded votes, not typed as a date and a minutes URL.
2. **Submit:** TSC PM is notified. This replaces "please notify tscpm@HL7.org".
3. **Management group (FMG):** approves in its call, a motion citing the request.
4. **TSC e-vote:** an e-vote to TSC members with a window. Each member answers; the tally closes it.
5. **Approved → Published.**

| | WG approval | E-vote |
|---|---|---|
| A, B, D | a date and a URL in the form, or a link field to minutes | not modelled (a form request to each member is close) |
| C | properties | not modelled |
| E | a link to the Motion record | form request to the TSC Group; one response per member |

---

## 9. Comparison and recommendation

### Coverage matrix

✓ covered well · ~ partly or with friction · ✗ not covered

| Req | A | B | C | D | E (+base) |
|---|---|---|---|---|---|
| R1 workflows ★ | ✓ | ✓ | ~ | ✓ | ✓ |
| R2 transition data ★ | ✓ | ✓ | ~ | ✓ | ✓ |
| R3 proposals ★ | ✓ | ✓ | ✓ | ~ | ✓ |
| R4 fan-out sign-off ★ | ✓ | ✓ | ~ | ✓ | ✓ |
| R5 revise, reopen | ✓ | ✓ | ~ | ✓ | ✓ |
| R6 chained approvals | ~ | ~ | ~ | ~ | ✓ |
| R7 tracker fields ★ | ✓ | ✓ | ~ | ✓ | ✓ |
| R8 page facts ★ | ✓ | ✓ | ✓ | ✗ | ✓ |
| R9 submissions | ✓ | ✓ | ~ | ~ | ✓ |
| R10 status chips | ~ | ✓ | ✓ | ✓ | ✓ |
| R11 minuted motions ★ | ~ | ~ | ~ | ~ | ✓ |
| R12 block votes ★ | ~ | ~ | ~ | ~ | ✓ |
| R13 e-votes | ✗ | ~ | ✗ | ✗ | ✓ |
| R14 consensus | ~ | ~ | ~ | ~ | ~ |
| R15 quorum | ✗ | ✗ | ✗ | ✗ | ✓ |
| R16 action items ★ | ✓ | ✓ | ✓ | ✓ | ✓ |
| R17 my items ★ | ✓ | ✓ | ✓ | ✓ | ✓ |
| R18 carry forward | ✓ | ✓ | ✓ | ✓ | ✓ |
| R19 minutes templates ★ | ✓ | ✓ | ✓ | ✓ | ✓ |
| R20 attendance ★ | ✗ | ~ | ~ | ✗ | ✓ |
| R21 agenda queries ★ | ~ | ~ | ~ | ~ | ✓ |
| R22 boilerplate | ✓ | ✓ | ✓ | ✓ | ✓ |
| R23 index tables ★ | ✓ | ✓ | ✓ | ~ | ✓ |
| R24 queues ★ | ✓ | ✓ | ~ | ✓ | ✓ |
| R25 ballot recon | ✓ | ✓ | ~ | ✓ | ✓ |
| R26 counts | ✓ | ✓ | ✓ | ✓ | ✓ |
| R27 create from template ★ | ✓ | ✓ | ✓ | ✓ | ✓ |
| R28 no drift | ~ | ✓ | ✓ | ✓ | ~ |
| R29 live links ★ | ✓ | ✓ | ✓ | ✓ | ✓ |
| R30 cite the vote | ✗ | ~ | ✗ | ~ | ✓ |
| R31 role gates ★ | ✓ | ✓ | ~ | ✓ | ✓ |
| R32 read restrictions | ~ | ~ | ~ | ~ | ~ |
| R33 group ownership | ~ | ~ | ~ | ~ | ~ |
| R34 notifications | ~ | ~ | ~ | ~ | ~ |
| R35 history ★ | ✓ | ✓ | ~ | ✓ | ✓ |
| R36 agents | ✓ | ✓ | ✓ | ✓ | ✓ |
| R37 discussion on items | ✓ | ✓ | ~ | ✓ | ✓ |

R14 and R32–R34 are partial everywhere. They are separate work (weighted votes, per-page read restriction, group-owned queues, notification delivery) whichever model is chosen.

### Side by side

| | A three nouns | B one record | C pages + DBs | D issues-centric | E meetings |
|---|---|---|---|---|---|
| Author nouns | 3 | 1 (+type names) | 4 | 2 | +2 |
| Admin concepts | 8 | 3 (but rich) | 3 | 5 | +1 |
| ★ covered well (of 19) | 15 | 15 | 8 | 12 | 19 with a base |
| Kinds of typed data | 2 (properties, fields) | 1 | 1 | 1 | as base |
| 55k tickets | proven | proven | heavy | proven | as base |
| FHIR fit | good | good, hidden | poor for work | good | good |
| Change from Stoke today | small | medium | large | medium | additive |
| Main risk | "page or issue?" | a generic screen; the shape leaks | slow tickets; a rebuilt workflow | tracker sprawl | secretaries must use it |

### Recommendation: A's surface, B's type, E's meeting lines

1. **Authors keep three nouns: Pages, Issues, Forms.** They are familiar and already built. Rule of thumb in the help: *if someone else must approve or act on it, it is an issue; if it is read and edited, it is a page; if many people answer it once, it is a form.*
2. **Admins get one concept: a type.**
   - A type is today's tracker and field set merged with its forms and a layout: fields, Create form, Edit form, layout (`{{field}}`), optional workflow, edit rules per state, key prefix.
   - A form is a type without a workflow. Its responses stay QRs.
   - Page templates remain for pages. Page properties remain for pages, and a template declares them, so they get B's "one schema" benefit without moving pages into types.
3. **Votes become records.** A Motion response (QR) has a subject: an issue, a proposal or a List. Transition forms pick a recorded motion, or record one inline as today. This covers block votes, e-votes (a form request to a Group) and "cite the vote" in one shape.
4. **Minutes get two more stamped line kinds,** the way action items work: `## Attendance` (with quorum) and `Motion:` lines that create Motion records. Plus a `series` scope for carry-forward and agenda queries. No new author noun: chairs learn two line syntaxes.
5. **Indexes:**
   - Stamp an `involves` token (owner, requester, action owners, voters, mentioned) on Task, Composition and QR, so "my work" is one search per type with no ORs.
   - Stamp a `scope` token (the space and its parent spaces), so "everything in Connectathon 44" is one search.
   - Keep the field tokens, `count()` batching and the page outline as they are.

**Coverage:** with points 3 and 4, the hybrid covers all 19 ★ requirements well (A's 15, plus R11, R12, R20 and R21 from the vote and minutes pieces). It does this with A's three author nouns, plus two minutes line syntaxes for chairs, and 4 admin concepts (space, type, workflow, page template).

<!-- mock:rec -->

**What it costs:**
- Edit forms and per-state edit rules.
- Render layouts.
- A tracker + field set → type migration.
- The Motion form and `$apply-motion`.
- Attendance and motion stamping.
- `involves` and `scope` SearchParameters with a `$reindex`.

The Jira mirror and the 55k tickets do not change shape.

**What it does not solve:** weighted consensus (R14), group-owned queues and notification delivery (R33, R34), and page read restrictions (R32). These are separate decisions.

---

## 10. Decisions for Josh

Each decision stands alone.

1. **Author nouns: three or two?** Today Stoke shows Pages, Issues and Forms. The option is to fold Forms into Issues: a form becomes a tracker with only a Create step, and each submission becomes an issue with a key (Model D). *Recommend three.* Sign-ups and attendance should not get keys and workflows. Underneath, a form can still be "a type without a workflow".
2. **Merge tracker, field set and forms into one admin "type"?** Today a tracker points at a workflow and a field set; forms and page templates are separate. A type would hold fields, Create/Edit forms, layout, optional workflow and edit rules. *Recommend yes.* What changes: `/t/<KEY>` becomes the type page, there is one migration script, and workflows stay shared.
3. **Where do form-first documents live (IG proposal, PSS, publication request)?**
   - (a) An issue whose page is rendered from its fields by a layout (A/B).
   - (b) A page with properties and a status property (C).
   - (c) A form response rendered by a template, with no lifecycle.

   *Recommend (a).* These need approvals, revisions and an index by state, and issues already have workflows and transition records. What changes: Edit forms, per-state edit rules, a Revise transition and a layout per type.
4. **Votes as their own records?** Today a vote is fields in a transition form, copied onto each issue. The option is a Motion record (QR) with a subject (issue, proposal or block-vote List) that transitions cite. *Recommend yes.* It covers block votes (23,074 issues grouped), e-votes (2,365) and publication requests citing the WG vote. What changes: a shipped Motion form, `$apply-motion` (preview, chunked), and a "pick a recorded vote" item in Resolve forms.
5. **Make meetings structured?**
   - (a) Minutes stay ordinary pages (today).
   - (b) Minutes get stamped attendance and motion lines plus a series scope (recommended).
   - (c) Meetings are a full noun, with Appointment, roster and agenda objects (E in full).

   *Recommend (b).* It gets most of E's value, with no new noun.
6. **Action items: page lines or issues?** Today they are page lines, stamped, with `$tick` and the Inbox. Option: they become issues (D), or a line can be "promoted" to an issue when it grows. *Recommend lines, plus a promote action.*
7. **Index strategy: stamp union tokens instead of OR merges?** Today the query language runs an OR as parallel searches merged in the browser. Proposed: proxy-stamped `involves` and `scope` tokens, so every list is one search per resource type. *Recommend yes.* It needs two SearchParameters and a `$reindex` (about 6 minutes on production-sized data, as measured for the namespace move).
8. **Track acceptance: a state or a property?** Today track pages are pages with properties, and acceptance is not modelled. Option: a Track type with Proposed → Accepted → Reported, and a report-out form FMG accepts. *Recommend:* keep track pages as pages, and make the report-out a form-type issue with an FMG Review step. That is where approval actually happens (FMM 2).

---

## Appendix: sources and queries

All queries were read-only, on Dec 12, 2026.
- **Confluence** (`~/hobby/fhir-community-search/exports/confluence/`):
  - `raw.db`: `page_macros` (macro and page counts per macro and space) and `page_elements` (`ac:task` counts).
  - `data.db`: `pages.body_storage` was parsed for `<ac:task>`. An item counts as a real action item if its body is not empty, it is not template text, and it has at least 12 characters or a mention. Attendance checkboxes are tasks inside `<td>`.
  - Minutes are pages labelled `meeting-notes` or titled "minutes". "Motion" is the regex `motion|moved…second`.
  - IG proposals are found by label.
- **Jira** (`exports/jira/jira.db`): `field_index` (fields in use), `issues.data` (issue types, states, Grouping, Selected Ballot, comments, changelog fields and Scheduling values), and `filters` (25 JQL).
- **Stoke:**
  - main: README, TRACKER, docs/workflows.md, page-blocks.md, workspace-design.md, fhir-design.md, connectathon-design.md, macros-proposal.md, confluence-port.md.
  - Branch `worktree-agent-a79856775baa0b1e1`: docs/ux-audit.md (one issue list, outline, Find, `{aside}`).
  - Branch `worktree-agent-aa1f41d87e51a64d8`: workflows from real changelogs (PSS paths and counts).
- **Scripts:** `~/hobby/.agent-scratch/design-space/` (tasks.py, tasks2.py, tasks3.py, jira1.py, jira2.py).
