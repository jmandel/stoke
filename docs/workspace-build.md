# Stoke workspace build

Development branch `stoke/workspace` from `79f2f79`. The [PRD](stoke-prd.md) defines acceptance. Imported data and participant changes stay in an independent disposable instance. No changes to official systems.

## Milestones and evidence

- [x] Dedicated worktree, isolated Compose project and loopback HAPI on 8196. PRD and supporting design notes committed on branch.
- [ ] Repeatable fresh seed and reset for FHIR-I, FMG, Connectathon 44, FHIR and other available Jira projects. Compare actual counts, references and history, verify restrictions and document losses.
- [x] Personal entry point, space directory, contextual tree, searchable tracker directory under Issues, cross-scope navigation, FHIR-backed pins and consistent shell. Test on desktop and mobile.
- [x] Issue navigator with composable facets, textual queries, selection, history, bulk actions and saved searches. Run real triage end to end.
- [x] Collaborative graphical publishing with structured blocks, attachments, co-edit verification, draft recovery, version comparison and restore. Test two people and an agent.
- [ ] Template-driven minutes, freeform content, action follow-up and fixed or live issue agendas. Test in parallel tabs.
- [ ] IG proposal review, independent PSS sign-offs, publication and track report review. Exercise actual workflow actions and handoffs.
- [ ] Periodic ballot overlay and independent submission records. Exercise registered and unregistered voters, close, disposition, withdrawal and at-close evidence.
- [x] Agent handoff across new routes, scoped writes, negative permission tests and verification through FHIR. Isolate outbound effects.
- [ ] Independent quality pass on imported content, responsive design, accessibility, data integrity, runtime and documentation. Record actual measured evidence before completion.

## Working rules

Preserve working behavior and reusable primitives while redesigning interactions. Keep FHIR R4 authoritative. Use the existing shared document and presence transport. Separate import limitations from missing product features. Keep snapshots, derived data, browser captures and logs in the private scratch directory, outside Git. Never put source credentials or raw user data in the repo.

## Connectathon identity and current evidence

The 26 source track page IDs all have parent 498537691 in the FHIR space. The event and tracks use Composition/cf-<source ID>. The supplemental imaging example is opt-in. A track has a normal tree parent and an independent reference to its event. The latter identifies which event's participation and review process applies. Moving a page does not enroll it in a different event. Its sign-ups are QuestionnaireResponses with that Composition as subject. Each form stays in the host space. The index uses `count(responses where page = row)` and groups a batched FHIR search by subject. Track leads are Practitioner references. There is no space key per track. An independent tracker can still serve work on a track.

- Import validated 60 pages, Questionnaires and responses with zero HAPI errors after defining track-event and track-lead on Composition. The default seed has 26 source tracks. The extra example track and four example sign-ups were removed from the demo. The first test load used the legacy importer, so 28 legacy Groups in the development instance have been marked inactive and their space keys removed. A new seed omits those Groups entirely.
- The local browser tests have exercised two people editing different cells and retaining remote changes through undo, publishing and restoring versions, and two transitions on a real imported FHIR issue. The synthetic ballot exercise has been removed. The export includes ballot keys on 8,592 issues but lacks the individual BALLOT records. The UI links to the source ballot and the matching feedback.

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
