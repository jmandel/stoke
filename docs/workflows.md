# Workflows: shared definitions, every transition a form

Status: decided by Josh, Dec 2026; built as a clean break (no compatibility shims; one migration, `scripts/migrate-workflows.ts`). Code: `src/workflow/` (engine, forms, templates, HL7 workflows, proxy side), `src/forms/sdc.ts` (SDC expressions), `src/forms/model.ts` (fill state), `server.ts` (rules and routes).

## The model

Three shared definitions, all `Basic` resources, and the issue itself:

| Thing | Resource | What it holds |
|---|---|---|
| Workflow | `Basic` (code `workflow`, profile `workflow`), identifier `<base>/sid/workflow-key` | states (code, name, category new / indeterminate / done, the `Task.status` it is written as, board column), resolutions (code, name, `Task.status` of a done issue), issue types, transitions, the fields only transitions change (`workflow-locked-field`), and for a mirrored workflow its source |
| Transition | `workflow-transition` extension on the workflow | code, name, from-states (none: the Create transition; `*`: any state), to-state, who may make it (`anyone`, `members`, `leads` of the issue's space), its form (a Questionnaire canonical), optionally a resolution it always sets and what it clears (`resolution` or field keys) |
| Transition form | `Questionnaire` (`form-workflow` → the workflow), url `<base>/Questionnaire/wf-<workflow>-<transition>` | the data the transition takes, pre-filled from the issue and extracted back into it (SDC, below) |
| Field set | `Basic` (code `field-set`, profile `field-set`), identifier `<base>/sid/field-set-key` | custom field definitions: key, name, type (text, markdown, choice, date, number, link), multiple, options |
| Tracker | `Basic` (code `tracker`, profile `tracker`) | key prefix, counter, `tracker-workflow` → a workflow, `tracker-field-set` → a field set, and for a mirror its `source` (https://jira.hl7.org/projects/FHIR) |
| Issue | `Task` (profile `issue`) | as before: `businessStatus` = state, `statusReason` = resolution, `issue-field` values, `issue-tracker`, `issue-space` |
| Transition record | `QuestionnaireResponse` (subject = the Task, `transition-record` = workflow, code, from, to) | the answers, as the form asked them; written only by the proxy |

Many trackers share one workflow: every Connectathon track tracker uses **Connectathon track**; HL7 Jira's FHIR project uses **FHIR specification feedback** (HTA and UP their own mirrored workflows), and a work group can start a native tracker on it; Stoke's other trackers use **Basic**. The app and the proxy join a tracker with its workflow and field set (`joinTracker`), so code that asks a tracker for its states, resolutions, types, transitions or fields reads them from the shared definitions.

### Fields: a shared field set, not a Task profile per field set

The alternative was a FHIR-native Task profile (a StructureDefinition) per field set, fields as extension slices, form items pointing at its elements. We tried it against HAPI (Dec 12, test server):

- Re-slicing the issue profile's `issue-field` slice by key (`Task.extension:field/workgroup`) makes HAPI's `$snapshot` fail (HAPI-0707).
- Slicing `Task.extension` directly by `url` and `extension('key').value` gives a snapshot, but HAPI's validator cannot evaluate that discriminator ("Unable to resolve discriminator 'extension('key').value'"), so `$validate` errors on every issue.
- The working variant, one extension URL per field, would end the single `issue-field` extension with its index token: the one `Task?field=` SearchParameter, the query language's field clauses and the stamping of 51,000 mirrored issues all rely on it.

So a field set is a `Basic`, like workflows and trackers. A form item names the field it fills by `definition = <base>/field/<key>`, the same URL that is the system of the field's search token. Field keys form one namespace across Stoke; a field set chooses which keys exist for its trackers and gives their types and options. A form item for a field the tracker's field set lacks is refused when the transition is made (422, naming the field and the field set).

## SDC on transition forms

Every transition is a form; the form is how the required and optional data of the transition is defined. The fill page (`src/forms/Fill.tsx`) and the proxy run the same code (`src/forms/model.ts`, `src/forms/sdc.ts`, `src/workflow/engine.ts`) with the same FHIRPath engine (fhirpath.js with its R4 model), so what the form shows and what the proxy accepts agree.

| SDC feature | Supported as |
|---|---|
| `launchContext` | every transition form declares `%issue` (the Task; for Create, the new issue as far as it is known), `%user` (the Practitioner) and `%space` (the space's Group) |
| `variable` | Questionnaire and item level, evaluated in order |
| `initialExpression` | pre-population: the Work Group, Specification and artifacts copy from the issue; the vote form starts from the last vote recorded on the issue; Vote Date defaults to `today()` |
| `calculatedExpression` | kept equal to the expression, read-only; the proxy recomputes it and ignores what was sent (Resolution Vote, in Jira's "Mover / Seconder: 10-0-1" form, is computed from the structured vote) |
| `enableWhenExpression`, R4 `enableWhen`, `enableBehavior` | shown only when true; `required` applies only to shown items |
| `answerOption`, `answerValueSet`, `answerExpression` | choices; a choice answer must be one of them |
| definition-based extraction | each item's `definition` names what it fills (below); the proxy's `$transition` applies it |
| `$populate` | `GET Task/<id>/$populate?transition=<code>` (or `Task/$populate?tracker=<KEY>&space=<KEY>` for Create) answers the form and its pre-filled response |

R4 has no conditional `required`; a conditionally required answer is two items with complementary `enableWhenExpression`s and the same `definition` (the FHIR Resolve forms do this for Resolution Description). When several items fill one target, a hidden one leaves it to the one shown.

Extraction targets (`src/workflow/engine.ts`):

| `definition` | fills |
|---|---|
| `<base>/StructureDefinition/issue#Task.description` | summary |
| `…#Task.note` | description (Markdown) |
| `…#Task.statusReason` | resolution (a code of the workflow's) |
| `…#Task.priority`, `#Task.code`, `#Task.owner`, `#Task.restriction.period.end` | priority, type, assignee, due date |
| `…#Task.extension:label` | labels |
| `…#Task.extension:issueLink` | links of the item's `code` (link type, e.g. `duplicates`); the answer is a reference, or an issue key the proxy resolves |
| `<base>/field/<key>` | custom field `<key>` |

An item with a definition is authoritative: answered sets the target, unanswered or hidden clears it (unless another item for the same target is shown). Answers to items the form does not show, or does not have, are **refused** (422 naming the item): the response is the transition's record, so it holds only what the person was asked.

## Making a transition

`POST Task/<id>/$transition` with `{transition, questionnaireResponse}` (a Parameters resource, or the same as plain JSON), `If-Match: W/"<version>"`. Creating is `POST Task/$create` with `{tracker, space, questionnaireResponse, transition?, issue?}` (`issue`: a Task with what the form does not fill: parent, links, labels, rank, sprint, assignee, a form request's input and owner). The proxy (`src/workflow/server.ts`):

1. checks the transition is allowed from the current state (409 naming the transitions available from here) and who may make it (403);
2. checks the response: its form is the transition's current form version (409 "changed since it was loaded" otherwise), every answer is to a shown item of the form, calculations recomputed, required items, types and choices;
3. extracts the answers into the Task;
4. sets the new state, the transition's fixed resolution or what it clears, `Task.status` and the resolved time;
5. stores the response with `transition-record` (subject = the Task) as the transition's record;
6. writes one Provenance: activity = the transition (system `<base>/CodeSystem/transition`, e.g. `resolve-change` "Resolve: change required"), reason "Resolve: change required by Lloyd McKenzie: Persuasive with Modification", targets the Task version and the record, the token's Device as performer when an agent token is used;

all in one transaction, with If-Match on the Task. A plain `POST Task` is refused (403, pointing at `$create`).

### Edits outside transitions

Decision: **per field**. A direct `PUT` or `PATCH` of an issue may change anything except what the workflow controls: the state (`businessStatus`), `Task.status`, the resolution, the resolved time, and the custom fields the workflow lists as locked (`workflow-locked-field`). Those are refused (403) with the transitions available from the issue's state. Summary, description, assignee, labels, links, sprint, rank and unlocked fields (Work Group, Specification) stay ordinary edits, with the field-level patches and conflict handling they had. A restore of an older version is refused when it would change any of those.

The FHIR workflow locks Resolution Description, Change Category, Change Impact, Applied for Version and the vote; the Connectathon workflow locks the decision fields (outcome, decision, decided on).

### Who may make a transition

By the person's place in the issue's space (its Group): `anyone` (any account), `members` (a `Group.member`, a lead included), `leads` (the space's lead, or a member with `member-role` lead). An agent token acts as its owner and stays inside its scope: a transition writes the Task, and the token's scope is judged on that write (an `issue:` token only on its issue, a `space:` token only on issues owned by its space).

Automatic moves that are not transitions: submitting a response to a form request moves the request to its workflow's first done state, and a form with `form-creates-issue` creates an issue in the workflow's start state; both are proxy writes with their own Provenance.

### Changing a workflow

Workflows, field sets and transition forms are written through FHIR under the proxy's rules: any account may create a workflow or change a native one (a form change is a new version of its Questionnaire, same url); a mirrored one (with a source) is its import's. A workflow in use cannot be deleted, nor a field set, nor a field that issues have values for. A change that removes states issues are in is refused (409, with counts); `POST Basic/<id>/$update-workflow {workflow, map: [{from, to}]}` writes the workflow and moves every issue of every tracker on it out of the removed states as mapped, in one transaction, each move with a Provenance ("Workflow X changed: Waiting moved to Triaged"). Renaming a state keeps its code and needs no mapping. A tracker can move to another workflow only if the new one has the states its issues are in.

## The shipped workflows

- **Basic** (`workflow-basic`, field set "No custom fields"): Backlog, To Do, In Progress, In Review, Done; Create, Plan, Move to backlog, Start, Send to review, Back to To Do, Done (with a resolution), Reopen.
- **Connectathon track** (`workflow-connectathon-track`, field set "Connectathon track fields": outcome, decision, decided on): To do, In progress, Done; Create, Start, Back to To do, Decide (members only; records the outcome, the decision, a rationale when not simply agreed, and the date; resolves Decided), Done (with a resolution), Reopen.
- **FHIR specification feedback** (`workflow-fhir-feedback`, field set "HL7 Jira fields"), and **HL7 Terminology Authority** (`workflow-hta`) and **UTG proposal** (`workflow-utg-proposal`) for the HTA and UP mirrors. Below.

## HL7 Jira's FHIR workflow, and how it was derived

Jira calls it "HL7-SPEC: Specification Feedback Workflow2". The June 8, 2026 snapshot (`jira-data-2026-06-08.db`, from fhir-community-search) has **no change history**: its loader asks `/rest/api/2/search` for `*all,issuelinks` without `expand=changelog`, so no status change was recorded. The graph is built from HL7's documents and from what the snapshot's fields imply; every edge carries its evidence (D = snapshot data, Doc = a document, Inf = inferred from what the status means).

States (FHIR, 50,686 issues), in Jira's order and categories (no FHIR state is "to do"; Resolved - change required is not done until Applied):

| State | Category | Task.status | Issues |
|---|---|---|---|
| Submitted | in progress | requested | 1,027 |
| Triaged | in progress | accepted | 2,798 |
| Waiting for Input | in progress | on-hold | 169 |
| Resolved - change required | in progress | in-progress | 1,883 |
| Applied | done | completed | 6,761 |
| Published | done | completed | 27,870 |
| Resolved - No Change | done | completed / per resolution | 8,222 |
| Deferred | done | per resolution (cancelled) | 394 |
| Duplicate | done | cancelled | 1,562 |

Resolutions (dispositions), with counts and where they occur: Persuasive 25,048 (Published 18,599, Applied 4,486, Resolved - change required 1,234); Persuasive with Modification 10,817; Not Persuasive 5,648 (Resolved - No Change 5,429); Not Persuasive with Modification 1,876 (it leads to a change: Published 1,337, Applied 337); Retracted 1,195 (Resolved - No Change); Considered - Question answered 857; Considered - No action required 753; Duplicate 614; Considered for Future Use 596 (Deferred 369); none 3,282 (Triaged, Submitted, Waiting, and 140 Duplicates).

Transitions (`src/workflow/hl7.ts`):

| Transition | From → to | Who | Evidence |
|---|---|---|---|
| Create (Submit) | → Submitted | anyone | |
| Triage | Submitted → Triaged | members | Doc: ballot reconciliation checklist ("Click triage"); CGW Jira checklist (`ACTION: "Triage" workflow, assign to WorkGroup`) |
| Request input | Submitted, Triaged → Waiting for Input | members | Doc: CGW ("Waiting for Input - Flag an issue as waiting for input, will send reminders"); Inf for Submitted |
| Provide requested information | Waiting for Input → Triaged | anyone | Doc: CGW (`ACTION: "Provide Requested Information"`); FHIR-I minutes ("Moved back into the queue (was waiting for input…)") |
| Propose disposition | Submitted, Triaged, Waiting → Triaged | anyone | Doc: the button on a captured FHIR-40293 page ("Fill in candidate resolution information without changing to resolved status or capturing vote information"); D: 755 Triaged issues with a resolution and no vote |
| Resolve: change required | Submitted, Triaged, Waiting → Resolved - change required | members | Doc: checklist step 5 (Persuasive, Persuasive with modification, Not persuasive with modification); D: 1,883 (1,234 / 541 / 108); technical corrections approved without a vote (D: 6,531 of 6,843 have none; Doc: "auto-approve it") |
| Resolve: no change | Submitted, Triaged, Waiting → Resolved - No Change | members | Doc: checklist (Not Persuasive, Considered - No action required, Considered - Question answered); D: 8,222 |
| Defer | Submitted, Triaged, Waiting, Resolved - change required, Applied → Deferred; resolution from the form, Considered for Future Use by default, or Not Persuasive or Retracted | members | Doc: checklist ("Deferred - Considered for future use"); D: Deferred 394 (369 Considered for Future Use, 23 Not Persuasive, 2 Retracted); FMG re-dispositioned unapplied changes this way (FHIR-38806, FHIR-28186) |
| Duplicate | any open or resolved state but Published → Duplicate (keeps an earlier disposition) | anyone | Doc: checklist ("Check if the issue is a duplicate"); D: 1,422 Duplicates keep an earlier disposition (Persuasive 358…), 140 have none |
| Withdraw | Submitted, Triaged, Waiting → Resolved - No Change (Retracted) | anyone | D: Retracted is a resolution in Resolved - No Change (1,179) |
| Apply | Resolved - change required → Applied | anyone | Doc: checklist step 7; CGW (`Once approved ACTION: "Applied" workflow`); D: 6,761 |
| Publish | Applied → Published | members | Inf (bulk change at publication); D: 27,870, 99.8% change dispositions |
| Reopen | Resolved - change required, Resolved - No Change, Applied, Published, Deferred, Duplicate → Triaged; clears resolution and vote, keeps the resolution description | members | D: 1,763 issues mention reopening (Triaged 545, Published 439, Resolved - No Change 388, Applied 201…); 489 reopened Triaged issues have no resolution; Doc: FHIR-I minutes ("Motion to reopen: Grahame Grieve/Yunwei Wang: 16-0-1"), FMG log ("MOTION to reopen FHIR-39149 … Applied"), lynn_laakso's 400+ "re-open post STU5 publication" on Deferred |

The Resolve forms: Resolution (the dispositions of that kind), Resolution Description (required for Not Persuasive and Not Persuasive with Modification), Change Category and Change Impact (asked only for change dispositions, optional: 2,318 and 3,239 resolved Jira issues lack them), Applied for Version, and the vote: mover, seconder, for, against, abstain, date (pre-filled with the last vote on the issue), with "Vote as minuted" for a vote that does not fit that shape; Resolution Vote is computed from them in Jira's text form. Triage, Propose and Create pre-fill Work Group, Specification and related artifacts and pages from the issue. Reopen asks why and records the motion (kept in its record, not on the issue).

What the data cannot show: the order of steps for any one issue, quorum rules ("We need 25 people to re-open"), and HTA's and UP's workflows, which no document we have describes; their mirrored workflows let any state move to any other ("Move to <state>"), with a resolution on done states.

Sources: the snapshot; the CIC page "Jira Specification Feedback Implementation" and the CGW "JIRA management checklist" (pageId 51222308) in the public Confluence snapshot; the FHIR-I Confluence export (`cf-export/pages/97457190.json`, `108303407.json`, `101355445.json`); the FMG approvals log (`474742968.json`).

## Mirroring HL7 Jira as live issues

Josh's correction (Dec 12): the mirror is fully live. After import, FHIR-xxxxx issues are ordinary issues on the FHIR specification feedback workflow (HTA and UP on theirs): they can be triaged, resolved, re-voted and reopened in Stoke, and their history reads like a Stoke history. There is no read-only flag; a mirrored tracker's `source` is provenance, the refresh's key and the "Discuss in Jira" link.

- **Replay, not snapshot** (`src/workflow/replay.ts`, shared by both modes). Each Jira issue becomes a plan: Create by the reporter at the created time, then each status change as the workflow's matching transition, its form answered with the values Jira had at that point (disposition, description, category, impact, applied version, the vote parsed into mover, seconder and counts with the raw text kept), by the person at the original time; comments at their own times; a final edit for what Jira set outside its steps (labels, links, assignee). With a changelog (`changelog.histories`) the plan follows it; a Jira move the workflow lacks is bridged with allowed steps and reported. Without one (the June 2026 snapshot has none), the history is synthesised: Triage, then the shortest allowed path to Jira's state and resolution, timed by the vote date, the resolved time and the last update, each step's note saying it was synthesised.
- **Two modes, one result** (`scripts/mirror-jira.ts --mode replay|bulk`). Replay goes through the proxy's `$create` and `$transition` with the import credential (docs/security-model.md), 8 issues at a time: realistic write traffic, usable as a load test. Bulk writes the same end state straight to HAPI (Task, records, comments and one Provenance per transition with the person and the original time, the same ids), 4 transactions in flight, for resets and seeding; its only difference is one Task version instead of one per step. `scripts/test-replay.ts` checks the two give identical resources for 18 issues (every FHIR status, a duplicate pair, a reopen and re-vote).
- **What the forms require and Jira did not**: for the importer, an unanswered required item is waived and named in the step's Provenance ("imported without Applied for Version, which the source did not require"); choices, hidden items and the transition graph are still enforced. On the snapshot: Applied for Version on Apply 18,066 times, Duplicate of 1,404, Work Group on Create 624.
- **Fidelity on the snapshot** (synthesised plans): end state equal to Jira for FHIR 50,546 of 50,686 (99.7%), HTA 164 of 166, UP 699 of 706. Combinations the workflow does not allow are reported and not replayed: Published with a no-change disposition 55, Applied with Retracted 10, a disposition while Submitted or Waiting for Input about 40. (Deferred with Not Persuasive, 23, made Defer take its resolution from the form; 2,318 and 3,239 issues without Change Category and Impact made those optional.)
- **Refresh**: an issue whose Jira `updated` and mirror version match its stamp is skipped (49 s for all of FHIR); a changed issue is replayed from where Stoke has it (newer changelog entries, or the shortest path to the new state, and newer comments). An issue someone other than the importer changed in Stoke since is reported as diverged and left alone: Stoke and Jira are not merged silently. Issues removed from Jira get the label removed-from-jira. A stopped run resumes: issues stay stamped "(replaying)" or "(links pending)" until their last step.
- **Restricted issues** (Josh's rule: an export made with a Board member's session): an issue with a Jira security level is dropped as it is read, before anything is written; only the count is printed and the keys go to `--restricted-keys <file>`, never content. Links to issues that are not mirrored (restricted or missing) are dropped and counted (`--dropped-links <file>`).
- **Timings** (local HAPI, 2 GB heap): bulk, all 50,686 FHIR issues, 902 s (about 56 issues/s; about 610,000 resources: 208,649 transition records, 315,043 Provenance, 87,924 comments; Postgres 4.3 GB); replay, 2,000 issues, 57 s (about 35 issues/s; about 25 minutes for all of FHIR).
- **Real histories**: the exporter for `expand=changelog` with every raw API response kept compressed (issues, comments, saved filters, field, status, resolution and project metadata), restricted issues stripped to keys, reading cookies in memory from Josh's signed-in browser, is written but has not run (see TRACKER.md).
