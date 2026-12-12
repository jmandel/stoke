# Stoke design review — what exactly did we approve?

Discussion draft, 12 Dec 2026 · [Design space §§8–10](design-space.md) · main at `333daca`

**Keep pages, Tasks and form responses. Give people one New menu. Make the thing put to a vote reproducible.** I’d spend the next prototype on a secretary running a block vote and a reviewer reopening one issue a month later. That tests the most consequential part of the model without migrating a tracker.

## Start with the email

A chair circulates 20 issues in Zulip or email. Two are pulled on the call. One of the remaining 18 changes while the secretary records the result. The next morning the agenda query returns zero. What should the minutes say?

1. **Prepare.** Accept pasted keys, a selection or a query. Flag duplicates and unresolved keys. Keep the original link if available. Allow a chair to save the circulated set when known. If all we have is a link today, we cannot claim to know what it returned last week.
2. **Put the question.** Show additions, withdrawals and changed dispositions since circulation. Freeze the final 18 **before** the vote. Each row identifies the exact Task version and the disposition text and resolution being proposed. If the proposal changes, show the diff and confirm a new version. The common question can be “Adopt the dispositions as listed.”
3. **Record once.** Capture the deciding body, question, date, mover, seconder, tally and declared outcome, including failure or deferral. The minutes embed a reference. Copying, editing or republishing them cannot cast a vote. Record corrections explicitly and preserve the original.
4. **Apply separately.** Run ordinary authorized transitions against the frozen versions. Show 17 applied, one changed and awaiting review. Retrying skips successes by motion, target and intended step. A stale target needs review, never an automatic overwrite. A later reopen leaves the original vote intact.

**Why this distinction matters.** In the local Jira export, filter 23820 combines group, status and grouping. Resolving issues can itself empty that queue. Filter 13966 scopes by specification. Only 25 saved filters are visible in the export. Neither those filters nor the 2,217 issues carrying exactly `Block-Vote-1` tell us how many motions occurred, how large they were or what circulated elsewhere.

Among the 20 current FHIR-I issues containing `Block-Vote-6`, 17 share a vote date and tally across four resolutions (9, 5, 2, 1). That is a test case for mixed dispositions, insufficient evidence to merge historical votes. Preserve imported vote fields as reported. Link them to a common motion only with supporting evidence.

## How little needs to change?

- **Authors choose an intent** such as IG proposal, minutes or sign-up. Index buttons open the same choices with context filled in. Keep Pages, Issues and Forms for browsing. A form can start work, change it or simply collect answers.
- **Merge admin screens first.** Use the existing [tracker join](workflows.md) to edit fields, forms and workflow together. Show which other trackers share each definition. A tracker allocates keys and can contain several issue types. A form can have many versions. Merging them into one stored type would still require those distinctions.
- **Try one document view.** Render Task fields in the Create Questionnaire’s section order with headings and Markdown. Reuse its field bindings for draft edits and a same-state Edit transition where an audit reason matters. Keep presentation separate from conditional input logic so hidden questions cannot hide answered fields. Defer a layout language until a real proposal needs a different reading order.
- **Reuse Decide.** For a formal motion, adapt the [track decision workflow](../src/workflow/templates.ts) to a decision Task in the deciding space. Store the frozen rows in a versioned Prepare transition response, then have Decide cite that response. Its transition QuestionnaireResponse is the result that minutes and issue transitions cite. Keep ordinary informal decisions simple. This costs a Task per formal motion but supports pending, failed and withdrawn motions, even without minutes. Try repeating reference answers before adding List, a new Markdown command or a bulk operation. Test reverse lookup from a pulled, failed or unapplied issue. A response's subject points to the decision Task, so subject search alone misses individual targets.
- **Keep the existing indexes for now.** A mention, a vote and an open assignment answer different questions. An `involves` token loses that distinction. A stamped ancestor scope needs descendant updates on moves. Measure a slow queue first. Keep action lines and defer promotion until there is a rule for which checkbox or issue controls completion.

## Six story tests

These are proposed acceptance tests. The last column identifies work still needed, even where the original matrix gives full credit. Together the rows cover all 19 starred requirements.

| Story | What should work | What to build or verify |
|---|---|---|
| S1 Connectathon · R8, R23, R27 | Create a track from the event index. Enumerate track Groups by event, join home pages and show missing kickoff data. Keep sign-ups as responses and decisions as Tasks. | Reuse [typed template hints](page-blocks.md). Flag unknown keys. Give staff a separate acceptance step on a review Task focused on the track page. FMG reviews the later report with conditional FMM evidence. Test all 26 rows even with a missing label. |
| S2 IG proposal · R3, R7, R29, R31 | One readable Task with searchable sponsor and realm, live PSS link or missing marker, FMG notes and a vote against a specific revision. | Compare each co-author's edits against their base version and surface same-field conflicts. Enforce Draft and Revise rules on direct writes too. Show the approved text beside later changes. |
| S3 Minutes · R11, R16, R17, R19, R20, R21 | A group template brings in live agenda searches and open actions. Tick from Inbox. Record attendance by session, an explicit quorum declaration, motions and approval of the prior minutes version. | Keep attendance in a dedicated section with optional people references and guest names. Index unassigned actions in an explicit Actions section. Test carry-forward across template versions and oldest-first sorting by first appearance. |
| S4 Feedback · R1, R2, R12, R24, R35 | Keep shared workflows, per-WG queries, ballot views and transition answers. Run the 20 → 18 → 17 example, then publish and reopen. | Verify the same result from pasted keys and a query. Preserve the voted text, per-issue outcomes, actor and time through retries and reopen. |
| S5 PSS · R4 | Create one [child Task](https://hl7.org/fhir/R4/task-definitions.html#Task.partOf) per requested WG per round. Each appears in that WG's queue. | Freeze the requested roster and PSS revision. Retry without duplicates. Count opted out, disagreed and missing separately. A new round cannot inherit earlier agreement silently. |
| S6 Publication · R31, R35 | A publication Task cites earlier WG evidence, then FMG approval and the closed TSC vote. The WG vote can predate the request. | Verify the artifact and version cited. Freeze the electorate, window and counting rule. Enforce one effective answer per eligible voter at close. Test late edits, referral and notification delivery. |

## Where the current design overpromises

- **Authority crosses spaces.** [mayMake and checkDirectEdit](../src/workflow/server.ts) check local roles and locked fields. A sponsor's lead need not be an FMG approver. Name the deciding Group on the step, protect its roster and workflow settings, and require verified identity for binding decisions. [Open reads](security-model.md) also rule out private ballots for now. Keep restricted material out of previews, counts and caches.
- **A request is not a poll.** [server.ts](../server.ts) requires a Practitioner owner for a form request and closes it on completion. Use individual invitations if useful. Count eligible ballots independently. The same file deletes transition records with their issue. Protect cited decisions and target history from deletion. Pin approved minutes because `$tick` creates another published version, and preserve any live content relied on for approval.
- **Two denominators need care.** The earlier [action estimate](design-space.md#appendix-sources-and-queries) found a user mention on only 37% of likely actions. [Stoke](../src/blocks/checklist.ts) requires a resolved owner. Blanket indexing of checkboxes would pull attendance grids back in. For PSS, following exported parent `subtasks[].key` to children of type PSS Approval yields **699 of 735 across 138 parents**, median five. The remaining 36 are in Review with no such link. Flag them for reconciliation. Counting whatever children happen to exist can make an incomplete review look unanimous.

Evidence uses the Dec 12 read-only exports. For the vote check, select FHIR issues with exact array members `fhir-i` in `work_group` and `Block-Vote-6` in `grouping`, group by `vote_date` and `resolution_vote`, then count `resolution`. These are current field values. The export cannot establish the original circulated set.
