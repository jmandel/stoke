# Stoke workspace build

Development branch `stoke/workspace` from `79f2f79`. The [PRD](stoke-prd.md) defines acceptance. Imported data and participant changes stay in an independent disposable instance. No changes to official systems.

## Milestones and evidence

- [x] Dedicated worktree, isolated Compose project and loopback HAPI on 8196. PRD and supporting design notes committed on branch.
- [ ] Repeatable fresh seed and reset for FHIR-I, FMG, Connectathon 44, FHIR and other available Jira projects. Compare actual counts, references and history, verify restrictions and document losses.
- [ ] Personal entry point, space directory, contextual tree, searchable tracker directory under Issues, cross-scope navigation, FHIR-backed pins and consistent shell. Test on desktop and mobile.
- [ ] Issue navigator with composable facets, textual queries, selection, history, bulk actions and saved searches. Run real triage end to end.
- [ ] Collaborative graphical publishing with structured blocks, attachments, co-edit verification, draft recovery, version comparison and restore. Test two people and an agent.
- [ ] Template-driven minutes, freeform content, action follow-up and fixed or live issue agendas. Test in parallel tabs.
- [ ] IG proposal review, independent PSS sign-offs, publication and track report review. Exercise actual workflow actions and handoffs.
- [ ] Periodic ballot overlay and independent submission records. Exercise registered and unregistered voters, close, disposition, withdrawal and at-close evidence.
- [ ] Agent handoff across new routes, scoped writes, negative permission tests and verification through FHIR. Isolate outbound effects.
- [ ] Independent quality pass on imported content, responsive design, accessibility, data integrity, runtime and documentation. Record actual measured evidence before completion.

## Working rules

Preserve working behavior and reusable primitives while redesigning interactions. Keep FHIR R4 authoritative. Use the existing shared document and presence transport. Separate import limitations from missing product features. Keep snapshots, derived data, browser captures and logs in the private scratch directory, outside Git. Never put source credentials or raw user data in the repo.

## Connectathon identity and current evidence

The 26 source track page IDs all have parent 498537691 in the FHIR space. The event and tracks use Composition/cf-<source ID>. The supplemental SMART Imaging example has its own ID. A track has a normal tree parent and an independent reference to its event. The latter identifies which event's participation and review process applies. Moving a page does not enroll it in a different event. Its sign-ups are QuestionnaireResponses with that Composition as subject. Each form stays in the host space. The index uses `count(responses where page = row)` and groups a batched FHIR search by subject. Track leads are Practitioner references. There is no space key per track. An independent tracker can still serve work on a track.

- Import validated 60 pages, Questionnaires and responses with zero HAPI errors after defining track-event and track-lead on Composition. The live index in Chromium shows 27 rows. The example roster has four system sign-ups. The first test load used the legacy importer, so 28 legacy Groups in the development instance have been marked inactive and their space keys removed. A new seed omits those Groups entirely.
- The local browser tests have exercised two people editing different cells and retaining remote changes through undo, publishing and restoring versions, and two transitions on a real imported FHIR issue. The ballot exercise included signed-up and unvoted members, two negative comments by one voter, disposition, individual withdrawal, closure and a subsequent round.
