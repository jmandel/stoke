# Stoke workspace build

Development branch `stoke/workspace` from `79f2f79`. The [PRD](stoke-prd.md) defines acceptance. Imported data and participant changes stay in an independent disposable instance. No changes to official systems.

## Integration and release checks

The [integration results](#clean-rebuild-and-history) cover the four reference environments in PRD §11. The shared demo stays available during rehearsal. Treat this as a disposable evaluation copy. No production migration or claims about official voting rights.

1. **Rehearse the actual jobs.** Run `scripts/check-journeys.sh` against port 18879. Check the navigator, bulk disposition and reopening, FHIR-I co-editing and agent access, attendance, revisions and votes in FMG, cross-group PSS replies, ballot eligibility, and Connectathon publication and sign-ups. Repair failures and rerun. Keep fixture writes off the shared demo.
2. **Verify the build from an empty store.** Rebuild the isolated rehearsal instance, inspect the seed summary, repeat the source and privacy checks, and rerun journeys on the resulting copy. Verify interruption reporting and compare refresh behavior on a changed local record. Record which source versions, attachments and relationships cannot be recovered.
3. **Check quality across features.** Retest the page tree and long queries at phone and desktop sizes. Inspect difficult imported pages and editor round trips, permissions, attribution and the limits of source links. [WGM load testing](wgm-traffic.md) proceeds independently. Track slow saves and queueing alongside throughput.
4. **Final UX review and handoff.** Inspect desktop and phone layouts in both themes after integration. Include keyboard and touch targets, stable dialogs, reader selection, avatar proportions, no-data states and recovery. Publish reproducible local commands, measured results and unresolved gaps. Check the running shared demo after updating it.

## Milestones and evidence

- [x] Test [group-owned working group meeting attendance](confluence-behavior-audit.md#1-make-an-attendance-list-work-in-two-directions) from weekly and per-session minutes, including a participant splitting one quarter across groups and a scoped agent correcting attendance concurrently with a recorder.

- [x] Agenda reports preserve label, branch and space scopes. `scripts/port-confluence.ts --refresh-action-reports` updates only report blocks on unedited imports. Run `python3 scripts/check-action-reports.py` on rehearsal or add `--demo` for the shared instance. Independent source selection matched 38 live reports across 33 pages on both instances (317 rows in rehearsal and 315 on the shared demo at verification). Three reports need missing task creation dates and one needs an absent space. Chromium checked scoped and unavailable reports at 320, 390 and 1366 px. Branches over 100 pages or 12 levels require narrower filters.

- [x] Dedicated worktree, isolated Compose project and loopback HAPI on 8196. PRD and supporting design notes committed on branch.
- [x] Repeatable fresh seed and reset for FHIR-I, FMG, Connectathon 44, FHIR and other available Jira projects. Compare actual counts, references and history, verify restrictions and document losses.
- [x] Personal entry point, space directory, contextual tree, searchable tracker directory under Issues, cross-scope navigation, FHIR-backed pins and consistent shell. Test on desktop and mobile.
- [x] Issue navigator with composable facets, textual queries, selection, history, bulk actions and saved searches. Run real triage end to end.
- [x] Collaborative graphical publishing with structured blocks, attachments, co-edit verification, draft recovery, version comparison and restore. Test two people and an agent.
- [x] Template-driven minutes, freeform content, action follow-up and fixed or live issue agendas. Test in parallel tabs.
- [x] Exercise separate FMG decisions on two IG proposal revisions and independent PSS group replies.
- [x] Publication beyond FMG referral and simulated TSC polling. Verify the call, publication and failed vote paths.
- [x] Verified in Chromium on Connectathon 44. A new track page appears in the directory on publication. Editing it again preserves sign-up. A freeform sibling page stays outside the directory.
- [x] Periodic ballot overlay and independent submission records. Exercise registered and unregistered voters, close, disposition, withdrawal and at-close evidence.
- [x] Agent handoff across new routes, scoped writes, negative permission tests and verification through FHIR. Isolate outbound effects.
- [x] Independent quality pass on imported content, responsive design, accessibility, data integrity, runtime and documentation. Record actual measured evidence before completion.
- [x] Final UX audit after feature integration. Walk the site on desktop and phone, including light and dark themes, touch, keyboard, loading, empty, error and long-content states. Inspect the actual screens alongside the measurements. Check proportions of photos, initials, icons, control spacing, text wrapping, overflow, focus, scrolling, jumpiness and input latency. Exercise Home, search, spaces, page trees, wiki reading and writing, comments, issue tables and detail, workflow forms, reviews, events, ballots and agent access. Rerun affected journeys after fixes and record remaining device gaps.

## Attendance in minutes

Use **Insert → Attendance** on any page. Standard minutes already include one. Tap a name to edit the role, times and notes. Check to mark present, or pick partial, absent or regrets. Unmarked remains distinct from absent. The recorder enters the quorum rule and decision. A count of attendees alone cannot establish quorum. Names are snapshots, with directory suggestions and free entry. The versioned Composition carries the full block in Markdown, documented in the page syntax guide. Editing a roster stages changes until Update. Concurrent changes to the same block require reopening it.

The next standard minutes reuse the prior roster when there is exactly one, omitting guests, marks, notes and the decision. A group template uses its own roster and rule. Existing imported tables are preserved. In the read-only export, 389 of 390 FMG pages with “minutes” in the title mention quorum, compared with 19 of 1,277 in FHIR-I. No automatic conversion or group-specific voting rule is applied.

Run `node scripts/check-attendance.cjs` on the rehearsal instance. Chromium exercises a mobile roll call, publish and reload, reader widths from 320 to 1366 pixels, next week's reset, a stale concurrent edit, and inserting and previewing a roster on a blank page.

## Requests in Inbox

Open **Inbox → Requests**. For me and Sent by me show personal form requests and PSS approvals with an explicit assignee or sender. Include completed to reach the response or decision. Work groups lists open PSS approvals even without an individual assignee. The recipient filter is linkable. The queue subscribes to issue changes and links to the original Task and workflow. It does not give the viewer a new role.

All 735 imported PSS approval Tasks in the seed use the fallback Jira space. Of these, 44 are in Review and none of those 44 has an assignee. The group queue labels these as Group unspecified. The importer cannot infer a recipient from the presence of sponsor fields. It also cannot establish that a Jira reporter sent a formal round. Native rounds carry the roster, specific question and submitted Task revision. The parent shows missing responses. Both PSS rounds and form requests allow an optional calendar deadline in Task.restriction.period.end.

On the rehearsal server, run `node scripts/check-review.cjs --rehearsal` and `node scripts/check-form-inbox.cjs`. The first exercises live group and sender views, two rounds, independent replies, version guards and different deadlines. The second sends a form to a different account, submits from Inbox and verifies that the owner can navigate to that exact response. It leaves the answered request on the rehearsal instance. Chromium on loopback and the tailnet displayed all 44 unmapped approvals across six viewport widths from 320 to 1366 pixels. Requests expressed only in free text, including the FHIR Waiting for Input note, still lack a structured addressee.

## Mentions in Inbox

Open Mentions from Home or Inbox. Use @ and part of a name in issue or wiki comments, then tap a person or use the arrow keys and Enter or Tab. The editor inserts a login or Practitioner id. Posted comments link the matched recipients to their profiles. The parser accepts complete FHIR ids, including imported ids longer than the old 39-character limit.

The view reads current Communication recipients with the parent Task or Composition included, plus published pages indexed by Composition?mentioned. It follows changes through the existing live subscription. Removing a mention removes the row. This is a view of current references, with no read receipts or outbound delivery. Imported comment text without recipient references does not trigger retrospective notifications.

Run `node scripts/check-mentions.cjs` with the rehearsal server on 18879. It uses two accounts to verify issue and page comments, live edits, published page mentions, keyboard and touch selection, and direct links at narrow widths.

## Issue comment revisions

Edit in place while keeping a separate new-comment draft. Switching between Discussion and History preserves both during the visit. Open Edited to compare revisions. A competing save retains the draft and requires reviewing the intervening change before replacing it. This uses the original Communication, its version guard and server-side sender check. Jira supplied only the imported comment body, so earlier edits in Jira cannot be reconstructed.

On the rehearsal instance, `node scripts/check-issue-comments.cjs` holds a write while a second tab saves, verifies the rejected stale edit and the author's retry, then reads three versions with another account that cannot edit. An unbounded HAPI history request returned only versions 3 and 2 immediately after the retry. The shared history reader for issues, comments and pages now uses the same lower bound that returned all three. Word-level comparisons reuse the wiki display. Very large comparisons fall back to showing both texts.

## Following issues

Use the eye beside the issue key to follow it. Inbox shows the latest 20 followed issues by modification time and links to the full issue query. The query contains explicit keys, so sharing that link shares the list. This is a live list, with no unread markers or outbound notifications. Each follow uses one of the existing 250 preference slots in the user's FHIR Basic. All 55,308 Jira search records have only isWatching, self and watchCount under watches. Those fields cannot identify the individual watchers. Each person starts with their own empty list.

Run `node scripts/check-follow.cjs` on the rehearsal instance. It follows FHIR-3002, opens the issue from Inbox, checks a second account, then unfollows as the original user.

## Discussion on published pages

On desktop, select published text in the reader or editor and choose **Comment** or press Ctrl+Alt+M. An editor comment appears on the published page immediately. Draft-only text is ineligible. The editor matches against published Markdown and derives context from that revision. Some formatted selections will only match in the reader. CodeMirror renders a window of a long page, so the editor reports anchors outside the visible text separately.

On touch devices, selecting text leaves browser copy and lookup controls alone. Tap a highlighted passage to open a thread and reply beneath it. Open Comments for the full discussion or a page-level comment. New inline threads require a non-touch device. Chromium touch emulation checks the absence of the floating selection control and the tap and reply path. Native Android menus and keyboard behavior need separate device testing.

Each new anchored Communication carries the exact quote, nearby text and published Composition version URI. Replies reference the root through `inResponseTo`. Resolution and reopening are attributed messages. The discussion remains accessible from `/pages/<id>?comment=<message id>` when a passage changes. Version links show current discussion against a historical page, with editing disabled. Text inside a changing query result is excluded.

- Run `node scripts/check-threads.cjs` for two-account desktop and phone coverage of selection, replies, resolution, reopening, deleted text and returning to the cited edition.
- Run `bun scripts/check-imported-threads.ts <port directory> <written report>` with `STOKE_REHEARSAL=1` for rehearsal or unset for the local demo. Both HAPI instances retained 1,360 Communications on 443 pages, including 369 replies and 434 original selections. Confluence marked 123 inline threads resolved and 62 detached. The raw marker lookup recovered context for 346 selections. The importer reads only matching comment IDs and page IDs from the raw database.
- Run `node scripts/check-thread-placement.cjs <written report> <port directory>` against the local demo to measure visible passage links in Chromium. Across 127 pages, matching improved from 195 to 312 of 434 after using the marker IDs and whitespace normalization. The remaining 122 include 62 detached at source and 60 without a clear match. The check counts available highlights and does not establish that each one is semantically correct.

## Page organization

Run `bun scripts/check-agent-pages.ts` against the local demo to follow the live agent guide through the Connectathon 44 directory, participation forms and response searches for 26 imported track pages.

Use **Move, copy or archive page** in a published page’s toolbar. Choose a destination space and parent. Within a space a single transaction updates the root page and its draft, plus positions for any affected siblings. Across spaces the review includes hidden children and open drafts. Confirmation rechecks the affected versions and title warnings, then changes the subject on the whole branch in one HAPI transaction. Children retain their existing parent references. Editorial dates and bylines stay intact. The move has its own Provenance. A position before a sibling or at the end may require numbering previously alphabetical siblings. The preview shows how many. An agent needs permission for every affected page. The `pages` section of the agent guide documents `Composition/<id>/$move`.

Copy starts a separate shared draft of the published title and Markdown sections in any destination space. The preview flags ambiguous or missing local wiki links, changed title matches and original binary references. It does not clone a process, transfer signups, duplicate files or copy the discussion. The demo has open reads and no parent-specific access inheritance. The move review explains the actual access model and flags references that may resolve differently after a later edit. A space-scoped token cannot transfer pages between spaces. The importers preserve transferred pages unless overwrite is selected.

Archive marks each published Composition in a branch with the archived category and an archive-root reference. Its existing links, draft, date and authors remain. Restore from **Archived pages** in the space. Restore the parent first if separate branches were archived at different times. Each operation checks the root version, reviewed count and authorization, then writes one version-guarded FHIR transaction. The placement check exercises the archive browser, separate child archives, search exclusion and editing a draft during archival.

Run `node scripts/check-placement.cjs`. Chromium moves a disposable FHIR-I branch during editing, republishes the draft, reorders siblings, checks that parent deletion fails, and copies the page to FMG at phone width. It also moves a branch to FMG, tests both one-space token denials and stale previews, and publishes from a still-open child editor. Two simultaneous requests try to make each page the other's parent. Only one can succeed. Tree-edge checks assume one proxy for this local HAPI instance.

## Working rules

Preserve working behavior and reusable primitives while redesigning interactions. Keep FHIR R4 authoritative. Use the existing shared document and presence transport. Separate import limitations from missing product features. Keep snapshots, derived data, browser captures and logs in the private scratch directory, outside Git. Never put source credentials or raw user data in the repo.

## Connectathon identity and current evidence

The acceptance step in the earlier design-space story S1 was hypothetical. Josh clarified that leads publish pages and FMG can leave or remove them. Keep the normal page controls. No acceptance status, FMG review queue or report-out form is required. Treat a narrative in a design story as a hypothesis until an actual process or explicit product decision supports enforcing it.

The 26 source track page IDs all have parent 498537691 in the FHIR space. The event and tracks use Composition/cf-<source ID>. The supplemental imaging example is opt-in. A track has a normal tree parent and an independent reference to its event. The event reference groups tracks and sign-ups. Publishing a track creates no review request. Report-outs can live on the track, on a sibling page or in shared event notes. Moving a page does not enroll it in a different event. Its sign-ups are QuestionnaireResponses with that Composition as subject. Each form stays in the host space. The index uses `count(responses where page = row)` and groups a batched FHIR search by subject. Track leads are Practitioner references. There is no space key per track. An independent tracker can still serve work on a track.

- Import validated 60 pages, Questionnaires and responses with zero HAPI errors after defining track-event and track-lead on Composition. The default seed has 26 source tracks. The extra example track and four example sign-ups were removed from the demo. The first test load used the legacy importer, so 28 legacy Groups in the development instance have been marked inactive and their space keys removed. A new seed omits those Groups entirely.
- The local browser tests have exercised two people editing different cells and retaining remote changes through undo, publishing and restoring versions, and two transitions on a real imported FHIR issue. The export includes ballot keys on 8,592 issues but lacks the individual BALLOT records. The UI links to the source ballot and the matching feedback.

## Current integration checks

See [workspace architecture](workspace-architecture.md) for the boundaries between FHIR, the proxy and the browser. The demo is served by `scripts/workspace.sh serve` after `up` and `seed`. Use `refresh` for a merge and `check` for a read-only audit. Stop the proxy and use `reseed` to discard local data and rebuild. See the [demo instructions](../README.md).

- Restored 715 PSS child links (699 approvals and 16 normative notifications) to 139 parents. The repeat pass made no changes. Assignments, proposals and approvals retain their own workflows. The Inbox is a view.
- The HAPI paging probe returned 55,310 unique Tasks across 56 pages and 103,922 Communications across 104 pages on the populated demo. These include local test edits. The source import itself contains 55,308 Jira issues.
- Chromium layout checks at 1366 and 390 pixels cover the global input, account chooser, space directory, agent access, workflow states, matrix and conditional disposition fields. The desktop check also filters the FHIR-I tree. The tests use GET requests only.
- Run `CONNECTATHON_DATA="$HOME/hobby/jirafhir/data/connectathon" CONNECTATHON_FHIR=http://127.0.0.1:8196/fhir bun test src client` to include the local source extracts and HAPI validation tests.
- Remaining gaps include the missing ballot records, incomplete Confluence conversion and unavailable original attachment bytes. Review and publication processes need source-by-source validation. The demo makes no claim to implement HL7 membership policy.

The replay uses a later resolution change from an empty value as evidence for a missing resolution clear on reopen. This restored five transition records across FHIR-24845 and FHIR-29877. The full audit matched the source statuses and dispositions for all 55,308 issues, using the initial Task version for one locally edited issue.

### Linked issues and PSS

- Chromium created an issue from version 1 of a disposable FHIR-I page with FMG responsible, published a revised draft, moved the issue to In Progress and reopened version 1 from the revised page's linked issues at 390 pixels. The proxy refused an edit dropping the submission. The test used the basic REQUEST workflow to exercise the link. This is not an FMG approval.
- PSS replay now chooses transitions by issue type. All 1,087 source histories reached the expected final state. The issue detail shows linked requests and distinguishes an approval from a notification. The source does not prove a common review round.
- Imported minutes recognition matched 1,120 pages using same-space templates. Local checks covered fixed issues, live agendas, two editors completing and publishing an action, and opening a separate navigator. The saved-view picker used a fixture.

## Seven-space import and FMG review

The read-only audit found all 8,048 expected pages under the correct space and verified parent links within the imported set. All 26 original tracks have event references. The source comparison found all 55,308 issues with one local status or disposition change. All 715 expected PSS child links matched, without any conflicting parent.

The converter graded 838 pages exact, 5,355 approximate and 1,855 lossy. It processed 28 templates and 1,360 comments. No original image bytes were present. Of 7,024 referenced issue keys, 6,914 resolved. Of 537 Jira tables, 129 translated exactly, 40 approximately and 368 remain unsupported. These are converter grades, not a visual or editorial audit.

[FMG source cases](fmg-evidence.md) inform the demo workflow in `src/workflow/fmg.ts`. FMG is a new Stoke tracker attached to the FMG space. Keep it separate from PSS and from the historical approvals log. The workflow captures an FMG decision, any conditions, confirmation of follow-up and the handoff of a publication request to TSC. Returning a submission ends that request. A revised submission receives its own key and points to its own version. The source does not supply authoritative role lists. The local build allows signed-in users to record outcomes. The person entering minutes is distinct from the body voting. No messages go to FMG, TSC or publication staff.

Run `node scripts/check-submission.cjs --fmg` with playwright-core on NODE_PATH. It verifies the queue from the proposal index, checks the submitted title and revision, returns an earlier revision and approves a later one. It also creates a publication request from a published page in Chromium. It exercises conditions, referral, a timed e-vote with two accounts, changing a vote, call discussion, staff handoff, release and a separate failed poll. A missing submission or an attempt to reclassify an approval must fail. Test pages and Tasks are deleted. Like `node scripts/check-review.cjs` for PSS rounds, this consumes issue numbers and leaves audit records.

The demo uses the October 20 TSC case as one example. Any signed-in demo account may participate. The deadline is a FHIR dateTime. Each vote is an ordinary same-state workflow transition with a named QuestionnaireResponse. Earlier answers remain in history. The tally displays the latest choice per person and counts unexplained negatives as abstentions for this example. An explicit recorded outcome or referral to discussion ends voting. No automatic quorum or passage threshold is assumed. Staff handoff records who was notified outside Stoke. The release step records a URL and publication date. The simulation does not reconstruct plugin data or verify official membership.

The rehearsal began before these new transition definitions were added. For a disposable demo with older shipped FMG definitions, run `bun scripts/migrate-workflows.ts http://127.0.0.1:8196/fhir --template=fmg --update-templates` and restart its proxy. This updates definitions and versions changed forms, preserving existing submission history. Fresh seeds install the current definitions.


### Tables in imported pages

A structural scan of the seven-space snapshot found tables on 5,305 of 8,048 pages. Only 322 pages had tables inside tables. Of 664 child tables, 391 had a Confluence details macro among their ancestors. The CDS space accounted for 113 pages with nesting, of which 109 shared just three parents. This pattern is concentrated enough to address through import and template design. Keep ordinary grids easy to author. Prefer properties for key/value records, sections for independent grids and row-local controls for work that belongs to a row.

The converter keeps child tables as separate Markdown grids. Checkboxes stay inside cells. The full demo and rehearsal imports both graded 838 pages exact, 5,572 approximate and 1,638 lossy. These grades describe conversion before the dedicated Connectathon importer takes precedence. The track importer uses the optional `--layout-dir` supplied by the workspace seed. It restores task grids only where the entire visible table matches the sanitized field suffix ignoring whitespace, with no source URLs, IDs or formatting attributes copied from the grid.

- `node scripts/check-coedit.cjs` also pastes a nested HTML grid into a shared page, verifies two grids on both clients, reads the published Markdown from HAPI, follows the caption link after reload and reopens Write. On the existing eight-grid import, Chromium found eight working targets at 1366 and 390 px. Context labels apply on the next import.
- `bun scripts/check-imported-tables.ts /path/to/written-report.json` reads the stored Compositions. Set `STOKE_REHEARSAL=1` for the isolated database. Both runs found 289 separate child grids and 316 in-cell checkboxes on 264 affected pages with no structural shortfalls. The check does not prove every label or state is correct.
- `node scripts/check-track-grid.cjs` opens cf-504660034 in the reader and graphical editor at 1,366 px and 390 px. It checks 38 rows, 13 columns, 35 checkboxes, local scrolling and a stable first column.
- `node scripts/check-cell-actions.cjs` creates a disposable page and assigns someone beyond the first 2,000 people. Ticking the published action must update the open draft and FHIR search index. The test adds another checkbox in the editor, splits and rejoins lines, then verifies the published row. Repeated identical action descriptions remain editable in the grid. The proxy refuses ambiguous ticks from a published copy.

### Imported live lists

Page 441520961 in CDS uses Jira filter 14287 inside a table cell. The converter moves live lists out of the cell to keep them executable, with a numbered reference in the original location. The import report compares translated queries with the live blocks parsed back from the Composition and records pages exceeding the display limit. It cannot verify the correctness of the results by counting blocks.

Run `node scripts/check-imported-list.cjs` with playwright-core on NODE_PATH against the local demo. It compares the UP issue keys returned on the page and in the navigator against the Jira snapshot. Both views returned the same three keys. For demos created before the UP field was imported, run `bun scripts/backfill-up-voter.ts` to preview and add `--apply` before refresh. The demo added 186 values and a field definition. The second pass required zero writes.

### What issue History shows

Bulk import stores the current Task and a separate QuestionnaireResponse for each workflow step. One Task version can have many steps. History now reads the records individually, marks reconstructed steps and preserves the original change when the workflow could not represent it at the source timestamp. Jira link additions and removals appear separately. See [ballot evidence](ballot-evidence.md) for the limits of those records.

- The second conversion pass recovered 169 of 537 Jira tables as executable issue lists. All 169 parsed back from their Compositions and fell within the reading view's list limit. This count measures representation. The comparison on page 441520961 also tests the returned issue keys.
- Of 134,380 source changes between different status labels, 103 lacked an exact destination and timestamp in the transition responses. The replay reached 87 of those destinations a few milliseconds later within a sequence of steps. The other 16 include migration between workflows. All 103 originals are retained as source Provenance. They do not grant new transitions.
- The verification script `bun scripts/check-jira-history.ts` independently compares creation timestamps, comment counts per issue and instant, and status destinations per issue and instant. It does not compare comment text, complete author identities or every custom field edit.
- Run `node scripts/check-issue-history.cjs` with playwright-core on NODE_PATH. FHIR-35153 exercises five steps and 40 ballot link events on desktop and mobile. FHIR-26198 exercises a reconstructed path and FHIR-25281 includes a state outside today's FHIR workflow.


## Local ballot exercise and reset verification

The [ballot evidence](ballot-evidence.md) separates historical links from simulation rules. Issues → BALLOT is the entry point. A tagged Questionnaire defines a round. Each member has a QuestionnaireResponse, with a separate frozen response at close. A close captures each cited Task revision. Later work group transitions change the choices available for removing a negative. They never change a member's vote.

Run `node scripts/check-ballot.cjs` with Playwright Core and Chromium on the local demo. The test creates a temporary round and a copy of a feedback Task, signs up a member at mobile width, rejects an unregistered vote and direct response edit, uses a round-scoped token, checks Device and Practitioner attribution and rejects stale submission versions. It then verifies independent positions, close, work group resolution, withdrawal, retraction and finalization. The token is revoked. The demo round remains at registration. The seven-day period and coordinator controls belong to the exercise. No official roster, result, certification or recirculation is inferred from Jira.

The complete isolated `scripts/workspace.sh --rehearsal reseed` ran in 27m53s and exited successfully. It checked 55,308 issues, 8,048 pages, 26 track associations, 715 PSS child links and 44,719 ballot link changes. The independent `STOKE_REHEARSAL=1 bun scripts/check-jira-history.ts` scan matched creation times, 103,691 comment timestamps and 134,380 status changes, including 103 supplemental source moves. FMG definition updates and the table conversion below ran as subsequent updates on this same instance.

## Shared draft recovery

Run `node scripts/check-coedit.cjs` with Chromium and Playwright Core against the local demo. Two independent browser contexts edit a disposable page. One goes offline and leaves before reconnecting, while the other saves a later change. The returning editor reviews the proposed merge. A further peer edit invalidates that preview. After refresh and merge the test reads the published Composition and compares the complete Markdown. This covers separate edits in two paragraphs. Overlapping edits still deserve human review.

## Issue search and export checks

- `node scripts/check-find.cjs` samples five queries five times in Chromium after the FHIR-I tree loads. With a freshly restarted Bun proxy and running HAPI, p95 was 55 ms to the first suggestion and 307 ms to settled results. These queries have local candidates. This measures DOM availability on animation frames, not network-only searches or physical display latency. It also checks keyboard selection during a delayed response.
- `node scripts/check-triage.cjs` exercises keyboard selection, transactional bulk editing, proposal, vote, application, publication and reopening on two disposable copies of imported tasks. It checks that reopening clears the current decision and retains the vote in history.
- `node scripts/check-search.cjs` creates a temporary shared filter and a FHIR-I page on the local demo. It opens the saved view, applies a work group facet to a mixed OR query, checks the agent prompt against each native FHIR branch, and compares the full CSV with the ordered keys. It verifies both the wiki and Composition/$render up to the 200-row display limit and reopens the full navigator. The last run found 462 matches. The simple two-status version returned 464.
- `node scripts/check-wide-search.cjs` checks the native two-status search beyond row 1,000. It then loads all matches for a cross-field OR, compares the CSV with independent native searches and verifies a deep page against the corresponding CSV slice. The last run returned 5,505 unique keys. The exact count took 2.2 seconds while the rehearsal was importing. Counts and timings depend on the local instance.

### Capturing issues in minutes

Select rows in Issues and choose **Copy snapshot**. Paste into Write at the end of a paragraph or on a blank line. The table records the selected revisions with the displayed columns, and remains ordinary editable page content. Each link identifies a specific FHIR Task version. The read-only view shows fields from that Task. People and tracker labels use today's directory. Discussion, attachments and workflow actions are available on the current issue. The pasted text can be edited, so follow the revision link to check the source. Like any pasted text it takes on the destination page's visibility.

- `node scripts/check-triage.cjs` captures two selected rows, changes them, processes a vote through reopening, checks both the frozen and current links at 1420 and 390 px and rejects a mismatched key.
- `node scripts/check-coedit.cjs` pastes a revision table alongside nested HTML, checks both editors, publishes, reads the exact Markdown from HAPI and verifies the published link after reload.

### Saved views and live page lists

Home and Issues use `/issues?view=<id>` for named views. Saving changes uses the owner's Basic version with If-Match. Editing the query creates a local variation. Copying that search link shares its expression and columns. Retiring a view preserves the resource, removes it from discovery and gives linked pages a retirement notice. Demo views are shared with all readers.

An issues block containing `follow Basic/<id>` uses the current view when the list loads. Additional conditions narrow the list. A local order or column selection overrides the inherited choice. The alternative is to copy the expression into the page. Both options evaluate currentUser() as the reader. The agent guide covers this in pages-syntax.

`node scripts/check-search.cjs` compares the saved OR search, agent request, CSV, wiki, $render and Open all. It then changes the shared view to one row and checks the copied query, outdated edit and retirement paths.

### Optional tailnet demo access

On this demo host, `tailscale serve --bg --https=8798 http://127.0.0.1:8798` publishes the workspace only within the tailnet. Use a free Serve port. Restart `scripts/workspace.sh serve` after adding or removing the route. The script recognizes the existing HTTPS proxy in Tailscale Serve status. It leaves both Bun and HAPI on loopback. To remove this route run `tailscale serve --https=8798 off`.

The shared instance uses the prebuilt browser bundle, so restart Bun after code changes. Both addresses reach the same FHIR data and live editing process. Agent docs and cached FHIR links use the requested configured address. Browser storage stays separate per origin. Anyone with access to the demo can use its account chooser and edit data.

### Reviewing a batch

Run `node scripts/check-triage.cjs --batch` against the local demo. Two disposable FHIR issues exercise withdrawal, restoration, a stale revision, a simulated failure on the second save and a retry. The script verifies that preview wrote no answers or Task revisions and that each issue finished with exactly one transition record. `Task/<id>/$validate-transition` prepares and checks the same transaction as submission without sending it to HAPI. The check does not reserve issues. Each actual transition uses its own If-Match and transaction. Withdrawing an item here removes it from the pending batch only.

### Issue creation and retries

The browser gives an open Create form one random requestId. Agents can send the same parameter to Task/$create. The immutable creation QuestionnaireResponse uses a deterministic logical id scoped to the person, agent device and request. Its identifier holds a digest of the submitted answers and target. After a lost response the proxy checks this receipt in HAPI. An identical retry returns the existing Task and changed answers produce a conflict. Leaving the form and starting again gives a new requestId. The existing multi-recipient PSS operation uses its own review round identity.

Run `scripts/workspace.sh --rehearsal serve` and then `node scripts/check-create.cjs`. The probe advances the isolated PSS tracker once and deletes the test issue. Four concurrent submissions and a lost browser response produced one Task, one QuestionnaireResponse and one Provenance targeting them. HAPI on 8197 enforced If-Match W/"0" on a new receipt PUT. A separate disposable probe showed that ifNoneMatch "*" alone allowed overwriting an existing resource in a transaction. Retest this HAPI behavior when changing servers.

### UX audit evidence so far

- `node scripts/check-proportions.cjs` measures avatar frames, loaded avatar images, Lucide icons and horizontal overflow in Chromium at 320, 390, 575, 768 and 1366 pixels. It checks FHIR-3002, the FHIR register and discussion on page 144967060. Before correction all 30 comment avatars on the issue stretched at 390 pixels and two breadcrumb icons on the wiki measured 13 by 16. After correction all 15 route and width combinations passed. A separate dark-mode touch viewport on the tailnet measured a 22 by 22 pixel discussion avatar.
- This check only covers geometry in those three views. The final UX audit above remains open.

### Minutes as working records

A minute-taker marks attendance directly in the draft. The table uses the same renderer for authoring and reading. **Edit attendance** changes participants, roles, notes and the chair's quorum determination. New names default to guest. The next weekly page carries forward the standing roster with marks cleared. Historical imports stay as written.

- Follow the draft Composition's section.entry to the in-progress QuestionnaireResponse. Use Questionnaire/stoke-attendance-v1 for the item definitions. A draft-scoped agent can PUT the response with its own If-Match. An ordinary form token has no authority over meeting minutes.
- Stoke writes the response and the collaborative text projection in a single HAPI transaction. Either side can trigger the write. Provenance records the actor. Always rediscover the reference after changing the structure of the page. Removed rolls and prior snapshots can still exist in FHIR and a search by subject alone does not identify the active roll.
- Publication links a completed, immutable response. Unchanged rolls can share the same snapshot between publications. Prior publications retain their own attendance and motion text. Earlier pages gain response links when saved through the proxy.
- Meeting capacity is historical context. Work group participation, dated co-chair terms and closed FMG and TSC membership need separate sources. No verified roster, Zoom connection or automated eligibility determination is implied.
- A motion records a question, outcome, optional tally and explicit included and withdrawn issues. The resolution form can check a published motion link and import vote details with a citation. A user still decides and submits the resolution through its workflow.

Run `node scripts/check-attendance.cjs` and `node scripts/check-triage.cjs --motion` on the rehearsal workspace. Both create synthetic minutes there. The first uses a mobile editor, a second human editor and a scoped agent. The second follows an issue from a proposal through resolution, application, publication and reopening. Keep a final independent UX audit open, including long rosters, keyboard navigation, screen readers, coarse pointer controls and layout stability.

### Archived voting sheets

The port retains one retired Questionnaire per source page containing votes, with an item group per macro, stable source macro IDs where available, individual choices, comment fields and the plugin settings. Linked prose remains in the page. The current export lacks rendered survey results. Missing results never imply zero votes. The compact layout applies to two-column agenda tables. Other layouts retain the original converted prose.

The demo import produced 388 definitions with 1,872 items. Running `scripts/port-confluence.ts` with the local HAPI base, `--export <port directory> --polls-only` again left all 388 unchanged. `node scripts/check-polls.cjs --demo` compares the archive and the FHIR resource for page 510234652 at three viewport sizes. The rehearsal refused submission to that retired form with HTTP 403. Authoring an active sheet with an electorate, a deadline, partial submissions and independent outcomes still needs implementation.

### Confluence behavior audit and simultaneous editing

[Audit findings](confluence-behavior-audit.md) cover attendance, event directories, decisions, embedded agenda queries and external dependencies across the full read-only page export. Run `python3 scripts/audit-confluence.py` to reproduce the aggregates.

`node scripts/check-coedit.cjs --rehearsal` verifies peer avatar dimensions, visible cursor names, access to Review changes at 320, 390 and 1,366 pixels, reconnection, shared tables and publication. Mobile keeps avatars and the save icon while omitting the redundant editor count. The final whole-site UX review remains open.

## Working group meeting attendance

In the graphical editor choose **Insert → Attendance → Working group meeting**. Create a group schedule, deselect quarters the group skips and choose the whole meeting or one session. Other pages in the space can select the same schedule. Creating a schedule is an independent write. It remains available if the draft is abandoned.

A `quarters` block contains a Questionnaire ID and an optional session linkId. The whole-week view is a person-by-quarter matrix. The single-session view lists marks and notes. Both are live in draft and published minutes. The schedule owner can record for participants. People can make their own corrections, including partial attendance in simultaneous sessions across groups. There is no inference about voting rights. Other groups meeting on that date appear beside the personal entry form. The date match does not establish that they belong to the same event.

Each group and event gets an active Questionnaire with Group useContext and stable date/quarter groups. HAPI indexes the code on the items for Questionnaire?code. Each attendee gets a separate in-progress QuestionnaireResponse with Practitioner subject. The author is the latest recorder. The proxy stamps agent identity and Provenance. The agent guide and form prompt specify the stable ID, PUT and If-Match contract. A second writer can merge independent session changes. If the same answer changed, Stoke preserves the local edit and shows the latest recorded value.

Run `node scripts/check-quarters.cjs` and `node scripts/check-quarters.cjs --mobile` against rehearsal. The test creates two schedules, omits Friday Q4, checks scoped agent creation and updates, HAPI validation, conflicting and independent changes, and reloads both forms of published minutes. The data is synthetic and confined to rehearsal. Use `node scripts/check-attendance.cjs` for the separate single-call snapshot path.

Still open for group rolls are a frozen publication option and delegated recorders beyond the schedule owner. The current editor requires a Practitioner identity for each weekly entry. Single-call rolls continue to support free-text guests.

## Converting real FMG attendance

The normal Confluence port now recognizes a complete pair of FMG roster tables. For a seeded instance, reuse the port arguments with `--refresh-attendance` to process just these tables on unedited, published pages. It leaves ambiguous marks and stacked names in their original tables. A record of quorum requires an explicit decision. An unfilled yes/no prompt remains unrecorded. Names are historical snapshots and do not confer authority.

Run `python3 scripts/check-imported-attendance.py --demo` with BeautifulSoup and lxml (omit the flag for rehearsal). On both seeded instances 280 of the 394 candidate pages converted. Independent comparison to the original HTML matched 4,470 present marks, 113 regrets and 788 unmarked entries. The 114 unmatched layouts remain tables. See pages 506665068 and 200149623.

## Meeting roles and schedules

Open **Pages → Members & terms**. The roster is a separate FHIR Group with one Practitioner reference, capacity and dated Period per term. The end day is inclusive. A member who also chairs appears once on the roll. A space-scoped agent uses the same Group with If-Match. Meeting roles do not change tracker permissions. New minutes start with the applicable people unmarked. Publishing a new term leaves past minutes alone.

On rehearsal, `node scripts/check-membership.cjs` reviews ten possible names from page 506665068, records consecutive appointments manually and via a token, checks the two meeting dates, and clears the test terms. It also checks HAPI validation, attribution, stale writes, conflicting terms, cross-space access and unchanged permissions. No authoritative FMG appointment register has been imported. A historical attendance table supplies candidates for human review.

Use `--quarters-only` with the original Confluence export to load 40 reusable layouts, including 27 outside FMG and TSC. Compare all 1,260 Q0–Q5 options with `python3 scripts/check-imported-quarters.py --demo`. Rehearse dated schedules with `node scripts/check-quarter-layouts.cjs` for BRR, FHIR-I and CDS. The source layouts specify choices. Dates and marks need separate evidence.

## Space navigation and mobile regression checks

The space name opens its published home page. Pages opens the expandable hierarchy, with search, recent and alphabetical views, including pages outside the home branch. A space without a published home opens its directory. Templates have their own listing. Run `node scripts/check-space-navigation.cjs --demo` for the FHIR-I root, menu tap target, branch dialog controls, directory and browser history at 320, 390, 841 and 1366 pixels. Recheck on physical Android in the closing UX review. Track outstanding acceptance and coverage gaps in [the quality review](workspace-quality-review.md).

## Load and workflow checks

[Deployment](load-host.md) and [read load tests](load-driver.md) cover an isolated proxy, generator, browser probe, VM observation and a direct HAPI count comparison. Two closed-loop profiles passed up to 32 simultaneous readers with a small working set. Larger working sets, write pressure and co-editing under load remain open.

At 390 pixels the reader showed a recorded disposition on FHIR-57829 while Apply remained available. A triaged proposal still displayed as a proposal on FHIR-60118. The header and proposal controls use the same workflow-state rule. Reopening clears the resolution and vote even if the description remains.

## Workflow administration and migration

Open an issue and choose **View workflow → Impact**. The preview counts all states across the trackers using that definition. Select a count to see the matching issue search. Native workflows link to the editor, for example `/issues/workflows/workflow-basic`. Imported workflows such as `/issues/workflows/workflow-fhir-feedback` support inspection. The mirrored definitions keep their source restrictions.

The editor changes labels and action roles, previews roles, retires states, and republishes compatible earlier versions. Review lists redirects and actions lost with their last source. A migration sends the current workflow version, state mappings and expected counts via FHIR Parameters. All affected Task versions and the workflow are checked in a single transaction. Restoring a workflow leaves moved issues in place. The per-process queue keeps issue transitions from entering a retiring state during the scan. This assumes one writer proxy and no simultaneous direct HAPI imports. Arbitrary state creation, form design, role-specific form simulation and restoring incompatible versions still need work.

- `node scripts/check-workflow-impact.cjs --demo` exercises layout, exact query counts, retry on a missing count, and table navigation at 320, 390 and 1366 pixels. Without the flag it targets rehearsal.
- For the write check, run a disposable proxy with `PORT=18882 PUBLIC_URL=http://127.0.0.1:18882 STOKE_DEMO=1 STOKE_BINARY_SWEEP=off FHIR_UPSTREAM=http://127.0.0.1:8197/fhir bun server.ts`. Use the seeded rehearsal HAPI. Run `bun scripts/check-workflow-edit.cjs` with playwright-core available. It creates a temporary workflow, tracker and issue, rejects a changed count, publishes a retirement and role change and restores version 1 as version 3. It removes the fixtures afterward.
- Run `bun scripts/test-workflows.ts http://127.0.0.1:18882/fhir --hapi http://127.0.0.1:8197/fhir --demo-open-members` after the rehearsal seed opens the imported workflows to demo participants. The default mode retains the original members-only checks. Both modes verify the native lead and member gates. A new decision starts a fresh vote. All 18 stories passed with matching test-only import credentials.
- Unit coverage includes 1,501 issues on a tracker beyond the first 500, incomplete scans, stale versions, absent counts, queue order and the 2,000-issue transaction limit.

See the [concurrent editing runs](load-collab.md) for up to eight real browser sessions, and the [broader read profile](load-driver.md) for all nine FHIR states. The 32-reader profile passed 2,971 requests and kept journey p95 at 191 ms. The slower proxy path was filtered issue lists, at 164 ms p95.

## Meeting preparation in imported issue tables

The v4 Jira mirror keeps Scheduling separate from Grouping and imports Request in-person as a list of requester display names. The latter supports Jira presence tests such as `"Request in-person" IS NOT EMPTY`. An account comparison stays a Jira link because a display name cannot establish identity. Scheduling labels come from the raw search response for the same issue key and update timestamp. A flattened-only snapshot cannot recover omitted labels. On matching v3 Jira snapshots, the bulk refresh adds current values to the Task with If-Match and a batch Provenance record. It keeps the last human editor and source modification time. Cleared fields need no Task change. The independent event import writes 9,538 field changes as Provenance, omitting empty and unchanged values. History identifies the source event, time and editor and keeps these entries distinct from workflow decisions.

On the current local export, 1,175 FHIR issues have scheduling labels and 5,892 have in-person requests. The 6,906 distinct issues replayed with zero end-state differences in a standalone simulation. The 1,801 issues with planning warnings also had those warnings without these mappings. On the seven-space export, 140 of 537 Jira tables translated exactly, 36 approximately and 361 stayed links. This adds seven live tables and restores columns on four others. Missing saved filters remain a major source gap. When a saved filter fails, keep the originating page's Jira link and omit nested definition text from diagnostics.

The initial rehearsal started rebuilding histories unnecessarily. We stopped it, switched to versioned field updates and resumed at the Jira step. This exercised a mixed database with 5,227 field updates left to apply. The subsequent Confluence pass left all 8,076 pages and templates unchanged.

- Run `STOKE_REHEARSAL=1 bun scripts/check-jira-meeting-fields.ts` before editing the imported data. The check compares HAPI search results with the raw export by issue ID and sorted field values, independently of the importer. Both fields had zero missing or mismatched rows.
- Run `node scripts/check-imported-agendas.cjs` with the rehearsal proxy on port 18879. It tests all seven added tables on five pages at 320, 390 and 1366 pixels. Filtering and clearing must preserve the original search. Old agendas may correctly have zero results.
- Run `node scripts/check-issue-history.cjs --rehearsal` to verify scheduling changes, requester edits, import attribution, ballot links and workflow history at desktop and mobile widths.

The resumed refresh finished the seven-space import and workspace checks on the isolated rehearsal. All 9,538 meeting field changes, 103 original status moves, 44,719 ballot links and 715 PSS child links were present. Repeating the Confluence import as a dry run with a different import date proposed zero writes for 8,076 Compositions, 728 Practitioners, seven Groups, 428 Questionnaires and 1,360 Communications. This verifies the refreshed database. The shared demo upgrade is covered below. A clean v4 reseed remains to be verified.

### Shared demo and discovery checks

The preserving v4 refresh on 8798 updated 6,906 Tasks, added 9,538 history events and updated 404 published pages and one Communication. Workspace checks found 55,308 expected issues, 8,048 pages and 26 tracks. The local issue edit and open draft survived. Run `node scripts/check-imported-agendas.cjs --demo` and `node scripts/check-issue-history.cjs --demo` to check the refreshed demo. Seven added agenda tables passed. Of 537 Jira macros, 176 are live and 361 still link out because of unavailable filters or unsupported clauses.

- `node scripts/check-dispositions.cjs` checks mobile workflow headings. FHIR-52350 also passed separately. A decision is recorded at resolution even while implementation work remains.
- `node scripts/check-discovery.cjs` checks scoped search, URL navigation, comment paging and handoff to Issues at 320, 390 and 1366 pixels. On this seed, the FHIR-I full-text search for “minutes” returned identical sets of 21 issue keys in Find and Issues. Page matches ended with one result after the first 1,320. These counts depend on the seed.
- `node scripts/check-find.cjs` measured 25 local Chromium samples. Input through two frames took 42 ms at p95, with suggestions settled in 219 ms at p95. Layout and space navigation checks passed. Type checking and 566 tests passed.

HAPI's full-text count path returned 222 for the 21 matching scoped Tasks. Page counts were also inflated and explicit offsets skipped matches. Following HAPI next links produced 500, 500 and 321 distinct pages. Stoke follows the search session and merges matching Task IDs before sorting and paging structured text queries. Broad cold searches can take seconds. A local “ballot” query took 2.17 seconds for the first 20 of 2,341 matches. Measure that separately from typing latency.

### Check-in from working group minutes

Run `python3 scripts/audit-confluence.py` against the restriction-filtered export. It finds 780 ConfiForms registration buttons labeled Check In or Sign In on 724 pages in 51 spaces. Of those pages, 602 contain quarter checkbox fields, 678 include entry editing and 688 include a table. These are page-level intersections. The 390 separate conference-call attendance macros have no parameters in the extract. Their runtime behavior remains unverified.

Add **Attendance → Working group meeting** in the page editor. A single session offers **Mark me present** when unmarked, with **Other status** for partial attendance or notes. A whole week offers **Check in** with a day selector. A returning attendee can edit their own marks. These controls write the same live QuestionnaireResponse as the full attendance form. Check-in is visible independently of publishing the page and never grants voting rights. Archived form layouts supply choices only.

On the isolated rehearsal, `node scripts/check-quarters.cjs` and its `--mobile` variant verified self check-in, corrections from the weekly page, and keeping either recorded or local answers during a conflict without discarding another quarter's notes. `node scripts/check-quarter-layouts.cjs` checked BRR, FHIR-I and CDS layouts. The single-call roll has a separate publication snapshot. `node scripts/check-attendance.cjs` verified a draft-scoped agent and a human editing distinct attendees concurrently, publication, attribution, same-person conflicts and refusal of a revoked token. Changes to quorum, membership or ambiguous identities still require review.

A real HAPI 409 during agent token revocation exposed a race with the last-used timestamp. Revocation now blocks local use immediately, retries version conflicts and reports a failed commit as unconfirmed. The affected test grant was revoked and its Basic, inactive Device and token list were checked before and after restarting the rehearsal proxy.

### Rehearsal, delegation and performance

The clean v4 rehearsal recreated both volumes, replayed 55,308 issues and imported 8,048 pages plus 26 tracks. Browser tests added separate rehearsal records during the run. The wrapper returned nonzero after verification because the running shell script was edited during the import. Its former EOF now pointed into the last command. Finish inside the parsed case to prevent a trailing partial command. An independent `scripts/workspace.sh --rehearsal check` exited successfully with all 9,538 field events, 103 moves, 44,719 ballot links and 715 subtasks. This run preceded automatic summary generation. The new report wrapper still needs a full uninterrupted end-to-end run.

- `node scripts/check-agent-minutes.cjs` exercises a custom task from the FHIR-I editor with imported template cf-tpl-41386032. It verifies a live agenda, concurrent human checkpoint, rejection of the stale write, merged preview, attribution, refused publication and revocation.
- `node scripts/check-agent-selection.cjs` checks the full query and selected revisions separately. Two selected issues accept attributed comments. An unselected Task is outside the grant. Only the fixed Task IDs in the token confer write scope, and the grant never expands as results change.
- The [WGM estimate and measured read load](wgm-traffic.md) use all eligible spaces and exported Jira projects. Check-in refreshes now use the roll's own subscription. The observer check on rehearsal reported two response reads across two tabs and no minutes reload after one mark.

### Integrated UX audit

The [browser commands](../README.md#check-the-browser-experience) target the shared demo with reads only. The [issue workbench findings](ux-issues.md) cover the detailed keyboard and latency checks. The review included visual inspection of personal Home, Spaces, FHIR-I, the FHIR tracker, Connectathon 44, agent access and Inbox. At 320 and 390 pixels the space directory now keeps both Pages and Issues available. The issue toolbar groups its actions above the count and paging controls.

- Home downloaded five space outlines (853,304 response bytes) and the directory downloaded eight (1,314,929 bytes) for counts. Neither view needs an outline now. Following the FHIR-I Pages link requests one.
- Account search, global search, the space filter, workflow states, the matrix and conditional disposition questions kept the measured controls within one CSS pixel at desktop and phone widths. The first account chooser revision failed on empty results by 50 pixels. The message now occupies the existing result area. Create, account switching, arrow keys, Enter, Escape and focus return have browser checks.
- The FHIR-I tree test retained access to all 381 matching pages. The worst input sample at 390 pixels with fourfold CPU throttling fell from 422 ms to 91 ms on the integrated run. Enter to a second animation frame in the issue preview took 148 ms at 390 pixels and 169 ms at 320 pixels with the same throttle. These are single samples. Long Markdown renders once selection settles and can still occupy the main thread.
- Reader and editor checks at 320, 390 and 1366 pixels covered six imported grids, a crowded toolbar, comment placement and ordinary selection on touch, source fidelity and a simulated incoming draft revision. The proportions check found no stretched avatars in the measured tables, discussions and page threads. A separate journey uses two real browser contexts to exercise cursors, presence, disconnect and publish.
- Code samples wrap at narrow widths, links in prose have underlines and comment controls expose their visible counts in their accessible names. The integrated run covered 13 routes at 320 light, 390 dark and 1366 in both themes. All 52 views passed the selected axe WCAG rules, document width and browser exception checks. TypeScript and all 590 tests in 87 files passed. Physical Android selection menus, device keyboards and screen reader usability remain unverified.

### Refresh boundaries

The synthetic Confluence refresh test exercises a publication racing the importer. An outdated write receives a 412. A rerun preserves both local publications and the existing draft, updates the unaffected page and produces no writes on a duplicate replay. A draft first opened after the importer checks for drafts can still race a refresh. Stop the proxy before refreshing as described in the [setup instructions](../README.md#reload-data).

### Clean rebuild and history

A fresh rehearsal rebuild ran in 27m07s. The report reached `verified` with matching input fingerprints. A previous command session ended during bulk replay, before forward references were restored. We discarded the incomplete rehearsal and started again from empty volumes. Use the [hard reset instructions](../README.md#reload-data) if this happens.

| Evidence | Result |
| --- | --- |
| Task identity and status | 55,308 of 55,308 expected. FHIR 53,269, HTA 166, UP 786, PSS 1,087. |
| Independent replay comparison | All 55,308 creations, 103,691 comment timestamps and 134,380 status changes matched. The comparison used 103 supplementary source move records. |
| Relationships and field events | 715 PSS children under 139 parents, 9,538 meeting field changes and 44,719 ballot link changes across 15,085 issues. |
| Pages and hierarchy | 8,048 of 8,048 expected pages across seven spaces, 28 templates, 1,360 imported page comments and 26 original track associations. |
| Conversion grades | 839 exact, 5,537 approximate, 1,672 lossy and zero dropped pages. Of 537 Jira query tables, 137 converted exactly, 39 approximately and 361 could not be translated. |

These are importer grades. A matching page count cannot guarantee equivalent rendering or complete historical content. The source snapshots lack full page revision history, attachment bytes and individual ballot records. Identity switching and simulated voting serve the local demonstration. Official authority and privacy policies still need independent validation before real use.

Run history comparison separately from browser writes. A concurrent comment changed offset boundaries and the scan rejected a duplicate resource. Repeating the scan on the idle store produced a complete match.

### Repeated browser sessions

The first pass exposed two bad assumptions in the checks. A clean seed uses a different reviewer from a manually edited demo, and fresh replay writes meeting fields at creation. The thread test verifies both identities before posting. The history test looks for mirror attribution only on a separate backfill and checks the source author in both cases.

Running the suite again exposed a product defect. The same person had accumulated 40 active subscriptions even after tabs closed. HTTP 429 then prevented the next editor from receiving peer updates. The browser now reconciles overlapping requests and retires stale responses. The proxy reclaims disconnected, explicitly tagged tab subscriptions after a 90-second grace period. Other clients keep their requested lifetimes. The per-account limit remains 40.

In the two-tab Chromium check the server reclaimed the two disconnected IDs after 92 seconds. Both IDs on the connected tab survived. Navigating away released the remaining IDs without waiting for expiry.

On the rebuilt rehearsal database, two consecutive runs of `scripts/check-journeys.sh` passed all 23 journeys each without restarting the proxy or HAPI between them. The checks covered shared editing and recovery, comment threads, mentions, branch moves and authorization, membership terms, attendance, scoped agents, issue search and workflow, partial bulk failures and retry, FMG decisions and publication, PSS group replies, ballot eligibility, archived polling grids, Connectathon track sign-up, issue creation, comment revisions, following and Inbox completion. The final shared demo passed the entry, layout and discovery checks. Home, the FHIR-I tree, FHIR tracker, Connectathon 44 and agent guide returned HTTP 200 over the tailnet.

## HAPI paging investigation

HAPI starter 8.10.0 reproduced an early end to normal paging in a separate local instance with 4,200 Tasks. The starter maps max_page_size to the default maximum fetch size (1,000 here). The packaged prefetch thresholds are 13, 503, 2,003 and -1. [SearchTask](https://github.com/hapifhir/hapi-fhir/blob/v8.10.0/hapi-fhir-jpaserver-base/src/main/java/ca/uhn/fhir/jpa/search/builder/tasks/SearchTask.java#L594-L645) passes a null maximum at -1. [SearchBuilder](https://github.com/hapifhir/hapi-fhir/blob/v8.10.0/hapi-fhir-jpaserver-base/src/main/java/ca/uhn/fhir/jpa/search/builder/SearchBuilder.java#L3191-L3222) falls back to the default and raises it in increments of 1,000 while every hit is already known. After skipping 2,004 records it accepted 996 new ones. With no later threshold the search was marked finished at 3,000.

| Page size | Packaged thresholds | Extra 5,003 before -1 |
| --- | ---: | ---: |
| 200 with accurate total | 3,000 | 4,200 |
| 500 | 3,000 | 4,200 |
| 1,000 | 3,000 | 4,200 |

The demo adds explicit thresholds through 200,003. That gives headroom for the observed dataset. It is a finite workaround. Recheck on HAPI upgrades or substantial growth with `bun scripts/check-paging.ts`. This probe compares unique IDs from unmodified next links against independent counts for Tasks and Communications.
