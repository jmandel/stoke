# Responsible groups in the preview workflows

A converted Task has one tracker and **zero or one responsible Organization**. The individual assignee lives in `Task.owner`. Neither a home space nor an assignee determines group responsibility. [Standalone filing](../src/engine/service/intake.ts) leaves both assignments empty. The [earlier public inventory](community-model.md#migration-evidence) found blank Work Group values on 649 FHIR and 45 CDA issues and **no populated values** on the other five Jira trackers.

## Tracker comparison

Counts are public issue keys in the [R135 stage](stoke-delivery.md#r135--public-issue-coverage-and-filing). The workflow column uses the [Jira diagrams](../src/workflow/jira-diagrams.json), [recorded status changes](../src/workflow/counts.json) and [type-specific templates](../src/workflow/hl7.ts). These sources cover different snapshots.

| Tracker | Public keys | Jira workflow evidence | Converted workflow and first assignment |
| --- | ---: | --- | --- |
| FHIR | 53,325 | Submitted → Triaged. In 18,949 of 31,742 such changes, a blank Work Group was filled in the same event. | File unassigned. Route separately or assign during Triage. |
| CDA | 2,213 | Same feedback graph. 967 of 2,005 such changes filled a blank Work Group. | Same rule as FHIR, with separate tracker permissions. |
| HTA | 166 | Submitted → In Progress occurred 96 times, Submitted → Triaged 14 times. | File in Submitted. No established group requirement at either move. |
| UP | 786 | Environment Setup → Proposal Draft. From Submitted, 508 moves to Content Check and four to Triaged. | File in Environment Setup. No established group requirement. |
| PSS | 1,087 | Proposals and scopes start in Draft. Approvals and normative notifications start in Review. | Standalone filing covers Draft types. A [review child](design-space.md#s5-pss-review-by-work-groups) records a separate response. Its reviewing group does not assign the parent. |
| BALDEF | 456 | Definition starts in Draft and can open into In Progress. | No standalone filing or feedback triage. |
| BALLOT | 103,222 | Submission starts in Draft. A child vote starts in Balloted. | No standalone filing or feedback triage. [Ballot participation](ballot-evidence.md) has separate evidence. |

[REQUEST and FMG](community-full-rehearsal.md#homes-and-tracker-policy-coverage) fall outside this seven-project comparison. REQUEST offers standalone filing. FMG requires a page. The [scoped decision handler](../src/workflow/server.ts) supports only the shared FHIR and CDA feedback workflow. Importing other histories or opening a filing form establishes no status-change support.

## When responsibility first applies

The sampled Jira Triage screen for both projects (action 2, `observedForms[7]`) marks Specification required and Work Group (`customfield_11400`) optional. Propose Disposition also marks Work Group optional. [Screen metadata](ballot-evidence.md#read-field-requirements) cannot establish all Jira validators. The [same-event counts](workflows.md#community-issues-in-the-scoped-service) show that assignment at triage was common.

Stoke applies a stricter rule. On unassigned feedback, [Triage requires one offered group](../src/workflow/community-decision.test.ts). It preserves an existing group. Every other scoped feedback decision requires a group beforehand. Jira histories include direct moves from Submitted to Waiting for Input, Duplicate and both resolved states. The counts omit group timing. In Stoke, use `reassign-unit` first to preserve Submitted on those paths. An [authorized edit](../src/community/authority.ts) can change details without assigning a group.

## Review the active permissions

In the account menu, open **Tracker rules**, select a tracker and expand an action. The URL keeps the tracker and action. The [FHIR report](../src/engine/service/trackerRules.ts) reads the same policy definitions, appointments, group eligibility and first-assignment checks used by the native service. The report is time-stamped. Refresh after a change. A space manager alone cannot read the report.

The [simulation configuration](../deploy/preview-trackers.json) lets any active participant file on the six standalone trackers. For FHIR and CDA, any current verified chair of an eligible group on that tracker may route or triage an issue. The responsible group’s current chairs may edit and make subsequent decisions. A person can hold offices in more than one group. An issue may remain unassigned after filing. A destination with no verified chair can still receive an issue, but its chair-only actions will remain unavailable until an appointment is verified or the issue moves.

Use the [simulation installer](engine-preview-reset.md#install-the-simulation-tracker-rules) for the two sites. The synthetic test below checks the narrower case of a single destination and a named editor.

## Release checks

* **First assignment needs separate provisioning.** The [fixture grants](../scripts/engine-preview-grants.ts) cover filing and FHIR editing. The optional `--test-chair` argument adds a dated test appointment and both rules for first assignment on FHIR and CDA. Verify tracker access, a current verified chair, routing with `any-eligible-chair` and triage enabled, and an independent triage permission with an eligible destination in common. The [isolated browser journey](engine-preview-reset.md#test-filing-without-a-full-rebuild) has exercised both trackers with imported forms and one synthetic committee. Verify both feedback trackers with the intended site grants before claiming this path works.
* **Check assignment separately from status.** The [issue view](../client/issues/ResponsibleGroup.tsx) and [agent instructions](../src/agent/reassignment.ts) use “No responsible group” even for completed feedback and ballot votes. The [tracker queue](../client/issues/query.ts) keeps the existing bookmark query. `triage = true` finds Community issues without a group. The separate `done = false` clause restricts results to open issues. Neither clause establishes a pending Triage step or authority to perform it.
