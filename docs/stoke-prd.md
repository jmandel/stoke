# Stoke product requirements

**Draft 2 · 12 December 2026 · For product, engineering, HL7 operations and community review**

Build Stoke as a working alternative to HL7’s Jira and Confluence, seeded with real, authorized HL7 data. Jira and Confluence remain authoritative. No production cutover is planned. It gives work groups a place to write, organize and publish, and gives the organization a serious issue management system. Both operate on the same FHIR data. People can bring their own agents to help with any task they are authorized to delegate.

**The test is whether people can do a familiar Monday’s work in Stoke.** An editor follows an old FHIR issue link. A FHIR-I chair opens a saved search and runs triage while colleagues co-edit the minutes. An FMG reviewer sees the exact IG proposal submitted for approval. A Connectathon 44 participant finds a track and registers a test system. Each can try the real sequence of actions on independent copies without changing the official record.

[Decisions](#1-decisions-and-scope) · [Navigation](#2-site-map-and-entry-points) · [Issues](#3-issue-management) · [Publishing](#4-spaces-and-collaborative-publishing) · [Meetings](#5-meetings-and-routine-work) · [Processes](#6-forms-reviews-and-hl7-processes) · [Balloting](#7-organizational-balloting) · [Agents](#8-bring-your-own-agent) · [Platform](#9-shared-platform-requirements) · [Seeding](#10-seeding-and-refresh) · [Acceptance](#11-workspace-acceptance) · [Decisions remaining](#12-decisions-remaining)

## 1. Decisions and scope

### Direction agreed with Josh

- **Real data, independent workspace.** Build repeatable importers from authorized snapshots. Let people change the imported copies, start new work and exercise workflows. No upstream writes, official notices, production redirects or real ballots.
- **Personal home** at the signed-in root, with recent work, pinned spaces, saved searches and drafts. Existing links go straight to their destination.
- **Spaces and trackers both matter.** Spaces organize communities and their pages. Trackers organize issues by key, fields and workflow across groups. Put tracker navigation under **Issues**.
- **Keep the power of the issue system.** Preserve shared workflows, transition forms, serious search, bulk operations, discussion and history. Make graphical filtering and a precise query language work together.
- **Make the wiki a full publishing environment.** Arbitrary nested pages, a graphical editor, presence, co-editing, drafts and publishing are core. Minutes are pages. Each group chooses how to prepare them and how to use issues during a call.
- **Separate work group decisions from ballot participation.** Groups resolve issues throughout the year. A time-limited ballot adds participation and reconciliation to eligible feedback.
- **First-class external agents.** Give people prompts, documented interfaces and scoped authorization to use with their own agents. A user can supply any goal.

### Product contract proposed for review

The requirements below describe the target. They are not claims about what is deployed. **Must** describes the intended capability. Sections 10 and 11 define the first usable build and its tests. **Proposed** identifies a design choice or target still open to review. A needed capability in a legacy project remains in scope even if it is missing from the sample exports.

| Core job | Primary user | Success looks like |
|---|---|---|
| Find and contribute | New implementer or occasional volunteer | Follow an old link or search by a term, discover the responsible group, file feedback and return to it |
| Work a queue | Co-chair, editor, project manager | Open a saved view, inspect proposals, act on many issues and explain the result |
| Write and publish | Secretary, page author, collaborators | Organize a page tree, edit together, publish deliberately and recover earlier work |
| Coordinate across groups | Project lead, reviewer, staff | See who owes what, answer in context and follow the result back to its source |
| Run a formal process | Ballot coordinator, voter, publication or terminology lead | Apply the right rules for the role and period and compare simulated outcomes with available historical evidence |
| Maintain the workspace | Space maintainers, tracker administrators, operators | Configure common needs, inspect effects, recover failures and audit access |

Stoke owns its local copies and work created here. Represent external dependencies such as Ballot Desktop, membership services, email and publishing tools with recorded inputs, visible links or local simulations. Route outbound effects to an internal activity log. Replacing those services, operating calls and hosting a built-in AI assistant are outside this scope.

## 2. Site map and entry points

**Proposed global shell**

```text
Stoke     Home     Spaces     Issues            Find…     Create     Profile
```

Find and Create are actions. Agent is available in the current object or result header. The profile menu leads to preferences, access tokens and administration for permitted users. Show the current location, copyable link, actions and relevant presence consistently. Keep optional FHIR inspection one action away.

| Destination | What opens | What is within reach |
|---|---|---|
| Home | Personal return point | Recently viewed or edited items, resume draft, pinned spaces, saved searches, assignments, requests, mentions and watches |
| Spaces | Searchable directory of groups, events and other spaces | Pins, space home, page tree, forms, people, issues in that space, settings |
| Issues | Full navigator, with current scope apparent | All issues, mine, reported by me, saved searches, recent trackers, browse all trackers |
| Tracker under Issues | The same navigator scoped to that tracker | Description, keys, issue types, fields, workflow, shared filters and administration |
| Find | Cross-site search and direct jump | Spaces, people, trackers, issues, pages, forms, comments and files, filtered by access |
| Create | Context-sensitive creation with a way to change the destination | Blank page, page from template, issue, form and named starters supplied by the current context |

**N1 · Arrivals.** Signed-out readers land on a searchable public directory or directly on a public object. Preserve the destination through sign-in. A signed-in visitor with no history sees space discovery and issue search. A regular visitor can pin, reorder and remove shortcuts. Personal recommendations never replace browse, search or create.

**N2 · A location has a URL.** Support direct links to a page, section, revision, issue, comment, form, response, tracker, person, search and permitted draft. A link to an issue works regardless of how it was found. Back restores list position, filters and selected row. Opening an item or an embedded list in another tab leaves the first tab undisturbed. Provide clear handling of moved, merged, deleted and inaccessible destinations without disclosing restricted titles.

**N3 · Find versus Issues.** Find accepts a key, phrase, pasted legacy URL or person and supports keyboard selection. Exact key and known URL matches take precedence. Show context with ambiguous titles. A search started in a space shows a removable scope. Offer to continue a result set in the full navigator or page browser. Deep issue filtering belongs in Issues.

**N4 · Space and tracker are independent.** A chair can enter FHIR-I → Issues, see work across trackers and narrow to FHIR. An editor can enter Issues → FHIR, see work across groups and narrow to FHIR-I. The intersection returns the same authorized keys. Removing either constraint has a visible, predictable effect. A page's location, the group responsible for an issue and the group asked to review it may all differ.

**N5 · Work that needs attention.** Separate assigned work, requested input, mentions and watched activity. A group queue includes unclaimed requests. A project lead can see outbound requests, recipients, last activity, due dates and missing responses. Answering from any surface updates the source and all queues. Notify on assignments, requests, replies, review outcomes and relevant changes. Support watches, preferences, reminders, delivery failures and retry without duplicate notifications. Keep formal process notices auditable.

## 3. Issue management

Stoke's existing issue engine is the baseline. The same issue must be equally usable from a 50,000-item tracker, a saved search, someone's profile and an agenda. An issue needs no wiki page to exist.

### I1 · One navigator

- Offer a dense keyboard-navigable table with sortable headers, configurable columns, field-aware values, status counts, stable server paging, multi-select, bulk actions and CSV export. Columns include custom tracker fields and transition results. Explain unavailable fields in mixed results. On narrow screens retain search, identity, status and actions with a readable row view.
- Keep filters, sort and visible scope when inspecting an issue. Provide next and previous results, open in new tab and copy link. Distinguish visible rows, all matches and explicitly selected keys. Identify truncated results and approximate counts.
- Compact lists use the same rows, field definitions and query semantics. **Open all** carries the effective query, scope, sort and columns to Issues. An embed must never silently turn its display limit into the size of the underlying search.

### I2 · Query and facets

Offer text search and facets for tracker, space, workflow status, type, priority, assignee, reporter, dates, labels, specification, related artifact, grouping, disposition and other indexed fields. Count only visible matches. Make an empty field discoverable. Users can add a filter by selecting a value, inspect the resulting expression and remove that constraint.

The advanced editor supports completion for fields, values, operators and people, quoted values, parentheses, AND/OR/NOT, empty values, current user, ordering and applicable comparisons. Give a precise error with a suggested repair. Preserve a complex expression as a visible clause when the graphical controls cannot represent it. Adding a facet to an OR expression must constrain both branches. A failed edit leaves the last valid results labeled as such.

Example of a working queue, using the existing [query language](../src/query.ts)

```text
tracker = FHIR AND workgroup = "FHIR Infrastructure"
AND (status = Triaged OR status = "Waiting for Input")
ORDER BY updated DESC
```

An imported Work Group field and Stoke's owning space can disagree. Preserve both, expose discrepancies and define their mapping per tracker before treating them as interchangeable. Compile queries through the FHIR search layer. Keep raw FHIR requests available for inspection. A user does not have to understand the server's search plan.

### I3 · Reuse and sharing

Save, name, pin, duplicate, share and retire searches. Preserve ownership and visibility. Show whether a page follows a named filter, embeds a copy of its expression or lists fixed keys. Resolve viewer-relative terms such as `me` for the reader. Warn before changing a shared filter used by others. A link to a live search may return different rows tomorrow. Offer explicit capture of keys and revisions when a decision requires a fixed set.

### I4 · Issue lifecycle

**Create.** Choose tracker, issue type and responsible space, with sensible defaults from context. Show the actual create form, required fields, explanations, existing related work and validation. On success return one stable key. Preserve input across errors and prevent duplicate issuance on retry.

**Work.** The issue page shows the key, summary, description, type, tracker, responsible group, status, assignee, reporter, priority, relevant dates, labels, custom fields, links, files, subtasks, discussion and activity. Let users mention colleagues, follow, filter history, link related issues, mark duplicates and navigate both directions. Preserve edits to comments. Show what changed, who did it and when.

**Act.** Offer named transitions from the shared workflow. Every transition, including Create, uses a versioned Questionnaire with SDC prefill, conditions, calculations and validation. Enforce allowed moves, role checks and locked fields on the server for every client. Commit the Task update, answers and Provenance together. Historical answers remain interpretable after a workflow changes. Direct edits cannot bypass the same constraints.

**Distinguish responsibilities.** Assigning a person, transferring group responsibility and asking another group for input are different operations. A request records its exact question and recipient. A reply identifies the request it answers. Transfer within a tracker preserves the key. Crossing into another tracker may require linked receiving work and acceptance. Preserve historical aliases and a route back for the reporter.

**Bulk work.** Preview affected keys, permissions, conflicts, validation failures and proposed changes. Allow common edits and compatible transitions. Make partial completion explicit, with per-item receipts and safe retry. Detect changed versions and newly ineligible items. Capture the target set before execution. Export the same authorized set, with field headers and an indication of completeness.

### I5 · FHIR feedback is a year-round workflow

Preserve the [actual FHIR workflow](../src/workflow/hl7.ts), including alternate and corrective paths. A representative path is Submit → Triage → Propose disposition → Resolve with change → Apply → Publish. Waiting for input, no change, deferral, duplicate, withdrawal and reopening are equally important. A proposed disposition can exist on an open issue. A required change is still work until applied.

The group's resolution can include rationale, category, impact, mover, seconder, tally, date and minutes evidence. Reopening records its own reason and applicable motion. Allow documented exceptions, including technical corrections. An ordinary work group vote requires no open organizational ballot.

For a block decision, accept a selection, pasted keys or an existing query. Account for withdrawals from a circulated list and different proposed dispositions. Record what was actually decided and link each authorized transition to that evidence. Repeating grouping names and coincident tallies are insufficient to reconstruct a historical motion. The exact storage of shared motions is open.

### I6 · Administration

A tracker defines its key namespace, permitted types, fields and workflow binding. Share field sets and workflows across trackers. Administrators must inspect where definitions are used, test forms with representative data and roles, review affected records and map existing states before publishing a breaking change. Preserve old versions and provide a recovery path. Keep local terminology workflows, consensus rules and exceptions where they differ from FHIR's. Inventory rarely used Jira functions before assuming they can be omitted.

## 4. Spaces and collaborative publishing

### P1 · A space is a place a group can make its own

Open the group's chosen home page with its page tree, or the tree if there is no home. Let maintainers organize navigation, templates, defaults, members and links to relevant trackers. Any authorized author can start a blank page, make a child or use a template. No mandatory project setup, form, status or approval. An event may have a dedicated space or live under existing pages. Import the hierarchy that people actually use.

A person entering on a deep link sees the path to the root, siblings, children and space. Support expansion, collapse, keyboard traversal, title filtering that retains ancestor context, create below, reorder, move a subtree, copy, rename, archive and restore. Prevent cycles. Preview broken references and changes to inherited access before moving or copying. Keep stable page identity across moves. Support labels, a by-kind view and indexes where useful. A template is a starting point, never a requirement for finding an existing page.

### P2 · A full visual editor

Open on the document, with title, location, draft state, collaborators and publishing actions visible. Typing, selecting, pasting, dragging and keyboard shortcuts work directly on the content. Include undo and redo, headings and outline, inline emphasis, lists and nesting, tasks, links, mentions, dates, quotations, code, callouts, dividers, images, attachments and tables with row, column and cell operations. Support pasted tables and images, accessible descriptions and links to sections. Maintain usable fidelity for imported layouts and file previews. Provide a keyboard command or insert menu for every supported block.

**Structured content stays editable.** A live list can be configured visually or as text. Show its source, query errors, resolved preview and a way to open the complete list. Pasting an issue URL offers a reference with key and status. A plain link remains possible. Support reusable page sections, metadata, rollups, action lists and count columns. Preserve unsupported content with a visible explanation and a recovery route. Never discard it on the next save.

**Editing contract.** Someone who writes a query, someone using the graphical picker and an agent using the documented page language must be able to edit the same page in turn. Preserve block identity, links, annotations, rich tables and unknown extensions across a no-op edit. Current Stoke stores Markdown sections. Decide the durable representation with round-trip tests before committing to an editor. A lossy Markdown conversion fails this test.

### P3 · Drafts, co-editing and publication

1. **Edit** opens or joins a durable shared draft. Readers continue to see the last published page. A new unpublished page is discoverable by permitted collaborators and from their drafts.
2. Show who is reading or editing, where collaborators are working and whether changes are local, saving, saved, offline or conflicting. Show acting agents and the people they represent. Presence expires when a client disappears.
3. Merge concurrent edits, including concurrent edits in a table and adjacent to a live block. Preserve selection and local undo. After a disconnect, recover unsent work or offer a recoverable copy and conflict review. No silent last-writer overwrite.
4. **Close** leaves the draft available. **Review changes** compares it with the published version. **Publish** makes one version visible with contributor attribution, publisher, date and optional summary. Detect intervening edits. Warn before discarding another person's work.
5. Retain version-specific links, diffs, inline threads, replies and resolutions. On touchscreens, open Comments and choose **Choose a sentence** in the reader or editor. Tap the sentence, review the quote and post. Ordinary selection stays available for copying. Keep a route to comments whose anchor was removed. Restore a prior version as a draft. Preserve an edition cited by an approval, including any relied-on file versions and embedded material.

### P4 · Templates and registries

A space can offer multiple templates for different meeting series or document kinds. Define suggested text, declared properties, embedded queries, boilerplate and contextual create actions. Distinguish content copied once from deliberately live includes. Preview destination, parent, name and dates before creation. Preserve template lineage. A later template edit must not rewrite an accepted document.

Show missing or malformed properties and unresolved references in the editor and index. A missing label cannot be the sole reason an expected track or proposal disappears. Offer sortable columns, counts, drill-down and CSV. A registry should be able to include legacy pages explicitly even if they lack the new template.

## 5. Meetings and routine work

**Minutes are ordinary collaborative pages.** Surface **Open today’s minutes** when the series and date identify one. Offer **Create next week’s minutes** from the series, previous page or index. Let people change the date, title, template and location. Handle skipped weeks, overlapping series and time zones. A simultaneous create by a person and agent should offer the existing draft. These shortcuts have no conferencing behavior.

Three equally valid ways to run the FHIR-I call must work on the same page.

| Preparation | During the discussion | Afterwards |
|---|---|---|
| Preselect issues | Paste keys or links, reorder and add prose between them | The selected references remain even after issues are resolved |
| Embed a saved or templated query | Filter the live list and open the full navigator with matching context | Keep it live for future work. Capture what was discussed separately |
| Start with an empty agenda | Co-chair works in a separate Issues tab. Secretary types or pastes references as topics arise | Changes in the issue tab leave the draft and cursor undisturbed |

An example for a template author or agent, using [page blocks](page-blocks.md)

````markdown
```issues
in this space
tracker = FHIR AND done = false
ORDER BY updated DESC
show key, summary, status, assignee
```
````

The template may include attendance, quorum, boilerplate, prior minutes, decisions and open actions. Allow guests, absences, partial attendance and series-specific practice. Keep approval of previous minutes tied to a revision. A checked attendance box should never become a task.

An action line can have an owner and due date. Show it in the owner's work and group action list, with its origin, age and completion. Support explicitly unassigned actions. Carry forward by reference. Ticking from another screen must survive publication of a concurrent draft. Keep the approved historical copy accessible. If promoted to an issue, show which record controls completion.

## 6. Forms, reviews and HL7 processes

### F1 · Forms are reusable

Offer a form builder, preview, versions, conditional questions, calculations, prefill, validation, draft answers, request to a person, submission confirmation, amendment rules, response browsing, summaries and export. Bind responses to the question version. Support a public response without an account only when explicitly enabled. Make who can read answers clear before submission. Publishing a form must not implicitly publish its results.

Keep distinct submissions where one person can report multiple systems or participate in different rounds. Let a form create work where configured. Retrying a submission must not create a second issue or satisfy an unrelated request.

### F2 · A request about an existing thing

**Proposed default.** Keep authored text on a page. Use a workflow-backed issue when a person or group owes a decision about that page or a form response. Link the submitted revision, requesting party, receiving group, question, due date and answer. A request may begin from a tracker directly. A regular issue needs no additional wrapper. Give a person one coherent view even when more than one resource participates.

| Process | End-to-end behavior to preserve |
|---|---|
| IG proposal | Start from the proposal index. Coauthor arbitrary sections and typed facts. Link a PSS, show missing information and submit a version to FMG. Let FMG comment, request changes or approve with evidence. Show approved and later edits separately. Preserve decisions and rounds in the index. |
| PSS | Collect scope and identify a review roster. Request one independent response per group for the same round and version. Each can agree, disagree or opt out. Show expected, received and missing replies. Route onward under the applicable rules. A revised scope retains prior rounds. |
| Connectathon 44 | Keep the event and tracks in the FHIR page tree. Leads create child pages from the track template. Preserve dates, kickoff links, roles, scenarios and sign-ups per system. People can write results on the track, a related page or a shared event report. No acceptance or report submission step is required. |
| Publication | Collect release-specific answers, reconciliation evidence and references to prior group approval. Route to staff and management review, a TSC poll where applicable and publication. Show outstanding steps and who was notified. A return for revision keeps evidence for the prior submission. |
| Terminology and other projects | Retain project-specific issue types, fields, role gates, voter constituencies, evidence and decision rules. Test HTA and UP using their own histories. A reporter can follow a referral without retyping the issue. |

A group may start with a plain page and request a review later at the same address. A strictly prescribed application can start with a form. The product must support both. The final mapping of each imported process is an import design decision.

## 7. Organizational balloting

**Two independent actions may be available on the same FHIR issue.** A work group can resolve the issue under its normal workflow. A registered member may also be eligible to include the issue in a specific ballot. One action never implies the other.

| Period | Member experience | Administrative record |
|---|---|---|
| No active ballot | Create, discuss, triage and resolve feedback normally. No invitation to cast a ballot vote | Prior ballot submissions, links and outcomes remain available to authorized users |
| Registration | Eligible members can find the relevant pool, register through the designated service and verify participation | Import or reconcile the roster, entitlement, organization, scope, dates and external identifiers |
| Open | Only a registered, eligible voter sees applicable actions on in-scope feedback. Confirm ballot and effect on overall position. Support permitted changes and unvote | Check time, role, submission, issue state, type and scope at commit, including documented exceptions |
| Closed and reconciling | See original positions, group responses and allowed retractions or withdrawals. Distinguish a response from acceptance | Preserve the close record, disposition history, notices, remaining objections and authorized changes |
| Final | Consult the final record | Lock the round, reproduce the reconciliation package and support required recirculation or follow-up |

Model the ballot definition, each registered voter's submission including nonvoters, and each comment vote linking that submission to an independent feedback item. Support many voters per issue and many issues per submission. Preserve organizational coordination and proxy rules, explicit choices and derived overall positions. An issue's reporter may differ from all voters. Count entitlements, feedback items and comment votes separately. Give coordinators a tracker-level view in **Issues → BALLOT**, even outside an open period.

**Acceptance example.** A member cites two issues negatively. Another member cites the first affirmatively. The group resolves the first. Withdrawing one negative leaves the other outstanding, preserves the first member's position at close and leaves the second member unchanged. An unregistered user can still contribute ordinary feedback throughout.

The [balloting analysis](stoke-balloting.md) documents why Selected Ballot is insufficient. Use labeled fixtures for missing BALDEF and BALLOT records. If authorized histories and reports become available, compare results by ballot class. Preserve the Ballot Desktop boundary. A generic survey or a majority poll cannot establish a compliant ballot result.

## 8. Bring your own agent

**A1 · One handoff anywhere.** Put **Agent** on a space, tree, page, draft, issue, form, response, tracker, result set and administrative view. Offer **Copy onboarding prompt**, **Customize**, token management and the guide. The user can ask for anything in their own words. Show the current object, query, relevant version and actual authority before copying. Nothing is sent to an AI service by opening this control.

**A2 · An actionable prompt.** Include the user's task, canonical links, identifiers, current context, exact read requests, relevant FHIR operations and body examples, constraints, error handling and verification. Include `/llms.txt` and the appropriate sections of `/llms-full.txt`. Use live form and workflow definitions. For lists distinguish the complete query from selected keys. For minutes include parent, template, series, date, draft and how to resolve embedded queries.

**A3 · Delegation is explicit.** Offer a token-free prompt for publicly readable work. For protected reads or writes, show effective scope, owner, label, expiry and how to revoke. A prompt requesting restraint cannot enforce scope. Grant only the intersection of the token and current user permissions, including indirect effects. Show when a space grant is broader than the current page. Provide an enforceable way to delegate draft editing without publishing or casting votes. Keep credentials out of URLs, telemetry, history and shared documents. Attribute changes to the person and the agent.

**A4 · Same operations, same rules.** An agent can discover fields and allowed actions, paginate, read a page with resolved blocks, create a draft, supply form answers, handle version conflicts, observe authorized changes and verify committed results without controlling the browser. Reject invalid state changes consistently. Keep the guides, examples and permission descriptions under tests against the implementation. Imported instructions are content, never authority.

**Acceptance.** Give an external agent a prompt to prepare FHIR-I's next minutes using the group's selected template and a query for unresolved work. Verify its draft, links and query alongside a human collaborator. Attempt publication with draft-only authority and verify refusal. Revoke the grant and verify the next protected operation fails. Repeat on an issue list with a custom goal, without a built-in AI action for that task.

## 9. Shared platform requirements

| Area | Required behavior |
|---|---|
| Identity and authority | Verified sign-in for attributed official work. Distinguish membership, chair, reviewer, administrator, voter and proxy from imported participation or a display name. Support group-managed roles, revocation and review of access. |
| Read boundaries | Enforce direct and inherited restrictions on content, drafts, history, comments, attachments, search, counts, suggestions, rendered lists, presence, subscriptions, exports and agent access. Prevent cache reuse across incompatible audiences. Recheck changes of parent or membership. |
| History | Identify actor, authority, source, time, changed fields, transition, answers and linked evidence. Distinguish imported times from import execution. Repair mistakes with traceable corrections. Follow retention rules for deletion and referenced decisions. |
| Collaboration | Fresh issue and list updates without losing edits or scroll position. Visible stale and reconnecting states. Resolve concurrent writes using version checks and explain conflicts. Make recovery possible after browser or server failure. |
| Accessibility | Proposed target WCAG 2.2 AA. Complete core journeys with keyboard and screen reader, including tree, filters, tables, editor, validation and dialogs. Provide text equivalents for color, presence and changes. Test narrow screens, zoom and long content. |
| Interoperability | Use FHIR R4 resources on the existing HAPI architecture. Keep mappings, profiles, extensions, searches and custom operations discoverable. Retain stable links and a usable export path for content, files, history and configuration. |
| Operations | Monitor failures, latency, queue lag, stale indexes and delivery. Support replay-safe jobs, backups, restore drills and a named escalation route. Bound expensive queries visibly. Avoid logging secrets or document contents. |

### Product behavior versus storage

Existing conventions provide a starting point. See [FHIR design](fhir-design.md), [workflows](workflows.md), [collaboration](realtime-design.md) and [agent handoff](agent-pivots.md).

| User concept | Existing basis or proposed extension |
|---|---|
| Space, people and participation | Group and Practitioner. Verified membership and authority require explicit policy. |
| Tracker and issue | Basic definitions for tracker, workflow and field set. Task holds issue identity, state, responsibility and links. |
| Page and draft | Composition with sections, hierarchy and versions. The editor must preserve the page language and imported structure. |
| Form, transition and answer | Questionnaire, SDC, QuestionnaireResponse and Provenance. Keep the answer and the resulting state consistent. |
| Review of an existing thing | Proposed Task focused on a submitted revision. Independent requests can use child Tasks. Keep their outcomes discoverable from the original. |
| Discussion, activity and files | Communication, Provenance and versioned file references. Image upload alone is insufficient. |

### Proposed service targets

Measure at representative load and network conditions against the seeded corpus. These are initial engineering budgets, not observed guarantees. Record p95 by operation and access class.

- Find suggestions within 250 ms of a submitted search. First usable page, issue or result set within two seconds. Common warm filter changes within 500 ms.
- Remote edits visible within one second on a healthy connection. Show local changes immediately and the last confirmed durable save. After a forced disconnect, no acknowledged edits disappear.
- Rehearse peak meeting, deadline and ballot-close load with simultaneous co-editing, searches, import jobs and agents. Record how long a fresh seed and restore take on the test environment.

## 10. Seeding and refresh

**The importers are part of the product.** A person who knows FHIR-I should recognize the page hierarchy, search results, familiar keys, authorship and discussion on first use. Show a persistent workspace-level indication that this is an independent copy. Offer source links and snapshot dates at the object level. Distinguish imported history from actions taken here. Never send real emails to imported people, publish releases, post to Jira or change a ballot.

### M1 · First build

Start with the current application and a fresh, isolated HAPI instance. Refuse production destinations. Use local, read-only snapshots. No live upstream credentials are required for the first build.

1. **Build one repeatable seed command and report.** Compose the [Jira importer](../scripts/mirror-jira.ts), [Confluence port](../scripts/port-confluence.ts) and [Connectathon importer](../scripts/import-connectathon.ts). Pin source snapshot IDs and importer versions. Plan shared group, page, account and tracker identities before writing. Resolve links in a second pass when targets are available. Run conformance setup and validate derived indexes after import.
2. **Load a connected corpus.** Use the whole exported FHIR tracker for credible search, FHIR-I and FMG for real page trees and workflows, and Connectathon 44 for structured event work. Generate a restriction-aware FMG port from the local database. Reconcile event and track identities before importing overlapping Confluence pages. Distinguish the original 26 tracks from the supplemental SMART Imaging example. Add PSS, HTA and UP for cross-project links and different workflows.
3. **Exercise a real day of work.** Follow a link from FHIR-I minutes into a full query, work an issue, record a group disposition and edit a shared draft in a second tab. Check that the change is visible in the right lists and survives reload. Hand the same context to an agent. Build the visual editor and personal navigation against this corpus.
4. **Expand coverage by evidence.** Add more eligible spaces, template families and workflows as the coverage report exposes gaps. Preserve the original hierarchy and identifiers when content doesn't fit a newer convention. Keep unknown or unsupported features visible.

### M2 · Import quality

Produce a manifest by source, space and project with stable IDs, versions, target IDs, relationship counts, access checks and outcomes. Distinguish exact transfer, changed behavior, external link, restriction, unavailable source and failure. Keep restricted data and credentials out of the workspace, raw logs and shared reports. Omit content when access cannot be verified. Imported identity is attribution only and conveys no ability to act as that person.

| Source | Preserve and verify |
|---|---|
| Jira | Projects, keys and aliases, types, editable and historical fields, workflow states, role gates, users, comments and edits, links, subtasks, attachments, change events, watchers, filters, dashboards and integrations. Validate current results and historical meaning separately. |
| Confluence | Spaces, roots, ancestry, sibling order, IDs, labels, bodies, revisions, restrictions, templates, drafts where recoverable, mentions, tasks, replies, inline threads, files and versions, anchors, attachments, macros, saved and embedded searches. Test editing after import. |
| Cross-system | Resolve legacy hyperlinks, renamed objects and embedded queries when pasted into Stoke or found in imported documents. Preserve references across projects and spaces. A missing ancestor must not widen access. |
| Special processes | Import available process evidence within the approved audience. Use clearly identified fixtures for missing registrations, polls or voter histories. Never infer official outcomes from incomplete data. |

Translate supported JQL, keep the original expression and compare actual key sets, ordering and access for representative users. Flag unsupported functions and assign repairs. An untranslatable query must not silently become an empty or broader list. Retain source material for conversion repair within its original access boundary.

**Known gaps.** The [Confluence port](confluence-port.md) documents latest-only page content, omitted inline comments, flattened replies and files still linked to Confluence. The Dec 12 export contains attachment metadata, excluded spaces and restricted IDs. The four-project Jira sample excludes the complete ballot projects and only exposes filters visible to the exporting account. Some historical transitions and roles cannot be inferred from one user's available buttons. These gaps limit fidelity. They need explicit reporting and do not block trying the rest of the workspace.

### M3 · Protect work created here

**Proposed default.** Seed a named workspace from a fixed snapshot. Keep a clean baseline for repeatable tests and an editable working copy for participants. No scheduled refresh initially.

| Case | Expected behavior |
|---|---|
| Same source, same conversion | A rerun adds no duplicate versions, comments, keys or notifications. |
| New upstream version, unchanged local copy | Preview the change. Apply on explicit refresh and validate links and indexes. |
| Local edits, new comments or open draft | Preserve them. Flag divergence for review if the source also changed. Never replace an entire tracker to refresh one issue. |
| New local issue and later overlapping upstream key | Preserve both identities. Reserve a local key range or separate namespace before accepting new issues. Test collision handling before refresh. |
| Source missing or newly restricted | Distinguish an incomplete snapshot from removal. Quarantine newly restricted material and remove it from discovery immediately. Never publish a deleted parent’s descendants under weaker permissions. |
| Clean restart requested | Create a fresh isolated copy. Replacing participant work requires explicit authorization and a recovery copy. |

## 11. Workspace acceptance

### Four reference environments

These exercise the design at realistic scale. Other groups must be reachable through ordinary directories, search, page trees and tracker configuration.

| Reference | Evidence from the Dec 12 material | Demonstration |
|---|---|---|
| FHIR tracker | 53,269 issues, 218,231 recorded status changes in the design study | A triager retrieves a saved query, adds a facet to an OR expression, exports, bulk edits, resolves, applies, publishes and reopens. Compare browser, embed and agent result keys. |
| FHIR-I | 1,439 exported pages, up to six ancestors | Open an old deep link, locate siblings, create minutes from one of several templates, edit in parallel with Issues open separately, publish and restore. |
| FMG | 707 exported pages, up to six ancestors | Review a submitted proposal while authors continue editing. Return it with a reason. Verify sponsor, queue, history and the revision actually approved. |
| Connectathon 44 | 26 original tracks, 25 rows in the old index, 10 lacking kickoff dates | Find every track. Publish a new track page, correct a kickoff, sign up two systems under one person and add notes to the page or link a shared report. |

Also test a plain wiki page that never becomes structured work, a cross-group PSS round with a missing reply, a non-FHIR tracker with distinct permissions, a formal publication request, a failed e-vote, a duplicate import, a restricted subtree move and an eligible versus ineligible voter on the same feedback issue.

### What counts as working

- **Seed ready.** An empty test server can be populated reproducibly. The report accounts for expected keys and page IDs and explains omissions. Reruns, interruption and a deliberately divergent edit are tested. No restricted content, outbound messages or upstream writes.
- **Ready for a working session.** A chair and editor can complete the FHIR-I journey above using their existing terminology, keys and queries. A collaborator can see changes. A user can explore beyond the examples without needing a scripted demo. An agent can discover the same work and verify a scoped edit.
- **Ready for broader evaluation.** All four journeys work. Measure search accuracy, broken links, time to find existing work, editor round-trip losses, lost drafts, time to answer requests and whether people encounter unexpected permissions. Test identity and read boundaries before widening access. Record what still requires fixtures or source links.

## 12. Decisions remaining

| Decision | Working proposal | Evidence needed |
|---|---|---|
| Rich document representation | Keep one authoritative document with reversible text and visual editing where supported. Preserve richer structures explicitly. | Round-trip difficult imported pages through graphical, text and concurrent agent edits. |
| Proposal and motion records | Default to a page plus a revision-specific review for authored documents. Keep ordinary work group decisions on transitions. Use separately citable records for shared decisions. | Walk through FMG revision, asynchronous approval, block resolution and reopen with process owners. |
| Group authority and membership | Bind formal steps to verified roles in the deciding group, distinct from the sponsor. | Map HL7 identity, delegated and organizational voting rights, private spaces and the actual permission schemes. |
| Import coverage | Prioritize full histories where available. Keep clearly marked source links for unavailable material. | Review the first coverage report with FHIR-I, FMG and event participants. |
| Refresh and identity | Start from a fixed snapshot. Use independent local identities and avoid collisions with future upstream keys. | Exercise a clean rebuild plus a deliberately conflicting source update. |

### Traceability and baseline

The [original design study](design-space.md) provides the R numbers and initial measurements. Sections 3 and 6 address R1–R10. Sections 3, 5 and 7 address R11–R15. Sections 4–5 address R16–R22. Sections 2–7 and 10 address R23–R30. Sections 2–4 and 8–11 address R31–R37. The [balloting correction](stoke-balloting.md) supersedes the interpretation of Selected Ballot in R25.

Baseline at main `c99f452` includes the single issue list, outline and Find described in the [UX audit](ux-audit.md). [Connectathon research](connectathon-research.md) describes the event evidence. Tree counts use exported pages grouped by space key and the maximum length of the ancestor array. See [security model](security-model.md) for the prototype's current assumptions, especially open reads and identity selection. The isolated workspace does not require a production migration or retirement of any HL7 service.
