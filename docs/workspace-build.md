# Verify a Stoke workspace

Use the [local setup](../README.md) for a disposable workspace. Choose the checks that match what you changed. Run browser tests that write data against a separate rehearsal stack. Keep private extracts and import reports off the public server.

## Check the import

Run `scripts/workspace.sh check` with the same space selection used for the seed. The check compares source identifiers, page parents, issue states, dispositions, links and workflow moves. For a deeper comparison of Jira timestamps and status destinations, run `bun scripts/check-jira-history.ts` while writes are paused.

A successful import establishes structural consistency. It cannot establish that every converted page still serves its original purpose.

| Area | Check |
| --- | --- |
| Wiki | Open a nested page from its space tree. Follow an internal link, inspect a wide table on mobile and compare a live list with its source query. See [query fidelity](import-query-fidelity.md). |
| Page history | Distinguish recovered source revision metadata from saved Stoke versions. See [Confluence history](confluence-history.md). |
| Issues | Compare the decision, its QuestionnaireResponse and the supporting comments. A bulk import can preserve transition records without creating a Task version for each step. |
| Ballots | Distinguish a selected ballot link from a person's vote. The [source evidence](ballot-evidence.md) describes what can be inferred. |
| Attachments | Check that a referenced file has retrievable bytes. Metadata alone cannot restore a missing attachment. See [storage](binary-storage.md). |
| Connectathon | Follow an event to its track pages, inspect roles and open a participant form. See [Connectathon pages](connectathon-design.md). |

In the seed summary, `queryGaps` counts untranslated table occurrences by cause. Check the available filters and mirrored projects before changing the parser. In `attachments`, distinguish listed files from references in page bodies. One file can appear several times. A link-only image has no embedded bytes in that conversion. A missing reference means the converter could not identify the target. Keep the detailed report local because diagnostics can include source text.

## Check a complete journey

Use the [rehearsal instructions](../README.md#rehearse-the-end-to-end-journeys) for browser dependencies and isolation. Each script declares its expected target and prerequisites. Verify them before running a write test.

- **Shared minutes.** Follow [editor recovery](editor-recovery.md) to check live changes, a recovered draft and publication separately.
- **Working group meeting attendance.** Check a person's sessions within one group, then switch groups. Preserve overlapping attendance and keep roster terms separate from attendance. See [attendance permissions](security-model.md#attendance) and [quarter checks](../scripts/check-quarters.cjs).
- **Issue resolution.** Propose a disposition, inspect the stored proposal and record a decision using an eligible actor. Check both the Task and its history with [the disposition checks](../scripts/check-dispositions.cjs).
- **Agent access.** Run [the guide checks](agent-pivots.md#verification) and exercise a scoped operation against the rehearsal. Verify the owner and agent on Provenance.

## Check paging and search

After changing HAPI or its search configuration, run `bun scripts/check-paging.ts` against the local seeded HAPI instance on port 8196. It follows HAPI's next links and compares unique Task and Communication IDs with independent counts. Pause writes during this comparison. Investigate a mismatch before relying on a full scan.

For performance work, see [search scheduling](search-scheduling.md) and the [WGM workload model](wgm-traffic.md). Measure the target deployment with its own dataset and concurrency.

### Preparing the next call

On published minutes for a recurring series, use **Create next week’s minutes**. Choose **Include a live issue list** to reuse a query from the last published meeting or write a new one. The query remains editable. Add specific keys to the minutes for a permanent record of what was discussed.

Under **Open actions**, choose **Previous minutes only** to display unfinished checklist items from that page. This uses the page ID, so a rename does not break the list. Items stay on their original page. Choose **All pages in this space** to include older work. A template can also supply its own action lists.

Run `node scripts/check-agent-minutes.cjs --rehearsal` with the isolated stack running to exercise a scoped edit, conflict recovery, human publication and creation of the following draft. Use `node scripts/check-event-reader.cjs` for a read-only layout check of all imported Connectathon 44 tracks on the local demo.
