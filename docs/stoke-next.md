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
