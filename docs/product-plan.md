# A week with Stoke

The acceptance question for each journey is whether an experienced HL7 participant would choose Stoke to do the job again. Use real imported work where available. Run write tests on disposable data. The current target is the local demo and its tailnet address.

## Current local acceptance

Keep this table focused on what is repeatable. A passed rehearsal covers its fixture and environment only.

| Journey | Verified locally | Remaining acceptance work |
| --- | --- | --- |
| Specification author | [Issue navigation](../scripts/check-issue-pages.cjs) from a key to a published passage, the current disposition and the artifact query. The same check follows a citation from a filtered list and returns to the original query and focused row at 320, 390 and 1280 pixels. The [live reorder check](../scripts/check-triage.cjs) follows the key to its new position when another issue changes while reading minutes. | Verified on the local fixture. |
| Co-chair | [Next meeting](../scripts/check-agent-minutes.cjs) with a reused live query, an approval link pinned to the prior publication, and unresolved items kept on their source page. The [motion rehearsal](../scripts/check-triage.cjs) verifies that correcting a published tally leaves the existing issue decision and citation on the original revision. It also tests withdrawal and reopening. A two-issue motion checks partial completion, cancellation and review of a concurrent edit. Both decisions cite the same revision. | Verified on the local fixture. |
| Scribe | [Tab recovery](../scripts/check-editor-tabs.cjs), [concurrent editing](../scripts/check-coedit.cjs) and [quarter attendance](../scripts/check-quarters.cjs). | The [week-long fixture](../scripts/scribe-week.cjs) covers three editors, recovery, clipboard and attachments. Android 14 emulator checks cover Chrome selection, native spreadsheet paste, cell navigation, sentence comments in both reader and editor, and replies with the keyboard open. Repeat the full clipboard journey on a physical phone. |
| FMG | [Submission rehearsal](../scripts/check-submission.cjs) covers a revised IG proposal, original evidence, return, approval and publication request. The [dated roster](../scripts/check-membership.cjs) changes from co-chair to member during an open proposal. A date alone cannot approve it on either day. | Verified for new requests. Preserve missing evidence as unknown in historical imports. |
| Connectathon | [Track rehearsal](../scripts/check-event.cjs) exercises two systems, report publication and mobile discovery. [Mobile coverage](../scripts/check-event-reader.cjs) includes all 26 imported tracks. The local [import check](../scripts/check-workspace.ts) accounts for every expected track, issue and page. The dry run counted 104 listed attachments, 18 link-only image references, six external image references and no flagged Jira conversion losses across the 26 track pages. See the [workspace query audit](import-query-fidelity.md). | Verify image bytes against a staged export. |
| External agent | [Scoped minutes editing](../scripts/check-agent-minutes.cjs) checks conflicting edits, a discarded reply, a preserved human note, attributable writes, refused publication, revocation and human publication. [Scoped creation](../scripts/check-create-guide.cjs) verifies retry and attribution. An issue-scoped token previews the chair’s exact answers. Both stale preview and stale write are refused after the chair commits. A token scoped to two issues identifies the changed item during read-only validation. The browser retries only the outstanding decision. | Verified on the local fixture. |

Run `node scripts/check-triage.cjs --motion` and `node scripts/check-triage.cjs --stale` against the isolated rehearsal to repeat the two motion checks.

Run `node scripts/check-submission.cjs --rehearsal --fmg --terms` to check an open proposal against rolls for two meeting dates. The dates select the roster. This does not advance the server clock.

The [permission rehearsal](../scripts/check-issue-access.cjs) covers a term ending between preview and submission, reassignment, withdrawal and protected text. Run `node scripts/check-triage.cjs --access` on the isolated rehearsal.

The [feedback guide](workflows.md#create-an-issue) covers editable links and agent submissions. The [browser rehearsal](../scripts/check-feedback.cjs) checks option lists and saved values.

## Reliability and remaining work

- **Recovery.** The [isolated disk restore](binary-storage.md#isolated-storage-tests) recovered the versioned attachment, its bytes and its page link from cold copies of PostgreSQL, Lucene and file storage. Off-host backups and HAPI upgrades still need separate rehearsals.
- **FHIR.** The [local conformance check](fhir-reference.md) checked 183 installed definitions and 24 advertised operations. The sampled profiles passed validation with warnings and rejected copies missing their identifiers.
- **Responsiveness.** The [local WGM rehearsal](load-driver.md) exercises shared minutes, issue views, decisions and fresh reads. The browser probe separates input processing from rendering. Check cold outline builds and the slowest draft saves before drawing capacity conclusions.
- **Outstanding evidence.** Run attachment recovery with the original files and verify analytics against a fresh snapshot. Keep private-workspace readiness separate from demo acceptance.

## Release checks

1. **Everyday use.** Check the browser at phone, tablet and desktop widths in both themes. Measure input and keyboard interaction separately from network completion. Keep active controls stable as content loads. Include empty, denied, slow and failed requests.
2. **Content.** Run [import verification](workspace-build.md) with the approved scope. Audit unresolved references, lost tables, identities, attachment bytes and revision coverage. Preserve uncertainty. A page mentioning an issue does not establish a vote, and a published change does not establish implementation.
3. **Agent parity.** Run [guide checks](agent-pivots.md#verification). Compare a representative UI action with its FHIR request, resource history and Provenance. Include a stale version, a revoked grant and a dry run.
4. **Reliability.** Use the [WGM workload](wgm-traffic.md) with readers following every discussed issue, concurrent editors, background search and quarter changes. Record latency distributions, dropped connections, errors and final-state checks. Rehearse [draft recovery](editor-recovery.md), HAPI upgrades and restoration of Postgres with matching [attachment bytes](binary-storage.md) on isolated copies.
5. **Platform.** Run the [live conformance checks](fhir-reference.md) against the installed definitions. Check dependency resolution, validate representative resources against profiles and compare advertised operations with documentation. Verify analytics projections on a clean snapshot. Keep the [security boundaries](security-model.md) explicit before considering real identities or private content.
