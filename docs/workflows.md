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

When installed, GET `/fhir/ValueSet/jira-FHIR` for specifications, then GET `/fhir/ValueSet/jira-FHIR-core` for the selected specification (replace `FHIR-core` with its key). In `expansion.contains`, use `display` for people and `code` for the answer. The system ends in `jira-raisedinversion`, `jira-relatedpages` or `jira-relatedartifacts`. Skip inactive suggestions. These lists apply to a specification across versions. Manual entry remains available.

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

Run `bash scripts/workspace.sh feedback-options` to refresh local HAPI from the public feed, or append a path to a saved SPECS.json. For offline seeding set `STOKE_FEEDBACK_OPTIONS` to that path. The form reads `ValueSet/jira-FHIR` and the selected `ValueSet/jira-<specification-key>` expansions. Inactive entries remain available for historical interpretation. Without this optional import the fields accept typed values. Existing issues are never rewritten.

Run `node scripts/check-feedback.cjs` and `node scripts/check-create-guide.cjs` on the disposable rehearsal after importing the options there. The latter reads the live guide’s JSON answers and checks a scoped submission, replay and attribution.

## Trace a decision

Open **History** on the issue to check who recorded a decision and which transition ran. Under **Links**, expand **Passage** or follow a page title to read the surrounding discussion. Stoke searches current published page narratives in HAPI, checks for the exact issue key in text or a link, and opens the cited page version. A page can list an issue on its agenda without recording a decision. A discussion that omitted the key will be absent from these results.

Publishing an issue key such as `FHIR-52350` in the prose of a page is enough. **Linked issues** on the page shows current issue states and dispositions alongside the preserved text. FMG submissions appear separately because they preserve the revision submitted for review. Use **Request FMG review** on an IG proposal or choose the published revision when creating an FMG publication request.

## Who can change FHIR feedback?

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

The default Jira import covers FHIR, HTA, UP and PSS. Request CDA, BALDEF and BALLOT explicitly for a private workspace. CDA and FHIR share the published specification feedback graph. Stoke uses its existing disposition forms and co-chair rules for both. The diagram preserves the distinct Jira actions and screens even where Stoke groups several actions into one form. A PSS approval can have a separate Task linked to the proposal through `partOf`. Check each child's own state and history.

Both import modes use [the replay plan](../src/workflow/replay.ts). Replay submits each step through the proxy with import credentials. Bulk mode writes directly to HAPI and stores a single Task version alongside historical transition responses, comments and Provenance. To reconstruct an imported decision sequence, use those records. Counting Task versions alone can miss decisions.

For questions about voting, distinguish work group decisions on specification issues from [ballot records](ballot-evidence.md). For checks after seeding, see [workspace verification](workspace-build.md).

## Refresh the private tracker definitions

Run the community collector’s `jira:workflows` command for FHIR, CDA, BALDEF and BALLOT. Run `jira:download` for each required issue project. Keep the private database outside the web root. From Stoke, point `DB` at the community database and `HAPI` at a local FHIR base.

```sh
bun scripts/jira-diagrams.ts "$DB"
bun test src/workflow/jira-ballots.test.ts src/port/jiraExport.test.ts
bun scripts/check-jira-diagrams.ts "$DB" CDA BALDEF BALLOT
bun scripts/migrate-workflows.ts "$HAPI" --template=baldef
bun scripts/migrate-workflows.ts "$HAPI" --template=ballot
bun scripts/mirror-jira.ts "$HAPI" --db "$DB" --projects CDA,BALDEF,BALLOT --mode bulk --dry-run
```

Install the shared specification feedback workflow first on a new server. Review the dry-run differences before repeating the final command without `--dry-run`. Import the feedback trackers and definitions first or in the same run so ballot references can resolve. A matching final state does not guarantee every historical action was identifiable. To compare persisted Tasks with the source, use `STOKE_CHECK_FHIR="$HAPI" bun scripts/check-jira-diagrams.ts "$DB" CDA BALDEF BALLOT`. It checks keys, issue types, statuses, resolutions, mapped fields, submission parents and matched definition references. It skips the converted resolution description when comparing persisted markup. The release scope is separate from the local tracker list.
