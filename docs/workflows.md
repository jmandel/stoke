# Issue workflows

A tracker references a workflow and a field set. The workflow determines which actions are possible. A Questionnaire describes the input for each action. Inspect the active workflow and current issue before offering an action. The [architecture guide](workspace-architecture.md#follow-a-disposition-from-form-to-commit) traces one decision through the server.

## Create an issue

### Open a form for a person

Use `/issues/new?tracker=FHIR&space=FHIRI` on the Stoke host. The tracker key selects the workflow. The space key selects the owning group. Leave out the space if the reporter should choose from the tracker's available spaces. For example, a link from the [R5 Patient specification](https://hl7.org/fhir/R5/patient.html) can open this editable report.

```text
/issues/new?tracker=FHIR&specification=FHIR-core&raisedinversion=R5&relatedurl=http%3A%2F%2Fhl7.org%2Ffhir%2FR5%2Fpatient.html
```

To build a link, pass the original values to `URLSearchParams` once. This preserves a URL's query string and fragment. Here `stokeOrigin` is the workspace origin and `location.href` is the public specification page.

```js
const report = new URL("/issues/new", stokeOrigin)
report.search = new URLSearchParams({
  tracker: "FHIR", specification: "FHIR-core",
  raisedinversion: "R5", relatedurl: location.href
})
report.searchParams.append("relatedartifacts", "FHIR-core-Patient")
```

| FHIR feedback parameter | Value |
| --- | --- |
| `specification` | Specification key, repeatable |
| `raisedinversion` | Release key, repeatable |
| `relatedartifacts`, `relatedpages` | One catalog key per occurrence, repeatable |
| `relatedurl`, `relatedsections` | Public HTTP(S) address and section text |
| `workgroup`, `type` | A workflow choice such as `FHIR Infrastructure` or `change-request` |

Do not put credentials or confidential text in URLs. Opening the link creates nothing. Stoke uses only the supplied reporting context and the form's normal defaults. It never downloads the reported page. On the demo, choose an account if prompted. The reporter can edit the fields and add a summary and description before submitting.

### Choose options

When installed, GET `/fhir/ValueSet/jira-FHIR` (or `/fhir/ValueSet/jira-CDA` for CDA) for specifications, then GET `/fhir/ValueSet/jira-FHIR-core` for the selected specification (replace `FHIR-core` with its key). In `expansion.contains`, use `display` for people and `code` for the answer. The system ends in `jira-raisedinversion`, `jira-relatedpages` or `jira-relatedartifacts`. Skip inactive suggestions. These lists apply to a specification across versions. Manual entry remains available.

### Submit through the API or an agent

For a human handoff, send the editable link. For an authorized write, use a token from `/agents` scoped to the owning space, for example `space:cf-fhiri`. Send it as `Authorization: Bearer <token>` to that Stoke origin only. Use `Accept: application/fhir+json` and the same content type for POST.

1. GET `/fhir/Task/$populate?tracker=FHIR&space=FHIRI`. Read the `questionnaire` and `response` resources in the returned Parameters. Check required items and allowed answers. Other trackers may require `issueType` and `transition`. See the workflows guide.
2. Keep the response's versioned `questionnaire` and applicable defaults. Merge these example items by `linkId`, replacing placeholder text with the reporter's words. Supply one answer per selected value inside a repeatable item's answer array.

```json
[
  {"linkId":"summary","answer":[{"valueString":"<summary>"}]},
  {"linkId":"description","answer":[{"valueString":"<what should change and why>"}]},
  {"linkId":"workgroup","answer":[{"valueString":"FHIR Infrastructure"}]},
  {"linkId":"specification","answer":[{"valueString":"FHIR-core"}]},
  {"linkId":"raisedinversion","answer":[{"valueString":"R5"}]},
  {"linkId":"relatedartifacts","answer":[{"valueString":"FHIR-core-Patient"}]},
  {"linkId":"relatedurl","answer":[{"valueUri":"http://hl7.org/fhir/R5/patient.html"}]}
]
```

3. Set the QuestionnaireResponse status to `completed`. Build this Parameters body with a new UUID and the completed response object. Keep the exact body until the outcome is known.

```js
const body = {
  resourceType: "Parameters",
  parameter: [
    { name: "requestId", valueString: crypto.randomUUID() },
    { name: "tracker", valueString: "FHIR" },
    { name: "space", valueString: "FHIRI" },
    { name: "questionnaireResponse", resource: response }
  ]
}
```

4. POST the JSON to `/fhir/Task/$create`. A plain Task POST bypasses the workflow and is refused. On success, find the Task identifier whose system ends in `/sid/issue-key` and return `/browse/<key>`. Check `/fhir/QuestionnaireResponse?subject=Task/<id>` and `/fhir/Provenance?target=Task/<id>` for the recorded answers and attribution.
5. If a reply is lost, retry the identical body with the same caller and request ID. A changed payload under a used ID conflicts. On validation errors read the OperationOutcome and correct the fields. A scope denial requires a grant for that space.

## Refresh reporting options

[HL7/JIRA-Spec-Artifacts](https://github.com/HL7/JIRA-Spec-Artifacts) maintains XML by product family and specification. Its build publishes [the combined option list](https://hl7.github.io/JIRA-Spec-Artifacts/SPECS.json) used by Jira Elements Connect. The FHIR tracker uses the same keys. A specification supplies separate lists of versions, pages and artifacts. These lists do not establish which artifacts were present in any particular release.

Run `bun run jira:specifications` in the sibling `fhir-community-search` checkout to save the public feed. From Stoke, run `bash scripts/workspace.sh feedback-options` to import the snapshot into the local demo. This reads `exports.specifications` from `deploy/ingestion.json` under `STOKE_EXPORTS` or the configured exports root. To select an archived SPECS.json, append its path to the command or set `STOKE_FEEDBACK_OPTIONS` to that path. Stoke never downloads the feed. The form reads `ValueSet/jira-FHIR` and the selected `ValueSet/jira-<specification-key>` expansions. Inactive entries remain available for historical interpretation. Without this optional import the fields accept typed values. Existing issues are never rewritten.

Run `node scripts/check-feedback.cjs` and `node scripts/check-create-guide.cjs` on the disposable rehearsal after importing the options there. The latter reads the live guide’s JSON answers and checks a scoped submission, replay and attribution.

## Trace a decision

Open **History** on the issue to check who recorded a decision and which transition ran. Under **Links**, expand **Passage** or follow a page title to read the surrounding discussion. Stoke searches current published page narratives in HAPI, checks for the exact issue key in text or a link, and opens the cited page version. A page can list an issue on its agenda without recording a decision. A discussion that omitted the key will be absent from these results.

Publishing an issue key such as `FHIR-52350` in the prose of a page is enough. **Linked issues** on the page shows current issue states and dispositions alongside the preserved text. FMG submissions appear separately because they preserve the revision submitted for review. Use **Request FMG review** on an IG proposal or choose the published revision when creating an FMG publication request.

## Who can change FHIR feedback?

### Community issues in the scoped service

Identify a converted issue by its tracker reference, absent `issue-space` and optional `responsible-unit` Organization on a complete Task. A related space or a directory title gives no authority. The tracker controls visibility. The responsible group can change without moving the issue between trackers. The individual assignee remains in `Task.owner`.

Filing creates a Submitted issue. A responsible group is optional. For FHIR feedback, **Triage** can assign the first group and accept the issue for discussion in one save. The form offers only groups allowed by both the routing and triage policies. If a group is already assigned, triage preserves it. Use standard FHIR `PATCH Task/<id>` on the `responsible-unit` extension (with `If-Match`) to route an issue without changing workflow state or to transfer responsibility. Each transition below requires a separate protected tracker policy.

In the December 2026 Jira export, 18,949 of 31,742 FHIR changes from Submitted to Triaged also filled a blank Work Group. The corresponding CDA count was 967 of 2,005. These counts use status and Work Group items in the same changelog entry. They describe events, not a requirement on historical issues or other trackers.

By default, a verified current chair or co-chair of that group can perform the action. For a particular action the tracker can instead allow a current chair or co-chair of any eligible group. For example, a tracker could let any eligible chair triage feedback and reserve resolution for the responsible group. Another option lets the current individual assignee answer a request for input. A transfer changes which group is responsible and invalidates earlier previews. The service checks appointments, policy and issue version again at save. See [policy setup](../src/engine/service/README.md#rehearse-decision-policies).

| Transition | Issue types | Starting state | Effect |
| --- | --- | --- | --- |
| `triage` | All | Submitted | Accept for discussion and optionally reclassify issue type. For first assignment choose one offered Organization. The individual assignee stays unchanged. |
| `request-input` | All | Submitted or Triaged | Record a question and move to Waiting for Input. |
| `provide-input` | All | Waiting for Input | Record the answer and return to Triaged. The policy can opt in the current individual assignee. |
| `back-to-submitted` | All | Waiting for Input | Return to Submitted without recording an answer. |
| `propose-submitted` | All | Submitted | Suggest a disposition without accepting the issue for discussion. |
| `propose` | All | Triaged | Suggest or edit a disposition while discussion continues. |
| `propose-waiting` | All | Waiting for Input | Suggest a disposition while leaving the question open. |
| `resolve-change` | Change Request | Triaged | Record a voted disposition requiring changes (`Persuasive`, `Persuasive with Modification`, `Not Persuasive with Modification`). The Task remains in progress. |
| `resolve-no-change` | Change Request | Submitted, Triaged or Waiting for Input | Record a voted no-change disposition (`Not Persuasive`, `Considered for Future Use`) and end the execution period. |
| `defer` | Change Request | Triaged | Close as Considered for Future Use with a vote. |
| `auto-approve` | Technical Correction | Submitted | Approve a technical correction directly from Submitted without a vote. |
| `will-fix` | Technical Correction | Triaged | Approve a triaged technical correction without a vote. |
| `reject-fix` | Technical Correction | Submitted, Triaged or Waiting for Input | Close a technical correction without a change (no vote required). |
| `defer-fix` | Technical Correction | Triaged | Defer a technical correction as Considered for Future Use (no vote required). |
| `answer-question` | Question | Submitted, Triaged or Waiting for Input | Close as `Considered - Question answered` with a required resolution description (no vote required; cannot proceed to Applied/Published). |
| `acknowledge-comment` | Comment | Submitted, Triaged or Waiting for Input | Close as `Considered - No action required` (no vote required; cannot proceed to Applied/Published). |
| `withdraw` | All | Submitted, Triaged or Waiting for Input | Record a confirmed withdrawal as Retracted. A reason is required. |
| `duplicate` | All | Submitted, Triaged or Waiting for Input | Close as Duplicate and link to the public original. |
| `duplicate-resolution` | All | Duplicate | Correct a different cancellation reason to Duplicate while retaining the public original. |
| `published-resolution` | Change Request, Technical Correction | Published | Correct the disposition within the three change-required outcomes, preserving the applied versions and completion time. |
| `reopen` | All | Either resolved state, Deferred or Duplicate | Explain the reason, preserve the previous decision in history, clear current resolution and vote, then return to Triaged. |
| `apply` | Change Request, Technical Correction | Resolved – Change Required | Record the specification versions containing the change, mark the issue Applied and end the execution period. |
| `unapply` | Change Request, Technical Correction | Applied | **Back to change required** resumes work and clears the end date. The decision, vote and target versions remain. Confirm the versions again on Apply. |
| `publish` | Change Request, Technical Correction | Applied | Record release of the applied versions, preserving the vote and original completion date. |
| `not-published` | Change Request, Technical Correction | Published | Return a published change to Applied when it was not included in the release, preserving the completion date. |

**Propose disposition** and **Edit proposal** save suggestions for review. Stoke keeps the Task open in the same state. A later resolution can start with compatible proposed answers and must record its vote separately. A final no-change decision removes the proposed implementation details from the current version. History retains the original answers.

For feedback Tasks, interpret `Task.statusReason` with `Task.businessStatus`. A reason on a Submitted, Triaged or Waiting for Input issue is a candidate. Find persuasive proposals with `Task?business-status=submitted,triaged,waiting-for-input&resolution=persuasive`. Use `business-status=resolved-change-required,applied,published` with the same disposition to find decided changes. Both a proposal and a change awaiting implementation can have an open Task status.

Apply, Publish and Back to change required record work done elsewhere. They do not change a specification or publish files. The scoped path requires a recorded disposition requiring changes. Direct moves from Triaged or Published to Applied remain available only in the legacy workflow. To check completed releases for the group use `Task?responsible-unit=Organization/<id>&business-status=published&status=completed`.

A replacement disposition needs a new resolution request and separate vote. In **History**, expand the version and **Submitted answers** for each action. To query the reopened queue, use `Task?responsible-unit=Organization/<id>&business-status=triaged&resolution:missing=true`. For API calls and verification see the [scoped service guide](../src/engine/service/README.md).

**Duplicate** requires an independently readable public Community issue. Enter its exact key. Even a second issue in the same restricted tracker can have a narrower audience, for example when an agent has credentials for one issue only. At submission Stoke rejects private targets, self-links and targets already marked as duplicates. Reopening a duplicate removes its current duplicate link and keeps the original link in history.

**Correct disposition** records a documented correction. Give the reason and evidence. The original rationale and vote stay on their original revision in **History**. The correction carries no vote. Stoke disallows changing the terminal state through a correction. Duplicate correction is available only for imported cancellation mismatches with one existing link to a public original. Record a withdrawal only after confirming the submitter’s request. The scoped service requires explicit chair policy for that action too.

All 26 named feedback transitions have scoped implementations, including creation. The state and outcome limits above deliberately narrow several paths that are available for replaying exports. Each action still requires provisioning. The separate [Edit action](#edit-community-issue-details) covers summary, description, issue type, labels, priority and individual assignment. Existing space-based rules below apply only to issues that still carry `issue-space`.

#### Edit Community issue details

Open **Edit** on a current issue to change the summary, description, issue type, priority, labels, due date, links, custom fields, or individual assignee. The server authorizes edits under the tracker's protected `edit-issue` policy (or space membership on standalone unmanaged trackers) inside a serializable transaction. A policy can explicitly allow any eligible chair to edit an issue before a responsible group is assigned. A chair of the assigned group needs a current appointment. Changing the assignee has no effect on group responsibility.

Clients and agents use standard FHIR `PATCH Task/{id}` (RFC 6902 JSON Patch with `Content-Type: application/json-patch+json`, or FHIRPath Patch) or `PUT Task/{id}` with `If-Match: W/"<version>"` and an optional `Idempotency-Key`. Workflow state fields (`status`, `businessStatus`, `statusReason`, `executionPeriod.end`, locked fields) and immutable identity fields (`key`, `tracker`, `requester`, `authoredOn`) are refused on `PATCH`/`PUT` and must use `$transition`. A save validates invariants and records the diff and actor in `Provenance` atomically.

### Space-based issues

The FHIR tracker checks the responsible space on the stored Task. The space comes from the `issue-space` reference, even if the Work Group field or a page mentioning the issue says something else.

| Action | Who can do it |
| --- | --- |
| File feedback, comment, propose a disposition that leaves status unchanged | Signed-in participants |
| Withdraw an open issue | Original submitter (`Task.requester`), chair, co-chair or issue administrator |
| Provide requested information while waiting for input | Current assignee (`Task.owner`), chair, co-chair or issue administrator |
| Other status changes, including recording a resolution | Chair, co-chair or issue administrator |
| Edit the submitted summary or description, change assignment or responsible group, delete the issue | Chair, co-chair or issue administrator |
| Change elected terms in **Members & terms** | Issue administrator |

The original submitter is fixed. The current workflow still determines which actions exist in each state. When proposing without triage, choose the transition whose destination equals the current state. A commenter can always supply information in discussion without moving the issue.

Current chair and co-chair terms come from `Group/roster-<space-id>` with inclusive dates in UTC. The demo’s operator-managed `Group/stoke-issue-admins` gives Demo User administrative access independently of elected terms. A token has its owner’s permissions within its scope. Recheck each issue with `$validate-transition` before submitting. A successful check reserves no rights.

## Record a vote from published minutes

In the minutes, use **Copy motion link**. In the issue’s resolution form, open **Use a published motion**, paste the link and choose **Check motion**. Verify the question and disposition before choosing **Copy vote and citation**. Review the resulting fields and note before saving. A proposed disposition can change during discussion.

For an agent using the FHIR feedback workflow, follow the same checks.

1. Read the exact revision at `GET /fhir/Composition/<page>/_history/<version>` from the link `/pages/<page>?version=<version>&motion=<id>`. Verify a published revision and one matching fenced `motion` block. Only copy a vote when the outcome is `Carried`, the key appears in `issues` and it is absent from `withdrawn`. An agenda mention or a matching date alone supplies no vote.
2. Read the current Task and populate its chosen transition. In the response’s `vote` group, map `moved` and `seconded` to `votemover` and `voteseconder`. Map the three `tally` integers in order to `votefor`, `voteagainst` and `voteabstain`. Preserve zeroes. Use the meeting day for `votedate` when recorded. Leave missing counts unknown. Use `votetext` for a vote recorded in words. The form calculates `resolutionvote`. Append the versioned motion link to the existing top-level `note`.
3. Show the proposed answers and evidence. Send the same Parameters and Task version in `If-Match` to `$validate-transition` and, after confirmation, `$transition`. Validation checks the form and permissions. The caller checks the evidence. A conflict requires reading the new issue and history before deciding whether anything remains to record. Never retry with just a newer version number.

## Resolve several issues together

Stage each issue’s answers and check the batch before submitting. Each issue saves independently. If a colleague edits an issue after the check, choose **Review latest** on that row. Compare the current issue with the staged answers, stage it again and check the remaining changes. Cancel leaves that row blocked. Withdraw it from the batch if the action no longer applies. Saved decisions stay out of subsequent submissions.

## The model

Three shared definitions, all `Basic` resources, and the issue itself:

| Thing | Resource | What it holds |
|---|---|---|
| Workflow | `Basic` (code `workflow`, profile `workflow`), identifier `<base>/sid/workflow-key` | states (code, name, category new / indeterminate / done, the `Task.status` it is written as, board column), resolutions (code, name, `Task.status` of a done issue), issue types, transitions, the fields only transitions change (`workflow-locked-field`), and for a mirrored workflow its source |
| Transition | `workflow-transition` extension on the workflow | code, name, from-states (none: the Create transition; `*`: any state), to-state, who may make it (`anyone`, `members`, `leads` of the issue's space), its form (a Questionnaire canonical), optionally a resolution it always sets and what it clears (`resolution` or field keys) |
| Transition form | `Questionnaire` (`form-workflow` → the workflow), url `<base>/Questionnaire/wf-<workflow>-<transition>` | the data the transition takes, pre-filled from the issue and extracted back into it (SDC, below) |
| Field set | `Basic` (code `field-set`, profile `field-set`), identifier `<base>/sid/field-set-key` | custom field definitions: key, name, type (text, markdown, choice, date, number, link), multiple, options |
| Tracker | `Basic` (code `tracker`, profile `tracker`) | key prefix, counter, `tracker-workflow` → a workflow, `tracker-field-set` → a field set, and for a mirror its `source` (https://jira.hl7.org/projects/FHIR) |
| Issue | `Task` (profile `issue`) | `businessStatus` = state, `statusReason` = resolution, `issue-field` values, `issue-tracker`, `issue-space` |
| Transition record | `QuestionnaireResponse` (subject = the Task, `transition-record` = workflow, code, from, to) | the answers, as the form asked them; written only by the proxy |

A workflow can serve several trackers. For a custom field, the form item's `definition` uses `<base>/field/<key>`. The same URL identifies the field's search token.

## SDC on transition forms

Every transition is a form; the form is how the required and optional data of the transition is defined. The fill page (`src/forms/Fill.tsx`) and the proxy run the same code (`src/forms/model.ts`, `src/forms/sdc.ts`, `src/workflow/engine.ts`) with the same FHIRPath engine (fhirpath.js with its R4 model), so what the form shows and what the proxy accepts agree.

| SDC feature | Supported as |
|---|---|
| `launchContext` | every transition form declares `%issue` (the Task; for Create, the new issue as far as it is known), `%user` (the Practitioner) and `%space` (the space's Group) |
| `variable` | Questionnaire and item level, evaluated in order |
| `initialExpression` | The issue supplies the Work Group, Specification and artifacts. A new vote starts blank, including its date. |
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

Direct edits cannot change the workflow state, resolution, resolved time or locked fields. The proxy checks the resulting Task for both PUT and PATCH. See [FHIR feedback permissions](#who-can-change-fhir-feedback) for additional restrictions on submitted text and assignments.

The FHIR workflow locks Resolution Description, Change Category, Change Impact, Applied for Version and the vote; the Connectathon workflow locks the decision fields (outcome, decision, decided on).

### Who may make a transition

For FHIR tracker status changes, use the [issue permissions](#who-can-change-fhir-feedback). Other actions use the transition’s role in the responsible space (Group). `anyone` (any account), `members` (a `Group.member`, a lead included), `leads` (the space's lead, or a member with `member-role` lead). An agent token acts as its owner and stays inside its scope: a transition writes the Task, and the token's scope is judged on that write (an `issue:` token only on its issue, a `space:` token only on issues owned by its space).

Automatic moves that are not transitions: submitting a response to a form request moves the request to its workflow's first done state, and a form with `form-creates-issue` creates an issue in the workflow's start state; both are proxy writes with their own Provenance.

### Changing a workflow

Workflows, field sets and transition forms are written through FHIR under the proxy's rules: any account may create a workflow or change a native one (a form change is a new version of its Questionnaire, same url); a mirrored one (with a source) is its import's. A workflow in use cannot be deleted, nor a field set, nor a field that issues have values for. A change that removes states issues are in is refused (409, with counts); `POST Basic/<id>/$update-workflow {workflow, map: [{from, to}]}` writes the workflow and moves every issue of every tracker on it out of the removed states as mapped, in one transaction, each move with a Provenance ("Workflow X changed: Waiting moved to Triaged"). Renaming a state keeps its code and needs no mapping. A tracker can move to another workflow only if the new one has the states its issues are in.

## FHIR specification feedback

A proposal records the suggested disposition. The issue can stay Triaged while the group discusses it. To record a decision, run the appropriate resolution transition. A change requiring implementation can then proceed to Applied and Published. To change either resolved outcome, choose **Reopen**. Record why and, if the group voted to reopen, enter that motion’s vote or copy it from published minutes. The group checks notice, quorum and the approval threshold under its decision-making practices.

Reopening returns the Task to Triaged and clears the previous disposition, impact, category, applied version and vote. Its QuestionnaireResponse holds the reopening vote alone. Record the replacement decision with a separate resolution action, even when both votes happened in the same meeting. Use **History** to inspect each response. On imported issues, also check **Discussion** for motions recorded as comments. A Jira status change alone cannot establish a vote.

The [FHIR workflow template](../src/workflow/hl7.ts) defines the transitions, resolution choices and forms. The [demo configuration](../scripts/demo-workflows.ts) relaxes member requirements for some imported workflows. It cannot grant FHIR status changes. A workflow role cannot establish quorum or ballot eligibility.

## Imported issues

Each mirrored HL7 Jira project uses its own workflow and composable custom field set (`src/workflow/hl7.ts`, `src/workflow/jira-ballots.ts`):

| Tracker | Workflow | Field set | Issue types & workflow rules |
| --- | --- | --- | --- |
| `FHIR`, `CDA` | `fhir-feedback` | `fields-hl7-jira` (`SPEC_FEEDBACK_FIELDS`, 24 spec fields including `preapplied` & `outstandingnegatives`) | `Change Request` (voted), `Technical Correction` (vote-free `auto-approve`/`will-fix`/`reject-fix`/`defer-fix`), `Question` (`answer-question`), `Comment` (`acknowledge-comment`). In real HL7 Jira, `V2` and `OTHER` also share `HL7-SPEC` (not currently mirrored). |
| `UP` | `utg-proposal` | `fields-utg` (`workgroup`, `proposaltype`, `osgvoterrequirementmet`) | `Change Request` (`Consensus Review`, `Tabled`, `Meeting Needed`) vs. `Pro Forma` (`QC Review`). |
| `PSS` | `pss` | `fields-pss` (`workgroup`) | `Project Scope Statement`, `Project Proposal`, `PSS Approval`, `Normative Notification`, each with type-scoped transitions. |
| `HTA` | `hta` | `fields-hta` (`workgroup`) | `Bug` and `New Feature` (`Submitted → In Progress → Ready for Review → Complete`) vs. `Task` (full 10-state graph). |
| `BALDEF` | `baldef` | `fields-baldef` (ballot definition fields + `relatedartifacts`, `relatedpages`) | `Ballot Definition` (4 states from `jira-diagrams.json`). |
| `BALLOT` | `ballot` | `fields-ballot` (submission/vote fields + `reconciled`, `specification`) | `Ballot Submission` (resolution restricted to `Done`) and `Ballot Vote` (full disposition list). |
| `FMG` (native) | `fmg` | `fields-fmg` | `IG proposal` and `Publication request`. |

The default Jira import covers FHIR, HTA, UP and PSS. Request CDA, BALDEF and BALLOT explicitly for a private workspace. CDA and FHIR share the published specification feedback workflow and per-family `ValueSet/jira-FHIR` / `ValueSet/jira-CDA` reporting catalogs. A PSS approval can have a separate Task linked to the proposal through `partOf`. Check each child's own state and history.

Both import modes use [the replay plan](../src/workflow/replay.ts). Replay submits each step through the proxy with import credentials. Bulk mode writes directly to HAPI and stores a single Task version alongside historical transition responses, comments and Provenance. To reconstruct an imported decision sequence, use those records. Counting Task versions alone can miss decisions.

For questions about voting, distinguish work group decisions on specification issues from [ballot records](ballot-evidence.md). For checks after seeding, see [workspace verification](workspace-build.md).

## Refresh the private tracker definitions

Run the community collector’s `jira:workflows` command for FHIR, CDA, BALDEF and BALLOT. Run `jira:download` for each required issue project. Keep the private database outside the web root. From Stoke, point `DB` at the community database and `HAPI` at a local FHIR base.

```sh
bun test src/workflow/jira-ballots.test.ts src/port/jiraExport.test.ts
bun scripts/migrate-workflows.ts "$HAPI" --template=baldef
bun scripts/migrate-workflows.ts "$HAPI" --template=ballot
bun scripts/mirror-jira.ts "$HAPI" --db "$DB" --projects CDA,BALDEF,BALLOT --mode bulk --dry-run
```

Install the shared specification feedback workflow first on a new server. Review the dry-run differences before repeating the final command without `--dry-run`. Import the feedback trackers and definitions first or in the same run so ballot references can resolve. A matching final state does not guarantee every historical action was identifiable. The release scope is separate from the local tracker list.
