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
- **FHIR specification feedback** (`workflow-fhir-feedback`, field set "HL7 Jira fields"), and **HL7 Terminology Authority** (`workflow-hta`), **UTG proposal** (`workflow-utg-proposal`) and **Project Scope Statement** (`workflow-pss`) for the HTA, UP and PSS mirrors. Below.

## HL7 Jira's FHIR workflow, and how it was derived

Jira calls it "HL7-SPEC: Specification Feedback Workflow2". It is derived from Jira's own change histories: the December 2026 export (`jira-history-2026-12-13.db`, `jira/export-history.ts` in fhir-community-search, `expand=changelog`) holds 53,269 FHIR issues, 52,588 of them with a changelog. Every move between two states in those changelogs was counted (`status` items; the old custom fields "Status" and "Resolution" from before Jira, and "Workflow" scheme changes, are left out). 7,898 issues were created in Jira already Published, 2,733 Resolved - No Change, 2,467 Applied, 1,831 Resolved - change required, 519 Duplicate and 121 Deferred (moved in from HL7's earlier tracker in 2017-18); their histories start there.

States, in Jira's order and categories (no FHIR state is "to do"; Resolved - change required is not done until Applied):

| State | Category | Task.status |
|---|---|---|
| Submitted | in progress | requested |
| Triaged | in progress | accepted |
| Waiting for Input | in progress | on-hold |
| Resolved - change required | in progress | in-progress |
| Applied | done | completed |
| Published | done | completed |
| Resolved - No Change | done | per resolution |
| Deferred | done | per resolution (cancelled) |
| Duplicate | done | cancelled |

Moves between states in the changelogs, and the transition each is (`src/workflow/hl7.ts`):

| Move | Times | Transition |
|---|---|---|
| Submitted → Triaged | 31,707 | Triage |
| Resolved - change required → Applied | 25,774 | Apply |
| Triaged → Resolved - change required | 25,092 | Resolve: change required |
| Applied → Published | 21,446 | Publish |
| Triaged → Resolved - No Change | 5,801 | Resolve: no change, or Withdraw (Retracted) |
| Waiting for Input → Triaged | 3,965 | Provide requested information |
| Triaged → Waiting for Input | 3,637 | Request input |
| Triaged → Deferred | 1,849 | Defer |
| Triaged → Applied | 1,612 | Apply (a disposition proposed while Triaged, then applied) |
| Deferred → Triaged | 1,441 | Reopen |
| Resolved - change required → Triaged | 1,088 | Reopen |
| Triaged → Duplicate | 1,050 | Duplicate |
| Submitted → Resolved - change required | 938 | Resolve: change required |
| Submitted → Waiting for Input | 710 | Request input |
| Applied → Resolved - change required | 576 | Back to change required |
| Submitted → Resolved - No Change | 319 | Resolve: no change, or Withdraw |
| Submitted → Duplicate | 235 | Duplicate |
| Waiting for Input → Submitted | 210 | Back to Submitted |
| Duplicate → Triaged | 175 | Reopen |
| Resolved - No Change → Triaged | 154 | Reopen |
| Waiting for Input → Resolved - No Change | 60 | Resolve: no change |
| Resolved - No Change → Resolved - change required | 59 | Resolve: change required, or Back to change required (disposition kept) |
| Waiting for Input → Duplicate | 44 | Duplicate |
| Published → Resolved - change required | 23 | Back to change required |
| Duplicate → Resolved - change required | 22 | Resolve: change required, or Back to change required |
| Deferred → Resolved - change required | 20 | Resolve: change required, or Back to change required |
| Published → Applied | 4 | Apply |
| Submitted → Deferred | 1 | Defer |

Moves that stay in a state are field edits (Triaged → Triaged 69,035, Submitted → Submitted 12,550, Resolved - change required → itself 5,752, Applied 1,195 …). A disposition set without moving is Propose disposition: while Triaged (13,075 Persuasive, 7,526 Persuasive with Modification, 3,764 Not Persuasive …), while Submitted (482 Persuasive, 235 Persuasive with Modification …) or Waiting for Input; Duplicate, Retracted and the older Not Related and Won't Do were proposed too (105, 78, 53, 4). A duplicate's or a published issue's resolution was corrected in place 280 and 82 times: Change resolution. The other edits of fields the workflow sets in its steps (a resolution description reworded after the vote: 11,414 issues while Published, 2,578 Resolved - No Change, 2,470 Applied …) have no step of their own here; the import brings each issue to Jira's values in its last edit.

Transitions:

| Transition | From → to | Who |
|---|---|---|
| Create (Submit) | → Submitted | anyone |
| Triage | Submitted → Triaged | members |
| Request input | Submitted, Triaged → Waiting for Input | members |
| Provide requested information | Waiting for Input → Triaged | anyone |
| Back to Submitted | Waiting for Input → Submitted | anyone |
| Propose disposition | Submitted, Triaged, Waiting for Input → Triaged; also staying in Submitted or Waiting for Input | anyone |
| Resolve: change required | Submitted, Triaged, Waiting, Resolved - No Change, Duplicate, Deferred → Resolved - change required | members |
| Resolve: no change | Submitted, Triaged, Waiting → Resolved - No Change | members |
| Defer | Submitted, Triaged, Waiting, Resolved - change required, Applied → Deferred; resolution from the form (Considered for Future Use by default, Not Persuasive, Retracted) | members |
| Duplicate | any state but Published → Duplicate (keeps an earlier disposition) | anyone |
| Change resolution | Duplicate → Duplicate, Published → Published | members |
| Withdraw | Submitted, Triaged, Waiting → Resolved - No Change (Retracted) | anyone |
| Apply | Resolved - change required, Triaged, Published → Applied | anyone |
| Publish | Applied → Published | members |
| Back to change required | Applied, Published, Resolved - No Change, Deferred, Duplicate → Resolved - change required (disposition kept) | members |
| Reopen | Resolved - change required, Resolved - No Change, Applied, Published, Deferred, Duplicate → Triaged; clears resolution and vote, keeps the resolution description | members |

Resolutions (dispositions): Persuasive, Persuasive with Modification, Not Persuasive with Modification (these lead to a change), Not Persuasive, Considered - Question answered, Considered - No action required, Considered for Future Use, Retracted, Duplicate, and the older Not Related and Won't Do. Jira's history writes some with old spellings ("Persuasive with Mod"); the import reads them as today's.

The Resolve forms: Resolution, Resolution Description (required for Not Persuasive and Not Persuasive with Modification), Change Category and Change Impact (asked for change dispositions, optional), Applied for Version, and the vote (mover, seconder, for, against, abstain, date, pre-filled with the last vote on the issue; "Vote as minuted" for a vote that does not fit that shape; Resolution Vote computed from them in Jira's text form). Triage, Propose and Create pre-fill Work Group, Specification and related artifacts and pages. Reopen asks why and records the motion.

What the changelogs do not show: quorum rules ("We need 25 people to re-open"), and who was allowed which step (Jira's permission scheme; the export's transition samples list only what Josh's account may do).

Earlier sources (before the export): the HL7 ballot reconciliation checklist (CIC "Jira Specification Feedback Implementation"), the CGW "JIRA management checklist" (pageId 51222308), FHIR-I minutes (`cf-export/pages/97457190.json`, `108303407.json`, `101355445.json`) and the FMG approvals log (`474742968.json`); the changelogs confirm them and add the moves the documents do not mention (Triaged → Applied, Applied → Resolved - change required, Waiting for Input → Submitted).

### HTA, UTG proposal and PSS

Their workflows are the graphs their changelogs show (`observed()` in `src/workflow/hl7.ts`, each move with its count): one transition per target state, from every state an issue actually came from, named after Jira's transition buttons where the export saw them (PSS: Submit, Ready for review, Agree, Disagree, Opt out, Approve, Reject, Edit). Every step may set, change or clear the resolution, as Jira's do, and a done state's resolution can be changed in place (UP: 63 Proposal Implemented and 43 Change Not Needed had theirs set afterwards).

- **HTA** (166 issues, 149 with a changelog): Submitted → In Progress 96 → Ready for Review 75 → Complete 76; Submitted → Triaged 14 → Ready for Review 29; Closed 5, Withdrawn 6, Deferred 3; Closed → In Progress 3 and Withdrawn → Submitted 1 (picked up again); Triaged, Waiting for Input and Resolved - change required for a few items moved in from FHIR.
- **UTG proposal** (UP, 786 issues, all with a changelog): Environment Setup → Proposal Draft 500 → Submitted 702 → Content Check 508 → Consensus Review 281 or QC Review 212 → Sent For Implementation 176 + 195 → Queued for Next Implementation 303 → Proposal Implemented 302; back to drafting from Submitted 185, Consensus Review 83, Content Check 62; Withdrawn and Change Not Needed from most steps; Tabled, Meeting Needed and Waiting for Input on the side.
- **PSS** (1,087 issues, 1,082 with a changelog), two kinds of item. A project scope statement: Draft → QC Review 221 → In Review 218 → Triage 229 → Accepted 216 (earlier), or Draft → WG Approval 215 → Consensus-Review 182 → TSC Review 251 → Approved 180 (now), with TSC Review → Consensus-Review 61 and WG Approval → Draft 19 going back. A work group's sign-off (PSS Approval): Review → Agreed 1,007, Done 32, Disagreed 32, Opted-Out 25; Agreed → Review 52 and Disagreed → Review 30 when asked again. It has two Create transitions: Create (Draft) and Ask a work group to review (Review).

## Mirroring HL7 Jira as live issues

Josh's correction (Dec 12): the mirror is fully live. After import, FHIR-xxxxx issues are ordinary issues on the FHIR specification feedback workflow (HTA, UP and PSS on theirs): they can be triaged, resolved, re-voted and reopened in Stoke, and their history reads like a Stoke history. There is no read-only flag; a mirrored tracker's `source` is provenance, the refresh's key and the "Discuss in Jira" link.

- **Replay, not snapshot** (`src/workflow/replay.ts`, shared by both modes). Each Jira issue becomes a plan: Create by the reporter at the created time, then each status change as the workflow's matching transition, its form answered with the values Jira had at that point (disposition, description, category, impact, applied version, the vote parsed into mover, seconder and counts with the raw text kept), by the person at the original time; comments at their own times; a final edit for what Jira set outside its steps (labels, links, assignee). With a changelog (`changelog.histories`) the plan follows it; a Jira move the workflow lacks is bridged with allowed steps and reported. Without one (the June 2026 snapshot has none), the history is synthesised: Triage, then the shortest allowed path to Jira's state and resolution, timed by the vote date, the resolved time and the last update, each step's note saying it was synthesised.
- **Two modes, one result** (`scripts/mirror-jira.ts --mode replay|bulk`). Replay goes through the proxy's `$create` and `$transition` with the import credential (docs/security-model.md), 8 issues at a time: realistic write traffic, usable as a load test. Bulk writes the same end state straight to HAPI (Task, records, comments and one Provenance per transition with the person and the original time, the same ids), 4 transactions in flight, for resets and seeding; its only difference is one Task version instead of one per step. `scripts/test-replay.ts` checks the two give identical resources for 18 issues (every FHIR status, a duplicate pair, a reopen and re-vote).
- **What the forms require and Jira did not**: for the importer, an unanswered required item is waived and named in the step's Provenance ("imported without Applied for Version, which the source did not require"); choices, hidden items and the transition graph are still enforced. On the snapshot: Applied for Version on Apply 18,066 times, Duplicate of 1,404, Work Group on Create 624.
- **Fidelity** (the December 2026 export, real change histories): FHIR 53,269 issues, 52,588 replayed from their changelog and 681 synthesised; HTA 166 (149 / 17), UP 786 (all from changelogs), PSS 1,087 (1,082 / 5). End state equal to Jira: 55,307 of 55,308 (one FHIR issue keeps Duplicate where Jira shows Persuasive). Steps not in the workflow are bridged by allowed steps and reported (fewer than 140 issues: e.g. Resolved - change required → Applied with a disposition set in the same Jira step, 50; Applied → Published likewise, 34; Triaged → Applied, 26); 91 issues had a resolution Jira changed without a changelog entry (the last move sets it, reported). Issues Jira created already past Submitted (moved in from HL7's earlier tracker: 7,898 Published, 2,908 Triaged, 2,733 Resolved - No Change, 2,467 Applied …) get the allowed steps there at their creation time, marked. Edits of workflow-set fields outside a step (a resolution description reworded after the vote: 7,050 issues in Resolved - No Change, 5,972 in Resolved - change required …) are applied by the import's last edit.
- **Refresh**: an issue whose Jira `updated` and mirror version match its stamp is skipped (49 s for all of FHIR); a changed issue is replayed from where Stoke has it (newer changelog entries, or the shortest path to the new state, and newer comments). An issue someone other than the importer changed in Stoke since is reported as diverged and left alone: Stoke and Jira are not merged silently. Issues removed from Jira get the label removed-from-jira. A stopped run resumes: issues stay stamped "(replaying)" or "(links pending)" until their last step.
- **Restricted issues** (Josh's rule: an export made with a Board member's session): an issue with a Jira security level is dropped as it is read, before anything is written; only the count is printed and the keys go to `--restricted-keys <file>`, never content. Links to issues that are not mirrored (restricted or missing) are dropped and counted (`--dropped-links <file>`).
- **Timings**: bulk, all four projects (55,308 issues), local HAPI with a 2 GB heap: 1,091 s (about 51 issues/s; 946,764 resources; Postgres 5.9 GB); a refresh that changes nothing: 57 s. Replay through the proxy (June snapshot, 2,000 issues): 57 s, about 35 issues/s. stoke-port (2 vCPU, 1 GB heap, 2 transactions in flight, re-importing over the earlier synthesised histories): see TRACKER.md.
- **Real histories**: `jira/export-history.ts` (fhir-community-search) exported FHIR, HTA, UP and PSS with `expand=changelog` from Josh's signed-in session on Dec 12-13: every raw API response is kept compressed in the export database (`raw`: search pages, long changelogs, long comment threads, saved filters, field, status, resolution and project metadata, transitions offered per status), with a field index; restricted issues stripped to keys (none). `--db` takes several exports (PSS is its own file). Re-importing over an earlier mirror version replaces its history: the old records and Provenance are deleted in the transaction that writes the new ones, and expunged every 2,000 issues; an issue someone changed in Stoke is left alone and reported.
