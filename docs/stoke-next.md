# Stoke reliability and fidelity plan

This pass targets the editable demonstration. An official rollout would require separate decisions on identity, voting authority, access policy and retention.

## 1. Protect minutes during interruptions

Interrupt a real two-editor session, including the interval after the event stream reconnects but before the shared document rejoins. Keep unsent changes, make the current save state visible, and recover without a manual reload. Check both clients, the saved draft and the published version. Test late acknowledgements and repeat the run. Use a disposable local fixture.

## 2. Keep searches responsive at quarter change

Repeat the mixed check-in workload against the same isolated two-core VM, before and after bounded priority for short searches. Hold search concurrency fixed. Compare suggestions and lists, delayed starts, errors, check-in latency, 300 marks and 4,500 deliveries. Keep point reads and writes outside the search queue. Check cancellation and starvation separately. Treat noisy results as inconclusive. Test adjacent page reuse only after measuring the queue change and check HAPI order and invalidation on writes.

## 3. Recover useful content

Measure gaps across the approved public import. Restore live issue lists only when the exported Jira query has an equivalent meaning. Keep absent filters and unavailable trackers explicit. Prioritize pages with missing images and unsupported issue lists using edit dates and references. Give maintainers a reproducible browser report over the public Parquet snapshot. Preserve the original page and avoid publishing original query text or file contents. Verify attachment identity, actual bytes, and parent membership before importing any recovered images.

## Next verification

Run a longer WGM rehearsal with real browser probes during editing, search and check-ins. Add transient disconnects and a proxy restart. Measure input latency as well as server timings. Plan disk capacity for another full rehearsal before replacing demo data. Keep older revision bodies private. Pursue an administrator backup for history missing from both the API and Confluence UI. Retest the riskiest conversions and collaborative editing on a physical phone and with a screen reader.

## Evidence

### Editing

[Recovery checks](editor-recovery.md) passed with two real Chromium users, a missed rejoin and a late acknowledgement across another edit. The delayed acknowledgement case passed four consecutive times on the pinned build. Two tabs using the same identity still share a local recovery slot.

### Imports

- [Review conversion quality](/analytics#review=imports) in the demo. Desktop and phone-width Chromium both found 31,035 published pages retaining grades, including 8,052 lossy conversions. The initial inventory contained 31,062 pages. The report only counts published pages with retained notes.
- [Live Jira tables](import-query-fidelity.md) gain 134 approximate conversions on reimport. For the next pass, obtain definitions for missing saved filters. They account for 1,921 unsupported tables. The existing export only contains 25 saved filters.
- [Offline image staging](confluence-port.md) matched 7,073 images from 2,492 approved pages, totaling 1,302,846,131 bytes. The export lacks those bytes. Review originals from backup and check disk headroom before loading. The demo had about 3 GB free during this run.
- [History coverage](confluence-history.md) now distinguishes unattempted, entirely unavailable and partially recovered history. No earlier revision bodies were released.

### WGM performance

In the 72-second community exercise on stoke-load, 450 protocol clients joined 20 work groups. All 20 saved drafts matched, including 3,600 writes and 77,760 peer deliveries. Peer latency was 89 ms at p95. Issue detail p95 was 84 ms across 900 views. Participants opened 180 pages and completed four resolutions. Filtering was slowest at 3,023 ms p95 across 20 filters. This run used 79d4f07 before queue aging. It measures a short session without browser rendering.

The [mixed arrival tests](search-scheduling.md) include failed runs. After paging and scheduling changes the final trial served 7,410 requests with zero failures and 38 skipped starts. Suggestions took 276 ms p95 and lists took 2,840 ms p95. All 300 check-ins reached their 15 listeners. CPU contention was variable. Prioritize a repeatable multi-quarter test with a separate generator before deciding on a CPU upgrade.
