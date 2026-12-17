# Mixed application capacity rehearsal

See [R56](#r56--search-after-the-r4-changes) for the generation 6 upgrade, the current issue-detail workload and the effects of burst arrivals. The initial runs below use a different CPU allocation and a lighter mix of requests.

## Interpretation

This measures an offered rate of user actions against the application and PostgreSQL. Each action can issue several HTTP requests. A deadline passes even when a prior action is slow. Divide the number of active users by their average seconds between actions to get an offered rate. Think time, workload and acceptable delays determine the useful user count.

Local PostgreSQL 16, two CPU quota and 1.25 GiB memory. Bun and driver share a separate host CPU pool. The clone includes 161,196 Tasks, 31,397 imported wiki pages and historical revisions. The [driver](../scripts/engine-capacity.ts) adds 400 synthetic readers spread over 40 teams and one 4,000-entry direct membership list covering half of them. It starts its own loopback server. The scoped application reads under repeatable-read grants. Each access probe checks an allowed team, a forbidden one and conditional membership. Most content is public. Calendar requests exercise the public service.

Each shuffled group of twenty actions has four issue filters, three issue details including comments and attachments, two trackers, two wiki pages, two discovery searches and one each of history, home widgets, outline, status counts, calendar, visibility probes and writes. Writers use the native transaction API to store a synthetic minutes page and verify its title through the scoped HTTP service. This measures database contention and read-after-commit, excluding browser editing, CRDT collaboration and user-facing write authorization. Calendar dates, filters, sorts, issue and wiki IDs vary. The driver rotates through all readers, with one uniformly jittered arrival per interval. It records scheduled-to-complete latency, scheduler lag, encoded response body bytes and decoded bytes. Headers, TLS overhead and static bundles are excluded. There is no retry on an incomplete action.

**Discovery** means the [masthead search](../client/discovery.ts) across result groups. A global query can start several title, body, calendar and comment lookups. The [preview timer](../scripts/engine-capacity-preview.ts) records the first actionable page or issue when present, then completion of the initial groups. With `--expand-search`, the whole action can also include [up to two network rounds](../scripts/engine-capacity-expand.ts) for Show more in one group. HTTP timings exclude browser rendering and human reading time. Report preview and whole-action times separately.

## First measurements

Each row uses a fresh app process, a reused database and seed 985. These include scoped access, compressed responses, the smaller issue listing projection, and ten percent global searches. Timings include fully collecting every discovery group. They exclude cold browser assets, network distance and painting. Each run at 40–65 actions/s lasted 30 seconds plus drain. The 75/s run lasted 24 seconds plus drain. Percentiles include errors.

| Actions/s | Actions | Failed or incomplete | Median ms | p95 ms | p99 ms |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 40 | 1,200 | 0 | 39 | 460 | 807 |
| 55 | 1,650 | 0 | 78 | 1,147 | 1,392 |
| 65 | 1,950 | 174 | 465 | 4,209 | 7,157 |
| 75 | 1,800 | 52 | 1,296 | 4,967 | 9,198 |

At 40 actions/s, 400 users would average one action every ten seconds. At 65/s, PostgreSQL was consuming its two CPU quota and the search queue reached its four-second wait limit. At 75/s the run was shorter and ended before the same amount of queue buildup. Workload sensitivity was high. A different seed and full Task responses at 50/s gave p95 265 ms with zero errors over 2,250 actions. Avoid extrapolating a precise saturation point from these short runs.

## Reproduce

Use a disposable loopback clone of the imported public engine DB named journey_ followed by 32 lowercase hexadecimal digits. It must have current [migrations](engine-evidence.md) and no live users. The driver adds load-only identities, policies and pages to this database. The application child owns loopback port 18179. Set STOKE_CAPACITY_CLONE to the clone DSN. Run from the repository root.

```sh
STOKE_CAPACITY_SEED=985 bun scripts/engine-capacity.ts 40 30 > actions.jsonl
```

The process exits unsuccessfully on any failed action. Retain the output even in that case. Use --full-rows to measure the cost of returning complete Tasks. Cross-check with [the browser audit](../scripts/engine-surface-audit.cjs), the [WGM rehearsal](../scripts/engine-wgm.md), and [matched HAPI measurements](engine-hapi-parity.md).

Use `bun scripts/engine-capacity-report.ts actions.jsonl 1200` for a 40/s, 30-second run. Pass the rate as a third argument (for example, `bun scripts/engine-capacity-report.ts actions.jsonl 1200 40`) to also report the first five seconds and the remaining arrivals separately. The split uses the scheduled ordinal so late completions stay in the phase that generated them. The report requires one sample for every scheduled action and exits nonzero for failed actions. The percentile calculation takes the observation at floor((n-1) × quantile) after sorting by elapsed time. Byte totals count decoded bodies of successful actions only. The browser audit separately records compressed transfer sizes.

### What consumed the time

On a separate traced 22/s run, a single dated appointment query often executed three times. The fallback scanner requested a count for partitioning, the actual window, then a count to detect changes. Global discovery includes calendar calls, so it paid this cost too. The scoped application had skipped calendar preloading because its startup condition also controlled public-only page trees and user directory reads. The native calendar now starts its own public-only appointment scan under a single MVCC snapshot. The window fallback remains available during startup. The change preserves separate per-request checks for sealed calls and leaves the page and account paths alone.

| Same arrivals with public calendar warmup | Failed or incomplete | Median ms | p95 ms | p99 ms | Calendar p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 40/s | 0 / 1,200 | 18 | 173 | 371 | 40 |
| 55/s | 0 / 1,650 | 18 | 236 | 599 | 58 |
| 65/s | 0 / 1,950 | 22 | 446 | 824 | 70 |

The database cgroup consumed about 48, 55 and 67 CPU-seconds before warmup and 44, 43 and 49 after. Sampling includes startup, scheduling gaps and drain, with one-second resolution. A separate status-query diagnostic ran during the final seconds of the first 65/s run, after queue timeouts had already begun. The runs share database buffers, contain new page versions and use the developing engine, so treat the direction as evidence and the exact numbers as provisional. The public-only demo already preloaded its calendar. This improvement targets the mixed application.

Pass `--churn` to additionally replace a restricted group's sole member about once per second through an independent transactional writer. Each change must allow the new member and deny the prior member through the HTTP interface. A failed check fails the run. The writer awaits both reads before starting the next switch. These control requests are outside the scheduled arrival stream and reported separately.

A different seed (8675309) sustained 60 scheduled actions/s for one minute with 400 simulated identities and 58 additional membership changes. All 3,600 actions completed, with median 17 ms, p95 259 ms, p99 856 ms and maximum 1,353 ms. The grant and revoke probes passed. Separately, the community meeting simulation joined 450 tabs in 51 ms maximum and delivered 77,760 expected peer updates at p95 7 ms over 72 seconds, with no incomplete or split replicas. This smaller meeting fixture exercises concurrent live traffic. It does not establish 450 sustained active editors on the full corpus.

## Browser coverage

The first full-corpus Chromium audit found a feature flag coupling signup to public-only mode. Ballot operations now depend on the demo capability independently of private spaces. The [browser script](../scripts/engine-surface-audit.cjs) requires a populated cycle selector and imported BALDEF feedback in both modes. In the revised mixed audit 17/17 screens passed serially. Ballots took 176 ms and imports took 314 ms. The [ballot integration test](../scripts/engine-ballot-access.ts) also checks signup, revocation of unrelated private access, rejection of a private feedback reference, an overall vote without feedback and a stale second return.

On a loopback clone, `--demo-user` passed 16/16 in each of four runs. The slowest first usable screen took 529 ms serially and 1,584 ms in the concurrent `--wave` on the mixed service. The corresponding public service figures were 311 and 1,554 ms. Ballot imports took 296 and 1,584 ms including navigation. The public signup screen took 165 and 1,446 ms. These are single observations with shared database buffers and independent Chromium contexts for the wave. The directory was the access screen. Analytics was excluded. These checks do not exercise casting votes.

## Higher arrival rates

With calendar warmup, seed 985 and 30-second arrivals, 75/s completed 2,250 actions at p50/p95/p99 of 51/1,065/1,181 ms. At 85/s all 2,550 finished but latency reached 870/1,882/3,089 ms. PostgreSQL consumed about 63 CPU-seconds in 32 seconds at the higher rate, near the two-core quota. Discovery p95 reached 3,189 ms, filter p95 1,714 ms and tracker p95 1,747 ms. Page reads at 98 ms and writes at 117 ms remained responsive at p95. Finishing every request during a short burst does not establish sustainable throughput.

Repeating those rates after the scalar title probe change, p50/p95/p99 were 26/692/1,188 ms at 75/s and 69/1,223/1,506 ms at 85/s. All 4,800 actions completed. At 85/s discovery p95 was 1,679 ms. These are separate passes on a changing database. They do not isolate the effect of each individual change.

A reasonable starting load for the next rehearsal is 300 users averaging one action every five seconds (60/s) or 400 averaging one every eight seconds (50/s). At 400 users acting every five seconds the 80/s target is already within the range where search latency grew sharply. The workstation, database limits and traffic mix matter. Measure separately with the application and PostgreSQL sharing a VM before using these numbers for deployment sizing.

### Separating startup from sustained traffic

At 55 actions/s over 120 seconds with seed 6731, the application completed 6,600 actions with 116 separate membership changes. Overall p50/p95/p99 were 17/183/1,158 ms. Every action over 900 ms arrived during the first five seconds. The 275 startup arrivals measured 524/1,368/1,858 ms. The following 6,325 measured 16/121/244 ms. These runs start after the metadata check succeeds and include the asynchronous calendar warmup. They do not include process startup before metadata responds.

The initial calendar scan and each different incoming agenda window were competing for the same search capacity. With the native snapshot reader, agenda requests now share one scan and one two-second deadline. The deadline permits independent date lookups if warmup stalls. Failed or invalidated scans also fall back. Remote paged stores still start their date lookups immediately. At 55/s the same seed gave a startup p95 of 1,345 ms in a 12-second control, 486 ms sharing the scan and 449 ms in a 30-second repeat with the deadline and membership changes. A second seed with scan sharing gave 851 ms. Variation between seeds warrants more than a single startup measurement.

A second 120-second run with scan sharing on R7 completed all 6,600 actions and 116 membership changes at the same rate and seed. Overall p50/p95/p99 were 17/159/364 ms and the maximum fell from 2,114 to 1,349 ms. Startup p95 fell from 1,368 to 690 ms. After startup p95 rose from 121 to 133 ms and p99 from 244 to 252 ms. This suggests a startup benefit. Shared host activity and additional page revisions varied between runs, so the small steady-state difference needs an isolated comparison. These runs predate the R8 policy projection.

On the clone with the current-only policy projection and bounded integrity check, seed 7265 at 55 actions/s for 45 seconds completed 2,475/2,475 actions (4,792 requests) with 43 separate membership changes. Overall p50/p95/p99 were 19/174/408 ms. The first 275 arrivals had p95 432 ms. The remaining 2,200 measured 18/127/251 ms. This exercises membership churn. The [policy history experiment](engine-comparison.md#bounding-integrity-checks-to-one-revision) measures a different write pattern.

After installing the combined policy extractor and generation 5 on the same clone, a Chromium audit completed 16/16 ready checks without reported errors in each mode. Slowest serial and simultaneous page readiness were 559 and 1,715 ms for the mixed workspace and 453 and 1,799 ms for the public workspace. These are loopback browser checks on a shared host during a separate engine test run. They verify navigation and rendering after migration. They cannot establish a public network latency budget.

### Higher arrival rate with changing membership

R9 on the same clone at 75 actions/s (seed 91239, 400 simulated identities) completed 4,500 actions in 60 seconds with 55 membership rotations. Overall p50/p95/p99 were 82/1,193/1,453 ms. The engine suite shared the host for part of the run. A second 30-second run using the same seed without that suite completed all 2,250 actions with 28 rotations. Median was 57 ms and p95/p99 were 1,083/1,156 ms. Excluding startup still gave p95 1,051 ms. Discovery p95 was 1,130 ms and facets 1,137 ms, compared with calendar 83 ms and access 115 ms. At this arrival rate 400 users would each act once every 5.3 seconds on average. This is a workload assumption. It does not demonstrate 400 simultaneous requests or subsecond service at that load. Trace database admission and execution separately for discovery and facets before attributing the delay to query planning.

### Diagnosing search saturation on R10

Use a disposable loopback clone and set `STOKE_CAPACITY_CLONE` as above. The example runs a separate server on port 18179 and writes synthetic data.

```sh
STOKE_CAPACITY_SEED=8751 bun scripts/engine-capacity.ts 75 30 --churn --varied --timing >actions.jsonl 2>search.log
bun scripts/engine-capacity-report.ts actions.jsonl 2250 75 search.log
```

The first table includes failed actions. The second shows independent p95 phase times in milliseconds for successful HTTP searches. One user action can start several concurrent searches. Never sum the percentiles. Queue measures time before admission, begin includes getting a connection, grant includes generation and role setup, plan covers compilation, and prefixHit or prefixMiss measures the speculative recent rows. Match includes fallback SQL or snapshot work. Hydrate includes loading bodies, projection and transaction completion. Serialize measures response construction. These elapsed intervals include scheduling delays. The harness logs phase durations and resource and operation categories without query values. Keep the stderr file private since unrelated server diagnostics can appear there.

With seed 91239 at 75 actions/s, the original 20-second run had 970 ms p95 admission delay for status facets and 297 ms p95 matching. PostgreSQL spent 39.3 CPU-seconds and was throttled in 176 of 213 periods including startup. Only 16 of 133 Task substring probes filled their ordered prefix, and none of the Composition substring probes did. A smaller speculative window for text probes (128 minimum versus 2,048 for titles and 512 otherwise) gave overall p95 of 191 ms versus 1,018 ms. Removing the text probe entirely gave 291 ms. Every run used the same four search slots. The smaller window keeps the complete fallback.

With the [page projection](engine-evidence.md#date-ordered-page-titles) too, the 30-second run at the same rate and seed finished 2,250 actions with 28 membership changes and zero failures. Overall p95 was 151 ms, discovery 242 ms and facets 245 ms. PostgreSQL used 47.7 CPU-seconds and was throttled in 109 of 313 periods. The ten repeated navigation queries understate the cost of a broader workload.

`--varied` mixes those queries with imported page and FHIR issue titles, including pasted titles and two- and five-word fragments. Synthetic write traffic cannot enter the query sample. Seed 8751 produced 160 distinct strings across 224 discovery actions. Each run below offered 2,250 actions at 75/s, issued 4,676 HTTP requests and rotated membership 28 times. All actions succeeded.

| Task substring strategy | Overall p95 ms | Discovery p95 ms | Facet p95 ms | Maximum action ms |
| --- | ---: | ---: | ---: | ---: |
| General term search | 1095 | 1251 | 1257 | 8950 |
| Issue listing for all summaries | 1061 | 1159 | 1171 | 2987 |
| Prefer a usable trigram, scan listing when absent | 385 | 510 | 502 | 1413 |

The outlier was `V2 9`. Neither word supplies an interior trigram. It fell from 8,950 to 470 ms. The final strategy conservatively recognizes runs of three ASCII letters or digits. Other scripts can still match via the scan. The middle run overlapped a diagnostic title sample. All runs used a changing clone on a shared host. A repeated seed controls the action sequence but cannot isolate host, cache and data changes.

The same strategy under seed 19527 (169 distinct queries) completed 2,250/2,250 actions and 28 rotations but p95 rose to 1,094 ms overall, 1,438 ms for discovery, 1,226 ms for facets and 1,107 ms overall after startup. The 218 Task substring requests consumed 31.39 summed seconds after admission, with p95 matching of 561 ms. Facets spent 1,057 ms at p95 in the queue. Queries including year and month fragments, common words and long document titles clustered. Do not treat 75/s as a reliable subsecond rate.

## Search on the Task listing

R11 moves the trigram index from the mixed search terms to the existing Task listing. A hit includes the version and modification date, so the sort can run before fetching the current resources. The lookup still enforces the active index generation, granted scopes and key restrictions. The final join checks the version. The Task heap is about 86 MB, compared with 3.43 GB of mixed terms. The trigram index fell from about 27 to 20 MB. A 22-query local check including pasted titles, fragments and punctuation returned identical ordered key and version hashes.

This table uses the same 400 simulated identities and two-CPU clone as above, with permission changes and varied queries. The first five rows are 30 seconds each. The last row is 25 seconds. Times are p95 milliseconds from scheduled arrival. R11 also raises the grouped preview threshold from eight to ten, which can trigger additional narrative searches.

| Run | Seed | Actions/s | All | Discovery | Facets |
| --- | ---: | ---: | ---: | ---: | ---: |
| R10 | 19527 | 75 | 1094 | 1438 | 1226 |
| R11 | 19527 | 75 | 1528 | 2907 | 1556 |
| R11 repeat | 19527 | 75 | 1089 | 1131 | 1236 |
| R11 | 8751 | 75 | 878 | 1068 | 1082 |
| R11 | 68291 | 75 | 4273 | 5010 | 2767 |
| R11 | 19527 | 60 | 196 | 276 | 327 |

All R11 actions completed without errors. The Task substring matching phase for seed 19527 fell from 561 to 62 ms at p95, yet the time spent waiting for database admission dominates under saturation. Seed 68291 spent 2612 ms at p95 waiting on Task substring reads. The 60/s run alone cannot establish reliable capacity. These are HTTP actions and some direct transaction writes. They do not model 400 constantly typing people.

Neon independently compared nine substring plans on R10. In its 40-query/s Task-only test, the listing plus multiword GIN intersection took 26 ms at p95. A separate compact title table with a 512-row prefix took 17 ms. These figures use different traffic, data coverage and host limits. Test multiword intersection on the existing listing before adding another maintained copy.

## Publication and discard on an imported database

A direct Composition write in the mixed driver omits the contributor lookup, publish preconditions and the reference checks for deletion. The small browser journey covers these semantics, but misses the cost of millions of unrelated references.

Run `bun scripts/engine-capacity.ts --publication` with the same disposable clone variable as above. This starts a private loopback server in public demo mode and writes five synthetic pages using the application HTTP API. It checks the exact source version on the publication record, edits the draft again, discards it, verifies absence and reads the retained revision. The two-second per-request ceiling detects gross regressions. It is a test budget on this clone, not a production SLA.

On 2.24 million revisions, the five publishes took 127, 28, 28, 30 and 44 ms. Discard took 82, 31, 20, 17 and 15 ms. This is a single user, a fresh application process and an already running database. A separate read-only check on the demo reproduced HTTP 502 at 9.94 s for the contributor query. With [indexed reference ranges](../src/engine/search/reference.sql) the same request took 144 and 67 ms. The incoming reference check used a bitmap index scan in 0.82 ms. No live draft was changed by the measurements.

## R12 multiple title terms

On the disposable clone we sampled 240 FHIR issue summaries in order of the hash of the key, alternating one, two, five and all words. We added short terms, punctuation and common combinations. For 248 eligible queries the first 21 ordered keys and versions matched the R11 baseline by hash. These times measure a single scoped database reader, including transaction setup. They exclude HTTP, the rest of discovery and browser work.

| Query mix | R11 median / p95 / p99 ms | R12 median / p95 / p99 ms |
| --- | --- | --- |
| All 248 | 10.4 / 58.8 / 118.7 | 9.3 / 36.2 / 130.4 |
| 168 with multiple terms of at least three characters | 9.8 / 25.4 / 58.8 | 9.0 / 21.1 / 36.2 |

The PostgreSQL function combines up to six suitable terms in the existing trigram index and checks every term against the same title. Expanding the recent prefix to 512 rows added work for selective queries, so the prefix stays at 128 for these probes. The overall p99 increased in this run. These data support the multiword plan but cannot establish an increase in concurrent capacity.


## Contended writes and workflow lookups

Neon’s R11 write audit found that the application retried HAPI conflicts but passed native precondition failures straight through. Reproduce the application path on the disposable clone with `bun scripts/engine-capacity.ts --contention`. Add `--two-workers` to start a second independent Bun server on port 18180 sharing only the database and object directory. Each run creates issues with distinct request IDs and comments from 12 additional accounts. The test checks contiguous numbers, comment persistence, Task participation, rejection of a stale user version and idempotent issue replay.

| Configuration | Concurrent creates accepted | Concurrent comments accepted |
| --- | --- | --- |
| Original native path | 1/12 | 1/12 |
| Rebuild derived writes on native 412, same retry budget | 11/12 | 12/12 |
| Also sequence writes to the same counter or comment parent, one process | 12/12 | 12/12 |
| Same code, two processes, two bursts | 24/24 | 24/24 |

The first corrected single-process burst took 907 ms to finish all creates and 537 ms for comments. A local queue reduces wasted races. PostgreSQL remains the correctness boundary. The transaction checks the version of the derived counter or participant list and commits it atomically with the write. A conflict rebuilds from the original request with bounded jittered retries. A client's explicit version never advances automatically. These bursts do not measure sustained throughput, and the initial test did not cover comment replay.

On the imported clone all 861 current Questionnaires with canonical URLs had matching search terms. A representative locked lookup in PostgreSQL took 53.25 ms and touched 4,403 shared buffers by parsing each body. Probing the existing exact term index with a full value recheck took 0.27 ms and touched 18 buffers. Neon independently measured 91.16 and 0.142 ms. These are single query plans, excluding HTTP and workflow evaluation. The scope, type, deletion and row locking rules are unchanged.

The native engine writes version-specific Provenance. Discard now leaves those records intact. The publication check verifies both draft proofs after deletion and the publication’s source reference. Five publishes took 83, 29, 25, 29 and 24 ms. Discards took 27, 7, 12, 11 and 13 ms. This is a short session with two draft versions.

The next revision stores a receipt for an explicitly keyed, single native Communication POST. The digest uses the original payload and conditional-create criteria. The key is bound to practitioner and agent device before the public bridge. Replays still run the proxy's access and thread checks, then return the committed comment without replaying notifications or repopulating caches with stale versions. The issue and wiki composers reuse the key for unchanged retries while mounted. New issue comments retain the text, in-flight request and retry identity across in-app navigation in a tab-local store for up to 50 issues. Switching identity or reloading clears the store. After an uncertain submission and reload, check the thread before creating another comment.

Three additional two-worker bursts on the imported clone completed 36 creates and 36 comments. Every replay to the other process returned the original comment ID and a changed body under that key failed with 409. During a separate run overlapping file scans, the slowest create took 25.35 seconds. Repeats took about 1.2 seconds for the slowest create. We need explicit storage contention measurements before attributing the outlier or budgeting tail latency.

An additional 30-second run at 60 actions/s (seed 68291, `--varied --churn`) completed 1,800 actions, 3,767 HTTP requests and 28 membership changes with zero failures. It drew 143 distinct discovery queries. Median / p95 / p99 were 20 / 203 / 507 ms. The first five seconds had p95 529 ms and the remaining 25 seconds had p95 116 ms. Discovery had the highest p95 at 431 ms. This workload includes 90 page writes. The contended comment and issue bursts above ran separately.


## Release d90c439f14d2f5c1

The discovery preview now continues both titles and narrative even when titles fill the first window. Repeating the 60 actions/s trial with seed 68291 on the isolated imported clone yielded 1,800 successful actions, 3,773 HTTP requests, 28 membership changes and 143 distinct discovery queries. Median / p95 / p99 were 20 / 196 / 411 ms. The first five seconds had p95 418 ms and the remaining 25 seconds had p95 120 ms. Discovery p95 was 352 ms. These numbers include only the initial search, excluding expansion. The variation between short runs is too large to attribute the difference to the change. Browser checks on Woodear covered appending, retries and navigation separately.

Issue filters returned 86.5 MB decoded over 360 actions. Outlines returned 43.7 MB over 90 actions. Together those accounted for 62% of the 209.8 MB decoded in the trial. The following measurements replace this trial as the baseline for discovery and outline payloads.

## Response size and first loads

Two issues affected earlier trials. Synthetic minutes and prefix tests grew FMG from 717 imported pages by 9,423 rows in one reused clone. Discovery skipped excerpts requested in both search screens. These effects went in opposite directions. Use a fresh imported clone, run index upgrades and analyze, and keep writes in their own space. The driver now checks the origins of the three measured outlines, reuses at most one synthetic page ID per writer and requests excerpts by default. It asks for gzip and measures bytes before decompressing them. Use `--identity` for an uncompressed control.

On a clean clone the initial outline sizes were 717 for FMG, 1,737 for FHIR and 1,445 for FHIRI. Run `scripts/engine-capacity.ts --outlines` on the candidate and pass `--unconditional` on the old build. Every one of 100 paired first reads across these spaces and OO had identical sorted row digests. The median and p95 were 16.7 and 31.7 ms before, 16.8 and 35.3 ms after. There is no clear first-load improvement. On 100 unchanged revisits the medians were 15.5 and 9.9 ms, p95s 29.1 and 20.8 ms. Response bodies fell from 4,624,650 bytes to zero. Every revalidation still queries PostgreSQL under the current grant, then hashes the visible result. Chromium reuses its in-memory hierarchy on 304. A revision change returns fresh rows and a different validator. Membership revocation returns 404 even with an old validator.

### Discovery with excerpts

Use `bun --no-env-file scripts/engine-capacity.ts --varied --compare-excerpts` with the disposable clone configuration. Compare entire first-page discovery results for each type, including ordering, URLs, next-page availability and excerpts. The 100-query sample included short lookups, IDs, phrases and pasted titles. All 200 comparisons agreed. Page responses for 1,277 hits including 208 excerpts fell from 14,650,440 to 158,230 encoded bytes. Issue responses for 830 hits including 163 excerpts fell from 963,767 to 492,042 bytes. The comparison checks parity with existing results. It does not score relevance.

The mixed runs used seed 19527, `60 30 --varied --churn`, one fresh Bun worker per trial and no database cache flush. Each completed 1,800 scheduled actions with zero failures, 3,752 HTTP requests and 139 distinct queries across 180 discovery actions. Independent membership changes passed 28 and 29 times respectively. Each included 90 database writes with HTTP verification.

| Discovery implementation | All p50 / p95 / p99 ms | First 5 s / later p95 ms | Discovery p50 / p95 / p99 ms | Discovery encoded MB | Total encoded / decoded MB |
| --- | --- | --- | --- | --- | --- |
| Browser excerpts, full bodies (`--full-bodies`) | 18 / 141 / 240 | 162 / 131 | 95 / 255 / 402 | 28.27 | 42.22 / 271.66 |
| Server excerpts | 16 / 123 / 187 | 152 / 105 | 77 / 205 / 377 | 3.86 | 17.82 / 188.42 |

A second pair with seed 68291 reversed the order and used the updated alternatives planner for both runs. Each completed 1,800 actions, 3,773 HTTP requests, 143 distinct discovery queries and 29 membership changes without errors. Full bodies versus server excerpts yielded 24.80 versus 3.67 MB encoded for discovery and 39.01 versus 17.88 MB overall. Discovery p95 barely changed (220 versus 219 ms). Overall p95 fell from 126 to 114 ms but the first five seconds and p99 were slower with server excerpts (156 to 205 ms and 194 to 216 ms respectively).

The strongest result is the transfer reduction. Latency varies between short runs. This rate corresponds to 400 people averaging one action per 6.7 seconds. The run excludes network transit to the VM, sustained simultaneous editors, browser rendering, deep search scrolling and server restarts under load. The earlier no-excerpt control (`--no-excerpts`) had p95 113 ms overall and 216 ms for discovery. Comparing compression libraries alone changed less. Replaying 199 bodies (16.78 MB) with `--compression` took 80.4 ms at the default setting for 1.59 MB output versus 39.4 ms with libdeflate level 1 for 1.84 MB. Keep the current codec pending stronger end-to-end evidence.

### FHIR alternatives from Neon's concurrency experiment

Neon's S5 workload passed raw pasted titles through URL encoding without FHIR escaping. This exercised legal comma-separated alternatives. The application escapes literal commas, so the outlier cannot be generalized to ordinary pasted titles. Reproduce the underlying plan with `bun --no-env-file scripts/engine-title-alternatives.ts`. Each repetition uses an independent Engine on the same imported clone under public visibility, with first-page ID digests and no reused result window. Compare three runs of each query before and after the planner change. A reused window had hidden several seconds of work on repeat requests.

| Task summary alternatives | Before median ms | After median ms |
| --- | ---: | ---: |
| asynchronous or DocumentReference | 3,340 | 14 |
| minutes or ballot | 3,367 | 16 |
| Patient access or SMART | 3,386 | 38 |
| Two absent terms | 2,903 | 6 |
| minutes or zz | 3,269 | 113 |
| Literal minutes,ballot | 5 | 6 |

All ordered first-page hashes agreed. An existing ordered prefix can still answer common queries. On a miss, the old generic plan probed terms for every Task. Indexed choices now use a lateral lookup per distinct alternative. The query consumes the resulting keys as a set. For short alternatives the planner can check the whole disjunction in one scan of visible Task summaries. These timings cover a small sample of direct engine queries on the local clone. Neon's worker count, storage pressure and corpus differ.

## Transaction batching and contention between workers

These local experiments use a disposable copy of the large import with accumulated synthetic writes, including about 9,000 extra pages. Use a fresh clone for comparisons of mixed traffic. The measurements below isolate two questions.

### How much time do per-resource round trips cost?

Run `bun --no-env-file scripts/engine-write-bench.ts` with STOKE_CAPACITY_CLONE set to a disposable loopback database. The script leaves a unique scope behind. Each run checks 558 revisions and their outbox records, response IDs, versions and readback. It exercises the engine transaction entry point directly. It excludes HTTP, application authorization and form orchestration.

Median transaction time in ms, running baseline, candidate, candidate, baseline on the same PostgreSQL 16 instance. Each column shows the two medians for one version. Each size has one warmup. Mixed bundles update even-indexed Tasks and create the rest.

| Tasks | Work | Samples per run | Before | Batched |
| ---: | --- | ---: | ---: | ---: |
| 1 | Create | 16 | 9.8 / 9.5 | 8.1 / 8.0 |
| 1 | Update | 16 | 8.6 / 9.7 | 8.6 / 8.8 |
| 5 | Create | 16 | 28.4 / 25.7 | 19.7 / 21.5 |
| 5 | Mixed | 16 | 26.1 / 24.2 | 22.3 / 23.7 |
| 40 | Create | 4 | 150.1 / 153.3 | 108.4 / 96.2 |
| 40 | Mixed | 4 | 151.0 / 161.2 | 98.3 / 100.8 |

The strongest signal is in larger bundles. These samples are too small to estimate tail latency. Resolve conditional targets first, lock heads in key order, check versions and write bounded batches of heads, revisions, terms and outbox rows inside one serializable transaction. Flush at 256 changes or 4 MiB of projected resource bodies. Reference checks can still reject the whole transaction after an earlier batch. The 260-entry regression exercises this rollback, conditional-create reuse, updates and tombstones.

### Will two workers race to allocate the same issue number?

Run `bun --no-env-file scripts/engine-capacity.ts --contention --two-workers --burst` on the disposable clone. Three rounds each issued 24 concurrent creates against one tracker followed by 24 concurrent comments on one issue. Times are the slowest HTTP request in each round, in ms.

| Variant | Creates accepted | Comments accepted | Create maxima | Comment maxima |
| --- | ---: | ---: | --- | --- |
| Before | 71/72 | 71/72 | 1765 / 2498 / 2519 | 779 / 1183 / 926 |
| Batched | 72/72 | 72/72 | 2483 / 1949 / 1810 | 1518 / 1118 / 1059 |
| Batched with separate scheduling pool and single-update path | 72/72 | 72/72 | 2037 / 1736 / 2278 | 715 / 624 / 799 |

Both baseline failures returned 412. Batching alone still produced internal version and serialization retries. A traced prototype using advisory locks in the shared pool eliminated those retries but had create maxima of 2882 / 2901 / 2414 ms. Tracing was disabled for the last row. The pool and single-update changes were measured together. These are burst observations, insufficient for a general throughput claim.

The local queue gives each process one waiter per popular key. The native proxy now takes ordered PostgreSQL transaction advisory locks before reading the tracker counter or deriving participants on a comment. A separate lazy pool uses up to four connections per worker. Its transactions hold only scheduling locks. The write transaction still enforces authorization, version checks, isolation and idempotency. A lost scheduling connection can let a competing writer through. The command remains subject to those checks and is never replayed solely because releasing a lock failed. Replays and rejection of stale user edits passed in all three final rounds.

Same-key admission still holds the lock through multiple HTTP reads and serializes the burst. The next experiment should shorten that interval and measure fairness under independent keys, pool saturation and concurrent policy changes. See [Neon's independent experiments](engine-comparison.md#independent-write-experiments).

The candidate passed all 288 engine tests with `ENGINE_HISTORY_SCALE=1 bash scripts/engine-check.sh` on a separate PostgreSQL 16 test instance. The 100,005-Task facet regression took 56 seconds including fixture creation. A sample during the run showed the fixture transaction spending over 35 seconds in COMMIT. Measure deferred per-row listing updates separately from search before attributing that time to the facet query.

## Task listing maintenance

In the original 100,005-Task fixture, the deferred constraint trigger read final terms and upserted the listing once per Task. On an isolated PostgreSQL 16 instance with a two-CPU limit, 2 GiB of RAM, tmpfs and nested statement profiling, a 5,000-Task probe spent 1,856 ms in deferred constraints. The listing statement ran 5,000 times but planned only six times. Forcing generic plans on the old function gave 1,857 ms. A separate explicit set insert with the row trigger disabled took 272 ms plus 193 ms for remaining deferred work.

[Statement triggers](../src/engine/search/task-batches.sql) now capture changed Task keys in groups of up to 2,048 per index slot. PostgreSQL holds each group in an owner-only unlogged table. The deferred constraint trigger reads the final indexed terms, updates the logged listing and removes its own scratch tuple in the same transaction. A rollback removes all three changes. Readers never have to repair stale entries. Generation builds, restore and writes follow the same path. The offline bulk loader can still build its own listing with the INSERT trigger disabled.

A first implementation used `key=any(keys)`. For 5,000 single-key statements it spent 8,860 ms in deferred work. A parameterized lateral lookup reduced this to 5,827 ms, still with 5,001 plans and 2,930 ms of planning. Use a generic plan only inside the refresh function. The bounded key probe avoids repeatedly scanning a growing import even before the first ANALYZE. Scratch rows add write overhead. In a separate 3,000-Task run, single-key statements took 934 ms to stage heads and 1,143 ms for deferred work, up from 793 and 1,100 ms. With 40-key statements those times were 163 and 399 ms, down in aggregate from 152 and 1,082 ms.

| 100,005 synthetic Tasks | Stage heads, revisions and terms | Deferred constraints | First status and owner facets | Repeat |
| --- | ---: | ---: | ---: | ---: |
| Per row | 13,313 ms | 38,917 ms | 743 ms | 741 ms |
| Per batch | 12,748 ms | 12,851 ms | 601 ms | 595 ms |

One sample per implementation with the batched variant first. Both counted 100,003 visible Tasks. Timed SET CONSTRAINTS ALL IMMEDIATE before commit to separate deferred work. For a repeatable end-to-end check use `ENGINE_HISTORY_SCALE=1 bash scripts/engine-check.sh --focus src/engine/store.test.ts`. That fixture logs deferred work as part of commit and runs without the profiler. A separate regression checks multiple blocks, two index generations, edits, a savepoint rollback and private Tasks.

On the imported clone, 40-Task create median times in two runs went from 96.9 / 96.8 ms to 86.9 / 83.3 ms. Mixed update and create medians went from 93.0 / 91.3 to 79.3 / 84.4 ms. The five-Task cases overlapped. These are incremental to the transaction batching change above. Three more two-worker bursts accepted all 72 creates and 72 comments. The last request finished in 1,600–1,637 ms for creates and 653–694 ms for comments. The in-place upgrade ran twice on the clone. After the bursts there were zero leftover scratch rows and every Task head had the matching listing version.

## Concurrent contributions across application processes

`STOKE_CAPACITY_SEED=19527 bun --no-env-file scripts/engine-capacity.ts 60 30 --varied --churn --contributions --two-workers` needs STOKE_CAPACITY_CLONE pointing to a disposable copy. Omit the last flag to use one worker. The 400 simulated identities stay pinned to workers for ordinary actions. Both processes read each permission change before the next rotation. The driver includes these checks in the load but reports them separately from action times.

One action per 20 is a write. Successive decks rotate between populating and submitting an issue form over HTTP, posting a comment, saving a wiki page through the engine and posting another comment. One third of comment choices target the same issue and the rest draw from imported FHIR Tasks. The HTTP flows immediately verify the issue number or comment, author and participant on the other worker. Page saves include an HTTP readback. The driver checks unique issue numbers, required status codes and query completeness. The separate burst test also verifies idempotency and stale version handling.

The runs below used one fresh copy of the 15 GB import sequentially, starting new Bun processes each time and leaving PostgreSQL running. The first two used the same seed, 139 distinct discovery queries each and 3,888 timed HTTP requests each. The third used seed 68291 and 189 distinct queries. All three used the new listing triggers and the previous facet code. The simulation's status chart uses a single business-status field. It does not exercise the multi-field path measured separately below.

| Workers | Actions/s | Successful actions | Membership changes | All p50 / p95 / p99 ms | Create p95 | Comment p95 | Discovery p95 |
| ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| 1 | 60 | 1,800/1,800 | 29 | 17 / 196 / 453 | 179 | 110 | 491 |
| 2 | 60 | 1,800/1,800 | 26 | 17 / 315 / 1,282 | 588 | 343 | 853 |
| 2 | 85 | 2,550/2,550 | 23 | 103 / 1,680 / 2,838 | 1,468 | 1,277 | 3,200 |

At 60 actions/s, 400 active people average one action every 6.7 seconds. Each 30-second trial has only 23 issue creates and 45 comments. The 85/s run succeeded but had unacceptable tail latency. These loopback measurements omit browser work, internet transport, real-time editing sessions and sustained background imports. Trials share a PostgreSQL container with other local databases. Single runs in this order do not establish that adding a worker caused the difference.

## Search concurrency across workers

Two application processes each admit five scheduled searches by default with a ten-connection pool. Both use the same two-CPU PostgreSQL instance. We tried a ceiling of two per worker before acquiring a connection or checking access. This leaves more capacity for reads and edits. The setting is per pool, so adding a worker still increases the combined limit.

Run the contributions command above at 60 actions/s for 20 seconds with `--two-workers --timing`. Set `STOKE_ENGINE_SEARCH_LIMIT=2` for the reduced configuration. The initial comparison used an equivalent constant in a scratch checkout. The same imported clone accumulated writes across trials. The first pair had 93 distinct discovery queries and the second had 103. We repeated the first leg of the second pair after the driver exited during reporting. Each recorded run completed 1,200 actions without error, including 15 issue creates and 30 comments.

| Seed | Searches per worker | All p50 / p95 / p99 ms | Discovery p95 | Create p95 | Comment p95 | PG CPU seconds | Throttled periods |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 48267 | 5 | 26 / 430 / 827 | 1,608 | 463 | 459 | 34.1 | 91/249 |
| 48267 | 2 | 18 / 199 / 620 | 377 | 292 | 81 | 32.2 | 55/256 |
| 68291 | 2 | 17 / 188 / 500 | 424 | 253 | 82 | 31.9 | 49/254 |
| 68291 | 5 | 18 / 232 / 545 | 476 | 663 | 308 | 32.5 | 62/250 |

The smaller budget improved overall p95 and reduced CPU throttling in both orders. Individual paths varied. For the second seed, tracker p95 went from 301 to 409 ms and median discovery from 93 to 113 ms. CPU counters include setup and other databases in the same container. These short samples support a configurable ceiling. They give too little evidence to choose a universal default.

A follow-up used the environment setting in the application and the stricter participant check on comment readback. Two workers handled 85 actions/s for 30 seconds each with seed 68291, 189 distinct discovery queries and timing instrumentation off. Each run completed 2,550 actions including 32 creates and 63 comments, across 5,502 HTTP requests. The lower ceiling ran first. One overlapping launch refused the occupied port before issuing traffic and was restarted once the previous workers exited.

| Limit | Permission rotations | All p50 / p95 / p99 ms | Discovery p95 | Tracker p95 | Create p95 | Comment p95 |
| ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 2 | 28 | 32 / 1,058 / 1,217 | 1,423 | 1,098 | 270 | 123 |
| 5 | 24 | 114 / 1,631 / 2,811 | 3,137 | 1,671 | 750 | 417 |

Edits benefited substantially, but even the smaller limit left tracker and filter p95 above a second. Before increasing the offered rate, separate queue time from execution time at saturation and retest with a longer steady period.

## Multi-field and reference facets

[Run the direct facet benchmark](../scripts/engine-facet-bench.ts) on a disposable imported clone. It uses an anonymous scoped reader, measures two aggregations inside a repeatable-read snapshot and emits an ordered digest. Each call covers all visible matches. It excludes HTTP and rendering. For one case use `bun --no-env-file scripts/engine-facet-bench.ts fhir-status,owner`.

The previous generic query joined an opaque field recordset to 20 million search terms. The FHIR tracker plan chose a sequential scan. The repeated 12-second timeouts were inconclusive about result equality. A longer run returned 53,350 Tasks and 228 buckets in 29,011 ms, with the same ordered result digest prefix `a138b8636b93efab` as the revised query. Narrow queries already used index probes. A prototype that scanned every requested field before intersecting the hits regressed HTA status and owner from 6 ms to 67 ms warm. The revised query joins the hit set inside each index branch, so PostgreSQL can select probes or scans.

| Status and owner | Visible Tasks | Buckets | First / repeat ms |
| --- | ---: | ---: | ---: |
| HTA | 166 | 17 | 18 / 7 |
| FHIR | 53,350 | 228 | 106 / 107 |
| All | 161,277 | 317 | 242 / 240 |

These are samples on a partly warm import. The all-Task query requesting status, owner, business status and tracker together still took over a second in the prototype. The covering index took 541 MiB and its overflow companion 152 KiB. Its write and storage costs need to be included in deployment sizing. The synthetic 100,005-Task regression with both the new triggers and the facet compiler measured 12,649 ms to stage, 12,021 ms to commit, 102 ms for the first facets and 116 ms for the repeat.

## Grouped Task counts

The first 50 seconds at 85 actions/s with the two-worker ceiling of two had 1,042 ms p95 admission delay for ordered Tasks. The same requests took 93 ms p95 after admission. The separate percentiles cannot be added. The [report](../scripts/engine-capacity-report.ts) computes service time by summing each successful search's measured phases after leaving the queue. One global search invokes multiple requests. In another 30-second run at 75/s, PostgreSQL reported 503,025 shared buffer reads for the Task listing and 359,775 for indexed terms. Many were served by the OS cache. These are 8 KiB blocks requested by PostgreSQL, not physical disk reads.

The 161,498 Task rows occupied 83 MiB. Only 2,327 combinations of generation, scope, tracker references, statuses, business status codings, workgroups and specifications were distinct. The [count projection](../src/engine/search/task-counts.sql) records the number of live Tasks per combination. The writer appends the signed difference in the same transaction that publishes a listing. This avoids updating a single counter for every submission in a tracker. A new assignment or edit with unchanged dimensions contributes zero. Compaction folds exactly the rows removed by DELETE RETURNING and leaves concurrent appends in place. It needs no pause in serving readers.

Only a security-barrier view over net positive groups in visible scopes of the active index generation is readable by the engine reader. Private raw changes and the folding function stay with the owner. Grants restricted to individual keys use the original authorized rows. Counts reuse the same compiled predicates as the listing, including missing, repeated and negated values. Filters that need an ungrouped field, graphs or `_filter` keep the row-level path. Ordinary counts, status facets and totals for eligible ordered seeks can use the projection. A sort visiting the full set of keys still counts in that pass.

Run `bun --no-env-file scripts/engine-facet-bench.ts --compare-counts` against a disposable imported clone to compare both paths within the same reader snapshot. All twelve ordered results matched after two further mixed runs. The business-status samples below exclude HTTP. The projection introduces a small cost for narrow trackers.

| Tracker | Visible issues | Listing ms | Grouped first / repeat ms |
| --- | ---: | ---: | ---: |
| HTA | 166 | 1 | 3 / 2 |
| FHIR | 53,679 | 75 | 22 / 22 |
| BALLOT | 103,222 | 136 | 3 / 3 |
| All | 161,606 | 201 | 9 / 11 |

Cost depends on distinct combinations and recent changes. High-cardinality fields work against compression. Keep arbitrary labels, identifiers and people out of this projection. Measure the number of changes and time to fold before choosing a maintenance schedule.

### Counts and history in mixed traffic

Two processes, two scheduled searches per pool, 85 actions/s, 400 synthetic users and the contribution, churn, varied and timing flags. Each run used the same growing clone without restarting PostgreSQL. The 50-second pair completed 4,250 actions and 47 rotations per run with 274 distinct discovery queries. The 45-second pair completed 3,825 actions and 42 rotations per run with 253 distinct queries. No action failed. A control launch in the second pair lacked a documentation file and exited before traffic. The table uses the subsequent complete run.

| Seed | Reader in run order | All p50 / p95 / p99 ms | Tracker p95 | Discovery p95 | Comment p95 | PG CPU seconds |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 79451 | Previous | 31 / 1,033 / 1,197 | 1,078 | 1,317 | 182 | 95.4 |
| 79451 | Group counts even for full sorts | 23 / 494 / 1,087 | 960 | 1,024 | 98 | 93.1 |
| 79451 | Revised counts and history | 19 / 246 / 1,046 | 509 | 572 | 78 | 89.2 |
| 37513 | Revised counts and history | 24 / 1,055 / 1,235 | 1,090 | 1,291 | 183 | 83.6 |
| 37513 | Previous reader with count triggers still active | 33 / 1,117 / 1,521 | 1,254 | 1,840 | 109 | 88.5 |

CPU time fell in both orders. Tail latency depended heavily on the seed. At this rate the system cannot reliably deliver a subsecond p95, and the second seed exposed a comment regression. The revised builds include the [history changes](engine-comparison.md#which-scans-reproduced). The first grouped prototype double-counted work on full sorts, spending 22.7 summed seconds matching ordered Task searches compared with 15.5 in the control. Restoring the inline window count for these sorts gave 15.7 seconds. Summed durations include database waiting and overlapping requests.

### Scheduling trade-off

Two scratch alternatives repeated seed 37513 with the revised reader at 85 actions/s, 45 seconds, two processes and two scheduled searches per pool. Each completed all 3,825 actions. All rows below show p95 milliseconds.

| Selection policy | All | Tracker | Discovery | Create | Comment |
| --- | ---: | ---: | ---: | ---: | ---: |
| Current preference for bounded projected text | 1,055 | 1,090 | 1,291 | 230 | 183 |
| Arrival order | 629 | 751 | 1,404 | 251 | 91 |
| Preference only for projected substring requests of at most 24 matches | 898 | 1,047 | 1,336 | 231 | 118 |

Each run used about 84 PostgreSQL CPU seconds. Arrival order shifted delay from trackers and filters toward completing discovery. Each policy saw only one run with this seed, spaced apart and with accumulated edits. Keep the scheduler unchanged pending a test that also measures time to the first useful group. Whole-action completion time can hide whether the requested page or issue arrived promptly.

After 300 more creates, folding 2,627 changes and base rows into 2,327 groups took 32 ms. A two-way EXCEPT ALL against fresh grouping of all 161,798 live Tasks returned zero differences. The table and indexes grew from 1,232 to 1,992 KiB immediately after folding. Reclaimed tuples need vacuum or reuse. Repeated folding after each edit would waste write capacity.

## Time to a stable search result

The [preview trace](../scripts/engine-capacity-preview.ts) observes the same partial callbacks as quick search. It measures from the scheduled arrival to the first page or issue link, then to the last time that leading page or issue destination changed. A local shortcut cannot satisfy this test. The [report](../scripts/engine-capacity-report.ts) prints coverage and failures separately. The trace does not measure painting, the 85 ms typing delay or whether the leading result solved the task. The expanded page publishes fewer partial groups. See [browser measurements and relevance review](engine-discovery.md#live-palette-on-the-full-import).

A bounded native title search requests one extra row. When the window is complete, another query with the same filters plus author can only return pages we already have. The response already includes authors and attesters. Skip that request on complete windows, retain it on overflow and keep the early parallel probe on older servers. No saved result cache or broader grant is involved.

Same two workers and 85 scheduled actions/s as above, with varied queries, mixed contributions, access rotation and search timings. Each worker admitted two searches at once. Run order was 37513 before and after, then 79451 after and before. The clone accumulated test writes. All 16,150 actions succeeded. Each build ran 808 searches across the two seeds. All returned a page or issue.

| Seed and build | Searches | HTTP calls for discovery | First p95 ms | Stable p95 ms | Complete p95 ms | Lead changed | All actions p95 ms | PG container CPU seconds |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 37513 before | 383 | 2,791 | 558 | 558 | 1,209 | 46 | 1,035 | 83.5 |
| 37513 after | 383 | 2,524 | 480 | 480 | 1,162 | 61 | 1,021 | 82.5 |
| 79451 before | 425 | 3,106 | 269 | 282 | 998 | 44 | 449 | 92.6 |
| 79451 after | 425 | 2,799 | 156 | 181 | 559 | 70 | 224 | 90.4 |

This removed 574 of 5,897 discovery requests (9.7%). The number of searches with a changing lead rose from 90 to 131. A different source can win the initial race. The keyboard handler freezes results on navigation. These two runs leave uncertainty around latency and pointer stability, especially under CPU throttling. A single tail percentile would overstate predictability. They provide no new HAPI comparison.

The separate `bun --no-env-file scripts/engine-capacity.ts --preview-check` mode uses 50 imported titles and 50 fragments with 40 distinct author preferences. The authorization identities remain synthetic load readers. An initial attempt to use an imported author as a rehearsal login returned 401. Under normal load-reader access, 93 previews contained a personal page, 42 title windows overflowed, and 99 author probes became 41. Total requests went from 730 to 672. The ordered responses including all groups, overflow and continuation state had the same SHA-256 digest prefix `e13b284293751f92` in both builds. This isolated the probe change before the separate meeting date ranking adjustment.

## Cross-field issue discovery

R19 compared the same build with and without `--narrative-only` in the [capacity driver](../scripts/engine-capacity.ts). Both paths retained summary lookup and maintained the new GIN index. Only unquoted multiword issue discovery changed. Two application workers each admitted two simultaneous searches. The PostgreSQL container had two CPUs and 1.25 GiB. The 400 simulated actors shared a scheduled **85 actions/s** across varied reads, contributions and permission changes. The clone accumulated writes. The table follows run order.

| Seed and issue retrieval | Stable p95 ms | Complete p50 / p95 ms | All actions p95 ms | Create / comment p95 ms | PG CPU seconds |
|---|---:|---:|---:|---:|---:|
| 37513 cross-field | 495 | 138 / 1,184 | 1,011 | 240 / 106 | 83.1 |
| 37513 narrative | 600 | 136 / 1,243 | 1,048 | 274 / 101 | 82.2 |
| 79451 narrative | 186 | 128 / 588 | 246 | 233 / 91 | 91.0 |
| 79451 cross-field | 217 | 125 / 600 | 280 | 275 / 97 | 91.6 |

The 45 s pair used 253 distinct queries and 2,524 discovery HTTP requests per run. The 50 s pair used 274 and 2,799. All 16,150 actions completed without error, including 808 discovery actions per variant. The two pairs disagree on latency direction. The evidence supports a [relevance improvement](engine-discovery.md#cross-field-issue-discovery-on-the-full-import) with similar request volume. It does not establish increased capacity, a guarantee for 400 concurrent requests or an advantage over HAPI.

A separate [write benchmark](../scripts/engine-write-bench.ts) on the clone alternated index present, absent, absent, present, with 558 durable resource writes per run. The index occupied about 12 MiB and took 6.4 s to recreate. Single-create medians were 7.7 and 8.4 ms with it, 6.4 and 8.5 ms without it. For 40 creates, medians rose from 73.7 and 79.6 ms to 85.2 and 90.4 ms. For mixed 40-resource bundles they rose from 77.7 and 77.4 ms to 86.0 and 97.6 ms. There were only four samples per large batch type per run, and generated Tasks lacked realistic group and specification arrays. Measure bulk imports with populated fields before relying on this estimate.

## Reference queries and summary alternatives

R20 compares the local R19 planner and the revised planner on a single imported clone with 111,904 Communications. The public reader saw three comments for the rare author and 10,162 for the most frequent. No new indexes or database migration were needed. PostgreSQL still performs authorization and all set operations.

The [chain benchmark](../scripts/engine-chain-bench.ts) takes the local clone URL in `STOKE_CAPACITY_CLONE`. Run it on a quiet, unchanged clone. The first command checks every matching key and version in order and reports SQL plans. The second times the reader through JSON parsing. Both emit one JSON record per case and iteration. Optional `PLANS` writes private query plans to a local directory.

```sh
bun --no-env-file scripts/engine-chain-bench.ts 1
bun --no-env-file scripts/engine-chain-bench.ts 3 --reader
```

The reader compares full matching snapshots with 25 entries on the first page, using the actual workbench sorter for branch queries. Each request uses a distinct actor, public scope and an empty private key list to exclude shared results. These medians cover three measured iterations in alternating query order after a warm-up. The original build ran first. Timings include planning, snapshot construction, sorting, hydration, serialization and parsing. They exclude login, grant resolution, HTTP transport and browser rendering. The local PostgreSQL container had two CPUs and 1.25 GiB. These are single-request measurements under a fixed grant, separate from the mixed capacity runs.

| Search | Visible issues | Original ms | Revised ms |
|---|---:|---:|---:|
| Rare comment author | 2 | 3.95 | 3.05 |
| Most frequent comment author | 5,566 | 195 | 139 |
| Same comment from frequent author mentioning FHIR | 969 | 222 | 165 |
| Either of two sender name prefixes inside one reverse filter | 6,026 | 1,686 | 169 |
| Owner or commenter by name prefix in `_filter` | 609 | 120 | 33 |
| Same question through `Task/$or` | 609 | 125 | 49 |
| Owner and commenter by name prefix | 10 | 86 | 23 |
| Two rare summary substrings in `_filter` | 61 | 97 | 17 |
| Same alternatives via `summary:contains` | 61 | 17 | 17 |
| Two common summary substrings in `_filter` | 90,586 | 369 | 272 |
| Same alternatives via `summary:contains` | 90,586 | 509 | 254 |
| Common summary or owner prefix, restricted by priority | 36 | 161 | 24 |
| Common summary or frequent comment author | 94,321 | 507 | 316 |

**What changed.** A reverse hop can evaluate its child predicates against the visible edge key directly. For the frequent commenter this removed 50,810 shared buffer accesses to resource heads. Forward and reverse hops now supply sets of keys to their containing expression. Combining two such sets in PostgreSQL avoids scanning every visible issue for an OR or repeatedly computing one side of an AND. The [query guide](engine-search.md#how-combined-searches-run) describes the authorization and correlation rules.

**What failed.** Combining every indexed predicate into one union performed poorly when a title lookup returned far more rows than PostgreSQL estimated. A first broad title experiment took about 650 ms of SQL time against 278 ms originally. A later stress case mixing a common title, an owner prefix and priority took over eight seconds. The retained planner shares a bounded probe and scan fallback across ordinary and Boolean summary alternatives. It leaves summary comparisons in mixed disjunctions on the folded listing row. Even a rare mixed query can still scan the listing. A 24-hit mixed query took 101 ms originally and 95 ms after.

**Limits.** Totals and first-page entries matched across all 32 cases. Digests of all ordered IDs and versions also agreed across 481,369 matches summed over the cases, including repeated issues across queries. The SQL comparison uses the same sort for branch and ordinary plans to compare membership independent of workbench presentation. Baseline timings varied substantially across runs, including 3.16 s for the nested sender case in an earlier 25-case pass. The new reader measured 172 ms on that earlier run. This demonstrates the cost of these query shapes on one import. It establishes neither multiuser capacity nor a comparison with HAPI. Private grants, changed and deleted edges, duplicate paths, overlapping summary alternatives and the 4,096-posting boundary have separate PostgreSQL regression tests.

## Grouping independent reads in one authorized snapshot

Neon tried resolving one grant for several requests on its R17 branch. The local experiment uses the existing native reader and a read-only FHIR batch. The [driver](../scripts/engine-capacity.ts) groups requests started together by the same action, for the same actor. This covers issue detail, home and discovery. All entries execute sequentially on one PostgreSQL connection under repeatable read. Other actions retain their usual HTTP paths. Each new batch resolves the grant again. There is no result cache or cross-user grouping.

Use a disposable imported journey clone and two Bun workers. Set `STOKE_ENGINE_SEARCH_LIMIT=2` and `STOKE_CAPACITY_SEED` as below. Run `bun --no-env-file scripts/engine-capacity.ts 85 45 --two-workers --varied --churn --contributions --timing` with and without `--read-batch`. Use 50 seconds for the second seed. The application ran outside PostgreSQL's two-CPU, 1.25 GiB container. CPU seconds include database work during application startup for each run and any other database activity in the same container. The database stayed up, and the two app workers restarted for each run.

| Seed and mode in run order | Actions | HTTP requests | All p95 ms | First page or issue p95 ms | Discovery complete p95 ms | PG CPU seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 37513 separate | 3,825 | 7,971 | 1,220 | 1,218 | 2,292 | 89.0 |
| 37513 grouped | 3,825 | 5,241 | 425 | 662 | 931 | 79.8 |
| 79451 grouped | 4,250 | 5,820 | 201 | 303 | 437 | 85.6 |
| 79451 separate | 4,250 | 8,857 | 819 | 526 | 1,261 | 94.6 |

All 16,150 actions completed without an observed error. Grouping saved 34% of HTTP requests, about 10% of PostgreSQL CPU and only 1.6% of compressed bytes across both pairs. Tracker p95 also improved from 1,280 to 657 ms and from 1,074 to 228 ms even though the tracker query itself was unchanged. Lower queue pressure is a plausible explanation. Discovery median worsened from 142 to 154 ms for seed 79451. Grouping delays presentation until the slowest entry finishes. The absence of changes to the leading result with batching partly reflects this delay.

These runs used 400 simulated identities, a rotating access policy and varied search terms. At 85 actions per second, 400 active users would average one action every 4.7 seconds. This is a short, scheduled HTTP workload. It does not establish sustained browser capacity on a shared two-core VM. The same server supported both modes and the experiment only changed the driver. Independent Neon timings use a different baseline and machine budget. A like-for-like HAPI measurement is still outstanding.

**Single-user check.** Run `--preview-check --read-batch` on the same clone. Each of 100 searches from 40 authors ran twice, alternating the order. These cases exercise title searches, author probes, overflow, snippets and ranking. They use the preview fixture's existing text search settings. The mixed workload also enables cross-field issue discovery. Every completed result matched its paired result by deep equality, including order and continuation information. The table reports first page or issue and final callback latency in milliseconds, measured on loopback without browser rendering.

| Pair | Mode | HTTP calls | First p50 / p95 | Complete p50 / p95 |
| --- | --- | ---: | ---: | ---: |
| A | Separate | 672 | 25 / 46 | 87 / 266 |
| A | Grouped | 300 | 72 / 258 | 145 / 579 |
| B | Separate | 672 | 25 / 57 | 88 / 253 |
| B | Grouped except independent full-text requests (`--parallel-text`) | 472 | 43 / 76 | 104 / 442 |

The second pair overlapped the separate database test suite. Compare within each pair. Even the partial split slowed first results at low load. The application still issues independent requests. Keep the grouped transport opt-in for controlled tests and clients needing one snapshot. The next experiment should preserve independent delivery of fast results while reducing repeated grant setup and queueing under load.

## Reusing the PostgreSQL policy lookup plan

R22 keeps independent HTTP reads and changes one function in [members.sql](../src/engine/access/members.sql). The surrounding request already used a prepared statement. The security-definer lookup inside it used a SQL function. A static PL/pgSQL `RETURN QUERY` allows PostgreSQL to reuse the inner plan. The same query still selects current policy revisions, competing rules for the same scope and live roots. Each transaction resolves its own evidence, group dates, delegation and grant digest. No grant is cached.

On the imported clone, [engine-grant-bench.ts](../scripts/engine-grant-bench.ts) resolves 1,600 reads across 400 identities with eight connections after 30 warmups. Run it against an idle `STOKE_CAPACITY_CLONE` with the capacity fixture installed. Wall times in original, revised, revised, original order were 1,601, 887, 764 and 1,553 ms. All four complete grant digests agreed. In an earlier isolated probe of the same size, PostgreSQL container CPU times were 3.42, 1.74, 1.72 and 3.32 seconds, including warmup.

The two-worker mixed workload used the R21 settings without `--read-batch`. All 16,150 actions completed without errors. Membership changed during each run. Each pair issued the same number of requests, including 2,524 discovery calls for seed 37513 and 2,799 for 79451.

| Seed and run order | All p50 / p95 / p99 ms | First page or issue p95 ms | Discovery complete p95 ms | PG CPU seconds |
| --- | ---: | ---: | ---: | ---: |
| 37513 original | 27 / 1,114 / 1,527 | 1,073 | 1,876 | 87.0 |
| 37513 revised | 18 / 804 / 1,121 | 405 | 1,099 | 78.7 |
| 79451 revised | 16 / 214 / 1,043 | 154 | 611 | 84.3 |
| 79451 original | 21 / 833 / 1,176 | 491 | 1,268 | 92.9 |

On the separate 100-search `--preview-check`, every run made 672 requests. All four result digests matched and every query produced a primary result. First result p50 / p95 in run order was 29 / 48, 27 / 52, 27 / 47 and 29 / 48 ms. Completion p95 was 478, 509, 380 and 459 ms. This preserves low-load first result latency within the variation seen here. Other isolated runs shared the host. The slowest one percent of mixed actions still took over one second on both revised runs.

**Checking policy growth.** A single workflow burst at 1,000 groups initially worsened from 195 to 283 ms. We repeated it in one isolated database, replacing only the routine between blocks. Each block ran five bursts of 450 identities on the same workflow pool. All ten original bursts took 217–286 ms and the ten revised bursts took 142–167 ms. The manager receiving 1,001 grants still took 26 ms median on both versions. Use `bash scripts/engine-check.sh --access --repeat --deep` for repeated workflow reads, membership and superseded policy checks. The independent [HAPI comparison](engine-hapi-parity.md#concurrent-varied-searches) uses the same resolver for both endpoints.

## R23 · First-page search under a burst of recent writes

In R22, all 151 actions over a second in the first revised run started within 5.1 seconds of scheduled load. All 62 in the second started within 2.9 seconds. These are fresh application processes on a reused database. Setup reads, calendar warmup and corpus sampling precede the timed traffic. This measures an abrupt step to 85 actions/s. It cannot establish empty-cache startup time.

A narrower title sampler cut setup I/O without curing the delay. Forcing generic plans for the entire test database still left 71 actions over a second in one 20-second run. A 39 MiB covering date index let PostgreSQL choose a merge that spilled to disk even for selective terms. That experiment returned 260 errors in 1,700 actions. The first failures preceded a separate diagnostic that overlapped the end of the run. Forcing a keyed lateral lookup removed the failures but left 222 actions over a second. We removed the experimental index and restored the default planner and sampler. No production migration is required.

### Why searching for minutes did more work than necessary

The newest 128 Compositions were synthetic pages. Looking only at imported Compositions exposed a separate problem. All 128 newest records were templates and 64 of those contained “minutes”. Looking at 128 rows, then filtering by type, forced the engine to sort 19,515 narrative candidates to find 11 actual pages.

For a bounded Composition text preview ordered by date, an offline planner experiment applies the supplied type predicates to recent visible keys before spending the text probe budget. It scans at most the existing non-text date budget (512 rows for a small page), then checks up to the text budget (128 rows for a small page). Date and key order, remaining filters and resource authorization still apply. If the probe cannot fill the requested window, the complete query executes in the same snapshot. No search terms or specific type codes are built in.

Run `bun --no-env-file scripts/engine-discovery-order-bench.ts` with `STOKE_CAPACITY_CLONE` targeting a local, disposable imported clone. It compares each ordered key and version from the probe against the corresponding start of the complete plan for both the full visible corpus and an imported subset. Both use the public reader role. Restricting the date input and final resources to imported keys is a diagnostic. Synthetic records still occupy storage and participate in the text index. The benchmark exercises 10 texts each for pages and comments, in forward and reverse plan order. Comments are a control.

| Imported pages, 11 requested | R22 SQL ms | R23 SQL ms |
| --- | ---: | ---: |
| minutes | 236.5 / 236.4 | 7.3 / 6.8 |
| epic | 55.9 / 51.8 | 8.4 / 7.9 |
| FHIR Infrastructure Minutes | 26.9 / 26.8 | 11.1 / 10.1 |
| ballot reconciliation | 54.1 / 51.6 | 7.1 / 7.3 |
| asynchronous | 8.2 / 9.4 | 23.9 / 18.5 |
| 2026-11-23 InM WG Agenda Minutes | 12.4 / 12.1 | 32.2 / 24.5 |
| SMART App Launch | 11.4 / 11.3 | 23.3 / 28.2 |

Each pair gives the two observed probe times plus fallback time when needed, excluding grant resolution, hydration, snippets and HTTP. These are small samples. Seven of ten imported page probes filled in R23 versus zero in R22. The other three cost more because they tested more real narratives before fallback. On the mixed clone neither implementation filled a page from the recent probe for any of those ten terms. Frequent publication of unrelated material can have the same effect. Retain both populations for future comparisons.

### Mixed traffic decision

Keep type-first probing experimental. Only the benchmark and regression test opt in. We tried it as the default on the same PostgreSQL clone used in R22, then restored the original default. The table gives two workers with two scheduled searches each, 85 scheduled actions/s for 20 seconds, 400 identities, varied titles, contributions and permission churn. Each run completed 1,700 actions without errors.

| Seed | Planner | All p95 ms | Discovery p95 ms | Page text probes filled |
| ---: | --- | ---: | ---: | ---: |
| 37513 | Type first | 1,554 | 2,846 | 0 / 112 |
| 79451 | Type first | 1,131 | 1,888 | 0 / 120 |
| 79451 | Original | 958 | 1,243 | 0 / 120 |
| 37513 | Original | 1,117 | 1,623 | 0 / 112 |

Trial order and shared-host activity confound attribution. The first type-first run overlapped a browser smoke check, and even unrelated early Task grants reached 494 ms. These trials show no evidence of a mixed-workload win. The outstanding problem is how to bound date ordering and text lookup when recent eligible pages rarely contain the search terms. The revised benchmark runs both probes and one complete plan inside each snapshot, so rarer searches and a busy workspace stay visible alongside the common navigation case.

## R24 · Date-ordered full-text search

The recent-prefix test in R23 still has to fall back when many recent documents miss. The expensive part then was looking up a date through the general term index for every matching key. Store the singular page date or comment sent time beside each payload vector in PostgreSQL. A compact heap and GIN index support looking up matches and ordering keys before fetching full resources. Keep payloads separate for phrase matching, deduplicate by key and instant, and place undated results last. The scoped function checks the active slot, scope and delegated keys. Resource RLS still applies. A deferred trigger maintains this projection at commit, including archive restore and reindex. [Installation and diagnostics](../src/engine/generations/README.md#dated-full-text-results) cover existing databases.

Only bounded newest-first Composition and Communication searches with a single text source, no exact total and an eligible prefix plan use this fallback. Ordinary intersections, other sorts, counts and older schemas keep the general path. This changes neither relevance nor which results qualify.

### Same-snapshot comparison

Run `bun --no-env-file scripts/engine-discovery-order-bench.ts --dated` against a disposable mixed clone via STOKE_CAPACITY_CLONE. Each query runs general, projected, projected, general in one read snapshot with 11 requested. Ordered keys and versions matched for all 10 queries on both resource types. These are the second timings for each path in ms, excluding the recent probe, grant resolution, hydration and HTTP.

| Query | Resource | General | Projected |
| --- | --- | ---: | ---: |
| minutes | Pages | 224.8 | 28.0 |
| epic | Pages | 52.4 | 9.5 |
| FHIR Infrastructure Minutes | Pages | 24.5 | 5.7 |
| asynchronous | Pages | 6.4 | 1.8 |
| 2026-11-23 InM WG Agenda Minutes | Pages | 10.5 | 2.2 |
| "US Core" | Pages | 668.7 | 188.8 |
| "US Core" | Comments | 35.0 | 18.3 |
| the | Comments | 610.7 | 73.5 |

Common phrases still need expensive positional rechecks. The first projected page search for "US Core" took 492.8 ms. No database cache flush was attempted. Replaying 100 application previews with 40 authors and 672 requests per implementation gave identical digests, including ordering and snippets. A full outer join comparing slot, key, ordinal, scope, code, stamp and words after the writes found zero differences between 145,129 maintained and source rows.

### Mixed traffic

Use the R22 two-worker driver with two search slots per worker, 400 identities, 85 scheduled actions/s, varied searches, contributions and access churn. PostgreSQL had two CPUs and 1.25 GiB. All four 25-second runs had the maintenance trigger installed. The comparison switches only the read plan. The final two 45-second runs use the integrated schema check in a fresh application process. Latencies are in ms, CPU is container CPU seconds. First measures the first useful discovery group and complete includes the other groups.

| Seed | Plan | Actions | All p50 / p95 / p99 | First p95 | Complete p95 | CPU |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 37513 | General | 2,125 | 126 / 2,401 / 3,904 | 2,027 | 4,057 | 52.8 |
| 37513 | Projected | 2,125 | 19 / 734 / 1,090 | 309 | 1,049 | 44.9 |
| 79451 | Projected | 2,125 | 18 / 427 / 1,071 | 339 | 930 | 44.6 |
| 79451 | General | 2,125 | 25 / 933 / 1,151 | 549 | 1,264 | 49.0 |
| 37513 | Integrated | 3,825 | 17 / 347 / 1,074 | 180 | 802 | 76.9 |
| 79451 | Integrated | 3,825 | 16 / 185 / 987 | 153 | 451 | 77.4 |

All 16,150 actions succeeded. The first baseline was unusually slow, and the database and host were shared across runs. Both orders reduced CPU and p95. Do not infer a fixed speedup or a guaranteed concurrent-user capacity. The tail near one second remains, with 172–173 throttled periods per integrated run. This compares two native PostgreSQL plans, with no equivalent HAPI measurement.

### Cost

Initial installation on this 16 GiB clone took 31.77 seconds for 144,727 payloads and added 394 MiB including indexes and TOAST (50 MiB heap). The general index remains in place for other query shapes. Measure restore throughput and space for retained generations before rollout. With `bash scripts/engine-check.sh --text-writes`, two fresh databases alternated the first writer on each pair of single-resource transactions. After 20 warmups, 200 inserts and replacements per type gave these costs in ms.

| Resource | General p50 / p95 | Projected p50 / p95 | Mean change |
| --- | ---: | ---: | ---: |
| Communication | 2.44 / 3.88 | 2.66 / 4.12 | +0.32 |
| Composition | 4.22 / 6.41 | 4.50 / 5.83 | +0.11 |

These are small synthetic samples on a disposable local server. The apparent reduction in page p95 is within the variability of a single trial. The projection adds real write and storage costs.

### Startup and independent comparison

Of the two integrated runs, 74 and 38 actions respectively exceeded one second. Every one was scheduled in the first 4.42 seconds. For the 3,400 actions per run scheduled after five seconds, p50 / p95 / p99 was 14 / 136 / 235 ms and 15 / 134 / 220 ms. This makes startup worth isolating. Averages after startup alone would hide the user-visible problem. Tracker lists and filters accounted for 62.5% and 63.9% of decoded bytes.

Neon reported independent results in `~/load-research/r17-findings.md` on the research VM. Its two vCPUs ran the driver, two workers and PostgreSQL together. On its own R17 branch Neon combined policy lookup changes, covering indexes, compact page projections, text posting dates and read batching. Its two seeds at 50 actions/s had no failures and overall p95 of 366 and 167 ms. At 65 actions/s both completed but p95 grew to 1,394 and 2,236 ms. At 85 actions/s 269 and 245 actions failed. Hardware, corpus revisions and query changes preclude a direct speed ratio with local R24.

Both efforts identified per-request policy planning and the join from posting to sort date. Neon reused existing text rows, which could reduce our duplicate index cost. Its bundled experiment also removed all speculative text probes. Evaluate changes separately on both fresh and mixed corpora before adopting this approach. Neon received the R24 source and a request to isolate Task hydration, payload size and worker versus driver CPU on the smaller host.

## R25 · Restarting workers

R24 had a one-second tail at startup. Each instrumented worker read 26,694 appointments and built its calendar in about 0.7 s. In the original varied workload **both scans finished over three seconds before traffic started**. The driver was still sampling titles and checking outlines. That preparation read 832–882 MiB at the PostgreSQL container in the first four comparisons. Starting the traffic after the metadata response without repeating those reads reproduces the slow tail.

### Method

Use a disposable mixed journey clone with R24 installed. Run the following again with `--restart-first` to exchange the order of the last two windows, then vary the pool and seed. The report expects the number of actions per window.

```sh
STOKE_ENGINE_POOL_SIZE=4 STOKE_ENGINE_SEARCH_LIMIT=2 STOKE_CAPACITY_SEED=37513 \
  bun --no-env-file scripts/engine-capacity.ts 85 10 --varied --churn --contributions \
  --two-workers --timing --restart >actions.jsonl 2>timing.jsonl
bun --no-env-file scripts/engine-capacity-report.ts actions.jsonl 850 85 timing.jsonl
```

Each run has three ten-second windows. Initial starts after the usual fixture checks. Warm continues on the same workers after draining the previous window. Restart drains work, stops and respawns both workers in sequence and begins as soon as the second metadata check succeeds. It leaves the database up. Worker boot time is reported separately and is excluded from action latency. The in-process driver advances the random stream across windows. Reversing order lets the same query stream run once in a new process and once on established workers. The clone continues to accumulate writes. No grants or results are shared across workers. This is a process restart on a reused database. A rolling deployment with live traffic would be a separate test.

### Connection count

These trials precede the calendar consistency change below. PostgreSQL had 2 CPUs, 1.25 GiB memory and 64 MiB shared buffers. The application and load driver ran outside that CPU quota. Hold scheduled search concurrency at two per worker. Vary the application pool that serves live scoped reads, point lookups and other operations. Leave the separate lock and bridge pools unchanged. Each row covers 2,550 scheduled actions with 400 rotating identities, 5% contribution writes and independent access churn. All 15,300 actions completed. Columns are p95 in ms.

| Seed | Second window | Pool per worker | Initial first 5 s | Restart first 5 s | Restart all 10 s | Warm all 10 s | Issue creation¹ | Comment¹ |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 37513 | Warm | 10 | 1,106 | 1,174 | 1,116 | 130 | 582 | 263 |
| 37513 | Warm | 4 | 318 | 856 | 631 | 101 | 391 | 119 |
| 37513 | Restart | 10 | 1,113 | 1,035 | 760 | 108 | 772 | 180 |
| 37513 | Restart | 4 | 300 | 734 | 321 | 107 | 367 | 122 |
| 79451 | Restart | 4 | 662 | 1,096 | 1,073 | 102 | 730 | 261 |
| 79451 | Restart | 10 | 1,074 | 1,194 | 1,133 | 108 | 741 | 185 |

¹ Write samples combine all three windows per row. The 37513 runs used scratch copies with explicit scan timing. The 79451 pair exercised the final environment switch. A separate burst issued 24 creates against the same tracker and 24 comments on one issue, then checked replay, consecutive identifiers, involved readers and stale-write rejection. Both pool sizes passed. The slowest create/comment took 1,892/729 ms at ten connections and 1,815/693 ms at four. There is no consistent win for comment latency across the mixed trials.

The 37513 initial five seconds at ten connections consumed 10.0 PostgreSQL CPU seconds and hit throttling in 49 periods in both orders. Four connections used 9.0–9.1 CPU seconds with 30–33 throttled periods. Reducing concurrency helped despite identical scheduled search limits. The second seed still suffered a restart tail at four. A scratch ten-connection comparison forcing generic plans only during grant resolution gave initial/restart first-five-second p95 of 984/1,042 ms on 37513. Leave PostgreSQL in control of plan selection. It would be premature to attribute all startup cost to permission planning or to choose one pool size for all hosts.

### Native calendar consistency

The earlier full-list cache persisted independently on each worker. We reproduced a missed creation by committing a new public Appointment after startup. Both workers returned an empty date range for that call and 404 by ID. Moving warmup earlier overlapped the scan with application bundling and improved restart p95 from 1,073 to 828 ms on 79451 and 631 to 617 ms on 37513, but retained the same freshness problem. That experiment was discarded.

With the native reader the service now requests a new authorized snapshot for each agenda window, event lookup, feed or management list. The window includes the preceding day for overnight calls and all current sealed envelopes because their dates are private. The date index and a [partial index on sealed revision keys](../src/engine/search/calendar.sql) avoid reading unrelated appointment bodies. Template lookup for the actual series keys uses the same transaction. An old encrypted version cannot bring a newer public version outside the window into the candidate list. The service still checks each audience, exact overlap, and template visibility. No data from the calendar viewer's extra scopes enters the public reader. This change covers appointment freshness. Directory metadata and actor grants are separate reads, and the remote paged adapter still caches its list.

Reproduce on an isolated mixed clone with `STOKE_ENGINE_POOL_SIZE=4 bun --no-env-file scripts/engine-capacity.ts --two-workers --calendar-check`. Both workers use one ephemeral secret for the trial. A test writer calls the native FHIR transaction path. Each worker reads the agenda by date and ID over HTTP before creation, after creation, revision, restriction to chairs, republication and deletion. The check passed. The [database test](../src/engine/history.test.ts) also checks hidden templates, private envelopes, overnight cancellation, exclusive end dates and moving a formerly sealed call out of range.

The first replacement read all 872 proposals with each date range. Its warm calendar p95 on seed 79451 was 55 ms. The final comparison below uses four connections, two scheduled searches per worker and the same window order and rates as above. Each row covers 850 actions per window. All 5,100 actions in the final runs completed without errors. These are overall action p95 except the final column.

| Seed | Appointment path | Initial ms | Restart ms | Warm ms | Warm calendar ms |
| ---: | --- | ---: | ---: | ---: | ---: |
| 37513 | Prior cache | 161 | 631 | 101 | 9 |
| 37513 | Snapshot | 798 | 944 | 130 | 27 |
| 79451 | Prior cache | 305 | 1,073 | 102 | 9 |
| 79451 | Snapshot | 612 | 1,078 | 109 | 29 |

Keep the fresh snapshot path for consistency. At this load the extra reads are expensive, especially in the first few seconds. On this clone the 15-day candidate SQL for 200 appointments took 6.13 ms planning and 4.41 ms executing in a single diagnostic EXPLAIN. The sample had very few sealed calls. Large private calendars, full-list operations and tail latency at saturation need separate measurements. The 37513 snapshot run overlapped TypeScript checks late in the run. Do not infer a startup SLA from these short samples.

The calendar check also alternated HTTP requests between workers across 73 consecutive 28-day windows spanning the import (25,822 occurrences, 872 recurrence templates). Every window matched the public full-scan reference on count and a digest of IDs, versions, titles, start times, durations, cancellations, series and recurrence rules. The comparison ignores ordering among simultaneous events. This validates the imported public schedule alongside the synthetic access transition. It does not measure large encrypted calendars.

## R26 · Page title previews

### Where the time went

A diagnostic run on the R25 disposable clone enabled PostgreSQL planner and executor statistics only on the application pool connections. Two workers, four connections and two scheduled searches each, seed 79451, 85 actions per second, ten seconds per window. PostgreSQL had two CPUs. This was a worker restart with a running database. We counted measurements by completion time within each traffic window.

| Window | Planner calls | Planner CPU s | Executor calls | Executor CPU s | PG container CPU s |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial | 2,319 | 1.76 | 9,891 | 11.28 | 18.34 |
| Restart | 2,323 | 1.75 | 9,869 | 12.25 | 19.12 |
| Warm | 1,433 | 1.12 | 9,946 | 10.69 | 15.83 |

PostgreSQL planned more frequently after startup. Execution also cost more CPU. The difference between these measurements and container CPU includes work outside the two instrumentation hooks. Logging changes the load. A separate sample of active PostgreSQL commands every five milliseconds found revision hydration, page title ordering, group evidence and tracker lists among the most frequently observed busy statements. Sampling includes runnable work waiting for a CPU. These results do not isolate a single cause of the restart delay.

### How page titles are matched

For date-ordered, bounded Composition title previews, common words often fill a page from recent entries alone. A rare title used to walk the full date index. The new plan first tries up to 2,048 recent authorized titles (more for unusually large pages), using the existing compact listing. If that does not fill the requested page, execute the complete search using the listing's trigram index and sort the matches. No prefix limit applies to that second search. Every hit must still satisfy the current version, scope and remaining filters before offset and limit. Short fragments without a usable trigram retain the ordered scan. No resource or grant is cached. See [upgrade instructions](../src/engine/generations/README.md#date-ordered-page-title-previews).

The new GIN index measured 2,768 KiB on 31,600 listing rows. It adds maintenance on writes. A first experiment rejoined the general title postings to the listing for dates. In five fresh-engine first-page reads of 21 results, median FHIR Minutes time grew from 10 to 55 ms. That path was discarded. With the compact trigram index and a 512-row prefix, a separate 11-hit match-only test took 9.7 ms for FHIR Minutes because only seven recent hits qualified. With a larger prefix the ordered walk again finished early.

### Same-snapshot checks

Run `bun --no-env-file scripts/engine-discovery/title-order.ts` against an idle disposable `STOKE_CAPACITY_CLONE`. Each query compares original, indexed, indexed, original in one public reader snapshot, with an 11-hit preview. All 62 ordered key and version comparisons agreed. These are second-pass matching times in ms. The 45 pasted titles were sampled from the imported public corpus, split into literal words and matched as a conjunction. The timings exclude grant acquisition, hydration and HTTP. A separate PostgreSQL test covers private scopes, key delegation, punctuation, offsets, a rename, generation rollback and removal of the index.

| Query | Previous | Indexed |
| --- | ---: | ---: |
| Median of 45 pasted titles | 23.7 | 5.5 |
| epic | 18.2 | 6.5 |
| asynchronous | 24.7 | 5.1 |
| SMART App Launch | 23.5 | 7.7 |
| minutes | 2.6 | 2.7 |
| FHIR Infrastructure Minutes | 2.8 | 2.7 |
| FHIR Minutes | 2.7 | 2.8 |
| ballot reconciliation | 4.1 | 7.4 |

Ballot reconciliation matched two recent titles and needed both probes. Titles just beyond the prefix can regress. This change leaves body matching and relevance ranking unchanged.

### Mixed traffic

Use the R25 restart command and pool settings above, 79451 restart first, 37513 warm first. Both workers used the R25 calendar reader. Both builds ran with the new index present, so each paid its maintenance cost. The original app only used the ordered walk. The two original trials preceded the final trials in reverse seed order. All 10,200 actions completed without errors. The windows below are action p95 in ms.

| Seed | Reader | Initial | Restart | Warm | Warm discovery |
| ---: | --- | ---: | ---: | ---: | ---: |
| 79451 | Original | 718 | 1,094 | 112 | 155 |
| 79451 | Indexed | 645 | 1,079 | 102 | 150 |
| 37513 | Original | 935 | 957 | 118 | 168 |
| 37513 | Indexed | 789 | 587 | 106 | 158 |

Keep the compact index for selective title searches. The smaller warm gains are consistent with its limited share of all work. Warm p99 on 79451 rose from 159 to 172 ms. The restart benefit varies widely, and this experiment does not establish a fix for startup delays. The mixed clone accumulates edits and host load varies. This measures 85 scheduled actions per second across 400 identities on a local database with two CPUs and separate application CPU capacity. A VM hosting the entire application on two vCPUs needs independent measurements.

### Independent R24 check in progress

On Neon's two-vCPU VM the driver, application workers and database shared the machine. The unmodified 45-second, 50-action/s B0 trials had 349 failures of 2,250 on 37513 and zero on 79451. Host steal time was 52.88 CPU seconds over 61.15 wall seconds and 20.48 over 57.49 respectively, including setup. These account for about 43% and 18% of the VM's nominal two-CPU budget. Concurrent host contention and different query streams prevent attribution of the difference to the engine alone. Requested a lower-rate comparison and matching by available CPU. The raw results are in the research workspace under `lab/r24-hydration/results/b0_50_s*.json`.

## R27 Correlated comment search

An issue with a comment by a particular person and a mention of FHIR somewhere in its thread is different from an issue where that person mentioned FHIR. [The search guide](engine-search.md#text-and-relevance) shows how to express both. Both searches need to handle a frequent contributor and common words.

On the R25 mixed clone, use the public reader with the text projection installed. Run these sequentially with `STOKE_CAPACITY_CLONE` set to the disposable loopback database.

```sh
bun --no-env-file scripts/engine-filter-text.ts
bun --no-env-file scripts/engine-chain-bench.ts 1
```

The first script finds the practitioner with the most indexed sender references. It compares an independent pair of reverse searches with a single bracketed reverse expression. It checks the latter against a separate SQL calculation starting at the author's comments, matching a payload, then following part-of to visible Tasks. Every correlated result must also occur in the independent result. The second script repeats the earlier traversal checks in reversed order.

The first implementation of the text operators used a scalar reference test and separate parent membership tests. PostgreSQL estimated one qualifying parent on the sender branch and chose a nested loop with repeated probes. We reproduced the delay on that intermediate build with the projected lookup enabled and the same 15-second statement limit. The planner now groups enumerable predicates at their common resource. It intersects comment keys before following the edge for the correlated expression and intersects parent keys for the independent pair. Scalar tests can appear between sets without breaking the group. Disjunction uses a union under a membership check. The projection and the general term lookup support both grammars. This change adds no index or cache.

| Word | Scope of intersection | Visible Tasks | Initial ms | Final ms |
| --- | --- | ---: | ---: | ---: |
| FHIR | Same comment | 588 | 8,278 | 78 |
| FHIR | Same issue | 1,269 | Timed out at 15,000 | 245 |
| ballot | Same comment | 306 | Unmeasured | 56 |
| ballot | Same issue | 435 | Unmeasured | 134 |

Each final timing is one local PostgreSQL call through receipt of all ordered key and version pairs. It excludes resource hydration. These sequential runs use warm data. The initial comparison measures the planner change inside this experiment. It establishes neither a production speedup nor a comparison with HAPI.

For single text conditions the complete ordered pairs agreed across ordinary search and `_filter` using either the general or projected lookup in one authorized snapshot. The script runs ordinary general first, ordinary projected, Boolean general, Boolean projected and ordinary general again. Times below compare the two Boolean passes in milliseconds.

| Search in a comment payload | Tasks | General | Projected |
| --- | ---: | ---: | ---: |
| quorum | 28 | 4.4 | 3.3 |
| epic | 129 | 5.8 | 4.3 |
| FHIR | 8,058 | 223.8 | 181.6 |
| ballot | 1,944 | 33.2 | 33.3 |
| the | 20,528 | 739.2 | 545.6 |
| ballot reconciliation, both words | 166 | 5.5 | 4.1 |
| ballot reconciliation, phrase | 123 | 6.2 | 5.9 |

A separate loopback native demo check used a regular reader, accurate totals, 25 results ordered by descending modified time then ID and `_elements=id,description`. GET and form POST returned the same ordered IDs. Count-only totals agreed. The FHIR same-comment page took 130 and 122 ms, the independent page 294 and 267 ms and the phrase page 19 and 18 ms. All twelve requests returned HTTP 200, including the equivalent ordinary phrase query. The integration suite also checks restricted child and parent visibility, multiple payloads, counts, facets and reverse includes against both the indexed and scan paths. This small sample does not bound mixed-load tail latency.

## R28 Discussion searches under load

The R27 plan always enumerated a text match, even if a second constraint selected only two comments. For one two-comment author, the independent FHIR search followed 13,225 matching part-of edges. These are eligible comments by anyone, including multiple comments on one issue. That work competes with discovery and navigation.

### Bounded probes

The planner can evaluate a single text predicate against the visible keys produced by the rest of an intersection. In the same SQL statement, PostgreSQL materializes those keys and chooses between individual lookups and the complete posting. For same-comment searches the lookup tests the comment's own payloads. For independent predicates the lookup starts at the distinct candidate parents and follows **all** visible children along the requested edge. Exact references use the folded target digest and full case-sensitive value. Versioned references use a separate branch. Both checks use the active generation under the reader's row policy.

Up to 256 candidate rows can drive probes. A single reverse step may enumerate up to 1,024 incoming edges across those candidates. The next edge forces a full intersection. This budget controls the work spent trying a selective path. Returning all matching keys, accurate totals, ordering and paging use the same semantics either way. Multiple text predicates, longer reverse paths and installations without the text lookup retain the general intersection. No extra stored index or client cache is required.

A combined OR on exact and pinned targets forced a scan of the reference field for each candidate in an earlier prototype. Separate probes reduced the two-comment FHIR case from 592 to 6 ms. At 109 imported comments the first 256-edge budget switched to a global scan after reaching 38 candidates. The 1,024-edge trial reached all 555 edges. These budgets are physical plan choices and can be revisited as cardinalities change. A regression test runs before and after adding 1,030 comments to one parent, including versioned links, case-sensitive IDs, restricted visibility and delegated keys.

### Reproduction

Use a disposable imported journey clone as in R27. The first command compares 30 ordered first pages and accurate totals across general and projected plans inside one read snapshot. Run the mixed workload on each build with the same environment. Each run loads its fixtures before scheduling.

```sh
bun --no-env-file scripts/engine-filter-text.ts --threads
STOKE_ENGINE_POOL_SIZE=4 STOKE_ENGINE_SEARCH_LIMIT=2 STOKE_CAPACITY_SEED=37513 \
  bun --no-env-file scripts/engine-capacity.ts 85 16 --varied --threads --churn \
  --contributions --two-workers --timing >actions.jsonl 2>timing.jsonl
bun --no-env-file scripts/engine-capacity-report.ts actions.jsonl 1360 85 timing.jsonl
```

The thread workload replaces one of four filter actions per twenty arrivals. It keeps 5% contribution writes, 10% discovery, rotating grants, two application workers, 400 simulated identities and the other arrival times and query choices. It draws from the ten most active contributors, contributors with 20–200 comments and those with at most five. It varies single words, two-word queries, phrases and whether both conditions apply to the same comment. Empty results are expected. Each action requests up to 50 projected issues ordered by descending modification time then ID and verifies the returned size and uniqueness. Traces omit contributor identities and query text. This is a synthetic API stress scenario. The incidence of discussion search in actual usage is unknown.

### Paired results

The isolated comparison below used the projected lookup on **both** sides, first the R27 planner, then the bounded version. Each cell shows one call in ms through receipt of keys, versions and totals, with a limit of 50. At 10,002 Jira comments the same author also has other comments, since the author sample uses only Jira and the search spans the whole import. All 30 ordered result digests matched across builds. Separately, the reproducible check above compared the general term lookup to the new projected plan and found no differences across the 30 cases. It runs the general plan first and includes the effect of different indexes, so use it primarily for correctness.

| Imported Jira comments by author | Term | Same comment before → after | Same issue before → after |
| ---: | --- | ---: | ---: |
| 2 | FHIR | 38 → 9 | 123 → 6 |
| 109 | FHIR | 28 → 5 | 124 → 19 |
| 10,002 | FHIR | 98 → 100 | 274 → 268 |
| 109 | ballot reconciliation | 4 → 2 | 5 → 7 |

For the mixed runs the rate is scheduled actions per second. The database had two CPUs. Application and driver CPU were separate. Each row is one pair of trials on the same clone. Both variants used the R27 projection. The order at 85/s was original then bounded for 37513, bounded then original for 79451. At 65/s it was bounded then original for 27017, original then bounded for 32453. All 11,680 scheduled actions succeeded. Action order, discussion parameters recorded as volume tier, word count, phrase flag and correlation, and all thread totals matched by arrival ordinal. There were 67–68 distinct thread queries per 16-second window and 77–78 per 24-second window.

Times are p95 in ms, original → bounded. The first five seconds include startup effects on a running database. The remaining columns use arrivals after five seconds. Other actions include discovery. Each thread p95 after startup represents only 47 or 62 samples.

| Rate | Seed | First 5 s | Later all | Later threads | Later discovery | Later other actions |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 85 | 37513 | 1,131 → 1,091 | 352 → 177 | 495 → 374 | 539 → 447 | 338 → 165 |
| 85 | 79451 | 1,183 → 1,175 | 369 → 403 | 396 → 403 | 716 → 908 | 329 → 347 |
| 65 | 27017 | 209 → 512 | 119 → 124 | 148 → 126 | 179 → 194 | 116 → 120 |
| 65 | 32453 | 526 → 385 | 123 → 122 | 98 → 102 | 172 → 169 | 123 → 121 |

Retain the selective lookup for the large improvement on sparse intersections. The trials show no consistent gain in system capacity. At 85/s the slower bounded run read 1.78 GB at the database container versus 1.34 GB for its control. The faster pair read 1.41 GB each. CPU use differed by less than 2% within each 85/s pair. An earlier exploratory run overlapped an abandoned database statement and was discarded before the paired trials. Sequential runs also accumulate test edits. Treat the results as sensitivity to workload and cache state. A representative sustained trial must include startup, realistic pauses and client costs before quoting a user limit.

### Neon R24 interim check

On the separate two-vCPU research VM Neon found that a left join still probed the revision table even when a projected body was present. Its second version fetches missing bodies separately within the read snapshot. I checked the 45-second runs in `lab/r24-hydration/results/{b0,r2v2,r3v2}_35_s*.json`. They use Neon's R24 workload without the new thread actions. The following pairs are seeds 37513 and 79451. Each run completed 1,575 actions without errors.

| Variant | First 5 s p95 ms | Later p95 ms | Later response MB | Steady VM steal |
| --- | --- | --- | --- | --- |
| Baseline | 1,443 / 1,316 | 110 / 104 | 13.96 / 13.41 | 4.1% / 4.2% |
| Verbatim body + alternate gzip | 1,318 / 1,235 | 112 / 101 | 16.14 / 15.55 | 4.7% / 3.6% |
| Compact body + alternate gzip | 3,169 / 1,102 | 670 / 100 | 12.80 / 12.06 | 6.5% / 3.4% |

Both alternatives changed compression along with hydration. Compact responses reduced transmitted bytes in both streams. The latency outlier changed seeds between the first and second version. Testing under comparable CPU contention and reproducing the hydration change alone are still necessary. At 50/s the two baseline repeats with revised instrumentation had zero failures, but later p95 was 2,881 and 2,450 ms with 18.9% and 14.6% CPU steal. Completing every request on the VM is a weak capacity criterion.

## R29 Page title alternatives

The [browser replay](engine-discovery.md#meeting-names-and-recent-minutes-december-15) exposed a cost of adding equivalent title spellings. A bounded page preview with a comma-separated group went through independent substring probes and set intersections. A short alternative could require an expensive trigram scan. Fast singleton terms gave a misleading impression of this path.

For bounded descending-date Composition title searches with no competing candidate set, evaluate an AND of OR groups on the compact visible title listing. This avoids distributing alternatives into combinations and visits each matching key once. The resource join still checks version and other predicates before the offset and limit. Singleton conjunctions retain the indexed fallback. Scoped reference sets, exact totals, narrative and graph searches keep the ordinary candidate path. The comparison test checks duplicates, repeated groups, literal commas, visibility changes, subjects, ties and offset exhaustion against explicit keys and the exact path.

The compact scan can still visit the entire visible listing for rare alternatives. Measure at larger cardinalities before assuming it will scale. On the current import a representative short-code query settled in 142 ms median across three Chromium runs versus 1,067 ms in one run with the same aliases on generic SQL. The original 172 ms query returned a different first page. These are loopback interaction times, not database-only timings. No new HAPI comparison was made.

## R30 Projected revision reads

For a page title, the engine previously loaded page sections, narrative and every extension before eliminating them with `_elements`. On our mixed clone, 31,602 current public Compositions total 827,671,904 bytes in UTF-8 JSON. The header fields take 18,783,062 bytes. Original narrative JSON adds 239,058,775 bytes. The PostgreSQL projection with both columns, indexes and TOAST occupied 156,033,024 bytes. Backfill took about 18 s on an already running local database. The API still returns the same FHIR resources with the same field selection. The byte reduction is between PostgreSQL and Bun.

### Checking the projection

The [migration](../src/engine/search/composition-header.sql) and a revision insert trigger copy JSON values without a JSONB conversion. Field order in a response is immaterial. The projection has its own visibility and authority policies. Current rows must match the authorized result key **and version**. Inspired by Neon's finding that a left join may still read every full revision, a second read in the same snapshot fetches only missing versions. This also covers historical cursors after an edit or deletion. Row-level policies apply to that read as usual. The derived table does not participate in determining membership or rank.

Run `bun --no-env-file scripts/engine-page-headers.ts` on a disposable local import with `STOKE_CAPACITY_CLONE` set. In one public snapshot the script checked every live header and narrative against the corresponding revision using the lossless codec. All 31,602 passed. Database tests separately cover metadata, primitive shadows, modifier extensions, exact numbers, scope, delegation, fallback for unsupported fields, a missing projection, edits and tombstones. On a warmed database, 100 batches of 11 distinct keys each in rotating order gave the following milliseconds from query dispatch through receipt by Bun. This isolates hydration. It excludes matching, FHIR serialization and transport to a browser. An unrelated test suite was active on the same host during this check.

| Data read | Median | p95 |
| --- | ---: | ---: |
| Full revision | 3.35 | 5.54 |
| Header | 0.41 | 0.74 |
| Header and original narrative | 1.72 | 2.77 |

### Mixed requests

Run the [R28 thread workload](#r28-discussion-searches-under-load) on the R29 search code with the projection reader off and on. Both builds used the same database per comparison. The 85/s runs lasted 16 seconds, the 65/s runs 24 seconds. The initial header-only design left the expensive narrative path unchanged and gave inconsistent results. At 85/s, discovery p95 after five seconds changed from 740 to 770 ms and 1,102 to 1,031 ms. We therefore moved the narrative into a separate column, loaded on demand. The key and body still refer to one immutable source revision.

The table compares the baseline with this split projection before any changes to response serialization. Each cell is p95 in milliseconds. The first three columns show actions by scheduled arrival. The last column measures only the hydration phase of Composition full-text searches over the entire run. This phase includes snippet preparation and releasing the database snapshot.

| Rate | Seed | First 5 s | Later all | Later discovery | Text hydration |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 85 | 37513 | 1,138 → 1,108 | 543 → 388 | 740 → 577 | 104 → 75 |
| 85 | 79451 | 1,282 → 1,160 | 848 → 643 | 1,102 → 782 | 120 → 85 |
| 65 | 27017 | 375 → 214 | 120 → 109 | 191 → 150 | 92 → 59 |
| 65 | 32453 | 488 → 400 | 121 → 110 | 169 → 128 | 79 → 54 |

All 11,680 scheduled actions succeeded across these four pairs. The two 85/s controls ran first with a header-only table installed, then the two split trials in reverse seed order. At 65/s the order was baseline then split for 27017, reversed for 32453, all with the split table installed. The clone accumulated test writes throughout. The driver kept query streams and grant changes aligned by arrival. Cache state, database growth, IO and worker startup vary between runs. The tests suggest faster projected reads at these rates. They do not establish capacity for a particular number of people or an equivalent HAPI comparison.

### Write cost

Run `bash scripts/engine-check.sh --text-writes --page-headers` against the disposable test server. Two fresh databases had identical indexes and transaction paths. One omitted the page header table and revision trigger. Each received 110 inserts and 110 updates in alternating database order, with a roughly 6 KB narrative and an 18 KB section. Excluding the first 20 writes, median transaction time increased from 5.43 to 6.22 ms, p95 from 9.09 to 9.60 ms and summed time from 1,213 to 1,354 ms (+12%). The test verified all 110 current headers at version 2. This is a single synthetic run. Measure bulk throughput and storage growth separately before planning an import.

### Response encoding

The lossless decoder already checks whether the JSON spelling of a number must be retained. Carry that decision across the page for projected HTTP searches. Use ordinary JSON serialization only when every decoded row qualifies and the page has no includes, Binary hydration or facets. Any precision-sensitive number retains the lossless path for the whole page. Full-resource reads retain their existing verbatim path.

The same four runs with this change added to the split projection completed all 5,840 actions. The next table compares split alone with split plus the encoder. The first two timing columns include all ordered Task requests and measure serialization through response construction. The last two cover arrivals after five seconds. All times are milliseconds.

| Rate | Seed | Task requests | Median encoding | Sum encoding | Later all p95 | Later discovery p95 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 85 | 37513 | 479 | 0.95 → 0.65 | 575 → 429 | 388 → 303 | 577 → 510 |
| 85 | 79451 | 482 | 0.97 → 0.70 | 600 → 471 | 643 → 502 | 782 → 826 |
| 65 | 27017 | 546 | 1.15 → 0.81 | 759 → 542 | 109 → 111 | 150 → 145 |
| 65 | 32453 | 549 | 1.15 → 0.79 | 745 → 560 | 110 → 105 | 128 → 130 |

Measured encoding time dropped from 2,679 to 2,002 ms across 2,056 ordered searches. These timings include scheduling pauses. The later trials ran last in seed order 32453, 27017, 37513, 79451. Overall results remain sensitive to startup and cache state. Discovery p95 worsened in two pairs and Task hydration p95 at 85/s rose from 20 and 24 ms to 38 and 44 ms. Keep the simpler encoding path for its repeatable local effect. Investigate queuing independently.

### Independent VM comparison

Neon’s R24 study used a different experimental stack on a shared two-vCPU VM. PostgreSQL 16 with a 1,280 MB limit, the workers and the driver shared CPU. Its R4 variant combined compact issue rows, covering indexes, batching, compression changes and calendar preparation before listening. In 45-second trials at 50 actions/s, seed 37513 had 79 failures and later p95 of 3,318 ms with 20.7% CPU steal. Repeating it at 5.4% steal yielded zero failures and 149 ms. Seed 79451 gave 253 ms at 7.8% steal. Both 65/s trials completed without errors but later p95 reached 2,489 and 1,725 ms. At 85/s there were 398 and 286 failures. CPU steal is a confounder. The study cannot isolate its effect.

Neon received the R30 engine and workload for matched trials with rotating users, permission changes, contributions and thread queries. Compare startup and steady behavior, host contention and CPU by component before attributing the gap to any particular query strategy. Keep calendar freshness and general FHIR semantics in the comparison.

## R31 Includes, date ranges and paging

### Reproduction

Run `bun --no-env-file scripts/engine-include-bench.ts` with `STOKE_CAPACITY_CLONE` pointing at an isolated local public import. Run it again with `--wildcard` and `--varied`. The driver calls the native HTTP handler through response body consumption in one Bun process, with one PostgreSQL connection and a public grant. Times exclude the network and browser. This measures query behavior independently of server concurrency. The two-vCPU PostgreSQL 16 clone had 115,957 public Communications and 56,387 Tasks in the FHIR tracker.

The first experiment compared two ways of asking for the same targets on this import. The Task query selects FHIR issues with an owner. The Communication query selects items sent since 2025. Each requests 20 logical IDs in order and the full referenced resources. The two forms alternate order after a warm-up pair. Each search and its continuation use a fresh reader with a separate cursor budget. All eight first and second page entry hashes, totals and include counts agreed across builds. Only these two pages were compared per query. A type qualifier can legitimately change the answer on a different dataset.

| Search | Matches | R30 first | R31 first | R30 next | R31 next |
| --- | ---: | ---: | ---: | ---: | ---: |
| Task owner | 7,429 | 85.1 | 93.5 | 4.6 | 5.1 |
| Task owner limited to Practitioner | 7,429 | 159.8 | 93.1 | 4.0 | 5.6 |
| Communication parent | 31,987 | 866.1 | 192.5 | 4.6 | 5.8 |
| Communication parent limited to Task | 31,987 | 1,264.8 | 196.5 | 4.0 | 5.2 |

Values are medians in ms over eight pairs. The baseline ran first. Cache state and import size matter. For example, an earlier isolated run of the untyped comment query took 2.53 seconds on its first execution. Untyped Task search and second pages got slightly slower.

### What changed

A target restriction previously caused a full graph walk before the first page. All direct forward includes now resolve from one page. The indexed probe and the fallback over original revisions both enforce the target per field. An unrelated write can change PostgreSQL visibility between pages. In that case the reader extracts links from the pinned revisions and finds targets at the original transaction boundary. The match identities use the existing packed cursor representation. Repeated wide queries in the earlier uncompressed path exhausted the process cursor budget and returned 503. The budget remains in force. One full 115,957-comment query with a typed parent include, previously over the 100,000-match limit, took 384 ms through the first page and 7 ms for the next.

Packing alone left the typed comment query at 858 ms. On inspection, every sent date had both bounds stored but the predicate reparsed every date. The projection writer, ordinary search, Boolean comparisons and sort compiler now share the same set of indexed fields. Using stored bounds reduced that median to 453 ms. The next problem was a predicate on the upper bound while the index orders by the lower bound. Partial dates end no later than the start of the following UTC year. Timestamps span at most one second. A conservative lower bound at the start of the boundary year minus one second lets PostgreSQL skip older entries while retaining the exact upper-bound check. An isolated plan switched from a bitmap lookup on the field alone to a range lookup on temporal_order. The [interval test](../src/engine/search/date.test.ts) compares 2,601 indexed and lexical evaluations across nine operators, a leap day, offsets, year boundaries and subsecond precision.

### Relationship fan-out

The first reverse wildcard experiment on 20 roots read all postings for a field. The scoped PostgreSQL plan used only the code component of exact_term. The Communication-only request took 1,711 ms even with zero matches. I stopped the wider run while it was still reading. The replacement computes the digest on the input before the row-secured lateral probe. The plan now uses both code and digest, verifies the original reference and checks the visible source resource. Both versioned and unversioned forms are tested.

On the same 20 newest FHIR issues, the Communication-only reverse form took 2.3 ms median, all reverse fields took 14.0 ms with 40 includes and all forward fields took 3.3 ms with 21 includes. These are warm medians of 12 repetitions. The first all-reverse call took 79 ms. An independent check compared complete entries with explicit named rules at 16 offsets from zero to 55,200. Across 320 roots, the forward requests returned 329 includes with median 70 ms and maximum 81 ms. Reverse returned 2,916 includes with median 77 ms and maximum 188 ms. This includes ordering and offset work. Counts are page sums, so the same resource may appear on multiple pages.

The first varied trial exposed a separate deep-page cost. After a prefix missed, a Task query without totals regrouped generic terms for the entire sort. A query was still reading after ten seconds. The driver was stopped. Compact Task sorts can now use the listing even when a total is omitted. A recent prefix is still useful when the offset plus page size fits. Text candidates retain their ordered fallback even beyond the prefix. Private and public fixtures compare both routes with the complete order across ties and missing timestamps.

Wildcards expand only advertised local reference joins. The [reader limits](../src/engine/conformance/README.md) now bound unsuccessful graph probes separately from visible edges. A broad reverse wildcard across the whole tracker failed explicitly with 422 as intended. The bounded version above evaluates the requested window only.

### Batch regression

A batch containing two searches that streamed ordered keys could fail with HTTP 500. Both tried to declare the same PostgreSQL cursor inside their shared read transaction. The previous test included only one such scan because forward includes took the array path. The expanded regression reproduced the failure before the fix. Batch scans now close their cursor before the next entry, including after an application-level budget failure. Standalone scans release it at transaction end. All batch entries retain the same authorization and visibility snapshot.

### Whole-workload check

The full suite passed 331 tests across 36 files with `ENGINE_HISTORY_SCALE=1 bash scripts/engine-check.sh`. This includes restricted graph fixtures and a separate comparison of deep text and structured pages with a complete generic sort. The type check and generated capability checks passed. A second varied run built the explicit rules from the published CapabilityStatement. The counts and hashes matched within each pair, with medians of 71 and 94 ms and maxima of 94 and 204 ms for forward and reverse includes respectively.

For the mixed replay, use the R30 settings, two workers, four connections per worker, two simultaneous searches per worker, 400 identities, rotating grants, varied queries, contributions and discussions. Each build ran against the same disposable import. The chronological sequence was R31 at 65/s and 85/s, R30 at 85/s and 65/s, then R31 again at 65/s and 85/s. Each trial started the workers anew. The database accumulated writes and retained caches between trials. Compare seed 27017 over 24 seconds at 65/s and seed 37513 over 16 seconds at 85/s. The first run followed the broad include exercise. The table reports p95 in ms. Later arrivals exclude the first five seconds.

| Actions/s | Build | First 5 s | Later all | Later discussions | Later discovery | PG CPU seconds | PG read GB |
|---|---|---:|---:|---:|---:|---:|---:|
| 65 | R31 first | 657 | 126 | 430 | 178 | 40.20 | 2.50 |
| 65 | R30 | 368 | 122 | 296 | 156 | 39.92 | 2.00 |
| 65 | R31 repeat | 316 | 121 | 304 | 150 | 39.66 | 1.93 |
| 85 | R31 first | 1,181 | 445 | 546 | 591 | 33.46 | 1.87 |
| 85 | R30 | 1,176 | 668 | 727 | 837 | 33.72 | 1.81 |
| 85 | R31 repeat | 1,157 | 527 | 679 | 823 | 33.28 | 1.59 |

All 8,760 actions completed without errors. At 65/s, later p95 was essentially unchanged. The slower R31 start coincided with 2.50 GB of reads versus 1.93 GB on repeat. Discussion p95 varied from 304 to 430 ms across the two R31 trials. At 85/s both builds saturated the two CPUs and all three full-run p95s exceeded one second. Earlier R30 trials had later p95s of 111 ms and 303 ms at the two rates. Cache state and accumulated writes vary across runs. These short trials show no clear change in sustained capacity.

## R32 · Planner behavior across imports and tracker sizes

### Rebuilding text projections

During Neon's R30 setup, PostgreSQL was still inserting from `text_terms` after 13 minutes. I did not obtain the live plan from that run. A local reproduction copied the Communication and Composition rows of the imported term table into a fresh temporary relation with 1,679,882 rows, retaining slot, key, ordinal, scope, code, date_low, words and folded_digest. I installed the primary key and equivalents of owner_terms, exact_term and temporal_order before running the projection without statistics.

PostgreSQL estimated 168 payloads for a result with 147,778. A nested loop probed the temporal B-tree once per payload. Within (slot, code), the key comes **after** an unconstrained date, making this a broad range scan. I canceled the control at eight seconds. After ANALYZE the same query chose a merge join and ran in 1.09 s.

[The replacement view](../src/engine/search/text-terms.sql) pairs each payload with its resource's single date using a window over (slot, key). It keeps every payload ordinal separate. In the temporary relation it took 1.59 s before statistics and 1.06 s after. EXCEPT ALL in both directions returned no differences. On the complete 20-million-term clone both old/new/new/old plan pairs returned 147,778 rows. The old join ran in 3.49 and 3.53 s, the new window in 1.62 and 1.58 s. A full outer join to the existing listing on its primary key found no missing, extra or changed payloads, including scope, code, instant and vector. Timings measure SELECT with EXPLAIN ANALYZE and timing off. They exclude insertion, foreign keys and index creation.

A single-resource probe pushed its key through the window into owner_terms and read two terms. A paired variant of [the text write benchmark](../scripts/engine-text-write-bench.ts) installed the previous join in one of two otherwise identical databases. Four trials reversed the database assignment halfway through. Each alternated write order, discarded 20 warmups and measured 400 transactions per type and variant. Total measured Communication time was 4.74 s with the join and 4.72 s with the window. Composition time was 9.61 s and 9.99 s respectively. Allow for a possible small page-write cost. The generation test compares a full derivation to the incrementally maintained rows across two slots after changing a date and replacing repeated payloads.

### Filtering and counting issues

The original workgroup and specification predicate combined a scalar equality with an array overlap behind one OR. Under row security the overlap cannot move into the index condition. PostgreSQL scanned all 60,627 non-null specifications for a 21,453-row result. The [compiler](../src/engine/search/task-list.ts) now probes the requested values plus the bucket for repeated and oversized values, and checks array overlap only for that bucket. Missing values retain their original behavior under negation. The plan for fhir-core ordered by priority went from a slot-only scan at 50.5 ms to a slot and specification scan at 25.1 ms. In a comparison across nine filters and seven sorts on an unchanged import, all 63 totals and ordered key/version hashes matched. The broadest open tracker still needed about 80 ms for a priority sort.

For counts, the expression that identifies a single tracker had no statistics. A local copy of the 5,190 signed rows estimated 48 FHIR rows for 4,388 actual matches. Adding [an expression statistic](../src/engine/search/task-count-stats.sql) let PostgreSQL use hash aggregation for FHIR and retain sorted aggregation for smaller trackers. FHIR went from 28.4 to 9.5 ms, BALLOT from 2.4 to 2.2 and HTA from 1.8 to 1.6. No planner settings change. The security barrier still exposes only net positive groups in authorized scopes.

Use `bun --no-env-file scripts/engine-order-bench.ts` with STOKE_CAPACITY_CLONE to check the orders independently. This samples the most frequent, middle and least frequent tracker, workgroup and specification on visible Tasks. Tracker cases select open issues. Each of the 63 cases compares three runs with a direct array membership check in the same snapshot, including totals, first 50 keys and versions. All 189 comparisons passed. The oracle shares the listing's sort column mapping. The generation tests also compare ordering to the underlying terms.

A separate temporary copy tested widening task_open_tracker to cover four more sort fields. With a freshly vacuumed copy, priority order over 65,135 open BALLOT issues took 89 ms on the original and 60 ms with the wider index. After touching two percent of randomly chosen rows, 20,063 heap fetches returned and execution took 78 ms. This small experiment does not justify adding that index yet.

### Mixed replay

The R31 configuration and seeds were reused. The chronological sequence was R31 at 85/s then 65/s, R32 at 65/s then 85/s, R32 at 85/s then 65/s and R31 at 65/s then 85/s. The same database accumulated writes. I restored the prior text view and removed the new statistic for the second R31 pair. All 11,680 actions completed without error. Ordered action types and the recorded discussion attributes (frequency tier, independent or correlated matching, phrase flag, term count and total hits) matched across builds for each rate. Times are p95 in ms. Later actions arrived after the first five seconds.

| Actions/s | Build | Whole trial | Later all | Later discussions | Later discovery | PostgreSQL CPU seconds |
|---|---|---:|---:|---:|---:|---:|
| 65 | R31 first | 173 | 129 | 324 | 167 | 40.07 |
| 65 | R32 first | 162 | 131 | 314 | 165 | 39.17 |
| 65 | R32 repeat | 172 | 133 | 416 | 164 | 39.58 |
| 65 | R31 repeat | 166 | 133 | 394 | 161 | 40.10 |
| 85 | R31 first | 1,080 | 319 | 498 | 569 | 33.26 |
| 85 | R32 first | 1,066 | 428 | 571 | 593 | 33.28 |
| 85 | R32 repeat | 1,047 | 240 | 471 | 478 | 33.21 |
| 85 | R31 repeat | 1,092 | 687 | 975 | 1,026 | 33.74 |

Across the two 65/s pairs, total matching time across 78 Task facet calls fell from 861 and 782 ms to 509 and 490 ms. Matching time across 546 ordered Task calls remained around 12–13 seconds per trial. These sums include concurrent work and waiting for PostgreSQL. Neither overall latency at 65/s nor saturation at 85/s materially changed.

### Independent VM baseline

Neon's `~/load-research/lab/r30-tail/results/b0_*.json` records 45-second R30 trials on the research VM. Two CPUs were shared with the driver and both workers, with a ten-connection pool per worker in the original baseline. Seeds 37513 and 79451 both completed all 1,575 scheduled actions at 35/s. Five-second p95s initially reached about two seconds and ended at 95 and 119 ms. At 50/s the failures were 18 and 45 of 2,250. At 65/s they were 608 and 592 of 2,925. Steal time was 8.7% and 12.8% at 35/s, rising to 27.7–29.1% in the heavier trials. A further 50/s run with four connections and batched reads had no failures but five-second p95 peaked at 5.36 s. Recheck these changes under comparable host contention. The local CPU limit isolates PostgreSQL, so its throughput cannot predict this VM's capacity.

### Verification and next constraint

`ENGINE_HISTORY_SCALE=1 bash scripts/engine-check.sh` passed 332 tests with 10,120 assertions in 36 files. Typecheck and generated conformance checks passed. In a fresh disposable PostgreSQL 16 database, the public loader imported 2,501 Tasks and one Communication with two payloads across two chunks. Both before and after running `scripts/engine-rebuild-task-list.sql`, the listing and count weights agreed on 2,501, both dated payloads matched and the tracker statistic existed.

Neon is also testing worker restarts. In the current host, a picked or imported identity first goes through `knownPractitioner` in server.ts. A worker without that ID in its local set makes a loopback FHIR read for existence. In mixed mode the scoped service's `viewer` independently reads the current public Practitioner, verifies it is live and active and includes the version in the authorization proof. Some host paths do not enter this scoped service. Measure identity lookup separately from calendar and search initialization. Any reduction in loopback requests must preserve unknown-account rejection on host paths and the transactional proof on scoped paths.

## R33 · Worker restarts and live demo accounts

### Where the work belonged

On a worker's first encounter with a demo account, the host fetched its Practitioner through loopback HTTP and remembered success in a process-wide set. Scoped reads then fetched and verified the same identity in PostgreSQL. A restart emptied both sets. A deactivation left warm host routes using the previous positive result.

The native host now passes a candidate identity directly to the scoped reader only for routes that terminate there. The reader checks the current public Practitioner, incorporates its version in the permission proof and resolves grants in the same repeatable-read transaction as the data. A form POST search becomes a GET before this decision. Other host operations, including root POST bundles, check picker accounts directly in PostgreSQL on every request. No native worker retains a positive result. Historical imports can still attribute work to an inactive public account. Bearer grants take precedence. The legacy HAPI path retains its existing lookup.

### Matched arrivals

Two Bun workers, four connections and two search slots per worker, local PostgreSQL 16 constrained to two CPUs. The driver rotates through 400 accounts. Each action may involve several HTTP requests. The incoming stream includes discovery, correlated discussion searches, contribution writes and changing group access. PostgreSQL and committed writes survive process restart. Each window begins after both workers answer metadata. This measures the first requests after readiness and excludes process launch time and cold database startup.

Use the disposable public journey clone with `STOKE_ENGINE_POOL_SIZE=4 STOKE_ENGINE_SEARCH_LIMIT=2 STOKE_CAPACITY_SEED=37513 bun --no-env-file scripts/engine-capacity.ts 65 12 --varied --threads --churn --contributions --two-workers --timing --restart --repeat-arrivals`. The last switch resets the random stream per window, keeping arrivals, actors and query choices matched. Writes use a new nonce. Seed 79451 ran the restart window before warm, with the new build first. The other two pairs ran the old build first. The 75/s pair used 14-second windows. Each window had 60 or 87 distinct discovery inputs and 39 or 52 discussion inputs at the two rates respectively.

All times are action p95 in milliseconds from scheduled arrival. Each pair lists R32 then R33.

| Seed | Actions/s | First window | Warm | Restart | First five seconds after restart | Rest of restart |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 37513 | 65 | 150 → 141 | 103 → 107 | 252 → 168 | 391 → 290 | 102 → 103 |
| 79451 | 65 | 237 → 186 | 156 → 148 | 353 → 238 | 591 → 287 | 190 → 166 |
| 46371 | 75 | 336 → 239 | 162 → 159 | 353 → 257 | 477 → 424 | 213 → 162 |

All 15,660 actions across those pairs completed without reported errors. The improvement is concentrated around startup. For seed 37513, direct PostgreSQL verification **on every route**, including duplicate verification for scoped reads, already reached 172 ms restart and 109 ms warm. That additional 2,340-action control points to the first-use loopback path as a major contributor. The small difference between 172 and 168 ms does not establish a further speed gain from removing duplicate checks.

### Check against changing traffic

Two additional seeds used 65/s for 14 seconds per window with the default continuously advancing random stream. Each build saw the same sequence of action types and discussion predicates as its paired build. Within a trial the windows included different searches, so the useful comparison is between builds in the same window. Seed 67019 ran R33 first and restart before warm. The first half of that comparison overlapped the independent engine test suite on the same host. Seed 20801 ran R32 first and warm before restart.

| Seed | First window | Warm | Restart | First five seconds after restart | Rest of restart |
| --- | ---: | ---: | ---: | ---: | ---: |
| 67019 | 221 → 230 | 132 → 134 | 224 → 224 | 389 → 244 | 175 → 185 |
| 20801 | 207 → 171 | 150 → 140 | 246 → 201 | 567 → 384 | 126 → 128 |

All 10,920 actions in these two pairs completed without reported errors. The first five seconds after restart improved in both pairs, but the full-window p95 tied in one. Treat reduced initial overhead as the observed benefit. Steady-state capacity remains uncertain.

### Verification and limits

The earlier build returned HTTP 200 on a form population request from a previously active, now disabled picker. POST search also dropped the restricted import time header when converting to GET. These checks now return 401 and 403 respectively. Both are exercised by `bash scripts/engine-check.sh --workspace --mixed`. On the public journey clone, `scripts/engine-capacity.ts --identity-check --two-workers` passed 100 HTTP assertions covering account lifecycle, private and absent records, grants, search, batch and credential precedence. A separate repeatable-read test commits a concurrent deactivation while the reader holds its snapshot. The next read rejects the account and reactivation produces a different permission proof. The full engine run passed 333 tests with 10,130 assertions.

The independent R30 experiment on Neon combined covering indexes, an appointment projection and changes to authentication and request setup. Both 45-second trials at 50/s with four connections per worker completed with zero reported errors. Their final five-second p95s were 101 and 80 ms, but their worst windows reached 1,922 and 3,717 ms. The restart trial recorded 119 failed actions with 21.1% CPU steal. See `~/load-research/lab/r30-tail/results/abc_*.json` on Neon. Host contention, bundled changes and the different starting point confound attribution. Isolate the individual projections and include service time, admission queue time and VM contention in follow-up trials. This evidence does not establish sustained capacity on the demo VM.

## R34 · Reproducing Neon's appointment projection

### Decision

Keep a PostgreSQL current appointment listing for date ranges, individual events and their recurrence templates. The authoritative FHIR revision, including the original body bytes, remains in revision history. Each index slot has its own listing. The deferred head trigger copies the final body's bytes and the same normalized date term used by FHIR search. An active-slot restriction, scope and key policies apply to the listing. Readers use the prior implementation until migration commits. See [installation and rollback compatibility](../src/engine/README.md#calendar-access-on-native-postgresql).

The R30 prototype on Neon maintained a separate copy on revision insertion. Tying updates to the engine's index heads instead also covers replacement slots, rollback, bulk restore and transactions where the head is written before its revision. Each appointment read still gets a fresh snapshot. Parent references come from the application's existing decoder. Private dates stay inside encrypted envelopes. The native reader skips those envelopes for anonymous agenda requests, including direct event and template lookups. The calendar service retains its final audience and overlap checks.

### Which representation to keep

A September 2026 15-day candidate query used a covering temporal index and then 205 revision and 205 resource lookups for 205 calls. On the disposable clone, two static experimental tables held identical current keys, versions, scopes, timestamps and encryption flags. One stored the full body. The other joined back to revision. Each used the reader's RLS rules. Across 108 measured windows the median PostgreSQL execution times from EXPLAIN ANALYZE were 4.68 ms on the original path, 0.79 ms with compact rows and 0.33 ms with bodies. These figures exclude result transfer. Timing a query immediately after EXPLAIN warms its pages.

A separate run rotated the three paths for each of 249 two-week windows, using the calendar store with recurrence resolution. All result digests matched after sorting. The first nine windows were warm-up.

| Path | Extra storage | Store p50 ms | p95 ms | p99 ms |
| --- | ---: | ---: | ---: | ---: |
| Term and current head joins | 0 | 12.19 | 17.09 | 18.89 |
| Keys and versions with a revision join | 5.3 MiB | 8.51 | 11.48 | 12.29 |
| Current bodies | 44 MiB | 6.35 | 8.86 | 9.62 |

The installed generation-aware version took 3.93 seconds to backfill 26,694 rows and used 43 MiB for one slot in this 17 GiB clone. Allow space for additional slots during rebuilds. This result concerns whole appointments. Large wiki page bodies and issue narratives require their own trade-off measurements.

### HTTP under mixed load

Use R33's two-worker, four-connection setup with two search slots per worker. Run `scripts/engine-capacity.ts 65 22 --varied --threads --churn --contributions --two-workers --timing` with seeds 30517 and 73593. Run baseline A/B, then new B/A, then new A/B, then old B/A. The last two baseline trials used the old application with the listing installed. All eight 1,430-action trials completed with no reported failures. Each seed matched on action sequence and discussion query attributes. Each build handled 286 calendar actions out of 5,720. The scheduled calendar windows vary across 60 start days. The authenticated workload here predates the anonymous optimization.

| Scheduled arrival to completion | R33 p50 / p95 / p99 ms | R34 p50 / p95 / p99 ms |
| --- | ---: | ---: |
| Calendar | 18 / 56 / 84 | 13 / 30 / 46 |
| Entire workload | 17 / 167 / 337 | 14 / 145 / 270 |

Calendar p95 across the individual runs ranged from 32–68 ms before and 23–34 ms after. Other local checks overlapped some runs. A five percent calendar share and host variability limit attribution for the overall numbers. Do not use the whole-workload difference as a capacity multiplier.

### Writes, encrypted calls and verification

`bash scripts/engine-check.sh --calendar` alternates two disposable databases. It retains all other indexing work and omits the new listing on one side. It verifies counts, versions and returned fields, including overnight candidates. Milliseconds below are p95 for 200 measured writes and 60 agenda reads per condition with 4,310 public dates. This measures the native store before network and user permission lookup.

| Operation | Prior | With listing |
| --- | ---: | ---: |
| Create and update | 3.68 | 4.15 |
| Agenda with no sealed calls | 7.68 | 4.39 |
| Agenda with 100 sealed calls | 15.32 | 7.59 |
| Agenda with 1,000 sealed calls | 36.41 | 23.88 |
| Anonymous agenda with 1,000 sealed calls | 33.79 | 7.46 |

The imported clone had no sealed calls at baseline. The synthetic tests show that the signed-in path still scales with the number of envelopes. Any future pruning needs to preserve both private dates and eligibility under changing grants. No decrypted date index was introduced.

`scripts/engine-capacity.ts --two-workers --calendar-check` compared all 73 consecutive windows with the full-scan oracle, covering 25,822 dates and 872 templates. Both workers observed creation, editing, restriction, republication and deletion through date and ID requests for anonymous and picked identities. The 334-test engine suite passed with 10,145 assertions. After adding anonymous pruning, the focused six history tests and 35 calendar tests passed with 48 and 247 assertions respectively, as did typecheck and the two-worker check.

## Boolean Task filters

The previous native planner used the general search terms for most Boolean comparisons, even when an ordinary Task search could use the PostgreSQL listing. The revised planner reuses that listing and its transactionally maintained counts for eligible [filter expressions](engine-search.md#how-combined-searches-run). No new indexes or process caches were added.

The [paired driver](../scripts/engine-filter-listing.ts) accepts a compatible earlier checkout as its first argument. Run `bun --no-env-file scripts/engine-filter-listing.ts /path/to/r34` with `STOKE_CAPACITY_CLONE` pointing at the local journey database after the capacity fixture. This run used the R34 planner, the two-CPU PostgreSQL 16 clone, and public, load-1 and load-40 access. Each pair ran in a single read-only repeatable-read transaction under the engine reader role in old, new, new, old order. All 20 pairs matched on totals and ordered keys with versions. The page request asks for the first 50 in descending modification order with an ID tie-breaker and an accurate total.

Times are both observations in milliseconds for SQL execution and result transfer to Bun, including any unsuccessful prefix probe. They exclude query compilation, grant resolution, resource hydration, HTTP, rendering and cache hits in the application. They are short diagnostic samples with shared database buffers. They cannot establish throughput, cold-start performance, tail latency or an advantage over HAPI.

| Filter | Matches | Old count | New count | Old page | New page |
| --- | ---: | ---: | ---: | ---: | ---: |
| Requested status | 4,976 | 140.7, 28.0 | 15.6, 12.0 | 131.8, 24.6 | 18.7, 13.2 |
| FHIR tracker | 57,162 | 1568.9, 1538.6 | 14.5, 11.5 | 1606.1, 1495.1 | 15.1, 13.1 |
| Open FHIR issues | 9,149 | 4254.2, 3169.8 | 13.9, 11.8 | 4280.2, 3194.3 | 16.5, 13.9 |
| HTA or CDA with status exclusions | 234 | 85.0, 33.0 | 8.7, 8.3 | 90.1, 22.4 | 18.0, 9.1 |
| Closed or published workflow | 62,026 | 1375.7, 1576.6 | 14.7, 13.1 | 1454.9, 1476.4 | 215.6, 208.8 |
| Missing tracker or workflow | 0 | 6259.8, 6405.1 | 25.0, 16.4 | 6173.7, 6304.3 | 91.6, 86.0 |
| FHIR, status and summary | 103 | 1391.0, 1406.1 | 10.9, 7.4 | 1376.8, 1388.3 | 10.2, 7.5 |
| Ballot definition and coded state | 291 | 22.9, 6.0 | 6.6, 5.5 | 26.2, 8.0 | 20.8, 10.2 |
| HTA and title prefix | 18 | 8.2, 1.9 | 8.6, 2.7 | 8.4, 1.8 | 2.7, 2.1 |
| FHIR and correlated comment text | 14 | 1396.1, 1388.8 | 7.0, 4.0 | 1399.8, 1400.2 | 6.4, 3.9 |

A selective tracker exposed an early regression. Coercing the entire tracker expression to a Boolean with `IS TRUE` lost both index probes. Guarding the singleton equality against null inside its own branch preserved negation semantics and recovered a PostgreSQL BitmapOr over two tracker index scans. The HTA prefix still cost about one extra millisecond on a repeated count.

For a grouped Boolean filter, an ordered probe of the first 512 visible dates can fill the first 50 matches. PostgreSQL then computes the exact count over all eligible groups. With no probe the requested-status page took 120–126 ms. With it the same page took 13–19 ms. Distribution matters. The 62,026 workflow hits did not fill the recent window and scanning the listing still cost over 200 ms. A narrow state query also paid for a missed probe. Large offsets bypass this shortcut. A full comparison with varied offsets, changing grants and simultaneous writers remains useful before drawing capacity conclusions.

The scale-enabled PostgreSQL suite passed 335 tests across 37 files with 10,290 assertions. The [filter comparison](../src/engine/search/task-filter.test.ts) runs the independent term path as a reference and checks keys, exact totals, facets, coding pairs, missing fields, tied and absent dates, offsets and restricted readers. TypeScript passed.

### Compact issue rows under evaluation

Neon tested a separate R30 prototype that serializes the application's issue fields alongside a minimal Task identity and version. On its 162,073 Tasks the median compact representation was 587 bytes and p95 was 1,471 bytes. Its full Task bodies measured 3,089 and 8,905 bytes respectively. The current native client already requests a subset of each Task, so a full-body comparison overstates the incremental wire savings.

Replaying the prototype codec locally against the [listing fixtures](../client/issues/listing.test.ts) passed four checks with 24 assertions, including CSV, ballot scope and bulk edit preconditions. That leaves two separate questions. Can we reduce server decoding while keeping the existing FHIR response intact? Would a dedicated compact representation justify a second public contract? A minimal Task identity omits fields explicitly requested by the native client, so it cannot transparently replace the existing FHIR response. No change to that contract shipped in this experiment.

## R36 · Issue payloads and discussion queries

### What fits on the wire

We measured the first 10,000 current public Tasks ordered by MD5 of the resource key. We compressed comma-separated JSON resources in batches of 50 using Bun gzip. This measurement excludes Bundle and transport overhead.

| Encoding | Bytes | Gzip bytes |
| --- | ---: | ---: |
| Full Task | 43,715,296 | 4,187,028 |
| Workbench FHIR subset with SUBSETTED | 39,139,450 | 3,257,642 |
| Neon's compact prototype | 7,537,194 | 1,828,483 |

Extensions account for 27,046,846 bytes before compression. The compact representation saves 44% of compressed bytes relative to the subset by extracting specific fields. It cannot transparently satisfy a request for the original extensions.

A separate trial stored the exact list subset with its current version in PostgreSQL, kept the original number tokens and checked all 165,089 current public Tasks against the FHIR serializer. The backfill took 68 seconds and 252 MB for 166,745 Tasks. On a pair of disposable databases we alternated transaction order, skipped ten warmups and recorded 100 single writes, 30 ten-Task transactions and 80 reads at each page size. Each synthetic Task contained 12 issue field extensions and a repeated note.

| Operation | Current p50 / p95 ms | Stored subset p50 / p95 ms |
| --- | ---: | ---: |
| Create one | 5.54 / 8.56 | 6.44 / 10.22 |
| Update one | 6.45 / 9.99 | 6.98 / 10.78 |
| Create ten | 28.54 / 44.02 | 36.50 / 57.87 |
| Update ten | 30.91 / 50.03 | 37.75 / 53.85 |
| Read 50, including gzip | 6.46 / 9.79 | 3.84 / 5.78 |
| Read 200, including gzip | 13.34 / 17.28 | 9.26 / 11.73 |

In the mixed replay below, before manual vacuum, median ordered Task serialization fell from 0.69 to 0.18 ms and 0.85 to 0.19 ms. List p95 moved from 425 to 379 ms and 232 to 227 ms. List p99 moved from 854 to 846 ms and 696 to 1,029 ms. All 7,800 actions completed. The slower batch writes, storage cost and small end-to-end benefit argue against adding this projection. We kept the existing FHIR response.

### Following comments to their issues

A search for a participant and the word FHIR anywhere in the same issue discussion returned 45 issues. The bounded reverse probe reached 1,025 edges and switched to full posting intersection. That required 13,225 lookups from matching comments back to their issues. PostgreSQL read 19,512 blocks during the owner index scan alone. On another search the participant and phrase had to appear in the same comment.

| Plan replay on the same PostgreSQL 16 clone | Independent, 45 issues | Same comment, 32 issues |
| --- | ---: | ---: |
| Original terms | 593 ms | 380 ms |
| Original terms after vacuum and analyze | 134 ms | 56 ms |
| Covering indexes with separate oversized value branch after maintenance | 1,684 ms | 131 ms |
| Narrow reference table after maintenance | 123 ms | 64 ms |

These are individual EXPLAIN ANALYZE observations. Manual maintenance and repeated reads changed both cache and visibility conditions. The visibility map for indexed_term rose from 406,661 to 447,569 all-visible pages. The original plan still did heap reads, so the timing difference cannot be credited to the visibility map alone. The covering variant scanned the short branch broadly. A narrow table reduced the owner lookup to 3,801 shared reads on the first example.

The optional [reference table](../src/engine/search/reference-edge.sql) took 19.36 seconds and 97 MB for 297,429 rows. On the journey clone, run `bun --no-env-file scripts/engine-filter-text.ts --threads --edges` with STOKE_CAPACITY_CLONE set. Each case runs terms, edges, edges, terms under the same reader and snapshot. All 30 cases agreed on ordered first-page keys, versions and accurate totals. For the author with 10,002 imported comments, the five same-comment searches took 822 ms summed over two passes with terms and 585 ms with edges. Independent matches took 1,985 and 1,946 ms. Two independent searches got slower, including “ballot reconciliation” at 138/133 versus 174/157 ms. For the author with 109 comments the corresponding sums were 19 versus 20 and 79 versus 78 ms.

### Mixed replay

The two-worker run used a two-CPU PostgreSQL 16 clone with approximately 20 million terms. Set STOKE_ENGINE_SEARCH_LIMIT to 2 and STOKE_CAPACITY_SEED to 37513 then 79451. Run the following from each checkout, reversing checkout order on the second seed.

```sh
bun --no-env-file scripts/engine-capacity.ts 65 10 --varied --threads --churn --contributions --two-workers --timing --restart --repeat-arrivals
```

Each run has initial, warm and worker restart phases with 650 scheduled actions each, mixed writes, 400 available identities and rotating grants. The restart keeps database caches. Both binaries used the same database and maintained the same projection within each comparison. The reference comparison followed manual vacuum and analyze. It isolates the read path. The 7,800 actions had zero reported errors, matching action types and matching thread totals across paired arrivals.

| Elapsed from scheduled arrival | Seed 37513 terms → edges | Seed 79451 terms → edges |
| --- | ---: | ---: |
| All actions p95 | 162 → 132 ms | 143 → 142 ms |
| All actions p99 | 561 → 371 ms | 319 → 339 ms |
| Issue lists p95 | 230 → 152 ms | 173 → 173 ms |
| Discussion searches p95 | 367 → 320 ms | 211 → 186 ms |
| Discussion searches median | 33 → 18 ms | 19 → 23 ms |

Each run contains 32 discussion searches repeated across three phases. The different restart tails and small sample limit inference. The two seeds do not establish sustained capacity. These are native engine comparisons only.

Run `bash scripts/engine-check.sh --text-writes --edges` to alternate writes on two scratch databases. Two 200-sample runs with sender and parent references showed median write time of 3.07 → 3.27 and 3.04 → 3.32 ms. The p95s were 4.40 → 4.79 and 4.70 → 5.14 ms. Keep this projection opt-in while measuring more varied fan-out, concurrent comment writes and maintenance cost. The larger opportunity is to avoid the abrupt switch from probing a small set to translating every matching comment for a broad term.

## R37 · Choosing the direction of a reverse text search

A small set of candidate issues can include a very long discussion. On this clone the median was two incoming Communication references per parent, p99 was 17, the second largest had 130 and the largest had 2,512. A strategy that inspected each candidate's comments until it found a match improved some frequent words. It also spent 14–18 ms walking a long thread for an absent word where the previous plan took 5–8 ms. Without a bound that penalty grows with the size of the thread.

The new SQL keeps the small probe and changes what happens on overflow. With at most 256 candidate rows, PostgreSQL checks for an incoming reference beyond the first 1,024. On overflow it materializes the visible text hits once. It reads candidate edges only as far as one past the size of that posting. When the edges run out first, it checks their document IDs against those hits. Otherwise it starts at the matching documents and finds their parents. In both cases it uses the same active slot, reference matching rules and snapshot. The larger initial sets still start from matching documents. These budgets choose a plan and leave membership, ordering and accurate totals intact. The algorithm needs no new storage.

Run `bun --no-env-file scripts/engine-thread-fanout.ts /path/to/r35` with STOKE_CAPACITY_CLONE set to a disposable local journey clone. The [driver](../scripts/engine-thread-fanout.ts) separates participant lookup from sender counts to avoid a slow nested loop in fixture selection. It samples three participants from the largest discussion, runs six texts each, and checks first-page IDs, versions and totals for the two planners in old, new, new, old order. It uses the public reader in a single repeatable-read snapshot. Both plans use ordinary references. All 18 comparisons agreed.

| Text | Prior ms, both observations | Adaptive ms, both observations |
| --- | ---: | ---: |
| FHIR | 142 / 130 | 49 / 31 |
| resource | 69 / 60 | 32 / 19 |
| the | 459 / 449 | 98 / 97 |
| ballot reconciliation | 14 / 9 | 8 / 9 |
| questionnaire | 15 / 9 | 10 / 10 |
| Absent word | 6 / 6 | 6 / 5 |

The table shows the participant with 126 indexed sender rows. Each request combines independent comment constraints, so different comments may satisfy the two conditions. These timings include PostgreSQL execution and transfer of ordered keys to Bun, excluding hydration and HTTP. This is a deliberately difficult case. It does not estimate typical gains or sustained capacity.

The 30 independent and same-comment pairs from [R28](#r28-discussion-searches-under-load) also matched the general term search, and a separate run matched all 30 with and without the optional R36 table. [Full text tests](../src/engine/search/full-text.test.ts) cover private and pinned comments, case-sensitive parent keys, repeated matches, exact totals and one-row pages across the overflow boundary.

The scale-enabled engine suite passed 336 tests across 37 files with 10,326 assertions. TypeScript passed. The mixed replay above measured R36 before this planner change.

## R38 · Mixed replay with different searches after restart

We repeated the R36 setup without `--repeat-arrivals` so each phase receives different queries. Each binary saw the same scheduled stream within its pair. The change under test was the R37 planner. Both binaries used ordinary references on reads while the optional R36 table remained maintained in the clone. Run the following command on the disposable loopback journey clone with STOKE_ENGINE_POOL_SIZE=4, STOKE_ENGINE_SEARCH_LIMIT=2 and STOKE_CAPACITY_SEED set to 79451 and 60291. Use prior then adaptive for the first seed and reverse that order for the second.

```sh
bun --no-env-file scripts/engine-capacity.ts 65 14 --varied --threads --churn --contributions --two-workers --timing --restart
```

All 10,920 scheduled actions completed with zero reported errors. Each pair agreed on action kind and discussion totals for every arrival. The two workers checked membership rotations in both directions. These timed windows each cover 14 seconds of initial traffic, 14 more seconds warm and 14 after restarting both workers. PostgreSQL stayed running. The clone started with 166,949 Tasks, 31,397 imported pages and a two-CPU database. The driver and Bun workers used separate host CPU resources.

| Scheduled arrival to completion | 79451 prior → adaptive | 60291 prior → adaptive |
| --- | ---: | ---: |
| All actions p95 | 192 → 149 ms | 128 → 144 ms |
| All actions p99 | 696 → 293 ms | 260 → 308 ms |
| Initial p95 | 470 → 148 ms | 114 → 132 ms |
| Warm p95 | 137 → 152 ms | 124 → 137 ms |
| Restart p95 | 151 → 144 ms | 147 → 162 ms |
| Discussion p95 | 552 → 351 ms | 315 → 346 ms |
| Discovery p95 | 309 → 214 ms | 184 → 203 ms |

The improvement concentrates in the first initial window. Eleven actions exceeded one second there and none elsewhere. The second pair had slower p95 on the adaptive run, including comment writes. Each seed ran only once in each order and earlier requests can warm the database. Retain the targeted long-discussion result from R37. The mixed evidence does not support an overall throughput improvement. See [the matched HAPI comparison](engine-hapi-parity.md#r38--finding-and-including-comments) for authorized reverse chaining and includes on a separate smaller fixture.

### Waves of simultaneous users

How much does it matter if half the workgroup clicks together? On the same isolated clone, schedule 400 distinct readers once every ten seconds for two cycles. Run once at a steady rate and once with `--wave` to schedule the first 200 in half a second and the remainder over 9.5 seconds. The mix includes new issues, edits, comments and concurrent changes of membership. Set the pool size to 4 and search limit to 2 per worker as above. Repeat in reverse order with seed 39517.

```sh
STOKE_CAPACITY_SEED=60291 bun --no-env-file scripts/engine-capacity.ts 40 20 --wave --varied --threads --churn --contributions --two-workers --timing > actions.jsonl 2> timings.log
bun --no-env-file scripts/engine-capacity-report.ts actions.jsonl 800 40 timings.log
```

All 3,200 actions succeeded. The two schedules agreed on action type and discussion totals per arrival. Each 800-action run completed 1,664 HTTP requests for seed 60291 or 1,675 for 39517, plus the independent permission checks. Peak driver lag was 15 ms. The figures below include time from scheduled arrival through client parsing.

| Steady → wave | 60291 | 39517 |
| --- | ---: | ---: |
| Action p95 | 99 → 1,536 ms | 104 → 1,842 ms |
| Action p99 | 126 → 2,262 ms | 168 → 2,512 ms |
| Actions over a second | 0 → 192 | 0 → 205 |
| Mean actions in flight | 1.02 → 16.44 | 1.14 → 19.40 |
| Time-weighted p95 in flight | 3 → 99 | 3 → 104 |
| Peak in flight | 4 → 161 | 9 → 170 |
| Stable discovery link p95 | 40 → 1,450 ms | 58 → 1,833 ms |
| Complete discovery p95 | 122 → 2,367 ms | 125 → 2,539 ms |
| Ordered Task queue p95 | 22 → 1,518 ms | 21 → 1,645 ms |
| Ordered Task service p95 | 53 → 94 ms | 85 → 133 ms |

Concurrency counts an action from dispatch through completion, including failures. The report integrates active counts over elapsed time, including idle time and any work draining after the last scheduled arrival. The first five seconds use scheduled time even if a request finishes late. Older uniform traces without scheduled times omit the concurrency estimates.

The large increase was in the queue. The service and queue percentiles are separate distributions. Sampling PostgreSQL's cgroup every quarter second showed roughly four to five seconds above 1.8 cores during the wave runs and at most half a second during steady runs. The database had two CPUs and 1.25 GiB. Bun and the driver had separate host resources from PostgreSQL. These short runs support a specific pace for 400 readers. Synchronized arrivals at the same average rate can still take seconds, and a VM sharing those CPUs with the application needs a separate test.

### Worker startup and compression

Every Bun worker runs the client build and compresses every asset at startup. It can answer HTTP requests with gzip while Brotli uses CPU in the background. The same compressor handles fresh account listings. The [application shell](../src/appBundle.ts) now uses Brotli quality 8. The gzip and cache policies stay unchanged.

On the 38 production build outputs (3,485,744 bytes raw), a single-process pass with synchronous Brotli and a size hint per file took the following CPU time. Each output decoded to the original bytes. This isolates encoding cost from bundling and concurrent requests.

| Quality | CPU ms | Total bytes |
| --- | ---: | ---: |
| 8 | 135 | 945,497 |
| 9 | 170 | 943,404 |
| 10 | 2,097 | 887,509 |
| 11 | 5,280 | 871,694 |

A separate loopback Chromium check used fresh 1440 × 900 contexts, one native worker and two logical CPUs shared with the browser. The bundle finished in 4,812 ms at quality 11 and 389 ms at quality 8. The first home navigation received 308,939 bytes of static assets via gzip at 11 and 286,634 via Brotli at 8. First contentful paint was 316 and 176 ms respectively. The next issue navigation received 422,572 and 406,659 bytes. Once both variants had finished compression, fresh loads cost about 7% more at quality 8. Home went from 268,736 to 286,634 bytes, issue from 379,345 to 406,659 and calendar from 280,883 to 299,690. These are single browser observations excluding API payloads. The [route test](../src/appBundle.test.ts) compares all decoded responses, ETags and cache headers before and after readiness.

For mixed traffic, bind two Bun workers and the driver to the same two logical CPUs. PostgreSQL ran separately as above. With pool size 4, search limit 2 and seeds 84011 then 29543, compare quality 11 then 8 for the first seed, and 8 then 11 for the second.

```sh
taskset -c 5,6 bun --no-env-file scripts/engine-capacity.ts 40 10 --wave --restart --restart-first --repeat-arrivals --varied --threads --churn --contributions --two-workers --timing > actions.jsonl 2> timings.log
bun --no-env-file scripts/engine-capacity-report.ts actions.jsonl 400 40 timings.log
```

Fixture sampling before initial traffic gives background compression a head start. The restart phase starts arrivals immediately after both replacement workers pass their metadata checks. The warm phase reuses them. Each phase repeats the scheduled workload with fresh write content. The comparison isolates process startup with an already running database and excludes time waiting for metadata readiness.

| Quality 11 → 8, p95 in ms | 84011 | 29543 |
| --- | ---: | ---: |
| Initial actions | 2,023 → 1,838 | 1,754 → 1,820 |
| Restart actions | 3,301 → 1,970 | 3,101 → 1,671 |
| Restart actions scheduled in first five seconds | 3,513 → 2,082 | 5,520 → 1,858 |
| Restart stable discovery link | 1,830 → 1,626 | 1,775 → 1,639 |
| Restart complete discovery | 4,074 → 2,452 | 6,175 → 2,185 |
| Warm actions | 1,442 → 1,265 | 1,224 → 1,343 |

All 4,800 scheduled actions completed successfully. Both variants agreed on action types and discussion totals per arrival, and each completed 2,478 HTTP requests for seed 84011 and 2,520 for 29543, excluding independent permission checks. The restarted workers finished compressing after 7.6–8.1 seconds at quality 11 and 0.44–0.51 seconds at quality 8, measured from bundle start. A further 3,200 actions without forced restart had no errors. Those paired p95s were 1,774 → 1,635 ms and 1,775 → 1,772 ms.

Keep quality 8 for runtime compression. There is a consistent restart advantage in these two pairs, with mixed warm results. The driver does not fetch the static assets during the waves. A deployment that prebuilds and shares immutable assets could use higher compression without competing with live requests. The remaining delays during warm waves warrant evaluating queueing and database work independently.

## R39 · Ordering large trackers

An instrumented 800-action wave with seed 397598 sampled active PostgreSQL statements roughly every 5 ms. Among 5,012 active backend observations, the largest individual statement group was resolving authority candidates (414). The open tracker query combining two disjoint scans with a window count accounted for 305 observations without a wait event and 79 waiting on I/O. A sample includes runnable time as well as time on CPU. The sampler ran only for this diagnostic.

For priority order on a tracker with 65,135 visible open Tasks, PostgreSQL scanned 65,135 rows in modification order, counted them all, then did a top-N sort to keep 50. The singleton arm touched 52,700 buffers. A narrower projection saved about 6 ms out of 82. Forcing a bitmap scan in the experiment made little difference. Omitting the exact count still took 57 ms and would change the result contract.

### Indexed ordering and exact totals

The [optional SQL](../src/engine/search/task-orders.sql) adds four partial B-trees for the initial numeric and date directions in the issue navigator. Install on the isolated clone with `psql -1 -v ON_ERROR_STOP=1 -f src/engine/search/task-orders.sql`. They added 33,783,808 bytes in total to the 160 MiB listing and indexes. The keys use typed values and the existing C-collated logical key. Variable-length summaries and identifiers keep the full ordering plan. Indexing their entire text would risk oversize B-tree entries. The small number of tracker references in the fixture does not constrain this design.

For eligible accurate windows the [planner](../src/engine/query.ts) sorts each disjoint arm in the requested order before merging. Small pages probe one more than the existing prefix budget in each arm. A combined result smaller than that per-arm bound proves completeness. Otherwise the scoped count runs in the same transaction. Deep offsets can use the exact count directly. No count, rank or visibility result survives the read transaction in a new cache. PostgreSQL maintains these indexes as part of every listing change. Modification order uses the same optimization on the existing index. Other filters, extra ordering terms, and grants narrowed to particular keys can still use the row-level plan.

With and without the pack, run `bun --no-env-file scripts/engine-order-bench.ts` on the loopback STOKE_CAPACITY_CLONE. Both series ran 63 cases three times each. All 378 agreed with their direct array-membership check on total and the first 50 IDs and versions. The hashes also agreed across builds. Times below are medians of three executions in a repeatable-read snapshot. The indexed version ran first.

| Order | 65,135 open, ms before → after | 299 open | 81 open |
| --- | ---: | ---: | ---: |
| Most recently modified | 5.03 → 5.24 | 4.52 → 2.67 | 3.04 → 1.23 |
| Priority | 82.16 → 4.86 | 2.24 → 2.41 | 1.28 → 1.10 |
| Status | 81.29 → 5.11 | 2.11 → 2.31 | 1.16 → 1.06 |
| Creation date | 77.99 → 5.21 | 2.08 → 2.39 | 1.18 → 1.15 |
| Due date | 77.49 → 5.81 | 2.41 → 2.31 | 1.09 → 1.15 |
| Summary | 86.22 → 84.74 | 2.22 → 2.13 | 1.12 → 1.23 |
| Identifier | 81.78 → 78.66 | 2.14 → 2.65 | 1.21 → 1.14 |

A separate FHIR tracker check with 9,647 open Tasks took about 14 ms for priority order in both versions. Computing its grouped total is more expensive than for BALLOT, which has fewer distinct workflow combinations. The [generation tests](../src/engine/generations/index.test.ts) compare indexed and term orders with public, scope-wide and key-restricted readers, repeated references, missing dates, ties, changes of status and offsets that straddle or exhaust the visible set.

### Mixed traffic and write cost

Use the R38 wave command with the four-connection pool and search limit two. For seed 61981 substitute `65 12` and omit `--wave`. Earlier reference-edge tables remained maintained in this clone. Both variants used the ordinary reference plan on reads. The order of trials was baseline 47583 and 80371, indexed 80371, 47583, 122793 and 61981, then baseline 61981 and 122793. The first two indexed runs used the same 513-row probe for these 50-row pages as the final version.

| Seed | All p95 ms before → after | Tracker p95 | Discovery p95 | Actions per build |
| --- | ---: | ---: | ---: | ---: |
| 47583 wave | 1,624 → 1,499 | 1,669 → 1,546 | 2,253 → 2,171 | 800 |
| 80371 wave | 1,789 → 1,606 | 1,721 → 1,590 | 2,545 → 2,295 | 800 |
| 122793 wave | 1,643 → 1,685 | 1,632 → 1,696 | 2,342 → 2,455 | 800 |
| 61981 steady | 171 → 171 | 437 → 528 | 367 → 345 | 780 |

All 6,360 actions succeeded. Each pair matched on scheduled action type, discussion attributes and HTTP request count. Background grant rotations varied by one in the steady pair. Replaying the random stream and verifying every arrival timestamp showed only five or six actions per trial used one of the four new sorts on the largest tracker. Only one or two were in the dense half of a wave. The reversed comparison and unchanged steady p95 rule out a general capacity claim.

Run `bash scripts/engine-check.sh --text-writes --task-orders` to compare alternating transactions on two fresh databases, including 20 warmups then 200 measured creates and updates per database. The optional indexes increased total elapsed write time from 1,945 to 1,963 ms and from 1,790 to 1,887 ms in two runs. Paired p95s were 13.54 → 13.41 ms and 13.37 → 13.64 ms. The write-ahead log increased from 3,746,560 to 3,852,696 bytes in both runs. These small disposable databases use memory-backed storage. The cluster log measurement can include background activity.

Keep the indexes optional for deployments with large active boards. The test database was returned to its prior index set. Continue investigating per-request grant work, outstanding requests per click and scheduling under CPU and I/O contention.

### Staging discovery requests

Neon's independent R38 lab used two workers on a shared VM, a different imported fixture and the preceding startup compression setting. Its first wave trial on seed 60291 had 13 failed actions out of 1,200. Nine actions received a 503 and four returned incomplete discovery. All failures were in the first 200 arrivals. Neon started page and issue titles first and waited for both before requesting other remote groups. On that seed, p95 for the 600 burst arrivals across three cycles went from 4,252 to 3,346 ms with no failures. The original schedule on seed 79451 also had no failures. Host CPU steal during the 60291 runs was about 15%. These interim results motivated the local comparison. They do not establish a reliable error rate or a production capacity.

Locally, use the R38 wave command at 40 actions/s for 10 seconds, two workers and seeds 60291 and 79451. Each trial contains 400 actions, 40 of them discovery. Use quality 8 on all variants, no optional Task ordering indexes, and the same database. Compare the existing simultaneous requests, waiting for both title probes, and releasing secondary work after the first response. Run order was simultaneous, both, both, simultaneous, first, first. Each pair of identical configurations used different seeds. Each seed had identical action types, HTTP request counts and discussion attributes across schedules. All 2,400 actions completed. A stable link is the earliest observation of the final leading page or issue without a subsequent change.

| Schedule | Stable link p95 ms, 60291 / 79451 | Complete discovery p95 | All actions p95 |
| --- | ---: | ---: | ---: |
| Simultaneous | 1,689 / 1,811 | 2,629 / 2,577 | 1,937 / 1,924 |
| Both titles | 1,497 / 1,605 | 2,555 / 2,608 | 1,731 / 1,860 |
| First response | 1,566 / 1,561 | 2,489 / 2,573 | 1,767 / 1,816 |

On an idle clone, add `--preview-check` for 100 searches across 40 authors. The three schedules made 672 requests each. All returned the same digest of ranked groups, links, excerpts and continuation state. Each had 93 previews containing an authored page and 42 overflowing title windows. First-link p95s were 29, 23 and 30 ms respectively. Completion p95s were 461, 433 and 399 ms. The comparisons preserve the previous answers and give no independent judgment of relevance. They do not measure a mobile network's additional round-trip latency.

Keep [first response](../client/discovery.ts) for bounded global discovery. Both primary title searches start immediately and publish partial results independently. Calls, comments and forms start on the first title response including a failure or empty response. The other title request keeps running. Local directory matches, single-category searches and direct identifiers remain independent. The choice avoids coupling every result to a single stalled title source. When both primary requests stall, secondary groups can still wait. Cancellation stops queued work. The unbounded path retains parallel submission.

The PostgreSQL engine suite with `ENGINE_HISTORY_SCALE=1` passed 337 tests and 10,454 assertions. Typecheck and the generated conformance check passed. The discovery, ranking and scope suites passed 39 tests. [Chromium checks](../scripts/check-discovery.cjs) against the imported native app passed at 1,366, 390 and 320 pixels, including retries, appending pages, scope changes and Back. Cancellation and a stalled issue title have separate [deterministic tests](../client/discovery.test.ts).

## R40 · Filtering text by a reference on the same resource

Neon's R38 replay on a different VM and the local clone both showed high block reads for discussion queries. The two VM timings are not directly comparable. Locally, two experimental covering indexes on the optional reference table cost 76 MB and reduced shared reads on one broad independent search from 15,125 to 13,994. They were removed. That query still needed to map 13,225 matching comments back to parents.

For **same-comment** matches PostgreSQL can do substantially less work. The existing GIN index now combines positional text with resource type, text field and single-valued sender and subject references. A Communication payload has to match the phrase itself. Another payload cannot contribute the missing words. Logical Type/id searches include pinned versions. Pinned queries, absolute URLs, untyped IDs and comma alternatives keep the existing reference comparison. The [compiler](../src/engine/query.ts) joins constraints only within one positive conjunction on one resource. An independent pair of reverse clauses still permits two different children. Scope, delegated keys, active generation and parent visibility still apply.

One generic prepared plan with the optional edge table estimated 374 source rows and read 118,711 for 13 matching documents. The R4 resource kind already passed registry validation. Making its key range visible to the generic plan changed that scan to 13 indexed probes (102 to 4 ms in one forced generic replay). Search values stay parameterized.

### Paired reader trials

Use STOKE_CAPACITY_CLONE on a disposable local journey database with the [tagged projection](../src/engine/generations/README.md#dated-full-text-results). Run `bun --no-env-file scripts/engine-filter-text.ts` with each of the following options. The driver executes separate, combined, combined, separate on one public snapshot and compares ordered first-page keys, versions and requested totals. Times cover PostgreSQL through key transfer to Bun, excluding hydration, HTTP and UI. Both planners use the new physical listing.

- `--threads --tags` compared 30 cases. Ten same-comment lookups (five texts twice) for the most prolific sender took 822 ms summed with separate probes and 70 ms combined. For the participant with 109 comments the sums were 21 and 29 ms. The independent cases for the prolific sender took 2,024 and 2,010 ms.
- `--threads --tags --edges` compared another 30 cases on an installation with the R36 table. The corresponding same-comment sums were 601 and 64 ms for the prolific sender, 23 and 24 ms for the medium sender.
- `--spaces` compared 30 cases on spaces of 3,116, 565 and 3 pages. It used five queries, including a phrase, sorted by descending date and key. Across 30 observations per mode, preview median and p95 moved from 55 and 516 ms to 2 and 7 ms. With accurate counts they moved from 438 and 608 ms to 4 and 42 ms. The slowest combined preview took 127 ms. In the largest space the first 20 hits for “minutes” took 48 and 35 ms separately versus 7 and 6 ms combined. The date already in the listing avoids a second join for each match. A global query with no reference gains no such selectivity.

All 90 comparisons agreed. This is a deliberately small distribution of parameter shapes, with shared caches and no forced disk eviction.

### Cost and mixed traffic

The listing heap grew from 55 to 64 MB, GIN from 85 to 87 MB and the primary index stayed at 12 MB on this clone. Run `bash scripts/engine-check.sh --text-writes --tags /path/to/pre-tag-checkout` to alternate writes between two fresh databases. The script upgrades the populated old layout and compares the backfill with the incrementally maintained projection. In 200 measured writes per kind, WAL increased about 1.5% for comments and 0.6% for pages. Comment p95 went from 4.43 to 4.28 ms and page p95 from 9.90 to 9.92 ms. The small timing differences varied between runs.

Two 800-action waves per planner used seeds 60291 and 79451 in opposite checkout order with R39's staged discovery, two workers, pool size four, search limit two, and `40 20 --wave --threads --timing --contributions --churn --varied --two-workers`. Each run had two bursts of 200 actors. These earlier trials isolated the first combined lookup on the new storage with the optional edge read path disabled. They preceded the generic range fix and reuse of the projected date for scoped previews. All 3,200 actions finished without errors and paired thread metadata agreed. Overall p95 went from 1,717 to 1,484 ms on the first seed and 1,590 to 1,589 ms on the second. Discovery p95 was 2,763 to 2,374 ms and 2,514 to 2,557 ms. This does not establish a general capacity improvement. The remaining large independent joins, worker queues and behavior of the larger heap on unscoped searches need separate measurements.

## R41 · Searching across several spaces

A mixed space selection reaches two different sets of references. Wiki pages point directly to their space. Issues may match either a direct space reference or a workgroup or tracker. The problem with the earlier trials was the lack of this combination in the discovery workload.

### Pages and comments

Using the disposable journey clone, compare the preceding checkout with the [current planner](../src/engine/query.ts) via `bun --no-env-file scripts/engine-text-windows.ts /path/to/r40` and again with `--expanded`. Install the [six-argument lookup](../src/engine/generations/README.md#dated-full-text-results) first. Each command compares ordered keys and versions in one public snapshot, in old, new, new, old order. It measures through key transfer without hydration, serialization or browser work. There are 60 cases per window. The first requests 11 rows. The second skips 20 and requests 21. The three spaces rank first, sixth and eleventh by page count.

An earlier physical comparison exposed an R40 regression. Three-space “minutes” took 41 and 40 ms on the original untagged layout, then 145 and 102 ms on the tagged one. The untagged control was a scratch rebuild with no concurrent writes. The new listing needed 412 MB including indexes and TOAST versus 397 MB for the control. Global “minutes” took 57 and 36 ms versus 47 and 42 ms respectively.

The existing tags now support a group of alternatives through array overlap alongside the required tags. Further independent groups remain separate intersections. The planner preserves the original resource boundary for every nested constraint. On the same tagged layout, three-space “minutes” went from 114 and 102 ms to 11 and 8 ms. Across five three-space word queries the first-window median went from 116 to 6 ms. For 11 unscoped word queries it stayed near 18 ms.

Quoted phrases require positions from a single text value. A newest-first preview can first order the visible all-words candidates, then test exact positions for each resource. PostgreSQL uses the same dictionary for [both parsing functions](https://www.postgresql.org/docs/16/textsearch-controls.html#TEXTSEARCH-PARSING-QUERIES). A short probe always runs the full positional query under the same snapshot. Counts use the full query directly.

- With 128 candidates, 7 of 11 global page phrases filled the first window. The median across the two observations per phrase went from 198 to 32 ms. “Meeting minutes” went from 423 and 441 ms to 35 and 32 ms. “Minutes meeting” needed the fallback and grew from 410 and 412 ms to 446 and 429 ms.
- Only 3 of 11 filled the second window at that budget. Its median barely moved, from 205 to 201 ms. A 512-candidate trial filled 7 of 11 and moved its paired median from 196 to 44 ms. On comments the larger trial increased phrase p95 from 75 to 118 ms. Page windows requiring more than 16 ordered matches now use up to 512 candidates. Shorter windows and comments use 128. These are work budgets. Deeper results remain accessible.
- All 60 comparisons agreed in each of the initial, expanded and larger-budget trials. These short runs include warm-cache effects. The shared query set supplies useful edge cases but cannot estimate a production hit rate.

### Searching for issues across different space mappings

Add `--search-mix` to the capacity driver with `--varied` to vary scope and quoting independently of the arrival and write streams. Half the scope choices are global, a third select one real space and the rest select three. One quarter of eligible multiword samples become quoted phrases. The driver logs the scope width and phrase flag.

One imported issue title with a freestanding hyphen timed out even with just one actor. Each branch of `Task/$or` repeated the full set of substring probes, including punctuation. Changing SQL array membership alone still took 2.7 seconds for discovery. The planner now factors identical text conjuncts out of the union and uses the ordinary scalar title lookup. A selective term leads and every remaining substring, including punctuation, still has to match. This took 136 ms on the isolated replay and 347 ms in the first mixed replay.

A second query, “SMART”, matched 2,437 visible titles. PostgreSQL estimated three rows for the space lookup and actually fetched 109,209 with 57,181 shared blocks read. The membership plan took 2,009 ms. Forcing one lookup per title cut that to 80 ms, but on a smaller scope with a broad “FHIR” title search this strategy took 1,733 ms versus 197 ms. We discarded that approach.

The [Task projection](../src/engine/search/task-list.sql) now keeps the logical space references from the same terms as the rest of the listing. Both the bulk loader and the deferred update trigger consume the same view. Direct and Boolean typed references can use the compact array. Version-specific, absolute and untyped references use the original terms. The visibility policy remains independent of the requested spaces. The [upgrade](../src/engine/README.md#existing-native-databases) is optional on an existing workgroup-aware listing.

### Combined replay and limits

Run `bun --no-env-file scripts/engine-filter-text.ts --issue-spaces` to compare the term and listing plans in that order and then reverse order on one snapshot. This measures membership through transfer of keys and versions, before custom ordering and hydration. On the larger of the two space selections, “SMART” returned 2,236 keys in 1,222 and 320 ms with terms versus 18 and 15 ms with the listing. “FHIR” returned 86,741 in 513 and 509 ms versus 215 and 215 ms. The one-letter case reached the 100,001 overflow sentinel. That compares the rejection boundary only. It does not deliver that many issues to a client. Rebuilding from terms gave 167,423 Task listing rows. A fresh rebuild also removes bloat, so the resulting 158 MB versus 161 MB previously cannot establish marginal space cost.

Two workers, pool four and search limit two ran `40 10 --wave --threads --timing --contributions --churn --varied --two-workers --search-mix`. Each seed schedules 200 actions in half a second and 200 more over the remaining 9.5 seconds. The disposable PostgreSQL container had two CPUs and 1,280 MiB. The client and Bun workers ran on the host. The optional reference-edge table was maintained with its reader disabled in both builds. Here are elapsed p95 times in milliseconds, including the failed baseline action in the distribution.

| Seed | All 400 actions, R40 → R41 | 40 discovery actions, R40 → R41 | Failed actions, R40 → R41 |
| --- | ---: | ---: | ---: |
| 60291 | 3,567 → 1,896 | 4,210 → 2,457 | 1 → 0 |
| 79451 | 2,511 → 2,029 | 3,805 → 2,840 | 0 → 0 |

In the final trials the pasted title took 84 ms and “SMART” took 340 ms including sort and transfer, with the first preview at 54 ms for “SMART”. These are individual replays. The intermediate build without projected spaces had p95 of 1,920 and 1,913 ms overall, so eliminating a particular multi-second lookup did not consistently improve the whole distribution. The final pair ran after the baseline on a rebuilt listing, with shared caches and intervening writes. There is one observation per seed per build. No HAPI run used these same permissions and traffic. Burst p95 remained 2,317 and 2,747 ms for the first 200 actions. This is insufficient evidence for a sustained concurrent-user limit.

The reduced-history engine suite passed 341 tests before the projection. With the projection, the new test initially supplied an invalid empty array. The other 341 passed. After fixing both that fixture and its referenced Group, the generation suite passed all 23 tests, including edits, pinned versions, access, rollback and deletion. The text write and upgrade trial also completed with 200 measured writes per type per layout.

### Comparison with Neon's completed R38 study

Neon started with a smaller import (334,638 resources, 6.46 million indexed terms), an older checkout and two shared VM CPUs. It independently found contention during high-quality startup compression and from concurrent secondary discovery requests. R39 already changed these paths. Its optional edge index reduced thread reads on the older layout. Measure it again alongside the newer same-comment text lookup before enabling it by default. Neon's combined prototype reported 2,917 ms overall p95 over a 30-second wave on seed 60291. CPU steal, hardware sharing, data, query mix and duration all differ. The useful follow-ups are to isolate its combined grant lookup and evaluate queue fairness under real overload, including the cost of deferring slow requests. A faster median obtained by rejecting requests is not an increase in successful throughput.

## R42 · Reading only candidate policy revisions

### Checking Neon's round-trip result

I compared the R41 reader with a prototype that fetched the current generation, active public account and ordered authority facts in one SQL statement. It still installed the verified grant separately, in the same repeatable-read transaction. Static grants fetched their generation in the settings statement. Token verification used the existing path. No grant survived a transaction.

On the idle imported clone, four alternating batches of 1,600 reads at concurrency eight had identical SHA-256 digests of the grants in request order, including the epoch. The original ran in 860 and 848 ms, the prototype in 877 and 879 ms. PostgreSQL reused generic plans after five custom plans on a single connection. Forcing custom plans made both paths slower. This experiment does not establish how much of the difference came from the extra sort, scheduling or other costs.

With two workers, the prototype improved measured grant p95 from 8.25 to 6.92 and 7.51 to 6.16 ms in the two waves. End-to-end p95 went **up** in both. At 65 actions/s the grant median improved from 1.77 to 1.48 ms while match p95 rose from 32.54 to 46.60 ms. Keep the original transaction setup. The extra branching and multiple grant sources lack an end-to-end benefit here.

### Finding the extra work in PostgreSQL

The shared [policy function](../src/engine/access/members.sql) spent 310 of 343 buffer hits in the policy part of one two-policy lookup. To see inside the function, prepare its inner statement as the owner on the isolated clone, with one text array of audiences. Set `plan_cache_mode=force_generic_plan` for this diagnostic session and run `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` on a one-policy match. The original plan scanned all 42 live authority Basic heads and probed revision 42 times before filtering by scope. An explicit ANALYZE of authority_policy still gave that order.

The new statement first matches audiences and expands to **all** policies on those scopes, including policies with unrelated audiences and invalid roots that could defeat access. A materialized CTE holds only candidate keys, versions and root references during the statement. The same live-head, deletion and root checks apply. This plan probed revision once and used 17 shared buffer hits, down from 305. There is no new persistent state, index build or invalidation path.

Run `bun --no-env-file scripts/engine-grant-bench.ts` on an idle journey clone with 400 load accounts. Replace only the function between runs as described in the [access guide](../src/engine/access/README.md#policy-lookup-plan). The original, candidate, candidate, original, candidate sequence took 900, 669, 656, 835 and 713 ms per 1,600 grants at concurrency eight. All five digests matched. These runs followed additional churn, so compare within this sequence.

### Mixed HTTP replay

The R41 checkout ran against a local PostgreSQL 16 clone with two database CPUs, 1.25 GiB memory, separate application CPU, 167,433 Tasks at the start, 31,397 pages and the optional reference edges maintained and enabled. Two workers used pools of four and a search limit of two each. Run `scripts/engine-capacity.ts` with `40 20 --wave --threads --timing --contributions --churn --varied --two-workers --search-mix`. Each 800-action run included two bursts of 200 arrivals in half a second, 80 discovery actions and 17 membership changes checked across workers. Action kinds and thread counts matched by scheduled position. Values are p95 milliseconds, using sorted index floor(0.95 × (n − 1)).

| Seed and measure | R41 | Combined grant prototype | Queue experiment alone | Candidate SQL alone |
| --- | ---: | ---: | ---: | ---: |
| 60291, all | 1,595 | 1,661 | 1,555 | 1,516 |
| 60291, discovery | 2,395 | 2,495 | 2,402 | 2,262 |
| 79451, all | 1,813 | 1,959 | 1,654 | 1,610 |
| 79451, discovery | 2,682 | 3,028 | 2,465 | 2,407 |

No actions failed. The queue experiment promoted bounded non-text lists and facets while deferring full-text work. On 60291 it reduced actions over one second from 190 to 118, but discovery median rose from 812 to 959 ms. Facets and counts can involve unbounded work even with tiny responses. Keep the current scheduling rules pending a more reliable measure of work and fairness.

For steady traffic use seed 30163 and replace `40 20 --wave` with `65 14 --restart`. Initial, warm and worker-restart phases ran 910 actions each with 12, 13 and 12 live changes. The database remained up. All three builds completed 2,730 actions apiece without errors. HTTP p95 was 130 ms on R41, 161 ms on the combined prototype and 122 ms on the SQL change. R41 and the SQL change both had 13 ms medians. Phase p95 went from 146/132/111 to 135/118/112 ms. Each phase covered 85–88 distinct discovery searches and 45–46 distinct thread searches. Discovery p95 went from 236 to 207 ms and thread searches from 165 to 174 ms. Page writes (direct transaction plus HTTP read) went from 57 to 41 ms. HTTP writes including cross-worker verification were mixed. For 69 comments and 36 issue creations, median fell from 32 to 29 and 151 to 142 ms, while p95 rose from 83 to 91 and 348 to 411 ms respectively. These small samples need more repeats.

The isolated `bash scripts/engine-check.sh --access` run showed trade-offs. Across 450 simultaneous workflow readers, p95 went from 141 to 149 ms with 50 groups and from 173 to 150 ms with 1,000 groups and the membership roster. Serial median for the manager of all 1,001 policies rose from 27 to 30 ms.

Keep the SQL change for its narrower revision reads without changing authorization semantics. This is one observation per mix and build with a shared cache and intervening writes. The burst trials still had 187 and 202 actions above one second with this change. The results support further testing of queue pressure, especially the time independent requests spend waiting for the same connection pool. There is no equivalent HAPI trial here or sustained capacity claim for hundreds of users.

The reduced-history PostgreSQL suite (`ENGINE_HISTORY_SCALE=1 bash scripts/engine-check.sh`) passed 343 tests across 37 files. Added checks compare selected users and verified principals, verify the installed reader role and grant, reject missing and hidden accounts, and rotate membership during an open read. The open snapshot retains its original visibility. The next search observes revocation and rejects a stale continuation. Existing tests also cover competing policies, missing roots and rollback of incomplete authority updates.

## R43 · Filtering titles by space and author

A diagnostic replay of the R42 steady workload broke down Composition title matching by whether a subject was supplied. The 135 scoped title queries spent 5.66 seconds in matching across all workers. This includes PostgreSQL waits. Five-word searches were especially costly. Scoped previews still probed generic title terms and regrouped dates, even though the authorized Composition listing already had a scalar folded title, key, version and date.

The [planner](../src/engine/query.ts) now tests the title on that listing and applies a semijoin against the intersection of visible reference sets. The ordered subquery keeps the remaining resource and term checks above this step in the execution plan. A page with two matching authors appears once. The outer query verifies the current version and all remaining filters before applying offset and count. It retains nulls-last ordering and the logical key tie break. Unscoped previews, exact totals, graph and narrative searches retain their existing plans. No DDL or backfill is needed.

### Alternatives tried

A correlated reference check for each title hit took as much as 598 ms for a common letter in the smallest space. A semijoin applied alongside the final resource check could still cost 118 ms in a three-space search. Applying the semijoin inside the ordered candidate stage limited the slowest case to 39 ms in this exploratory set of 60 searches. An array of all eligible keys was slightly faster in that sample, but the semijoin also allows PostgreSQL to choose the join strategy as spaces grow. These exploratory numbers use the better of two executions per case, only for selecting the plan to evaluate further.

I also tested adding subject tags to composition_listing in a rolled-back transaction. With a GIN index on those tags, a miss in the smallest space took about 15 ms, compared with under 1 ms using existing references for simple terms. Even a B-tree assuming one subject left the smallest space at around 10 ms. The extra projection did not justify migration or further write-cost tests.

### Ordered results and timing

Run `bun --no-env-file scripts/engine-discovery/title-scope.ts /path/to/r42` against the isolated journey clone, then repeat with `--expanded`. The largest, eleventh largest and smallest groups and a union of three groups each received 15 fixed searches plus up to six titles sampled from the import. Cases cover single letters, multiple alternative groups, long titles, dates, common terms and misses. Each pair ran twice in opposite orders on the same authorized snapshot with both timings retained. Ordered keys and versions agreed in all 162 comparisons. Values are p95 in ms for matching and ordering, including SQL transfer. There is no HTTP, application result cache or resource hydration in this measurement.

| Scope | Queries per window | First 11, R42 → R43 | 21 after skipping 20, R42 → R43 |
| --- | ---: | ---: | ---: |
| Largest | 21 | 106.8 → 21.9 | 106.4 → 21.7 |
| Three spaces | 21 | 155.8 → 46.1 | 157.3 → 46.3 |
| Medium | 21 | 98.6 → 7.2 | 100.0 → 7.8 |
| Smallest | 18 | 98.1 → 2.9 | 94.8 → 2.8 |
| All samples | 81 | 155.8 → 42.1 | 157.3 → 42.1 |

The R42 steady replay used the same workload and resources, with diagnostic shape labels on both builds. There were 5,457 requests and zero failed actions per build. Scoped title match p95 fell from 118.6 to 48.0 ms and the sum from 5.66 to 2.39 s. Across 272 discovery actions p95 fell from 220 to 200 ms, while p99 rose from 474 to 505 ms. Among the 181 actions that recorded a first actionable link, its p95 fell from 125 to 93 ms. Across all 2,730 actions p95 went from 125 to 116 ms. Page write p95 grew from 45 to 58 ms. These are single paired replays with ongoing edits, with no comparable HAPI run.

The 800-action wave at seed 79451 ran R43 first, then R42. Both had 1,599 requests, 17 permission changes and zero failed actions. For the 40 scoped title searches, match p95 went from 182 to 86 ms. Overall p95 went from 1,656 to 1,600 ms and discovery from 2,443 to 2,357 ms. Faster title matching alone leaves substantial queue delays. All 105 focused tests passed across query, tree and full-text suites after giving the new fixture its required Composition date.

## R44 · Ordering open issues by text

The two remaining sequential sorts on large open trackers were summary and identifier. Indexing complete strings unconditionally could cause an otherwise valid write to fail when the B-tree entry exceeds PostgreSQL's size limit. Truncating strings could return incorrect pages when long values share a prefix.

The [optional index set](../src/engine/search/task-orders.sql) now adds two partial indexes per text field. One holds the ordered values up to 512 bytes including the null bucket. The other locates oversized values by slot and tracker. The reader sorts long values in full. The third input is the existing repeated-tracker scan. The inputs are disjoint, all use the same scope checks, collation, nulls-last order and resource-key tie break, and every input contributes enough rows for the requested offset and count. Counts retain the R39 snapshot rule. Descending text, additional sort expressions, queries without the open predicate and grants constrained to individual keys retain their existing plans. The [upgrade steps](../src/engine/README.md) also apply to databases with the previous four indexes.

### Direct SQL and cost

On the R43 clone the four original indexes used 34,029,568 bytes and the four text indexes used 23,355,392 bytes. The import had 77,848 open issues across all trackers. The largest folded summary occupied 239 bytes, the largest minimum identifier 13 bytes. The [generation test](../src/engine/generations/index.test.ts) therefore also exercises larger values, exact byte boundaries with non-ASCII characters, shared prefixes, missing values, repeated tracker references, private scopes and delegated access. It compares first, interior, deep and exhausted pages against term ordering. The 23 generation tests passed.

Run `bun --no-env-file scripts/engine-order-bench.ts` before and after applying the optional set as in R39. All 63 cases agreed with the direct array-membership SQL and across builds on ordered keys, versions and exact totals. Medians in milliseconds for three executions, first 50 results, no application hydration or HTTP.

| Visible open issues | Summary, original → indexed | Identifier, original → indexed |
| ---: | ---: | ---: |
| 65,135 | 89.16 → 3.80 | 82.11 → 3.67 |
| 299 | 1.93 → 2.84 | 1.99 → 2.63 |
| 81 | 1.20 → 0.92 | 1.22 → 0.96 |

The optional set adds maintenance and planning work. It is most useful for large trackers. Standalone specification and workgroup filters retain their existing plans. For the largest specification (21,453 matches), summary took 28.09 and 27.81 ms.

Run `bash scripts/engine-check.sh --text-writes --task-orders` with and without `--short-tasks`. Each compares fresh databases, alternating the order of writes with 20 warmups and 200 measured transactions per layout. With short descriptions and identifiers, write p95 went from 7.07 to 7.21 ms and WAL from 2,847,296 to 3,036,592 bytes. Long descriptions without identifiers went from 13.70 to 14.09 ms and 3,751,576 to 3,892,808 bytes. LSN differences include background WAL. These small samples do not measure a busy import or sustained write contention.

### Two-worker replays

On the same journey clone, compare R43 without optional order indexes with the new reader and all eight indexes. These HTTP measurements include the earlier numeric and date indexes, so they cannot isolate the share attributable to text. At 65 actions/s with seed 30163 and the R43 restart settings, p95 of the 272 tracker actions went from 128 to 48 ms and discovery from 200 to 179 ms. All-action p95 went from 116 to 94 ms. Both builds completed 5,457 HTTP requests across 2,730 actions, with zero failed actions. Initial, warm and restarted worker p95 were 121/114/102 and 97/101/90 ms respectively. There were 37 and 38 committed permission changes verified across workers. These runs restart application workers while retaining PostgreSQL caches.

Under the R43 burst at seed 79451, matching for ordered Task searches fell from 84 to 35 ms p95 but admission wait only fell from 1,449 to 1,356 ms p95. These percentiles describe different requests. Tracker action p95 went from 1,549 to 1,487 ms and overall p95 from 1,600 to 1,429 ms. Seed 60291 with the optional indexes recorded 1,431 ms overall p95. No failed actions occurred. Peak in-flight work reached 158 and 149 actions. The burst is a different concurrency regime from 400 identities taking turns. No equivalent HAPI replay was performed.

### Uniform arrivals at higher rates

Use the R44 build with the optional Task order indexes on the same isolated clone. Set `STOKE_ENGINE_POOL_SIZE=4 STOKE_ENGINE_SEARCH_LIMIT=2` and `STOKE_CAPACITY_SEED` as shown. Run `bun --no-env-file scripts/engine-capacity.ts 100 20 --varied --threads --churn --contributions --two-workers --timing --search-mix`, varying rate and duration per row. Each run starts two new application workers. PostgreSQL keeps its caches. The local harness now accepts rates up to 160/s for runs of at most 30 seconds, retaining the 100/s ceiling for longer trials.

Each row covers all scheduled actions. The first and subsequent windows use scheduled arrival time. All latency columns are p95 in milliseconds. Queue is search admission delay per search request, separate from the end-to-end action statistics. In-flight counts refer to actions and the percentile is time-weighted.

| Actions/s | Seed | Seconds | Actions | Overall | First 5 s | Later | Search queue | In flight p95 / peak |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 80 | 37513 | 25 | 2,000 | 128 | 498 | 77 | 37 | 10 / 21 |
| 100 | 37513 | 20 | 2,000 | 948 | 1,139 | 97 | 516 | 40 / 50 |
| 100 | 86239 | 20 | 2,000 | 536 | 1,059 | 120 | 206 | 36 / 53 |
| 120 | 37513 | 20 | 2,400 | 1,546 | 1,888 | 1,359 | 1,387 | 80 / 91 |
| 120 | 86239 | 20 | 2,400 | 1,214 | 1,361 | 1,186 | 1,063 | 74 / 83 |

All 10,800 actions succeeded. Maximum arrival lag was 7 ms. The open-loop generator cycles through 400 identities at fixed intervals, equivalent on average to one action per identity every 5, 4 or 3.33 seconds. Five actions at 120/s for seed 37513 overlapped another action by the same identity. No such overlap occurred in the other runs. This measures offered load and queue growth. It does not establish sustained capacity for 400 concurrent interactive sessions. At 120/s even the final five seconds had p95 of 1,062 and 963 ms respectively. Per-search match p95 was 44 and 55 ms, with long outliers. Adding percentiles across stages would give a misleading diagnosis.

## R45 · Matched restarts near saturation

Use the uniform R44 command at 100/s for 20 seconds with seed 37513, adding `--restart --repeat-arrivals`. The initial, warm and restarted windows repeat arrival times, identities and query choices. Each window still commits new writes and rotates access grants. PostgreSQL remains running across all three windows. The first comparison completed 2,000 actions and 4,002 measured HTTP requests per window, with 18 membership changes each and no failed actions.

| Workers | First 5 s p95, ms | Remaining 15 s p95, ms | All p95, ms | Search admission p95, ms |
| --- | ---: | ---: | ---: | ---: |
| Initial | 1,193 | 115 | 1,010 | 672 |
| Warm | 231 | 109 | 134 | 56 |
| Both replaced | 1,263 | 114 | 1,012 | 672 |

The early slowdown followed worker replacement even with the same scheduled traffic. Among the first 100 completed search timings per window, summed time through transaction entry was 1,239 / 99 / 1,045 ms, grant resolution was 992 / 216 / 1,127 ms and matching was 1,724 / 458 / 1,612 ms. These are overlapping wall times in completion order and include differences in actual completion mix. They locate additional work and waiting across several stages. They cannot isolate a single SQL statement, the cost of authorization or the effect of a cold database.

For a partial replacement, add `--restart-one` to the same two-worker command. The driver drains the previous window, leaves the first worker and its connection pool running and replaces the second. The original identity routing stays in place. This isolates the state of the pair when traffic resumes. It excludes startup before metadata readiness, traffic while a worker is absent, and failure recovery during deployment.

Run `bun --no-env-file scripts/engine-capacity-report.ts actions.jsonl 2000 100` to summarize each window. New action traces include the synthetic reader slot. The report counts distinct readers and dispatches that overlap an earlier unfinished action by that reader, including failures. It omits those statistics on older traces. For the original R44–45 measurements we reconstructed slots using the driver's assignment `(j * 173) % 400` and cross-checked dispatch overlap against the updated report.

We sampled the database container's cgroup v2 `cpu.stat` every 50 ms, taking the nearest sample at the start of each phase and five seconds later. CPU time is the change in `usage_usec`. Throttled periods use the changes in `nr_throttled` and `nr_periods`. The container has a quota of 200 ms per 100 ms period, equivalent to two CPUs. These counters cover the container, including other databases, and exclude Bun and the driver.

| Trial | Phase | First 5 s CPU seconds | Throttled periods | First 5 s p95, ms | Later p95, ms | All p95, ms | Search admission p95, ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Replace second | Initial | 9.83 | 45/50 | 1,208 | 131 | 1,031 | 797 |
| Replace second | Warm | 8.42 | 19/50 | 161 | 91 | 107 | 38 |
| Replace second | Restart | 9.27 | 28/50 | 245 | 92 | 143 | 51 |
| Replace both | Initial | 9.92 | 44/51 | 1,226 | 179 | 1,026 | 820 |
| Replace both | Warm | 8.50 | 22/51 | 171 | 92 | 111 | 39 |
| Replace both | Restart | 9.89 | 44/50 | 1,181 | 102 | 988 | 593 |

All 12,000 actions succeeded. Each window used 400 identities, 4,002 measured requests and 17–18 verified permission changes. Neither run had overlapping actions by the same reader. Restarting both workers consumed nearly all the first five seconds of database CPU capacity. With one warm worker peak actions in flight fell from 51 to 19 after replacement. The database quota, admission delay and latency moved together. This comparison does not isolate how much of the extra demand came from database session setup, query planning, cache population or other startup work.

On multi-worker hosts, retain a serving worker during replacement and measure readiness under traffic before draining the next one. This is a recommendation based on a single paired seed with the second worker replaced. Reader assignment can vary the work per worker. An operational test should also replace the first worker, allow traffic during startup and measure lost requests and live connections. This experiment leaves production unchanged and gives no new HAPI comparison.

## R46 · Issue text ordered by modification time

### Why the workload changed

The R45 database was a disposable, writable clone. On inspection, all 2,048 newest public Tasks had summaries beginning with the load driver's “Concurrent issue” prefix. None matched `FHIR`. On a clean copy of the 161,196 imported Tasks, a search for that word filled 21 rows inside the newest 128, while the phrase “US Core” matched 11. The imported title samples used as search queries did not prevent the result distribution from changing. Treat R45 as a worker comparison on a write-aged fixture. Its absolute numbers need independent validation on a representative recent history.

The [capacity driver](../scripts/engine-capacity.ts) now reports `recentTasks` before each run, counting imported issue keys and uniform fixture summaries in the visible 128-row window. Pass `--imported-head` to require 128 imported keys. This checks the first window, not the contents of older pages, the absence of edits to imported keys or the later state after the run's own writes. With `--contributions --sampled-writes` each synthetic create samples a public imported FHIR title and its narrative in a different order from the search pool. The request ID stays unique. The driver checks the returned summary and the cross-worker read. It does not duplicate historical attribution. A 50/s, 10 s run with seed 28051 completed 500 actions including seven creates and nine discussions with eight verified permission changes. Use the original uniform writes for controlled comparisons to old releases.

### Two costs of a partial page

On the isolated PG16 clone the first plan inspected for the phrase “US Core” returned 5,632 visible keys from the narrative GIN lookup. It fetched dates by key 5,632 times through the general term index, reading another 6,974 blocks into shared buffers. Matching and ordering took 462 ms. These are buffer reads, which can include operating system cache hits.

The default reader now uses the existing, scoped Task listing for the modification date on a fallback. A semijoin preserves a single result per issue even when several postings match. A small newest-first Task text page first tests up to 128 visible, dated issues. If the number of qualifying hits in those rows is enough to fill the requested window at the same density over 512 rows, it can continue over the next 384. A materialized SQL subquery shares the first matches and tests the second range only for a partial window. The density calculation includes the requested offset. Both ranges use the same predicates, snapshot and key tie break. A short result always runs the complete plan, which includes undated issues. There is no cap on reachable matches. The deeper, wider and exact-count paths retain their independent plans.

For a second comparison, [task-text.sql](../src/engine/search/task-text.sql) optionally stores a timestamp next to every Task narrative in the existing dated text projection. It permits the same all-word candidate search and positional recheck already used for pages and comments. A single narrative posting cannot represent unquoted discovery matches from structured fields. Those searches retain their union. The projection is off by default. See [installation](../src/engine/generations/README.md#optional-task-narratives).

### Reproducing the paired SQL comparison

Use a disposable local PG16 clone with the tagged dated text projection, optional Task narrative projection and an R45 source checkout. Point STOKE_CAPACITY_CLONE at that clone and run both commands.

```sh
bun --no-env-file scripts/engine-discovery/task-text.ts /path/to/r45
bun --no-env-file scripts/engine-discovery/task-text.ts /path/to/r45 --expanded
```

Each of 26 inputs runs in three modes, in rotating order and then reverse order. They include one-word searches, multiword terms, common and sparse phrases, a pasted title and an absent word. The query requests 21 rows with offsets zero and 20. The driver asserts exact ordered key and version equality on every execution within a public read snapshot. These measurements include all planner probes and SQL fallback. They exclude permission setup, hydration, HTTP, network and rendering. The database is running throughout and repeated plans share caches. Each percentile is an order statistic over 26 distinct inputs. These deliberately stressful inputs do not estimate the fraction of user searches by query type.

| Clean import, SQL ms | First pass p95 | Repeat p50 | Repeat p95 | Repeat total | Pages filled without fallback |
| --- | ---: | ---: | ---: | ---: | ---: |
| R45 first page | 522 | 8.8 | 126 | 1,353 | 3 |
| Default first page | 108 | 8.5 | 30.7 | 596 | 7 |
| Optional first page | 69.7 | 6.0 | 33 | 511 | 13 |
| R45 second page | 132 | 8.8 | 130.3 | 1,378 | 3 |
| Default second page | 128.6 | 7.3 | 76.1 | 740 | 5 |
| Optional second page | 59.9 | 5.4 | 61.7 | 580 | 9 |

A second replay on the same clean import again agreed on all 52 windows. Repeat p95 went from 132.4 to 30.4 ms for the first page and 127.0 to 76.9 ms for the second. First-pass p95 for the second page went the other way, from 130.8 to 146.9 ms. A faster repeat does not guarantee a faster first access.

For “US Core” in quotes the first 128 rows supplied 11 hits, and 512 rows supplied 34. The default repeat took 7 ms versus 117.3 ms previously. For “in the” the corresponding times were 5.7 and 477.9 ms. The extra planning costs something. The three searches already filled inside 128 rows went from 1.7 to 2.9 ms median on repeat. For the 13 first-page queries with no matches inside the default probe, median repeat time rose from 9.3 to 10.7 ms. A separate earlier comparison using the listing alone reduced sorting cost but still incurred the complete search on all four additional first pages. Timings varied strongly across runs as the database cache warmed.

### Optional storage, writes and mixed traffic

On the clean imported clone the dated table, indexes and TOAST grew from 427,769,856 to 553,377,792 bytes, about 120 MiB. Use `bash scripts/engine-check.sh --text-writes --task-text` and repeat with `--short-tasks`. Each run alternates 200 timed creates and updates per schema on disposable databases after 20 warmups. The experimental index increased short Task p95 from 7.08 to 7.38 ms and WAL from 3,376,664 to 3,557,240 bytes. Long Task p95 went from 17.00 to 17.46 ms and WAL from 5,232,552 to 6,298,464 bytes. The long synthetic narrative repeats a sentence and compresses well. These timings exclude network delay beyond loopback.

An earlier exploratory on/off read comparison maintained the projection on both sides using a prototype of the backfill. It used the R45 100/s, 20 s mixed workload and the write-aged clone before the adaptive probe was added. All 8,000 scheduled actions completed. With seed 37513, R45 ran first after the backfill. Overall p95 went from 2,885 to 1,053 ms and unrelated page title lookup p95 also changed substantially. For 86239 the experimental reader ran first. Its Task text matching p95 was 62 ms versus 119 ms for R45, while its overall p95 was worse at 463 ms versus 296 ms. This is insufficient evidence to recommend turning the extra projection on by default. There is no new HAPI comparison from these trials.

The final two-worker HTTP check used the optional projection, seed 62483 and sampled writes on the write-aged clone. All 2,730 actions completed at 65 scheduled actions/s over three 14-second windows. Initial, warm and worker-restart p95 latencies were 285, 378 and 149 ms. The windows included 36 creates, 40 discussions and 36 permission changes in total. Each window had 85–91 distinct discovery queries. PostgreSQL stayed up across the restart. These figures check mixed operations and recovery only. Zero of the 128 newest issues had imported keys at startup, and 121 had the same fixture title pattern. A subsequent run with `--imported-head` rejected the clone before scheduling traffic. A fresh corpus and paired runs are needed to measure the end-to-end effect of changing the reader.

## R47 · Following search results under load

### Workload and controls

`--expand-search` runs the [same Show more logic as the application](../client/discovery.ts). For each successful discovery with more results it selects one eligible group among issues, pages and comments. It reveals buffered rows, then follows up to two server rounds. A round can request both titles and full text. Every step checks that previous destinations remain in order, new ones are unique and the cursor or buffered window advances. A successful step can add zero hits if all overlap. The [driver](../scripts/engine-capacity-expand.ts) records counts and elapsed times without query or destination text. The [report](../scripts/engine-capacity-report.ts) separates preview completion from the whole action. The extra calls follow immediately. These are HTTP journeys with client ranking, without rendering or simulated reading time.

Use an isolated imported PG16 clone. This copy had 161,196 issues and 109,911 live Communications. It was upgraded with the Task listing rebuild, order indexes, calendar and appointment listings, Composition headers, reference edges, policy functions and tagged dated search. The optional Task narrative projection was absent. PostgreSQL had two CPUs and 1.25 GiB available. The client and workers ran on the host outside that quota. Set `STOKE_CAPACITY_CLONE` to the loopback clone. Use the same harness across checkouts and change only the search planner to compare R45 and R46.

```sh
export STOKE_ENGINE_POOL_SIZE=4 STOKE_ENGINE_SEARCH_LIMIT=2 STOKE_CAPACITY_SEED=86239
bun --no-env-file scripts/engine-capacity.ts 65 14 --varied --threads --churn --two-workers --timing --search-mix --expand-search --full-includes --imported-head --restart --repeat-arrivals >actions.jsonl 2>timing.log
bun --no-env-file scripts/engine-capacity-report.ts actions.jsonl 910 65 timing.log
```

After a 225-action functional pass, each trial scheduled 910 actions per window across 400 identities. The three windows repeated the same arrivals on initial workers, warmed workers and two replacement workers. Database caches persisted. Page writes and membership rotation continued. Issue creates were disabled to preserve the imported issue head, checked at the start of every trial. Separate synthetic contribution checks cover issue writes. All four trials completed all 10,920 actions. Matching seeds agreed on arrival times, action kinds, reader slots, HTTP request counts and per-step expansion counts. The independently committed page edits affect home and write responses.

| Execution order | Seed | Planner | Initial p95 ms | Warm p95 ms | Restart p95 ms | Warm discovery p95 ms including expansions |
| ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 1 | 86239 | R45 | 1051 | 661 | 403 | 1010 |
| 2 | 86239 | R46 | 197 | 167 | 165 | 359 |
| 3 | 37513 | R46 | 152 | 143 | 148 | 349 |
| 4 | 37513 | R45 | 160 | 157 | 163 | 404 |

The large difference on the first pair includes cache effects. Even after the functional pass, the first R45 run slowed substantially during its first window. A separate R46 replay with the first seed later produced 166 / 147 / 159 ms. These comparisons establish a repeatable slow journey and a smaller second-pair gain. They cannot establish a universal speedup or the user capacity of a specific VM.

### Inspecting the long tail

Action 319 of seed 86239 searched for FHIR IG. R46 completed the initial preview in 87 ms, yet the first two issue expansions took 2,971 and 1,553 ms. The lookup produced 65,681 narrative hits and 1,115 contextual hits, with 66,590 distinct issues to order. The application defers this broad search until the user asks for more.

The new bounded discovery plan checks each recent visible issue for narrative **or** title plus workgroup/specification evidence. It uses the same word extraction functions and excludes phrase matches across fields. It checks the full conjunction and performs the offset after filtering. A partial window always falls through to the complete authorized union. No new index is required.

The first version used the same 128-row probe as Task text, widening to 512 before fallback when there were enough hits. This second series used the same command above. The new reader ran first on 86239 and last on 37513. Both used full includes to isolate discovery planning. All 10,920 actions completed. The later reader also contained dormant support for type-qualified element selection.

| Seed | Planner | Overall p95 ms, initial / warm / restart | Warm discovery p95 ms | Action 319 ms, initial / warm / restart |
| ---: | --- | --- | ---: | --- |
| 86239 | R46 | 166 / 147 / 159 | 304 | 3165 / 3502 / 3211 |
| 86239 | Discovery probe | 108 / 102 / 101 | 244 | 185 / 120 / 175 |
| 37513 | R46 | 151 / 136 / 168 | 334 | Different journey |
| 37513 | Discovery probe | 159 / 143 / 143 | 370 | Different journey |

Across both seeds in one build there were 1,638 discovery actions, 408 server rounds and 531 source lookups after preview. These rounds added 7,713 new destinations, with no empty rounds. The second seed shows that the extra checks can hurt searches without dense recent matches.

### Choosing how much to scan

Run `bun --no-env-file scripts/engine-discovery/task-text.ts /path/to/R46 --context`, then add `--expanded` for offset 20. Each pass compares 35 inputs on a public snapshot, rotating the order of R46, the adaptive plan and forced fallback, then reversing the order. Quoted phrases and single words exercise the engine directly even when the application would choose a different parameter. All 70 windows agreed on ordered keys and versions including the extra row that determines whether more results exist.

| Initial rows / maximum | First windows filled out of 35 | Later windows filled out of 35 | First p95 ms | Later p95 ms |
| --- | ---: | ---: | ---: | ---: |
| 128 / 512 | 10 | 7 | 40.7 | 86.3 |
| 32 / 256 | 9 | 4 | 52.8 | 111.2 |
| 64 / 512 | 10 | 7 | 36.4 | 83.8 |

These are SQL timings from the second execution of each case. Database cache conditions changed between runs. The smallest budget fell through to the complete query for three later windows including Implementation Guide. We retained the 512-row budget and start at 64 rows or the number required for the requested offset and count, whichever is greater. With that configuration the paired R46 p95 was 424 / 425 ms. For windows requiring fallback the median increased from 7.4 to 11.0 ms on the first page and 8.1 to 10.5 ms on the next. This cost matters when traffic shifts toward rarer terms.

### Comment search and included parents

Run `bun --no-env-file scripts/engine-capacity.ts --imported-head --comment-projection` on the same isolated clone. The [comparison](../scripts/engine-discovery/comment-projection.ts) alternates full and [type-qualified](engine-search.md#request-fewer-fields-from-included-resources) parents through the HTTP server. Sixteen searches at offsets 0, 20 and 40 returned 932 comments and 846 included parents. The client produced identical ordered result objects and continuation decisions on all 48 windows. Decoded bytes fell from 10,752,908 to 2,004,393. Compressed bytes fell from 1,993,733 to 477,025, a 76% reduction. Median elapsed time moved from 32.6 to 26.8 ms and p95 from 51.3 to 46.3 ms. This isolates comment payloads and excludes browser rendering.

### Independent comparison on Neon

Neon replayed R45 and R46 on a separate two-CPU VM at 60 actions/s for 15 seconds per window, seed 86239, without the new expansion workload. In the first pair, initial / warm / restart p95 went from 2331 / 254 / 1056 ms to 1769 / 191 / 1093 ms. Reversing execution order gave 1572 / 460 / 1080 ms for R45 and 1168 / 321 / 1032 ms for R46. One R45 request lost its connection in the second pair. Both pairs improved warm p95. Restart results were mixed. This experiment covers only the earlier change.

### Integrated replay

Removing `--full-includes` enabled the projected parents with the final 64 / 512 plan. All 5,460 scheduled actions finished without errors. Comparing with the earlier full-parent R46 runs, request counts, group choices, buffered counts, added counts and source counts matched per action. The checks above compare identity and ordering separately.

| Seed | Overall p95 ms, initial / warm / restart | Warm discovery p95 ms | Warm overall p99 ms | Discovery compressed bytes |
| ---: | --- | ---: | ---: | ---: |
| 86239, R46 | 166 / 147 / 159 | 304 | 245 | 4,092,753 |
| 86239, integrated | 190 / 84 / 82 | 251 | 196 | 3,044,622 |
| 37513, R46 | 151 / 136 / 168 | 334 | 320 | 6,398,100 |
| 37513, integrated | 137 / 138 / 134 | 334 | 261 | 4,464,951 |

The full FHIR IG journey took 305 / 209 / 65 ms. Compressed discovery traffic across the two workloads fell 28%. The initial 86239 window regressed and warm 37513 p95 was essentially unchanged. The integrated runs followed earlier trials and include both changes. Treat timings as workload observations with shared cache effects. Establishing capacity still requires longer independent runs, different write pressure and measurements on the target hardware. This series has no equivalent HAPI arm.

## R48 · Opening a workspace under load

### Which time does the user experience?

Earlier trials populated the application catalog in the driver during setup. That is useful for testing a sequence of in-app actions. It omitted three calls made on a fresh tab, including the work of populating a new server's account list. Use `--workspace-load` to replace one of the repeated filters per twenty actions with [the client's catalog load](../client/workspaceCatalog.ts). This includes the space, roster and permission Groups, the tracker, workflow and field set Basics, and the public account picker. It follows result links, joins the data in the client and checks for the chosen account and populated spaces and trackers. Each tab starts without a cached representation. These timings exclude the JavaScript download, DOM rendering, preference read and destination-specific requests.

The mixed server used the public HTTP bridge and `scanAll` for the shared account list. That did repeated offset searches plus a count across multiple database snapshots. Native servers now read public Practitioners once under one scoped read transaction. The identity still comes from the request. The signed-in user's extra grants never enter this shared response. The existing five-minute display cache, revalidation and write invalidation remain in place. Every credential check still uses live authority. This is separate from the membership directory.

The first attempt exposed a problem in [scanCurrent](../src/engine/current.ts), also used for whole-calendar reads. The query constrained both sides of the join to the same type prefix. PostgreSQL 16 estimated one row on each side. For 4,260 public accounts it scanned the revision range 4,260 times, rejecting 9,075,547 pairs at the join. This affected eight workspace loads in the trial. Removing the redundant range on revisions leaves the exact (key, current_version) lookup for each visible head. Both relations still enforce visibility.

| PostgreSQL observation | Duplicate range | Heads range only |
| --- | ---: | ---: |
| Rows visited per inner loop | 2,131 | 1 |
| Shared buffer hits | 8,972,970 | 25,059 |
| Elapsed time, ms | 10,079 | 14 |

The latter observation used warm buffers. The first execution with 1,304 shared reads took 1,601 ms during unrelated heavy disk activity. Buffer work is a more transferable result than the elapsed ratio. Run EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) inside the same read-only transaction and reader role as the application. Add `and v.key >= 'Practitioner/' and v.key < 'Practitioner0'` to reproduce the earlier SQL.

```sql
select v.body
from resource r join revision v on v.key=r.key and v.version=r.current_version
where r.kind='Practitioner' and not r.deleted
  and r.key >= 'Practitioner/' and r.key < 'Practitioner0';
```

### Matched workspace replay

Use the R47 imported clone and the same driver for each build. A single worker has six request connections and three scheduled search slots. Run the updated version first, then restore the bridge account lookup for the comparison.

```sh
export STOKE_ENGINE_POOL_SIZE=6 STOKE_ENGINE_SEARCH_LIMIT=3 STOKE_CAPACITY_SEED=37513
bun --no-env-file scripts/engine-capacity.ts 40 12 --varied --threads --churn --timing --search-mix --expand-search --workspace-load --imported-head --restart --repeat-arrivals > actions.jsonl 2> timing.log
bun --no-env-file scripts/engine-capacity-report.ts actions.jsonl 480 40 timing.log
```

| Metric, ms | Public bridge | Single snapshot |
| --- | ---: | ---: |
| First tab on initial worker | 267 | 193 |
| Same tab, warm worker | 12 | 8 |
| First tab on replacement worker | 314 | 142 |
| All actions p95, initial / warm / restart | 137 / 110 / 136 | 124 / 93 / 125 |

All 2,880 actions succeeded. The 144 tab loads each used 3 requests, 453,523 decoded bytes and 77,517 compressed bytes. The first-tab figures are single observations. PostgreSQL stayed running. A separate two-worker `--identity-check` passed 114 HTTP checks, including the full account list against an independent query of current public records, exclusion of a private Practitioner readable by one caller and refusal of a disabled identity even with a valid ETag.

The table uses trials with a competing restore paused. In a separate run with the restore building indexes on the same physical disk, the final version had three failed discovery actions out of 1,440 total actions. All 72 tab loads succeeded. The restart window had just 39% of actions successful within 500 ms. A separate database and CPU budget do not isolate storage contention.

### Testing Neon's worker result

Neon observed 45 failed actions with two workers at 75/s on a two-vCPU VM using R45. One worker with a larger pool completed all 1,500 actions, though p95 was still 3,289 ms. The CPU time stolen by the host, corpus and workload differ from the local tests.

On the R47 clone, remove `--workspace-load` from the above command, set seed 86239, rate 75 and duration 15. Use two workers with four pool connections and two search slots each, then one worker with six connections and three slots. All 6,750 actions succeeded. Initial / warm / restart p95 was 127 / 128 / 124 ms with two workers and 112 / 96 / 101 ms with one. With 400 identities, the peak in flight was only ten actions. The PG container had two CPUs and the Bun processes could use the rest of the host. This does not replicate contention on the VM.

A separate one-worker trial with `--wave` at 40/s for 20 seconds concentrated 200 arrivals in 500 ms. A temporary change giving small sorted windows preference and moving narrative requests out of the preview queue raised discovery p95 from 2,893 to 4,503 ms. This experiment overlapped other disk activity and did not reproduce Neon's full scheduling algorithm. The change was discarded.

The [report](../scripts/engine-capacity-report.ts) now counts successes within 500 ms and two seconds in each action group. Five-second intervals group arrivals by scheduled time and show successful actions within 500 ms per offered second. Pending actions include previous windows. Quick errors do not count toward either threshold. These are diagnostic thresholds, not product commitments.

### Repeating the experiment on two shared cores

[The cohost runner](../scripts/engine-capacity-host.sh) launches the application and driver in a read-only Bun 1.4.4 container sharing the PostgreSQL container’s network namespace and CPU set. This includes client computation and request dispatch in the CPU budget. Unlike a server with a separate load generator, the driver can lose CPU time at saturation, so check dispatch lag. Use a disposable PostgreSQL 16 container with no network, an explicit pair of distinct physical cores, 1,280 MiB memory, 256 MiB shared buffers, and 12 MiB work memory. The workers and driver share an additional 2 GiB memory limit. Other host processes may use the same cores and disk. The local test used logical CPUs 3 and 4 with different physical core IDs.

Restore an imported benchmark database into a fresh database with the usual journey name and engine_reader role. Retain all table owners, grants, policies and indexes. Run ANALYZE before the trial and keep other imports off the host. Set STOKE_CAPACITY_POSTGRES to the isolated container name and STOKE_CAPACITY_CLONE to the loopback URL inside it. The wrapper refuses a database container with external networking. It mounts only the application source directories, build inputs and installed modules. Temporary files stay inside the trial container.

```sh
export STOKE_ENGINE_POOL_SIZE=6 STOKE_ENGINE_SEARCH_LIMIT=3 STOKE_CAPACITY_SEED=37513
bash scripts/engine-capacity-host.sh 40 20 --varied --threads --churn --timing --search-mix --workspace-load --expand-search --imported-head --restart --repeat-arrivals > actions.jsonl 2> timing.log
bun --no-env-file scripts/engine-capacity-report.ts actions.jsonl 800 40 timing.log
```

For two workers add `--two-workers` and set the per-worker pool size to four and search limit to two. The phases begin after metadata readiness. The driver checks the imported head, rotates group membership and commits page writes.

### Matched arrivals, different storage pressure

The two workers share the CPU budget with each other, PostgreSQL and the driver. Each phase contains 800 actions across 400 identities, with one action per identity every ten seconds on average. Each run uses the same randomized action kinds, arrival times and reader slots. The writes have fresh content. The first and restart phases have empty application caches. PostgreSQL stays online throughout and its cache state varies.

The first pair overlapped autovacuum on indexed_term following the restore. We observed it in pg_stat_progress_vacuum. Its progress changed during the pair. The second pair reverses worker order and starts after the vacuum finished. These are observations under changing load. Cache warming, background maintenance and other host traffic are confounded.

For the second pair, enable pg_stat_statements in shared_preload_libraries, create the extension on the clone, enable track_io_timing and add `--io` to the command above. [Database samples](../scripts/engine-capacity-io.ts) use PostgreSQL 16 top-level statement counters across the clone. They include the writer, access checks and sampling overhead. The sampler omits SQL and rejects counter resets, evictions and backwards deltas. Read time sums concurrent statement timings and can exceed elapsed time. Shared block reads may be served by the operating system cache. Vacuum counts at the phase boundaries cannot exclude shorter intervening operations.

Each cell lists initial / warm / application restart. All 9,600 scheduled actions succeeded, including 480 writes.

| Run order | Workers | Overall p95, ms | Discovery p95, ms | Within 500 ms, /800 | SQL read time, s |
| --- | ---: | --- | --- | --- | --- |
| 1 | 1 | 403 / 800 / 926 | 735 / 1438 / 1237 | 776 / 728 / 716 | — |
| 2 | 2 | 863 / 398 / 231 | 1458 / 753 / 509 | 731 / 772 / 787 | — |
| 3 | 2 | 201 / 152 / 192 | 455 / 351 / 415 | 791 / 792 / 792 | 11.2 / 10.1 / 10.0 |
| 4 | 1 | 192 / 167 / 183 | 448 / 345 / 406 | 796 / 797 / 796 | 10.6 / 9.2 / 9.0 |

Dispatch lag p95 was at most 1 ms. Peak in flight reached 28 in the first pair and ten in the second. This supports short periods of paced traffic from hundreds of active readers. It leaves sustained saturation and hundreds of simultaneous requests unproven. Only worker counts and their per-worker budgets changed between the last two runs. Those runs matched on action type, arrival, reader slot, shape, request count and decoded byte count. Overall p95 varied by at most 15 ms between those configurations. Thread p95 was 460 / 519 / 451 ms with two workers and 289 / 282 / 232 ms with one. Consider both admission and storage costs before choosing a worker count.

After maintenance, both configurations still spent about half their aggregate SQL execution time in read calls. Neither wrote temporary blocks. The next comparison should hold the worker configuration fixed, vary memory available for caching on this clone, and track read work by statement family. This round used the native engine only.

Chromium also opened and reloaded Spaces and Issues at 1440 px and FMG Pages and Calendar at 390 px on loopback. Each of the eight navigations issued the three catalog requests and reached the destination with no script errors. These checks cover integration separately from the throughput measurements.

## R49 · Cache pressure and scoped title searches

### How much of the latency is waiting for data?

I kept the R48 CPU placement, one Bun worker with six database connections and three search slots, PostgreSQL 16 with 256 MiB shared buffers, and the same imported database. The memory limit below is for the database container, including file cache. The application and driver still have a separate 2 GiB limit. Shared reads count blocks PostgreSQL requested from the operating system. They do not measure physical storage traffic.

Run the R48 cohost command with `--io` and seed 748319, first with 1,280 MiB then 4,096 MiB. Next run seed 835711 **without** `--repeat-arrivals`. Each phase now gets a different stream of scheduled actions and search terms. Compare the same phase across configurations. Do not attribute differences across phases entirely to application restart or warming. Database, OS and host caches remain live. At the smaller limit I repeated the default and then tested PostgreSQL effective_io_concurrency 32, verifying the active setting on a new connection. A preliminary attempt to change this setting left it at 1, so both default runs are included.

Each cell shows initial / warm / application restart. Each phase offers 800 actions over 20 seconds. Each discovery action includes the initial preview and available expansion steps. All 14,400 actions succeeded, including the writes. Within each seed the arrival times, readers, action types, request counts and recorded query shapes matched. Some home and write payload lengths differed by a few bytes.

| Seed | DB MiB | IO concurrency | Overall p95 ms | Discovery p95 ms | SQL read time s |
| --- | ---: | ---: | --- | --- | --- |
| 748319 repeated | 1280 | 1 | 204 / 163 / 187 | 776 / 775 / 800 | 15.1 / 14.2 / 14.3 |
| 748319 repeated | 4096 | 1 | 134 / 78 / 102 | 414 / 218 / 237 | 7.0 / 0.9 / 0.9 |
| 835711 varied | 4096 | 1 | 88 / 96 / 89 | 263 / 278 / 236 | 2.5 / 3.0 / 1.7 |
| 835711 varied | 1280 | 1 | 112 / 146 / 111 | 284 / 573 / 325 | 5.4 / 9.8 / 5.0 |
| 835711 varied | 1280 | 1 | 104 / 121 / 123 | 264 / 623 / 337 | 4.0 / 8.6 / 4.9 |
| 835711 varied | 1280 | 32 | 109 / 130 / 112 | 287 / 564 / 326 | 3.7 / 7.8 / 4.9 |

With repeated arrivals the warm phase still requested 219,989 blocks at 4 GiB versus 222,971 at the lower limit. More cache helped particularly on replay. The varied run also benefited, especially the middle phase, but its largest gain was smaller. The prefetch setting produced mixed results relative to the two smaller default trials. I restored the original setting. These short tests do not establish a RAM requirement or an optimal concurrency value for a VM.

### Where the reads went

[The sampler](../scripts/engine-capacity-io.ts) now labels whole top-level statements inside PostgreSQL by the first matching SQL shape. It emits fixed labels and numeric deltas only. Nested work such as a text lookup inside a reference intersection is charged to the outer shape. Unrecognized statements go to other. The [report](../scripts/engine-capacity-report.ts) orders families by read time per phase and rejects invalid samples. Classification is approximate. In the first seed session setup was grouped with textMatch because capability checks mention text_hits. Subsequent traces separate that setup.

On the smaller repeated trial, 11 reference intersection calls initially accounted for 2.17 s of the 15.07 s of SQL read time. Another 2.29 s and 40,849 block reads were charged to 94 page listing queries. The title listing itself was about 4 MiB. The R43 plan joined scoped text matches to a separate set of subjects and authors drawn from the much larger general term index.

### Scoped title reference projection

The first prototype repeated the R43 limitation. An array with both subjects and authors cut shared reads across 263 page listing calls from 82,550 to 2,921. Summed SQL execution time **increased** from 2,357 to 4,020 ms. Testing arrays over many visible rows cost more than the saved reads. I discarded that layout.

The [current listing](../src/engine/search/composition-terms.sql) uses the R4 cardinality of Composition.subject. The logical subject has its own scalar column and a B-tree on generation, subject, date and key. Repeated authors remain an array. Both fields follow the existing transactional listing refresh, generation and row policy. A typed logical reference also matches a pinned version. Pinned searches and mixed alternatives retain the original term lookup for that whole parameter. Repeated parameters keep separate conditions. The outer query still checks the current resource version and residual predicates before pagination. Legacy databases use the prior planner until [upgraded](../src/engine/generations/README.md#scoped-page-titles).

I compared the updated and R48 readers, in that order, on the same upgraded database at 1,280 MiB using seed 835711, varying arrivals and the default IO setting. The isolated clone had 31,674 listing entries at migration. After a full vacuum the new heap was about 8.4 MiB, the new index 3.1 MiB and the complete listing with all indexes 19 MiB. The earlier heap was about 4 MiB. Both readers maintained the new projection during writes. This comparison cannot quantify incremental write cost. All 4,800 actions succeeded.

| Metric | R48 reader | Projected references |
| --- | ---: | ---: |
| Calls classified as pageListing | 263 | 263 |
| Shared reads | 81,754 | 3,706 |
| Shared hits | 873,081 | 316,240 |
| Summed execution ms | 2,240 | 1,062 |
| All actions p95 ms, initial / warm / restart | 102 / 128 / 116 | 102 / 109 / 108 |
| Discovery p95 ms, initial / warm / restart | 283 / 644 / 325 | 276 / 610 / 327 |

The smaller read footprint is repeatable within the phases. Whole-application latency remained sensitive to the mix. The middle phase still had slow discovery. This change does not address the cost of full-text matching, reverse lookups or hydration.

### Verifying window membership and order

Run the [title comparison](../scripts/engine-discovery/title-scope.ts) on a disposable imported journey database with the new layout. Set STOKE_CAPACITY_CLONE to its loopback URL. Run `bun --no-env-file scripts/engine-discovery/title-scope.ts --refs` and repeat with `--refs --expanded`. This switches the reader plan within the same authorized snapshot, alternates execution order per example and retains both observations per plan. Each window includes 15 fixed queries and up to six titles sampled from the import. The two most prolific authors are selected from visible Composition references. Keys, versions and order agreed in all 246 window comparisons. Times below are reader p95 in ms through key transfer to Bun. They exclude hydration, HTTP and rendering.

| Scope | Cases per window | First 11, old → new | 21 after skipping 20, old → new |
| --- | ---: | ---: | ---: |
| Largest space | 21 | 21.3 → 5.5 | 21.4 → 6.0 |
| Three spaces | 21 | 41.4 → 6.7 | 41.9 → 7.2 |
| Eleventh largest | 21 | 7.4 → 2.9 | 7.0 → 3.0 |
| Smallest | 18 | 2.2 → 1.6 | 2.3 → 1.6 |
| Two authors | 21 | 229.0 → 29.1 | 226.5 → 28.6 |
| Three spaces and two authors | 21 | 156.5 → 7.9 | 157.4 → 8.4 |

The smallest space had only three visible hits at most. None of its later windows contained results. Timing that path measures the cost to exhaust the search. No HAPI run was paired with this change.

### Write and migration checks

Run `bash scripts/engine-check.sh --text-writes --page-refs /path/to/r48` to compare fresh databases on one disposable server. The [writer trial](../scripts/engine-text-write-bench.ts) alternates which database goes first. It issues 110 creates then 110 updates per database with a subject, author, title and generated narrative. After excluding 20 warmups, insertion of WAL records across 200 writes rose from 3,869,800 to 3,919,848 bytes (+1.3%). The respective p50 and p95 latencies were 6.15 and 9.72 ms versus 5.95 and 9.15 ms. The full engine suite was running on the host in a separate cluster. These small timing differences cannot establish a write speedup. Background maintenance can contribute to WAL.

The same trial upgraded the older populated database and compared all 110 final rows to the fresh installation. In a rollback-only rehearsal on the imported clone I reinstated the previous view and removed the two derived columns, then applied both migration files. All 31,674 keys, versions, scopes, titles, dates, logical subjects and author sets matched the saved projection. The [query tests](../src/engine/query.test.ts) exercise the prior and new planners against one snapshot across a subject change, a change in authors, a delete, repeated filters and pinned alternatives. The title window tests also cover private pages and delegated keys.

Type checking passed. The engine suite with ENGINE_HISTORY_SCALE=1 passed 354 tests with 10,921 assertions. The client, application bundle, search concurrency and capacity helper run passed 127 tests with 1,424 assertions.

## R50 · Reverse search through comments

### Question and access model

Can a single PostgreSQL lookup replace the walk from sender to comment to issue? The [optional projection](../src/engine/search/communication-links.sql) has one row per bounded logical parent reference, per comment and extraction slot. It carries the source scope, logical sender and comment key. It needs no payload. The [shared planner](../src/engine/query.ts) uses this for reverse Communication.partOf searches, including nested predicates. Only a pure disjunction of logical senders can replace a sender test. Version-specific and residual predicates still run on the child. Two independent reverse predicates can match different comments. One bracketed condition still requires the same comment.

The [installation notes](../src/engine/generations/README.md#optional-reverse-lookup-for-conversations) cover updates and recovery. The projection uses active-slot and source RLS, including delegated keys. A matching reference cannot bypass parent RLS. The clone had 109,911 rows, zero comments with multiple indexed senders, and 30 MiB including indexes. The separate R36 table was 91 MiB and covers more reference fields. They can be installed independently.

### Isolated reads

On the imported R48 clone, run [the comparison](../scripts/engine-filter-text.ts) with `--threads --links --edges` for the R36 control, then `--threads --links` for the ordinary term control. For each case the order is control, links, links, control in one authorized snapshot. Both use tagged text. Timing includes PostgreSQL execution and fetching up to 50 keys, versions and accurate totals before hydration. Each median below combines two observations for each of six strings, including a missing word and two multiword searches. The first column counts the sender's imported Jira comments for sampling. Queries cover all qualifying Communications.

| Sender comments | Independent, R36 → links (ms) | Same comment, R36 → links (ms) | Independent, terms → links (ms) |
| ---: | ---: | ---: | ---: |
| 2 | 2.5 → 2 | 2 → 2 | 3.5 → 2 |
| 109 | 7 → 6 | 3 → 3 | 7 → 6 |
| 10,002 | 108 → 37 | 6 → 5 | 126 → 39.5 |

For the frequent sender and FHIR, EXPLAIN ANALYZE showed 10,162 visible sender matches. R36 spent 72 ms and 42,174 buffer hits plus 2,686 reads on the sender side. Links brought that to 8 ms and 2,110 hits with zero reads. The other side still visited 13,225 text hits. In that particular pair the text lookup took 47 and 310 ms respectively, so the whole query regressed from 210 to 392 ms. Read counts alone cannot establish the cost of a read. In the alternating comparison, the same case returned 1,269 issues and took 444 and 168 ms on R36 versus 182 and 86 ms on links. The missing word returned zero issues in 79 and 78 ms versus 14 and 14 ms.

All 72 comparisons agreed on ordered keys, versions and totals. A further 18 comparisons in [the discussion trial](../scripts/engine-thread-fanout.ts) with `--links --largest` also agreed. The largest imported discussion had only 74 parent references. The default assertion still requires more than 1,024 references for the overflow experiment. [Database tests](../src/engine/generations/index.test.ts) add 1,025 visible comments on one issue, check both broad and rare words, and cover repeated, pinned, missing and restricted references, delegated grants, updates, scope changes, deletion, rebuild, rollback and pruning.

### Write cost

Run `bash scripts/engine-check.sh --text-writes --links` on a disposable server. The [trial](../scripts/engine-text-write-bench.ts) alternates the database order for 110 creates and 110 updates. Only the projected database installs links. It checks the final 110 sender and parent mappings. Across 200 measured writes after 20 warmups, WAL rose from 1,655,240 to 1,752,600 bytes (+5.9%). Median write latency was 3.48 versus 3.43 ms and p95 was 5.57 versus 5.93 ms. These are synthetic comments in small databases. Background maintenance can affect WAL.

### Mixed load

Use the R48 cohost command with `--io`, 40 actions per second, 400 reader slots, one worker, six database connections, three search slots, two shared cores and the 1,280 MiB database limit. PostgreSQL effective_io_concurrency was 1. The control is R49. Both binaries maintain both optional projections during the trial. Only the new binary reads the combined links. This comparison isolates the planner change. The write trial above isolates the maintenance cost.

Seed 748319 used repeated arrivals, links first. Seed 540187 changed the arrivals between phases, control first. We repeated the latter pair after a diagnostic scan of the clone overlapped the original trial and separate tests ran on the host. The first varied pair is shown for transparency. Each cell gives initial, warm and application restart, 800 scheduled actions per phase. PostgreSQL and the OS retained caches. Separate runs can see different disk pressure.

| Traffic | Planner | Overall p95 ms | Overall p99 ms | Thread p95 ms |
| --- | --- | --- | --- | --- |
| Repeated | R49 | 113 / 100 / 113 | 285 / 272 / 311 | 183 / 168 / 194 |
| Repeated | Links | 119 / 84 / 109 | 321 / 287 / 373 | 134 / 131 / 135 |
| Varied with interference | R49 | 121 / 80 / 152 | 248 / 212 / 415 | 59 / 94 / 343 |
| Varied with interference | Links | 121 / 83 / 128 | 243 / 203 / 314 | 110 / 70 / 348 |
| Varied repeat | R49 | 121 / 80 / 120 | 245 / 191 / 300 | 62 / 80 / 333 |
| Varied repeat | Links | 115 / 83 / 137 | 247 / 232 / 299 | 100 / 76 / 321 |

All 14,400 actions succeeded. Within each pair the schedule, reader slots, action and query shapes, request counts and thread totals matched. Home and write payload lengths sometimes differed by a few bytes. There were only 40 thread searches per phase. Of 120 per run, 33 used independent conditions. In the varied repeat those 33 improved at the median (48 → 27 ms) but their p95 rose (333 → 347 ms). Both planners had three actions over 500 ms in that repeat. In the repeated-arrivals pair the thread p95 obscured a regression in the two slowest searches. The independent subset's p95 rose from 502 to 600 ms.

The PostgreSQL reference intersection family in the varied repeat read 48,444 shared blocks on R49 and 36,083 on links. Recorded read time rose from about 1.51 to 2.05 seconds. This is consistent with storage pressure and changing cache residency. It does not isolate a particular device or text query. A transaction-local copy of just the comment text rows with the same TOAST target still needed 6,222 distinct heap blocks to return 13,225 FHIR hits. A straightforward repack appears unlikely to remove this cost.

**Decision.** Keep the optional projection off by default. It helps some frequent-sender queries in isolation, but the mixed trials show no dependable tail benefit. The next useful experiment is to measure the text lookup and parent resolution together across different memory budgets, with enough independent searches per bucket to measure the tail. These are native trials on a local clone. They give no new HAPI comparison or evidence for hundreds of simultaneous in-flight queries.

Type checking passed. With ENGINE_HISTORY_SCALE=1, the engine suite passed 355 tests across 37 files with 11,123 assertions.

## R51 · Correlated issue searches

The issue compiler now negotiates native filtering for `hasChild` and complex disjunctions. See the [query contract](engine-search.md) and [workbench notes](../src/engine/workbench/README.md) for the operator choices and remaining sort differences. Ordinary Task reverse chains and nested Boolean predicates share PostgreSQL's visible term indexes with facets. No migration or JavaScript index is required.

### Method and results

[scripts/engine-filter-workbench.ts](../scripts/engine-filter-workbench.ts) compares the branch and native filter compilers on a static imported R48 PostgreSQL 16 clone with two CPUs and 1,280 MiB. Both use the same current engine, public grant, accurate totals and default order. Each expression runs at offsets 0 and 50 with 50 rows per page, alternating branch, filter, filter, branch. Each call constructs a fresh Engine on the shared connection pool to avoid reusing a cached search window. Times include database work and resource hydration. They exclude HTTP, application authentication and the browser. These are sequential observations. They cannot estimate concurrent capacity or compare Stoke against HAPI.

All 18 comparisons agreed on ordered IDs, versions and totals. First-page readings in milliseconds follow.

| Condition on one visible child | Parents | Branch | Native filter |
| --- | ---: | ---: | ---: |
| Done | 3,781 | 919 / 199 | 158 / 151 |
| Open | 4,919 | 646 / 223 | 157 / 152 |
| Unassigned | 7,775 | 231 / 228 | 78 / 76 |
| No resolution | 1,271 | 183 / 158 | 121 / 122 |
| Summary contains ballot | 0 | 51 / 29 | 31 / 29 |
| Summary contains an absent string | 0 | 6 / 5 | 3 / 3 |
| External in text and no resolution | 2 | 171 / 122 | 120 / 120 |
| FHIR in text | 6,559 | 3,944 / 4,287 | 2,893 / 3,239 |
| Routine priority and open | 0 | 74 / 57 | 60 / 59 |

Before changing term access, the first completed-child trial took 11,533 and 11,229 ms through the branch path and 10,679 ms through a fresh filter. A subsequent 5 ms filter response reused a window and was discarded. The initial trial was stopped early. The large gain comes from changing how both paths read terms. Previously each of 60,620 parent links could trigger another correlated search. The current query reads visible edges and intersects them with matching keys. A separate overflow arm keeps long values searchable. Tests cover a private child, repeated labels, case, namespace, absence, negative predicates and labels exceeding the index budget.

The first set-based plan still materialized 917 candidates and scanned them 31,183 times for routine priority plus open status. Making membership an explicit Boolean test removed that repeated scan. First-page filter time went from 1,513 / 1,526 ms to 60 / 59 ms. The offset-50 empty page still counts twice and took 118 / 116 ms.

The broad text case remains slow. A follow-up plan spent 2,892 of 3,041 ms in `narrative_keys`, returning 95,719 candidates with 52,591 shared block reads. The next comparison should include the optional Task text projection, varied term frequencies and the cost of keeping the projection current during writes.

### Independent R48 experiment

Neon reports that on its 334,638-resource run with 40 actions per second for 20 seconds (seed 37513), combined PostgreSQL and application changes reduced warm p95 from 164–218 to 89 ms and database CPU from 42.57–42.73 to 33.44 seconds. Its comparison used a shared VM and multiple simultaneous changes. These numbers are provisional. The independent report is `~/load-research/r48-findings.md` on stoke-neon. Reproduce the current-version authority lookup, single-transaction calendar read and projected Task filters separately against the current baseline. Keep scheduling separate since it can redistribute delay between interactions.

With ENGINE_HISTORY_SCALE=1 the full engine run passed 366 tests in 37 files with 11,177 assertions. The separate issue and block suites passed 91 tests, and the agent guidance suites passed 38. Type checking, the generated conformance inventory check and search guide compilation passed.

## R52 · Current group evidence and calendar reads

Two parts of Neon's R48 experiment reproduced independently here. The authorization query could join historical Group revisions before finding the current head. Native agenda requests could acquire four database connections in succession or in parallel, including two internal HTTP requests. The changes below do not introduce positive authorization caching, startup-only schema checks or scheduler priorities.

### Authorization

[Resolve access](../src/engine/access/index.ts) materializes distinct current membership keys, probes each head by primary key and checks scope, deletion and kind. Only a matching current-version evidence row can replace the Group body. A scalar lookup fetches that exact revision on a miss. The query still reads whole rosters when validation depends on other members, expands competing policies, and derives the access proof in the same snapshot.

The disposable clone had 42 authority Groups. For the synthetic reader in the frequently changed rotation Group, a forced generic plan scanned an average of 621 revisions for each of three keys and touched 10,745 shared buffers. The revised plan made three head probes, skipped the revision subplan and touched 105 shared buffers. An intermediate query eliminating only the revision join caused probes against all 42 groups. Placing scope predicates outside the lateral head lookup also prevented a scan of all 42 heads per matching key. These are plan observations under specific statistics.

### Calendar

The [calendar read path](calendar.md#native-agenda-reads) combines account, membership, preference and appointment reads into one snapshot for a picked user on a warm worker. Cold host directory loads and token checks are separate. With one worker, the three 600-action windows recorded 360 Group searches without this change and 94 with it. Both paths still apply the existing appointment audience and delegated scope checks.

Run the [capacity harness](../scripts/engine-capacity.ts) with `--two-workers --calendar-check` on an isolated imported clone. All 73 windows agreed with the full-scan oracle over 25,822 dated calls and 872 templates. Through both HTTP workers, a synthetic account gained chair access, lost management and chair-only access on demotion, retained member visibility, then lost it on removal. Anonymous and uninvolved viewers stayed excluded. A missing selected account returned 401. The fixture uses a vacant workgroup roster slot and deletes the test roster and appointment after the check. A separate transaction test removed an account's active status, one of 501 memberships, preferences and the call after snapshot acquisition. The running read saw the original coherent state and the next picked request was rejected.

### Mixed trials

One worker, six pool connections, three concurrent searches, PG16 on the isolated R48 clone. Bun and PostgreSQL share two CPUs. The database has 1,280 MiB. The replay schedules 400 reader identities, varied queries, workspace opens, thread reads, discovery and expansion, concurrent page writes and access changes. Run the following in the isolated harness with STOKE_CAPACITY_SEED set to 37513. Use `40 20 --wave` in place of `40 15 --restart` for the two burst seeds below.

```sh
bash scripts/engine-capacity-host.sh 40 15 --restart --varied --threads --churn --timing --search-mix --workspace-load --expand-search --io
```

Each steady phase covers 600 actions. Times are HTTP action p95 in milliseconds using the nearest rank. Initial and restart phases start fresh workers with PostgreSQL still running. The first pair checks authorization with the imported recent Task list. A sampled-write trial then inserted ten issues into the most recent 128. The second pair keeps that same modified corpus and reverses trial order. Compare only within each pair.

| Pair | Code | Initial | Warm | Restart | Warm PG statements | Warm shared hits |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | R51 | 142 | 96 | 112 | 11,799 | 1,247,193 |
| 1 | Current group lookup | 134 | 95 | 105 | 11,854 | 1,055,118 |
| 2 | Group lookup and agenda | 138 | 89 | 110 | 11,044 | 1,054,744 |
| 2 | Group lookup alone | 135 | 100 | 102 | 11,854 | 1,057,889 |

The steady trials had zero action errors. Warm calendar medians were 12.0 and 12.2 ms in pair 2. Savings in statement count and revision work are clearer than changes in typical latency.

Every ten seconds the wave test schedules 200 arrivals in the first 500 ms and 200 more over the remaining 9.5 seconds. Each trial has 800 actions including 40 calendar actions. Discovery uses 79 or 75 distinct query strings, depending on the seed. There were no action errors in these five trials. Rows within each seed give the actual running order. Values are p95 milliseconds and the share of all actions completing under 500 ms.

| Seed | Code | Calendar | Workspace | Discovery | Overall | Under 500 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 86239 | Both | 413 | 489 | 2,446 | 1,514 | 69.4% |
| 86239 | R51 | 660 | 580 | 2,439 | 1,513 | 68.8% |
| 37513 | R51 | 785 | 432 | 4,574 | 2,113 | 66.8% |
| 37513 | Current group lookup | 698 | 418 | 3,755 | 1,686 | 68.2% |
| 37513 | Both | 401 | 402 | 3,707 | 1,619 | 69.4% |

Each of the two trials with both changes included 80 masthead searches. The initial preview completed at p95 in 2,437 ms and 2,546 ms for seeds 86239 and 37513 respectively. After 26 and 37 searches respectively requested additional results, whole-action p95 reached 2,446 ms and 3,707 ms.

Calendar tail latency improved on both seeds. The overall change varies by seed. Fewer checkouts and direct reads are worth retaining for consistency and lower contention, but the burst results still fall short of consistently interactive behavior. Discovery is the next bottleneck. Profile filtered title and text intersections with the same varied terms before changing queue priority.

These samples use one machine, one trial per configuration per seed, warm database state with ongoing writes and small per-action samples. They describe the observed HTTP load, not a count of simultaneous active browser users. Neither HAPI nor the deployed demo was tested in this round. No results from overlapping harness starts, a rejected fresh-head precondition or the initial unpaired sampled-write run are included. Type checking, 35 calendar unit tests and 368 engine tests with 11,198 assertions passed.

## R53 · Search within an issue workgroup or product

A smaller recent scan looked promising on mixed-load buffer counts. It was a bad trade. Looking at 32 recent rows instead of 128 made a repeat FHIR title preview take 115 ms instead of 4.5 ms. On the second page of a patient narrative search it cost 58 ms instead of 6 ms. Restored the earlier probe. Using Task listing filters on their own also left a broad FHIR narrative search within FHIR Infrastructure at 3.4 seconds. The posting lookup still read the whole corpus before applying the workgroup.

The optional [Task narrative projection](../src/engine/search/task-text.sql) now indexes workgroup and specification codes and logical space and tracker references with the words and date. Each update derives all tags from final indexed terms at commit. A query can use one disjunction and any required singleton tags. It also applies the original filters, including to issue context matches. Negations, overlong values and unsupported alternatives retain the ordinary predicates. The new planner checks schema support on the reader snapshot. Existing installations keep working with the old projection.

### Paired measurements

On a disposable PG16 journey database, install the optional projection as in the [generation guide](../src/engine/generations/README.md#optional-task-narratives). Point STOKE_CAPACITY_CLONE at that local clone. Run the following with an R52 checkout.

```sh
bun --no-env-file scripts/engine-text-windows.ts /path/to/r52 --tasks --scoped
bun --no-env-file scripts/engine-text-windows.ts /path/to/r52 --tasks --scoped --expanded
```

Each comparison ran old, new, new, old on one public snapshot. Both used the same physical projection. All 144 comparisons agreed on ordered keys and versions. Half were controls covering title searches and open status. For the other 72 we tested six terms in workgroup, specification and two-space scopes across both narrative and contextual searches. The table uses the second reading of each plan, in milliseconds before hydration.

| Window | Cases | R52 median / p95 | Tagged median / p95 |
| --- | ---: | ---: | ---: |
| First 11 | 36 | 26.9 / 706.5 | 9.9 / 64.7 |
| Offset 20, next 21 | 36 | 35.2 / 882.0 | 9.1 / 71.3 |

For FHIR within FHIR Infrastructure the narrative preview went from 235 to 22 ms with the same projection. The earlier 3.4 second observation came from a separate trial without the projection. For a very common term such as “the” the previous date probe could fill a two-space preview immediately. Replacing that probe with the tag intersection increased contextual search from 1.8 to 65 ms. Retaining the fast recent path for dense intersections merits a separate check.

Backfilling 161,206 Task rows took 41 seconds and grew the text table including indexes and TOAST by 126.6 MiB. The [write test](../scripts/engine-text-write-bench.ts) compared no Task projection with the new projection, 200 timed writes each. Run `bash scripts/engine-check.sh --text-writes --task-text` with and without `--short-tasks`. Short Task p95 was 11.4 and 12.6 ms respectively. WAL grew 5.8%. Long Task p95 was 19.2 and 20.9 ms with 20.4% more WAL. These are synthetic cases and include the entire projection cost.

### Mixed HTTP traffic

R52 and R53 used the same installed projection with the R52 wave workload, 800 actions each including 80 searches. All 3,200 actions completed. Seed 37513 ran new then old and seed 86239 ran old then new. The separate engine test suite ran on the host during part of the experiment. Timing varied considerably across runs.

| Seed | Planner | Initial search groups p95 ms | Including Show more p95 ms | All actions p95 ms |
| --- | --- | ---: | ---: | ---: |
| 37513 | R52 | 4,427 | 7,076 | 2,784 |
| 37513 | R53 | 4,547 | 6,948 | 2,898 |
| 86239 | R52 | 3,459 | 3,656 | 2,178 |
| 86239 | R53 | 2,637 | 2,788 | 1,809 |

There is no reliable mixed-load win in these trials. Keep this projection optional. The earlier R52 trials without it used different cache and host conditions. Repeat under controlled contention before drawing conclusions about deployment.

## R54 · Full issue opens and identifier chains

The old task action did three parallel reads by resource ID. Add `--issue-detail` to replay an issue open by key in a booted workspace. This mode waits for the identifier lookup before requesting comments, files, page mentions, subtasks, references and the ballot panels. The browser and driver share the ballot evidence loader. The driver follows continuations and counts panel failures against the action. It uses individual requests even with `--read-batch`. It excludes rendering, analytics, live subscriptions and initial workspace boot. The sampled issues are imported FHIR tracker issues. A typical open took nine requests.

In an initial six opens, subtask search finished last every time (364–635 ms). The query follows a Task reference to an identifier. Our covering facet plan for broad Task terms forced that selective search through a membership test. Let PostgreSQL use the existing folded digest and value recheck for nested Task identifier and logical ID matches. The same rule applies to ordinary and Boolean searches. The other token searches retain their existing plan. No additional index, cache, bypass of the authorized target, or change to grants.

Use the R53 clone and projection, one worker, six connections, three scheduled searches, 2 vCPUs and 1,280 MiB shared with the driver and PostgreSQL 16. Run `--varied --threads --churn --timing --search-mix --workspace-load --expand-search --issue-detail --io`. Each pair uses the same seed and arrival rate with a fresh app process and a shared database. Every action completed. Times in ms, p95 by nearest rank.

| Seed, actions/s × seconds | Order | Opens per run | Subtask median before → after | Open median before → after | Open p95 before → after | All actions p95 before → after |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 86239, 10 × 12 | changed first | 18 | 368 → 18 | 374 → 38 | 631 → 132 | 377 → 110 |
| 91348, 12 × 15 | baseline first | 27 | 450 → 17 | 461 → 35 | 913 → 158 | 527 → 110 |

In the first pair, PostgreSQL shared buffer hits across all statements fell from 774k to 187k. In the second, they fell from 1.27M to 405k. Subtasks finished last on 45/45 baseline opens and 0/45 after the change. These small trials do not establish tail latency. The focused database tests check both grant sets, pinned references, case, system/value pairing, alternatives and count modes.

### Identical mean rate, different arrivals

Seed 37514, changed build only, 40 actions/s for 20 seconds, 400 simulated readers, 120 issue opens in each run. With `--wave`, 200 actions arrive in the first 500 ms of each ten seconds. The other 200 are distributed over 9.5 seconds. Without it, actions are spread evenly with jitter.

| Schedule | Actions completed | All p50 / p95 | Issue open p50 / p95 | Discovery p95 |
| --- | ---: | ---: | ---: | ---: |
| Wave | 800/800 | 441 / 2,949 | 1,375 / 2,979 | 4,704 |
| Even | 800/800 | 25 / 415 | 56 / 501 | 654 |

In the wave run the p95 wait for scheduled ordered Task searches was 2,359 ms, with 17 ms p95 in matching. These are independent quantiles. A short run at 40 actions/s cannot establish sustained capacity for 400 active users. Measure queued work per interaction, including dependent reads, under more arrival shapes before changing admission limits.

### R55 · 15 December · queue limits and issue detail

Repeated the R54 wave with two traffic seeds and six request slots. A scratch build raised the concurrent scheduled search limit from three to five. Both limits completed every request. The higher limit increased cumulative PostgreSQL execution time in both runs and the direction of the p95 change varied by seed. Kept three.

| Seed | Actions/run | p95 ms, three → five | PostgreSQL execution seconds, three → five |
| --- | ---: | ---: | ---: |
| 37514 | 800 | 2,814 → 2,866 | 20.2 → 23.6 |
| 86239 | 800 | 2,551 → 2,441 | 17.6 → 19.8 |

Opening an issue previously downloaded the ballot roster even when the reader had no submission. The issue view now asks the ballot service for that participant's context. The server checks for registrations first. For participants it derives the rows needed for voting and follower checks. An explicit ballot link still loads the ballot definitions. Commands recheck eligibility independently. A registered participant can still cause a roster scan on the server.

Run `bash scripts/engine-check.sh --ballot-reads` for synthetic ballot data with 100 voters and four rounds. The table reports read counts and decoded response sizes for ballot data, plus the median time of four local samples. It excludes browser rendering and remote network time.

| Viewer | Reads before → after | Bytes before → after | Median ms before → after |
| --- | ---: | ---: | ---: |
| No registration | 15 → 1 | 541,517 → 36 | 23.5 → 1.5 |
| Voter | 17 → 7 | 541,985 → 15,230 | 26.5 → 19.5 |
| Follower | 17 → 7 | 541,985 → 15,230 | 23.5 → 20.5 |

With the new issue view and the original three scheduled slots, the wave completed all 800 actions per seed. PostgreSQL statement counts fell from 22,656 to 18,894 and 22,715 to 18,912 respectively. Overall p95 remained high at 2,796 and 2,442 ms. Discovery p95 was 4,559 and 3,187 ms. These wave identities were unenrolled. The savings on this interaction alone do not establish capacity under burst traffic. These measurements precede the R55 R4 search changes.

## R56 · Search after the R4 changes

### Upgrading an imported database

We made a disposable PostgreSQL 16 file-copy clone with 2,202,107 resources and 20,137,517 terms in one active slot. The source was the R48 capacity database, including the later optional projections. No serving database changed. Copying took 85 s. The [string upgrade](../src/engine/search/upgrade-fold-string.sql) took 39 s and changed 48 Task summaries. The first generation 6 [presence backfill](../scripts/engine-presence.ts) took 355 s. Of 385,550 new internal terms, 235,189 represented Provenance entities, 54,955 Provenance agents, 95,364 DocumentReference authors and 42 Basic codes. Run `ANALYZE indexed_term` after this distribution change. The capacity tests below use the upgraded clone.

The first migration queried the last term ordinal separately for every head. The revised implementation sends the exception fields in batches and finds the last ordinal only for affected keys. A temporary-table comparison on a deterministic sample (`hashtext(key) % 200 = 0`) used 11,059 heads and 100,519 existing terms. All six trials reproduced all 1,894 expected keys, scopes, ordinals and field names exactly. In order, the original took 887, 770 and 730 ms and the replacement 692, 700 and 936 ms, with the order of the two methods reversed for the middle pair. The sample had only primary and exact-term indexes. The full upgrade duration for the revised code is unmeasured. A simulated constraint failure now checks the original SQL error reaches the operator, all slots stay unmodified and retry succeeds.

### A reverse chain regression

The configured FHIR base matters when probing comment links. For two independent reverse conditions, a sender query may select a few dozen issues. Each issue can match a different comment by text. A local parent reference can be relative or absolute. A correlated `IN (key, base || key)` caused PostgreSQL to scan the entire row-protected link table per candidate on the imported database. One 161-comment sender produced 88 unique parent probes. PostgreSQL rejected about 110,000 rows per loop. Under the public reader role, execution took 4,447 ms and 191,171 shared hits. Omitting the base in an isolated benchmark obscured this cost.

The compiler now supplies individual reference spellings through `VALUES` and uses a lateral equality lookup for each. The original grant, parent visibility checks and independent child semantics still apply. The same plan probe took 47 ms and 2,414 shared hits. Replaying all 21 independent searches from both seeds in one public read snapshot preserved ordered first-page keys, versions and counts. Cumulative execution measured from Bun fell from 16,225 to 542 ms, with medians of 78 and 6 ms. Query order alternated by action index. Warmth varied. The index probe test in [the generation suite](../src/engine/generations/index.test.ts) checks both reference spellings, history, external targets and hidden children. The [chain benchmark](../scripts/engine-chain-bench.ts) now includes intermediate-frequency senders and uses the engine base and installed indexes when explaining SQL.

### Paired bursts

Use the R54 workload with the upgraded database, one worker, a six-connection pool, a limit of three scheduled searches and `40 20 --wave`. The worker, driver and PostgreSQL share two CPUs. PostgreSQL has a 1,280 MiB limit. Each 400-reader cycle has 200 scheduled starts in its first half-second and 200 in the remaining 9.5 seconds. Run order was A, B, B revised, A revised. All four runs completed 800/800 actions including writes and membership changes. First-page thread totals agreed for all 80 paired actions.

| Seed | Reference intersection calls | Cumulative SQL ms before → after for those calls | Overall p95 ms | Discovery p95 ms | Cumulative database read ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| A · 37514 | 9 | 2,313 → 2,061 | 2,879 → 3,274 | 4,852 → 5,487 | 14,080 → 14,915 |
| B · 86239 | 12 | 17,117 → 1,061 | 4,066 → 2,464 | 6,197 → 3,455 | 11,706 → 10,784 |

Only B repeatedly encountered the pathological plan. A remained sensitive to storage reads and queueing. A separate pre-fix replay of A with evenly spaced arrivals completed 800/800 at 237 ms p95, with discovery at 526 ms. These are scheduled-start-to-completion times through the application HTTP endpoints on loopback. They exclude remote networking, client rendering and user think time.

The [statement sampler](../scripts/engine-capacity-io.ts) now recognizes multiline session setup and the current group membership query. Earlier family breakdowns could count setup as a text match because it checks whether the text function is installed. Some permission queries were filed under other work. This label correction leaves total execution time, total I/O and HTTP timing unchanged.

### Identity, writes and restarts

The next test uses the revised lookup and a third seed. Keep the same CPU, memory and connection settings. Set `STOKE_CAPACITY_SEED=274461` and run the following in the isolated environment.

```sh
bash scripts/engine-capacity-host.sh 40 30 --contributions --sampled-writes \
  --restart --repeat-arrivals --varied --threads --churn --timing --search-mix \
  --workspace-load --expand-search --issue-detail --io > actions.jsonl 2> timing.log
bun scripts/engine-capacity-report.ts actions.jsonl 1200 40 timing.log
```

Each window completed 1,200 actions for 400 identities with zero observed errors. The schedule included 15 issue creations with sampled content, 30 comments and 15 other writes. A separate writer changed group membership 29 times per window, with subsequent allow and deny checks. Each window used 110 distinct discovery queries and 59 distinct discussion queries. All windows share a PostgreSQL instance and OS cache. The third restarts the application only. The first uses a new request stream after prior benchmarks. These are application runs with different cache histories.

| Window | Median / p95 / p99 ms | p95 first 5 s / later | Issue open p95 | Search completion p95 | Cumulative PG read ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial | 21 / 507 / 1,073 | 1,079 / 139 | 763 | 534 | 18,227 |
| Same arrivals, warm | 14 / 80 / 184 | 93 / 76 | 48 | 227 | 2,256 |
| Same arrivals, restarted app | 16 / 119 / 300 | 277 / 84 | 88 | 306 | 2,214 |

The restart retained most of the warm gains and the database read time stayed low. Replaying exactly the same requests is useful for that distinction, but overstates performance for a changing stream. The search completion column includes follow-up pages when the simulator requests them.

### A longer stream with new queries

Run the same command on the warmed database with `STOKE_CAPACITY_SEED=448715`, duration 120 seconds, and omit `--restart --repeat-arrivals`. Pass 4800 as the expected sample count to the report. The app is started afresh. The run used 426 distinct discovery queries and 232 distinct discussion queries across 14,111 application requests. It created 60 issues and wrote 120 comments and 60 other edits. A separate writer made 117 group changes. These administrative checks are additional to the scheduled actions. All 4,800 scheduled actions succeeded. 4,765 completed within 500 ms and 4,799 within two seconds.

| Scheduled action | Observations | p95 ms |
| --- | ---: | ---: |
| Overall | 4,800 | 153 |
| All search groups and sampled expansions | 480 | 388 |
| Issue detail including dependent panels | 720 | 120 |
| Filter / tracker switch | 480 / 480 | 104 / 73 |
| Discussion by author and text | 240 | 139 |
| Issue create / comment | 60 / 120 | 165 / 157 |
| Calendar / page view | 240 / 480 | 36 / 24 |

Median was 17 ms and p99 was 406 ms. The first five seconds reached 744 ms p95, followed by 131 ms over the remainder. The slowest action was a phrase search across all spaces. Its first result appeared in the driver at 401 ms. The groups finished in 1,380 ms, then the next page took 1,454 ms to add seven pages. This is a useful case for investigating repeated matching across search continuations.

At 40 actions per second, 400 identities each act once every ten seconds on average. In this test 1.65 actions were in flight on average, with a peak of 24 and no overlapping actions by the same identity. The maximum scheduling lag was 21 ms. That supports this particular steady rate over two minutes with background permission changes. The paired bursts above peaked at 182–191 actions in flight and remain too slow. These measurements do not establish a maximum load, multi-hour stability, browser latency or a comparison to HAPI.

After the writes, both modes of `scripts/engine-chain-bench.ts 0` (direct SQL and `--reader`) returned the same totals for 34 cases. The two new independent reverse queries took 4.7 and 4.1 ms in the single SQL measurements, and 15.5 and 8.5 ms through the reader. Compare plan changes against the configured base with the same optional indexes installed.

### Where the time goes under bursts

The [capacity report](../scripts/engine-capacity-report.ts) now separates admission wait by window when given the timing log. Reprocessing the R56 runs produced the following times in milliseconds. Each row includes all successful timed HTTP searches. An action can generate several searches. Restart phases exclude bootstrap requests outside their markers. Standalone runs include bootstrap searches. All six rows had zero failed actions.

| Arrival pattern | Actions | Timed searches | Search queue p50 / p95 / p99 | Action p50 / p95 / p99 |
| --- | ---: | ---: | ---: | ---: |
| Burst A after fix | 800 | 1,804 | 0.01 / 2,529 / 2,705 | 487 / 3,274 / 5,326 |
| Burst B after fix | 800 | 1,808 | 0.01 / 1,849 / 1,988 | 337 / 2,464 / 3,291 |
| Initial | 1,200 | 2,821 | 0.01 / 92 / 872 | 21 / 507 / 1,073 |
| Warm | 1,200 | 2,822 | 0.01 / 5 / 24 | 14 / 80 / 184 |
| Restart | 1,200 | 2,821 | 0.01 / 16 / 71 | 16 / 119 / 300 |
| Independent, fresh seed | 4,800 | 11,252 | 0.01 / 19 / 106 | 17 / 153 / 406 |

Admission wait alone exceeded a second in the slowest five percent of searches in both burst runs. These percentiles describe different populations and cannot be subtracted to recover execution time. The next comparison should measure queue policy, work admitted and database saturation together under both arrival patterns. A full queue can be the consequence of expensive work already running.

### Post-load verification

After the writes, [verifyIndex](../src/engine/archive/index.ts) re-extracted all 2,203,102 heads in a read-only snapshot and matched 20,531,657 terms on the isolated R56 clone in 12m43s. Generation 6 fingerprint `bb934a1f541e967b4f508bea3bf20c096ad1ed04643662a5be80709f673f35fd` used the reader sources captured in R57 baseline `6ac555b`. This checks revision ownership, identity, versions and ordered terms. Derived listings and grouped counts require their own comparisons.

On 15 December, the offline generation 7 upgrade and immediate repeat took 250 s combined on the same clone. Both appended zero terms. After ANALYZE the read-only verification matched all 2,203,102 heads and 20,531,657 terms in 11m54s under fingerprint `664cd71a7219b55871b8d4b0b9dc267da4d658072756f5d22861869fb2b0e1b9`. This corpus did not exercise missing system-only postings. The [separate populated upgrade](engine-r4-review.md#r57-system-only-tokens) did. No serving instance was changed.

### R57 first-page cost

Run `bun scripts/engine-first-page.ts` with STOKE_CAPACITY_CLONE set to the idle imported journey clone. The public reader used the R57 generation 7 sources through Neon `1e75fea` with the local integration corrections. Each of six pairs alternated the order of two requests for ten IDs, most recent first with an ID tie-break. Both requests used `_total=none`. Each used a fresh in-process HTTP reader on a shared database connection. An exact count ran first. The benchmark verified the first twenty IDs and versions in order using the next link for the snapshot and offset 10 for the bounded window. No writes ran during the comparison.

| Query | Visible matches | Snapshot ms | Bounded window ms |
| --- | ---: | ---: | ---: |
| All Tasks | 161,311 | 279.2 | 2.7 |
| Composition text containing minutes | 19,515 | 186.4 | 38.3 |
| Requested Tasks | 1,198 | 83.7 | 2.2 |
| Communication content containing epic | 170 | 7.7 | 7.7 |
| Practitioner family prefix, no matching owners | 0 | 3.5 | 4.5 |

Times are first-page medians over the last five pairs in milliseconds, including serialization. The sample omits network and browser costs and cannot estimate tail latency. Separate EXPLAIN ANALYZE runs showed the ordinary all-Task sort producing 161,311 rows and writing 980 temporary blocks. The bounded leading probe returned ten rows in 58 buffer hits. For minutes, the leading probe found zero and the fallback returned ten with 1,798 buffer hits. The ordinary sort produced 19,515 rows with 192,194 hits. PostgreSQL used the partial reference indexes for the chain warning check. Both sampled edges lacked stale references, so a dense population of historical links still needs testing.

Requesting no total can still incur the cost of pinning every match. Use `_maxresults=10` with `_count=10` where a fresh window is acceptable. Offset windows can move across edits. Retain repeatable continuations for exhaustive retrieval and compare alternate snapshot strategies under edits in R4-502.

## R58 · Stable ID paging

The [ID reader](../src/engine/search/id-scan.ts) uses a PostgreSQL key range for each type and looks one row ahead. The first response stores the original transaction visibility boundary. A continuation can read current heads directly while that boundary is unchanged. Otherwise it takes the latest visible revision for each subsequent key as of the original boundary. The test for deletion must follow selection of the revision. Reversing those steps can resurrect a deleted resource. Each request runs under a freshly resolved grant.

### Imported clone

The following figures compare R57 after the R4-003 review with R58 on the same isolated generation 7 database and two-CPU allocation. Five alternating pairs used the same anonymous public grant, one shared SQL connection and fresh Engine instances. The in-process HTTP requests used `_sort=_id&_count=10&_total=none&_elements=id`. The first twenty IDs and versions agreed in order for every pair. These are median milliseconds over five first-page requests per implementation.

| Resources | Visible | R57 packed | R58 keyset |
| --- | ---: | ---: | ---: |
| Task | 161,311 | 302.4 | 1.9 |
| Composition | 31,738 | 49.8 | 1.6 |
| Communication | 110,141 | 239.5 | 1.4 |

The [first-page harness](../scripts/engine-first-page.ts) also exercises bounded windows with the same logical ID order. For ten Compositions the bounded SQL plan previously examined unrelated types in the primary key index before finding its first match. Adding the C-collated type boundaries reduced shared buffer hits from 109,868 to 10. Median first-page time across five warm requests fell from 81.2 ms to 1.9 ms. This comparison is specific to ID order. Repeating the most-recent-first Task search still took a median 280.4 ms with a full snapshot.

In a separate diagnostic, `_filter=_id pr true` took 9.73 and 9.96 seconds on Communication. Testing logical ID presence against the resource key removed the correlated term lookup. The same two requests took 286 and 300 ms. These filtered results still used packed snapshots. The [presence regression](../src/engine/search/id-scan.test.ts) checks that a chain to a hidden or absent owner still fails to match.

### Scale and consistency

Run `ENGINE_ID_SCALE=1 bash scripts/engine-check.sh --focus src/engine/search/id-scan.test.ts` on a disposable PostgreSQL 16 instance. The test separately reproduced the packed scanner's row cap on 1,000,001 compressible keys and byte cap on at most a million 64-character IDs. It then used the native reader on 1,000,001 high-entropy IDs. In one run the first ten matches took 11.7 ms without a total. Deleting the first record of page two before following the link still returned its original version in 4.8 ms. An accurate total remained 1,000,001 across the same deletion while a new count returned 1,000,000. The two timings exclude fixture preparation and previous scans warmed the database.

Smaller tests cover reversed order, nonzero offsets, retries, an uncommitted insert at page one, a later insert, edits, stale credentials, a delegated reader and tied sort values in the general search path. The general path still pins exact identities for mutable filters and arbitrary sort orders. A live keyset over current sort values could omit or repeat hits after edits. Relax that limit only with a repeatable ordering source. Monitor deep offsets and long runs of deleted keys separately.

## R59 · Facets and graph scale

### Issue counts with results

The imported clone has 161,311 public Tasks. Before this change a status breakdown on its own returned seven buckets. Requesting the same breakdown with ten matches returned HTTP 422 because the reader first copied every matching key into Bun, up to a 100,000-match limit. A bounded window returned HTTP 200 with no buckets. Workbench parsing had stripped the facet parameter before the bounded plan could detect it.

The reader now aggregates a companion count in the same repeatable-read transaction as the page. It validates the original controls before removing the window and excerpt controls from the count. Both operations use the same grant and predicates. A continuation reuses the original buckets and resource versions. A fresh window reevaluates them. Counts can use scoped groups when the predicate permits. Other predicates can run twice, so measure the additional aggregation cost for expensive filters before adding facets to every preview.

Run `bun scripts/engine-facet-bench.ts --pages` with `STOKE_CAPACITY_CLONE` on the idle imported database. The script checks exact counts and all buckets against a separate count-only request and compares the first twenty IDs and versions across two ten-row pages. It also asserts the remaining snapshot limits. The table shows one run on the isolated generation 7 clone with two CPUs, public grant, ten IDs per page, no network, and a new request for each first page. Times in ms include the HTTP reader and JSON decoding. Caches were warm. These figures establish behavior at scale and give a sense of cost. They do not estimate tail latency.

| Filter and order | Matches | Stable first | Stable next | Fresh first |
| --- | ---: | ---: | ---: | ---: |
| All, ID | 161,311 | 14.9 | 2.6 | 14.9 |
| All, modified descending then ID | 161,311 | 318.4 | 2.2 | 13.1 |
| Completed, ID | 76,033 | 188.3 | 1.9 | 8.7 |
| Completed, modified descending then ID | 76,033 | 190.0 | 1.6 | 11.7 |

Stable chronological paging still scans and pins the ordered matches. A fresh window can move under edits. The benchmark also checked 1,760 text matches for `ballot`. [Workbench tests](../src/engine/workbench/index.test.ts) cover missing and repeated values, private targets, delegated grants, empty windows and edits between pages. The [scale fixture](../src/engine/store.test.ts) uses 100,005 Tasks, two private.

### Graph boundaries

Run `ENGINE_GRAPH_SCALE=1 bash scripts/engine-check.sh --focus src/engine/search/includes.test.ts`. The [graph test](../src/engine/search/includes.test.ts) creates 400 children referencing the same 250 parents and one extra child with a single edge in a second scope. With one match per page, the first and second reverse pages each included exactly 400 visible children. Iterative forward pages included exactly 250 parents. The first pages took 252 and 208 ms respectively on a disposable local PG16 database. The second pages took 24 and 3.5 ms. Fixture setup is excluded. Adding the second scope made both searches fail with HTTP 422 and an OperationOutcome at 100,001 visible edges. Neither returned a partial Bundle. Smaller cases exercise cycles, invisible intermediates, repeated paths and depth exhaustion.

The reader still pins a whole graph to preserve repeatable traversal across edits. The imported clone separately returned explicit snapshot errors on 161,311 roots for reverse includes, iterative includes and a custom sorted Task union. These operations retain the 100,000-match limit. A small page size alone cannot bound the graph. Reducing this work further requires a repeatable source for historical edges or explicit fresh windows.

### Ordered full-text search

On the same imported clone the page-body query for `minutes` produced 19,515 text candidates. PostgreSQL first hashed distinct pairs, then sorted them. Ordering the duplicate keys with `DISTINCT ON` lets adjacent payloads collapse during the ordered scan. Eight alternating paired SQL runs compared the identical ordered IDs and versions for pages, comments and issues. The upper middle observations for 21 page-body matches with the application's type, status and archive filters fell from 34.5 to 27.9 ms at offset zero and from 41.9 to 34.7 ms at offset 400. The first window for `epic` fell from 10.4 to 8.9 ms. These timings cover only the fallback SQL. The recent-prefix probe found no minutes in the newest 128 rows, and still costs about 6 ms before that fallback. [Generation tests](../src/engine/generations/index.test.ts) check phrase and word results across a one-row page boundary with duplicated payloads, ties, undated matches and delegated access.

## R60 · Directory upgrade

The [targeted generation 8 upgrade](../src/engine/generations/directory.ts) took **105 ms** in one committed trial on the isolated PostgreSQL 16 clone with 2,203,102 current resource heads. The timer included transaction start and commit on a connected client. Only two Organizations and eleven PractitionerRoles needed extraction. The transaction checked 94 terms including 11 dated terms. Repeating the upgrade wrote nothing. An earlier rehearsal rolled back after about 95 ms.

The support cost depends on the number and size of directory resources. This small sample cannot predict the time to upgrade a full HL7 directory or the length of a busy server's write queue. A [full rebuild](../src/engine/generations/README.md#upgrading-to-periodtiming-date-intervals-and-directory-search-generation-8) remains available for large directories and other extraction changes.

The [chain benchmark](../scripts/engine-chain-bench.ts) preserved 34 of 34 SQL result hashes and counts across the upgrade. The scoped reader preserved all 34 first-page hashes and totals against the earlier R56 reader run. These check result stability on the imported mix. The [populated directory fixtures](../src/engine/search/directory.test.ts) exercise the new parameters, including hidden parents. The upgrade verified the affected heads only. No live environment was changed in this trial.

A [queued writer](../src/engine/generations/directory.test.ts) exposed a race in the publication guard. A join that locked the state row could still read the old definition from the statement snapshot after waiting. The writer now locks first and reads the catalog in the next READ COMMITTED statement. Both travel in one round trip. The regression waits for PostgreSQL to report the actual blocker before releasing the migration. Drain old binaries before a targeted upgrade since those binaries still use the earlier guard.

## R61 · Recent page text

Most searches for meeting minutes need a handful of recent pages. The old global body preview checked 128 recent dates, then sorted the complete match set if it could not fill a page. On the write-aged clone the first 256 pages contained no matches for `minutes`. The next 256 contained 92 raw matches before type and archive checks.

The [index](../src/engine/search/text-months.sql) adds a UTC month expression to the existing PostgreSQL GIN index on words and tags. The database intersects postings for the requested words and the two months ending at the newest **visible** Composition date. This includes future dates and works on historical imports. Month boundaries are independent of the database session time zone. The replacement index occupied 114 MiB on the generation 8 clone. Its older counterpart occupied 118 MiB. A rebuild can remove bloat, so that difference does not establish a space saving. There is no separate materialized list or JavaScript index.

For an eligible, unquoted, newest-first bounded preview ending within 128 matches, apply all remaining conditions and the offset before accepting a full window. Otherwise run the complete plan in the same repeatable-read transaction. This includes undated matches. A future outlier can force a fallback, and the month size can grow with ingestion rate. Stable searches, exact counts, phrase probes and deeper offsets retain their earlier plans. [Generation tests](../src/engine/generations/index.test.ts) cover a year boundary, tied instants with different offsets, an inaccessible future page, limited access, edits, slot switches, a missing index and reinstallation. The older prefix could also return authority data on a standalone test database given a malformed grant. Scoped reads now strip that scope after privileged resolution. Fresh installations also exclude it in the base database policy.

### Paired queries

Run `bun scripts/engine-discovery/months.ts 8` against an isolated imported clone after [installing the index](../src/engine/generations/README.md#optional-month-index-on-an-existing-tagged-installation). Each pair uses the same reader snapshot and index, with the new plan disabled for the control. One warmup then eight alternating pairs per query and offset. The times below are upper middle elapsed milliseconds for SQL, including a complete retry on a miss. They exclude grant resolution, resource hydration, HTTP and rendering. All 24 changed windows matched the full ordered keys and versions. The harness also checks plan stability for the unchanged windows.

| Search, 21 requested | First window, control → new | Offset 80, control → new |
| --- | ---: | ---: |
| minutes | 38.06 → 5.32 | 39.10 → 6.32 |
| epic | 16.38 → 2.93 | 17.89 → 4.36 |
| FHIR Infrastructure Minutes | 14.68 → 3.60 | 16.28 → 13.76 |
| ballot reconciliation | 16.94 → 3.16 | 18.87 → 5.18 |
| asynchronous | 9.45 → 4.71 | 11.15 → 6.24 |
| 2026-11-23 InM WG Agenda Minutes | 10.05 → 5.29 | 10.04 → 5.23 |
| Absent term | 8.56 → 3.24 | 9.30 → 3.15 |

The initial prototype replaced every phrase probe and tried deeper pages too. At offset 80 the recent slice missed for quoted US Core and ran a complete positional lookup, increasing 23 ms to 188 ms. At offset 400 unquoted minutes went from 38 to 49 ms. These regressions motivated retaining the existing plans for both cases.

### Mixed application check

Use the [R56 identity and writes setup](#identity-writes-and-restarts) with one worker, six connections, three admitted searches and two CPUs shared with the database and client driver. For each run use a fresh application process and the same evolving PostgreSQL clone. For the control set `textMonths: false` in the reader's index options. Set `STOKE_CAPACITY_SEED` to 941162 for control then candidate, then 164626 for candidate then control.

```sh
bash scripts/engine-capacity-host.sh 40 20 --contributions --sampled-writes \
  --varied --threads --churn --timing --search-mix --workspace-load \
  --expand-search --issue-detail --io > actions.jsonl 2> timing.log
bun scripts/engine-capacity-report.ts actions.jsonl 800 40 timing.log
```

All 3,200 scheduled actions succeeded. Every run included 400 identities, 80 discovery actions and 19 additional membership changes with access checks. Seeds had 77 and 79 distinct discovery inputs respectively. Forty scheduled actions per second represents an average ten-second interval per identity. This tests scheduled load, with no browser or WAN. Times are elapsed milliseconds.

| Seed | All p95, control → new | Discovery median | Discovery p95 | Cumulative PG execution ms |
| --- | ---: | ---: | ---: | ---: |
| 941162 | 323 → 223 | 164 → 165 | 419 → 377 | 23,385 → 21,052 |
| 164626 | 209 → 243 | 98 → 87 | 482 → 501 | 24,212 → 24,640 |

For Composition text searches the full-prefix count rose from 4 to 25 of 86 probes and from 1 to 8 of 59. One short pair per seed cannot isolate a causal change in overall capacity. The second pair had higher database read time on the candidate. Its longest action was a quoted global query at 1.54 s. The longest timed Composition text miss spent 395 ms on the first probe and 816 ms in the fallback. Further work should isolate positional rechecks, I/O and queue waits.

## R62 · Phrase rechecks

[Rollback-only PostgreSQL experiment](../scripts/engine-discovery/phrase-pairs.sql) on a temporary copy of 31,740 public Composition text rows from the R61 clone. The extra GIN expression stores 16-bit hashes of adjacent lexemes in the existing tsvector. Equal positions add a sentinel to avoid pruning tied rows. PostgreSQL intersects a first-pair probe with all the words and checks the exact phrase separately. The test only uses simple consecutive words. No reader depends on the hash.

The first implementation combined phrase and pair conditions directly. The bitmap heap recheck recomputed pairs on matching documents, taking 20.3–21.5 seconds for “meeting minutes”. Storing the arrays added 120 MB and still took 863–964 ms. Separating the exact word and pair bitmap from the positional filter avoided both costs on this fixture.

| Global phrase | Matches | Word and pair candidates | Ordinary phrase ms | Separate recheck ms |
| --- | ---: | ---: | ---: | ---: |
| meeting minutes | 9,184 | 9,299 | 400–405 | 222–231 |
| minutes meeting | 531 | 635 | 406–426 | 20–23 |
| US Core | 3,826 | 3,893 | 178–190 | 112–127 |
| FHIR Infrastructure Minutes | 459 | 853 | 77–78 | 31–33 |
| January ballot | 633 | 660 | 139–150 | 22–30 |

Both runs of each plan agreed on counts for all twelve inputs. Each query ran in baseline, candidate, candidate, baseline order with generic plans and JIT off. These are SQL counts in one session with no per-user policy, ranking or paging. The auxiliary index took 61 MB beside 79 MB for words and about 72 seconds to build. Keep it experimental. Before considering deployment measure writes, prove recall on unusual tokenization and positional saturation, and test low-memory bitmap rechecks and authorized ordered queries. The reversal illustrates how much the benefit depends on phrase selectivity.

## R63 · Reference and token modifier upgrade

An isolated PostgreSQL 16 copy of the imported generation 8 database ran [upgradeModifiers](../src/engine/generations/modifiers.ts) under the same two CPU, 1,280 MB database limit with WAL and fsync enabled. The starting database occupied about 17 GB. The operation read existing revisions and appended the generation 11 suffix in the active slot.

| Measurement | Result |
| --- | ---: |
| Live heads scanned | 2,203,454 |
| Additional index entries | 1,940,349 |
| Elapsed time | 658.881 s |
| Database growth | 2,266,038,272 bytes |
| WAL position delta | 4,742,819,128 bytes |
| Repeat scan and insert counts | 0 and 0 |

**Reserve a maintenance window for this method.** The writer guard lasts for the transaction, about eleven minutes in this single trial. Database growth excludes WAL and does not establish peak disk usage. A full generation rebuild is the alternative when writes must continue. Measure its resource cost before choosing a rollout method. This exercise changed no serving database.

A separate 22,357-head rehearsal compared every term before and after the migration. Counts rose from 207,629 to 227,048 in 2.493 seconds. Provenance accounted for 14,444 of 19,419 new terms. On the full clone an initial validation mistakenly reprojected 8,021 heads, so it cannot establish independent agreement. A fresh read-only transaction sampled blocks with SYSTEM (0.4) REPEATABLE (6362) and compared all 79,226 entries for 8,868 heads against re-extracted values, including version, scope, ordinal, occurrence and system. The sample agreed. [R65](#r65--mixed-traffic-after-generation-11) adds full verification after the mixed workload.

## R65 · Mixed traffic after generation 11

Repeated the [R56 workload](#r56--search-after-the-r4-changes) locally on the upgraded clone before integrating the R65 comparison operators. The app and PostgreSQL shared two CPU cores. PostgreSQL had a 1,280 MiB memory limit. At 40 scheduled actions per second, 400 simulated identities each performed three actions per 30-second window. This represents one action per identity every ten seconds on average. It does not establish capacity for 400 simultaneous requests. Each window included 60 writes and separate membership churn. All 3,600 actions succeeded and finished within two seconds.

| Window | Median / p95 / p99 ms | p95 first 5 s / later | Issue open p95 | Search completion p95 | Cumulative PG read ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial | 20 / 291 / 568 | 534 / 147 | 273 | 607 | 20,043 |
| Same arrivals, warm | 16 / 130 / 314 | 156 / 109 | 66 | 422 | 15,385 |
| Same arrivals, restarted app | 17 / 135 / 303 | 227 / 96 | 77 | 306 | 8,960 |

The warm p95 for all actions rose from 80 ms in R56 to 130 ms. Search completion rose from 227 to 422 ms. Cumulative PostgreSQL read time increased by 13.1 seconds and SQL execution by 14.8 seconds in that window. Text matching, issue listings, reference intersections, revision batches and title matching all spent more time waiting for reads. Text matching ran 520 times here and 468 times in R56. These counters sum across overlapping requests.

The restarted application saw lower read time and faster search than the preceding warm window. The database and OS cache stayed alive. The two runs differ in data, code and cache state. Isolate these effects before attributing the change to the new index. Repeated traffic alone can conceal the cost of varied reads.

Reproduce with seed 274461 on the isolated capacity clone after analyzing indexed_term.

```sh
STOKE_CAPACITY_SEED=274461 bash scripts/engine-capacity-host.sh 40 30 --contributions --sampled-writes --restart --repeat-arrivals --varied --threads --churn --timing --search-mix --workspace-load --expand-search --issue-detail --io
```

After the workload, [verifyIndex](../src/engine/archive/index.ts) re-extracted all 2,203,820 live heads in one read-only snapshot and checked 22,478,644 term entries. Generation `0e17cc7944d87f6b6f25cf3c9d79b50f2f9e63084484713c5e9e6bcaf2b0112f` passed in 689.646 seconds. This is a verification run on a local clone. Serving installations still need their own upgrade records.

## R67 · PostgreSQL buffer allocation under memory pressure

**Keep 256 MiB for this configuration.** Assigning half the database memory to PostgreSQL buffers helped on a repeated warm stream. The effect reversed on a different warm stream. A reduction in PostgreSQL block reads alone would have suggested a much stronger result.

The [R65 command](#r65--mixed-traffic-after-generation-11) ran four times on the same generation 11 clone with the same two CPU cores and a 1,280 MiB PostgreSQL memory limit. The separate Bun container had a 2 GiB limit. In run order, use 256 then 640 MiB with seed 274461, then 640 and 256 MiB with seed 923747 and omit `--repeat-arrivals`. Only `shared_buffers` changed in the database configuration. The PostgreSQL process restarted at configuration changes. The third run started on the second run's database process. Within each run only the application restarted for the last window. Setup touches data and the host file cache stays alive. These initial windows do not measure a disk-cold boot.

Each row covers 1,200 scheduled journeys in 30 seconds, including 60 writes, with concurrent group membership changes. Across paired runs all 3,600 positions agreed on scheduled arrival, journey kind, reader slot, search shape and request count. Writes accumulated. Each window contained 109–114 distinct discovery queries among 120 searches and 58–60 distinct thread queries. Repeated windows use the same schedule. Varied windows change the stream between phases.

All latency columns are milliseconds. First measures the first nonempty preview for searches with results (76–89 per window). Search measures the full initial search for all 120, including empty results. Expanded includes the follow-up expansion step. These are client model and API timings without browser paint. Reads counts blocks loaded into PostgreSQL buffers across all statements. Read time sums PostgreSQL read waits in seconds across connections.

| Stream | MiB | Window | All p95 | All p99 | Over 1 s | First p95 | Search p95 | Expanded p95 | Reads | Read time |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Repeat | 256 | Initial | 336 | 685 | 4 | 111 | 400 | 523 | 148315 | 17.3 |
| Repeat | 640 | Initial | 338 | 652 | 2 | 165 | 341 | 498 | 83939 | 5.7 |
| Repeat | 256 | Warm | 127 | 340 | 2 | 79 | 296 | 413 | 132338 | 15.6 |
| Repeat | 640 | Warm | 102 | 235 | 0 | 96 | 165 | 267 | 29822 | 5.2 |
| Repeat | 256 | Restart | 216 | 438 | 3 | 108 | 293 | 476 | 133872 | 14.3 |
| Repeat | 640 | Restart | 233 | 559 | 2 | 130 | 356 | 450 | 32460 | 8.3 |
| Varied | 256 | Initial | 204 | 664 | 2 | 187 | 422 | 621 | 175988 | 11.1 |
| Varied | 640 | Initial | 265 | 795 | 3 | 204 | 442 | 743 | 101221 | 17.1 |
| Varied | 256 | Warm | 115 | 223 | 0 | 78 | 206 | 303 | 133186 | 8.4 |
| Varied | 640 | Warm | 136 | 269 | 0 | 99 | 239 | 345 | 49728 | 9.6 |
| Varied | 256 | Restart | 170 | 287 | 1 | 101 | 180 | 304 | 130508 | 13.1 |
| Varied | 640 | Restart | 137 | 237 | 1 | 80 | 172 | 346 | 52694 | 9.3 |

The varied warm pair illustrates why. Block reads fell 63% while aggregate read waits rose 15%. During those windows, samples of cgroup file memory minus shared memory ranged from 306–685 MiB at 256 and 33–344 MiB at 640. File reclaim occurred in both. PostgreSQL can satisfy a buffer miss from that file cache. This experiment cannot isolate the effects of host reclaim, run order and storage contention. Full-text matching had the largest warm read wait in all four runs (1.2–3.7 seconds). Reducing pages touched by varied text queries merits a separate test.

All 14,400 actions completed with zero reported failures. The harness sustained 40 arrivals per second, equivalent in average arrival rate to 400 people taking one action every ten seconds. It does not establish capacity for 400 simultaneous requests, long sessions, a public network or a different engine. No live setting changed.

## R68 · Searching by List membership

[Membership](engine-search.md#list-membership) must check the List, each entry's deletion flag and the target resource under the same snapshot. On the generation 11 clone, 239 public Lists contain 45,727 item postings. Their current revisions total 35,581,206 bytes. The widest list contains 500 references. This sample is a test of imported page lists. There are no Task references in this set.

| Lists by descending size | Visible Compositions | First implementation median ms | Revised median ms |
| --- | ---: | ---: | ---: |
| 1 | 500 | 30.6 | 7.1 |
| 10 | 5,000 | 138.4 | 49.3 |
| 239 | 31,233 | 1,656.7 | 1,013.2 |

Each cell measures five serial Engine.search calls using a fresh reader on the same connection, public scope, `Composition?_list=<ids>&_sort=_id&_summary=count`. The DocumentReference check over all 239 lists found 175 targets and took 982.7 ms at the revised median. The harness also compared total and first 20 IDs on a separate `_elements=id` request with the distinct visible targets of the indexed List.item references. These imported Lists have no deleted flags. [Separate fixtures](../src/engine/search/list.test.ts) cover deletion and private membership. The scale suite ran concurrently on another disposable database. Treat the timings as local diagnostics.

To reproduce on the same read-only corpus, select List keys as the public reader, strip the leading `List/`, join each prefix of 1, 10 or all IDs with commas and pass that as a single parameter.

```sql
select key, count(*) as size from term
where code = 'item' and key >= 'List/' and key < 'List0'
group by key order by size desc, key
```

The first SQL plan scanned 31,744 Composition heads even for one List. Parsing each entry repeatedly and applying a version-suffix regex to every reference also cost time on the wide union. The revised plan extracts references once with `json_to_recordset`, checks the suffix only on versioned references and deduplicates the candidate keys before lookup. No new derived state or migration is required. A JSONPath alternative took 2.86 seconds on the full union in an isolated query plan probe. Large unions still parse all the selected bodies. If measured workloads rely on them, evaluate an extraction-generation change that preserves active membership separately from the reference postings needed for ordinary List.item search.

## R69 · Does partitioning the text index help?

**Keep the current layout.** Physical ordering and per-type GIN indexes saved some buffer accesses. The largest observed timing advantage depended on which copy was built last. That makes it a poor basis for a new write path or migration.

[Text layout experiment](../scripts/engine-discovery/text-layout.sql) runs in one rolled-back transaction on the disposable generation 11 PostgreSQL 16 clone with 256 MiB shared buffers. Run twice in fresh sessions with `psql -X -f scripts/engine-discovery/text-layout.sql`, adding `-v control_last=1` the second time. The script builds three unlogged copies of 303,991 rows with the same TOAST settings. Control copies the existing scan order, ordered sorts by type and descending date, and typed partitions that ordered copy by resource type. Each retains GIN indexing for words, tags and months. The typed indexes total 126 MiB against 108 MiB for either single index.

All 44 comparisons agreed on the complete multiset of keys, payload ordinals and timestamps, including 232,526 hits summed across queries. Each trial alternated evaluation order for four measured passes after verification. The deck includes broad and rare terms, phrases, a long title, empty results and eight scoped searches. Values are mean totals per pass. Buffer counts sum the per-query means rounded down in each category.

| Layout | Control built first, ms | Control built last, ms | Buffer accesses | Shared reads, control last |
| --- | ---: | ---: | ---: | ---: |
| Control | 3,426 | 2,549 | 156,755 | 61,785 |
| Ordered | 2,582 | 2,588 | 152,094 | 60,310 |
| Typed | 1,129 | 2,401 | 131,590 | 59,630 |

The typed advantage in elapsed time fell from 67% to 6% while shared reads fell only about 3.5% in either build order. Shared reads can hit the OS cache. These numbers measure a storage scan with competing copies under memory pressure. They exclude sorting, latest-month probes, outer resource checks and HTTP. All indexed text in this clone was public. The queries retained the public visibility predicate, but this experiment cannot establish restricted access correctness. A preliminary variant making the tag predicate optional in a generic plan also hurt scoped queries by losing the indexed tag intersection. Keep that intersection in any future experiment.

## R70 · Attributing publications on the imported graph

Run `bash scripts/engine-capacity-host.sh --publication --long-draft` against the disposable imported clone. The [HTTP rehearsal](../scripts/engine-publication-check.ts) uses five fresh pages and two identities per publication. It checks the creation evidence, source revision, author list and distinct edit and discard records referring to the same last live revision. It verifies that discard leaves the published page and source history intact.

One person saved the first revision and another saved 1,000 subsequent revisions. The first publication completed in 54 ms and credited both people. The slowest of the 1,000 subsequent saves took 50 ms. The four following one-save publications took 19, 19, 20 and 18 ms. A separate five-page run without the long draft took 28–46 ms per publication. These are sequential loopback timings for small drafts on the generation 11 clone. They exclude editor synchronization and concurrent writers. A single long run cannot establish tail latency.

## R73 · Search within a single repetition

On the disposable PostgreSQL 16 clone the initial generation 11 to 12 upgrade took 44.4 seconds with writers held throughout. Of 95,705 DocumentReferences and 93 Groups, none had an array requiring new terms. Bound the time spent under the gate by identifying unchanged immutable revisions first. See the [upgrade procedure](../src/engine/generations/README.md#upgrading-to-repeated-fields-generation-12).

A rollback-only rehearsal on the same data temporarily restored the old fingerprint inside the transaction. Timing probes around the write gate measured 19.64 seconds of preflight, 0.8 ms waiting for the gate and 84 ms from acquisition to completion of the helper, excluding commit. Cache conditions differed. This measures the lock interval for zero rewrites. It gives no estimate for a large set of populated arrays.

The separate [PostgreSQL race test](../src/engine/generations/repetitions.test.ts) holds a writer open until the migration waits for the gate, then adds the first characteristic to a previously empty Group. The migration reprojects the new revision, finds it by composite and passes independent index verification. A forced insertion failure leaves the old fingerprint, cursor stamp and terms intact. No live database was upgraded.

## R74 · Projected reads and lists

On the disposable generation 12 PostgreSQL 16 clone, run `bun scripts/engine-projection-check.ts` with `STOKE_CAPACITY_CLONE` set, then rerun with `--reverse`. The [probe](../scripts/engine-projection-check.ts) samples public Compositions in deterministic hash order. It uses 100 individual reads and 100 distinct lists of 20 other resources per mode per run. Every mode must preserve IDs, versions, titles, statuses and authors, in order. Reduced responses must carry the subset tag. Each request rotates which mode goes first. The second run reverses the rotation and benefits from already-read data. Concurrent tests on the host could affect latency.

Times in milliseconds cover the native HTTP handler through reading the response bytes, with a fixed public grant under the reader role. Each pair gives p50 / p95. Bytes are aggregate uncompressed response bodies per run. These are serial local reader measurements, excluding network, gateway, live identity resolution and browser costs.

| Representation | 100 read bytes | Read A | Read B | 100 list bytes | List A | List B |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Full | 2,346,875 | 0.79 / 2.08 | 0.83 / 2.12 | 56,518,028 | 5.27 / 16.54 | 4.69 / 9.22 |
| `_elements=title` | 53,393 | 0.61 / 1.21 | 0.58 / 1.63 | 1,309,952 | 2.85 / 8.83 | 1.08 / 3.22 |
| `_summary=true` | 57,444 | 0.59 / 1.90 | 0.59 / 1.31 | 1,388,601 | 1.21 / 9.02 | 1.35 / 2.97 |
| `_summary=text` | 724,035 | 0.66 / 1.56 | 0.69 / 1.69 | 17,745,003 | 5.55 / 14.35 | 3.55 / 5.67 |
| `_summary=data` | 1,686,033 | 0.85 / 2.11 | 0.86 / 2.34 | 40,280,177 | 11.57 / 18.13 | 7.12 / 11.37 |

Title selection saved 97.7% of list bytes. The [event roster](../client/process/Track.tsx) already requests this on individual reads. The previous native reader rejected that control. A version-matched Composition header serves narrow reads, with fallback to the authorized revision for missing headers, historical versions and referenced contained objects. No generation change is needed.

The data-only mode still needs the sections. Projecting a whole revision adds decoding and encoding relative to full search results, which can copy the stored JSON. Here that mode cost more reader time in both runs despite saving about 29% of list bytes. Prefer selecting the fields a view consumes. Keep full reads for editors.

## R83 · Varied mixed traffic on generation 13

The [R67 varied stream](#r67--postgresql-buffer-allocation-under-memory-pressure) ran against the current source and a disposable copy of the generation 13 corpus. Bun and PostgreSQL 16 shared two CPU cores. The database was limited to 1,280 MiB with 256 MiB shared buffers. The Bun container had 2 GiB. The driver scheduled 40 actions per second, 400 distinct readers and 1,200 actions per 30-second window. Each window included 60 writes plus 29 separate access changes. Each reader made three scheduled visits. Arrival order varied between phases.

| Window | p50 / p95 / p99 ms | First 5 s p95 | First search hit p95 | Complete search p95 | Including expansion p95 | Peak in flight |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Initial | 23 / 388 / 1,066 | 1,076 | 215 | 589 | 748 | 31 |
| Warm | 16 / 135 / 247 | 104 | 109 | 228 | 314 | 8 |
| Restarted application | 19 / 160 / 272 | 224 | 98 | 190 | 313 | 9 |

All 3,600 actions succeeded within two seconds. The first-hit measurement covers 76, 89 and 85 nonempty searches respectively. Each window had 120 searches, with 111, 114 and 109 distinct queries. Metadata was available after 842 ms at startup and 788 ms on restart. The database stayed up. These client-model timings exclude browser paint, remote network latency and true disk-cold startup.

The first window had 48 of its 53 actions over 500 ms in the first five seconds. The analogous restart had just one in those five seconds. This warrants a cold-storage comparison before adding application warmup. Initial PostgreSQL statement counters were invalidated. Warm and restart aggregate read waits were 9.61 and 9.25 seconds, respectively. Warm p95 is 20 ms higher than R67's varied 256 MiB window. Dataset and host cache differ, so a causal claim requires a controlled pair.

To reproduce, copy the private lab's **public-content** generation 13 clone, preserving its load fixtures. The outline preflight identified 11 synthetic publication-test pages from an earlier experiment. Only on the new copy, remove the eleven `Composition/load-publish-*` fixtures in FMG with a normal engine DELETE transaction. The source corpus was left unchanged. The recent Task window still contains prior sampled writes. This run is unsuitable for measuring an untouched import's first tracker listing.

```sh
STOKE_CAPACITY_SEED=923747 bash scripts/engine-capacity-host.sh 40 30 --contributions --sampled-writes --restart --varied --threads --churn --timing --search-mix --workspace-load --expand-search --issue-detail --io >actions.jsonl 2>timing.log
bun scripts/engine-capacity-report.ts actions.jsonl 1200 40 timing.log
```

## R84 · Replaying the failed comment

The independent [ParadeDB comparison](neon-paradedb-spike.md#r83--review-of-the-completed-experiment) recorded an HTTP 422 on the same comment with both backends. At 20 actions/s the failure recurred in all three windows on each backend at arrival 221, reader slot 233, with a missing or unavailable reference. The SQL authorization boundary deliberately gives the same response for a missing reference and a hidden one.

On the isolated R83 clone after its varied run, repeat the R83 command with seed 274461, rate 20, the same 30-second duration and the extra flag `--repeat-arrivals`. Report with 600 actions per window and rate 20. This reuses the action pattern, with new write bodies. The local target at this arrival was Task/jira-fhir-28018 and its existing references were present and public. The readback checks for the comment and updated participant list passed in 54, 23 and 33 ms respectively. All 1,800 local actions passed, including all 45 comments. Initial, warm and restarted p95 were 159, 132 and 124 ms. This repeated workload is a debugging control. Use R83 for varied traffic.

### Follow-up · failed comment reproduction

The original VM database was discarded. The eight retained run logs, driver seeds and three public fixture files let us reconstruct all 21,600 scheduled actions. Matching scheduled times and the ordered issue sample identified 540 comments. All 14 HTTP 422s selected issues pointing to the Security space. The other 526 comments succeeded. The repeated arrival used issue sample index 1971, FHIR-28018. The varied stream also failed on FHIR-28028 at restart arrival 788, reader 324. The archived source has the Security Group public at version 2.

We ran the previous application on isolated stock PostgreSQL 16 with 8,809 original records including the 2,000 sampled Tasks. This focused replay skipped the outline assertion because that archive lacked outline terms. With the public Group available the repeated arrival succeeded. Restricting only that Group reproduced both comment failures and identified the offending reference. Both Tasks stayed at version 1 and no comment persisted. Two control issues succeeded. Returning the Group to public access in the disposable fixture made both writes succeed and moved the Tasks to version 2. This establishes a sufficient failure condition. Why the old run lost access remains unknown. The real workspace should retain its access policies.

The [driver](../scripts/engine-capacity.ts) now checks every sampled Task and synthetic reader after setup for contribution runs. It uses the transaction reference rules under the public reader, including nested and versioned references. A failed check invalidates the run. Never drop a bad target from the deck or grant extra access to make a measurement pass. On the R83 clone 2,000 Task and 400 reader checks passed in 2.02 seconds outside timing. This also warms the database, so comparisons must use the same preflight on both arms. Use `--trace-comments` in a private run log for the sample ordinal and public numeric issue key. [Regression](../src/engine/comment-references.test.ts) covers restricted, absent and version-pinned references, rollback and a successful control.

## R85 · Search catalog upgrade

The isolated generation 13 copy started with 2,206,961 heads, 2,247,991 revisions and a database size of 20,360,928,279 bytes. The [guarded upgrade](../src/engine/generations/index.ts) builds generation 14 in a second slot. The full rehearsal uses 256 rows per batch. Disk growth, elapsed time, verification on that copy and the live cutover remain open. Do not infer availability or a rollout window from the smaller tests.

The [migration test](../src/engine/generations/catalog.test.ts) covers capability publication and protected records. A separate disposable run against the saved previous extractor exercised 13 → 14 → 13 → 14 with a concurrent insert, edit and delete, a stale writer and restricted reads. The [rehearsal CLI](../scripts/engine-catalog.ts) verified a disposable database twice and skipped rebuilding on the second invocation. Drain old binaries at publication. See the [procedure](../src/engine/generations/README.md).

Local PostgreSQL 16 passed 691 tests with four scale cases skipped. The focused run passed 163 tests. The empty-database capability check accepted 1,365 plain requests and rejected 1,365 unsupported combinations over each of GET and POST, 5,460 probes in all. These counts describe different checks and overlap.

A separate read-only check of current bodies on the R83 source found an important distinction between supported fields and actual content.

| Resource | Current records | Observed fields |
| --- | ---: | --- |
| Composition | 31,744 | No event or relatesTo. [New meeting pages](../src/wiki/model.ts) can encode event.period. A title date alone supplies no interval. |
| Appointment | 26,694 | All have participant. None have a participant actor or serviceType. [Calendar records](../src/calendar/model.ts) use host coding. |
| Provenance | 1,215,778 | No occurredDateTime, occurredPeriod, location or signature. Use recorded for the recording timestamp. |

The new parameters support structured data where present. The fixtures exercise boundary and permission behavior that the current import cannot demonstrate. Do not reinterpret an author, host display or recording time to manufacture a missing value.

## R88 · Visibility changes and version-specific links

A separate local PG16 reproduction exposed an administrative path to a stranded reference. With a public Task pointing at a public Group's first revision, the server accepted a change making that Group private. All Group revisions moved. A new public write revalidating the old reference would fail. This is a demonstrated failure mechanism. We have no record that such a move occurred on the old VM.

The [space administration guard](../src/engine/access/admin.ts) now probes the existing revision reference index for both the base key and each stored version address. It also protects links retained only in public history. The transaction reference walker rejects padded and out-of-range numeric versions before PostgreSQL can coerce them. Existing imports need the same preflight before migration. There is no rewrite of old references.

Three consecutive local runs of `bash scripts/engine-check.sh --focus src/engine/access/admin.test.ts src/engine/comment-references.test.ts` passed 10 tests and 95 assertions each. A first public link and a competing restriction cannot both commit, for both version-specific and current links. The paired capacity rerun with a logged preflight is still outstanding.

### Exact reference addresses and migration

The follow-up review found two ways the reader and writer could interpret a link differently. Single reads, batch reads and transaction links now use the [same instance address syntax](../src/engine/wire/address.ts), with one to nine digits for positive version numbers. The server, native bridge and rehearsal use the configured PUBLIC_URL to derive the canonical FHIR base. An incoming link to that exact base protects the Group, including references pinned to a version that survive only in old Task revisions. A different host or sibling path remains external. Neither a header nor an arbitrary origin supplied by a caller extends that set.

Before enabling space visibility changes on an existing database, run the [owner check](../src/engine/access/space-history.ts) on a frozen copy with the serving base. The local [catalog command](../scripts/engine-catalog.ts) runs it before upgrading. The one-time read checks historical references for noncanonical numeric Group versions and stops for reconciliation. New writes reject these aliases. The administrator's normal visibility check uses the revision primary key and the revision_references bitmap index, as confirmed by EXPLAIN on the isolated R83 clone. Avoid a history scan on each move.

R88 ran the preflight in a separate memory-limited process on the R83 disposable PostgreSQL 16 clone, with a read-only connection and parallel workers disabled. It checked 2,247,991 revisions in 118 seconds using the benchmark FHIR base and found no noncanonical numeric Group history addresses. A negative control detected a padded version retained only in an earlier revision. This check says nothing about another installation's data or whether every target is readable.

## R91 · Publication work while writers wait

The final count in the original 13→14 rehearsal planned a parallel sequential scan of the entire indexed_term table across both slots. PostgreSQL estimated 44.5 million rows. [The revised builder](../src/engine/generations/index.ts) accumulates verified terms during reconciliation, then counts old postings only for keys needing late replacement. A newly inserted key contributes zero old terms. A tombstone contributes zero new terms. The exclusive transaction still verifies current resource and head counts, catches late changes under the guard and publishes atomically. The staging and reconciliation callbacks run after each committed batch. No new callback holds the writer guard.

On a disposable PG16 placement build, a second full build over the imported sample agreed with independent verification before and after publication on 1,238 heads and 43,608 terms. With both slots present and analyzed, six paired reads of the final SQL statement in alternating order under the exclusive guard gave the following results.

| Count query | Median execution | PostgreSQL buffer hits plus reads |
| --- | ---: | ---: |
| Resource, head and term scans | 18.79 ms | 2,108 |
| Resource and head scans | 0.46 ms | 35 |

These times cover only the final count statement. They omit the head comparison, late writes, commit, deferred triggers, and application latency. The full-scale rehearsal below used the original implementation. Measure the whole pause separately before adopting a rollout window. Repeat the late change, rollback and interruption cases with `bash scripts/engine-check.sh --focus src/engine/generations/{catalog,resume,index}.test.ts`.

The archived capacity driver replay independently matched 5,400 scheduled operations. Two comment targets account for seven scheduled arrivals per backend at the original VM rates and seeds. The old VM state is unavailable. Keep the preflight and the per-comment trace on the next paired load run. A reproduction of a possible cause with a restricted Group does not establish the original cause.

### Full rehearsal on the original publication code

The isolated PostgreSQL copy switched from generation 13 to 14 at approximately 19:36 Central on December 15. The resumed process reported 2,206,961 heads and 22,779,212 terms after 6,104 seconds. That time excludes work before interruption. Repeating the upgrade returned no work, the previous generation remained available and the database occupied 33,679,064,087 bytes. Independent readback started after ANALYZE.

At the last poll before publication, the final transaction was 11.57 seconds old. The next poll observed the new generation 11.97 seconds after transaction start. This interval includes any lock acquisition time. No competing writer measured its own wait. PostgreSQL statement statistics recorded one execution of the three-count statement at 6,862.4 ms, with 24,401 shared buffer hits and 1,035,186 reads. Measure actual writer latency on the next rehearsal with the revised code.

## R92 · Verified catalog and competing writer

The isolated 13→14 run finished with all 2,206,961 heads, 22,779,212 terms and the original sum of current revision numbers (2,247,991). The independent verification agreed with the publication result. The entire resumed process took 6,681.9 seconds including the second no-op upgrade, ANALYZE and verification. This excludes the original interrupted attempt. The serving installations have separate release checks.

Run `bash scripts/engine-check.sh --publication 8192` for the [competing writer](../scripts/engine-publication-probe.ts). The probe uses a synthetic generation 13 marker with one missing period index, stages the current generation, then dispatches a real transaction as soon as the publisher acquires the exclusive guard. A third connection checks PostgreSQL's blocking PIDs. The test fails if the wait is not observed. It also checks the resulting version history and the old and current slots against independent verification.

On local PG16 with generation 15, 8,194 heads and 16,392 terms, one run took 3.10 ms median across five idle writes and 15.36 ms for the competing write. The latter retried SQLSTATE 40001 and committed exactly once. The time from observing the publisher acquire the guard to receiving COMMIT was 8.26 ms. This is a small synthetic sample without late changes. It establishes the behavior of a racing write. The actual full-corpus delay and multi-user capacity still require measurement.

The full 14→15 rehearsal started on the same isolated clone after verification. It uses a frozen copy of the integrated code and a concurrent preview transaction that exercises the write path and rolls back. The prior disposable R73 clone was archived to a compressed PostgreSQL dump and removed to make space. Archive listing, full SQL extraction to a sink and checksum verification passed. A restore into a new database remains a separate test.

### Pending rerun after R92

**Use separate comparisons for the two questions.** The [R83 VM arms](neon-paradedb-spike.md#r83--review-of-the-completed-experiment) used the native application on stock PostgreSQL and a separate ParadeDB lab build. The [mixed driver](../scripts/engine-capacity.ts) relies on native PostgreSQL transactions, scoped reads and a child application. It cannot run against HAPI. A local stock replay can check the comment path. Comparing application revisions requires the same database snapshot, seed, settings and preflight on both arms. Reproducing the original database comparison also requires the separate lab patch.

**Synthetic HAPI and native controls.** Run these locally once the host is idle. Use Docker with Compose supporting `!reset`, OpenSSL, Bun 1.4.4 and installed dependencies. Verify the images are local and the Compose overlay has no published ports. The [WGM pair](../scripts/engine-wgm-hapi/README.md) uses the same synthetic seed and protocol on each arm. Native needs free loopback port 18880. HAPI runs inside its own network with a 1 GiB Java heap limit and temporary Lucene storage. The [search comparison](engine-hapi-parity.md) uses its own two in-memory PostgreSQL data directories and a 768 MiB Java heap. Neither workload reproduces imported comment writes.

```bash
set -eu
umask 077
export DOCKER_CONTEXT=default
docker image inspect postgres:16-alpine hapiproject/hapi:v9.0.0-1 oven/bun:1.4.4-alpine --format '{{.RepoDigests}}'
WGM_PASSWORD=unused docker compose --env-file /dev/null -p stoke-capacity-check \
  -f deploy/docker-compose.yml -f scripts/engine-wgm-hapi/isolated.yml config
bun --no-env-file test scripts/engine-capacity-*.test.ts
out=$(mktemp -d)
echo "$out"
bash scripts/engine-check.sh --workspace --wgm pair >"$out/native.log" 2>&1
bash scripts/engine-wgm-hapi/run.sh pair >"$out/hapi.log" 2>&1
bash scripts/engine-diff/bench.sh parity --varied >"$out/search.log" 2>&1
```

Check for two verified drafts, one decision, matching expected and observed peer deliveries, no missed or divergent edits and clean shutdown. Alternate order on repeats. Use `community` on both WGM arms for 450 tabs after the pair passes.

**Imported comment replay.** Wait for verification of the generation and a tested restore. Prepare a fresh disposable copy for each run, preferably from before the synthetic comments were applied. Generation 14 occupied 33,679,064,087 bytes in the R91 rehearsal. Allow for the actual restored size plus WAL, temporary files and logs. A host with only 6 GiB free cannot accommodate another full copy of that size. Keep the import's visibility, references and participant lists unchanged. Never use the upgrade database as a load target.

Export `STOKE_CAPACITY_POSTGRES` with the isolated PG16 container name and `STOKE_CAPACITY_CLONE` with its private loopback DSN inside that container. Use a database named `journey_` plus 32 lowercase hexadecimal digits. The [wrapper](../scripts/engine-capacity-host.sh) requires `--network none` and an explicit CPU set. Match R83 with two shared CPUs, 1,280 MiB for PostgreSQL, 256 MiB shared buffers and 2 GiB for Bun. The clone needs the current schema and verified catalog, the reader role, imported outlines and histories, `pg_stat_statements` loaded and installed, and `track_io_timing=on` for `--io`. Reserve loopback port 18179 inside that namespace.

Set `stream=repeat` for the debugging control. On a separate fresh copy set `stream=varied` for the R83 schedule. Keep each run's private logs even on failure.

```bash
set -eu
umask 077
case "$stream" in
  repeat) rate=20; seed=274461; extra=(--repeat-arrivals) ;;
  varied) rate=40; seed=923747; extra=() ;;
  *) exit 2 ;;
esac
out=$(mktemp -d)
echo "$out"
status=0
STOKE_CAPACITY_SEED=$seed bash scripts/engine-capacity-host.sh "$rate" 30 \
  --contributions --sampled-writes --restart "${extra[@]}" --varied --threads --churn \
  --timing --search-mix --workspace-load --expand-search --issue-detail --io --trace-comments \
  >"$out/actions.jsonl" 2>"$out/timing.log" || status=$?
grep '"checkedCommentTasks"' "$out/timing.log"
jq -c 'select(.kind=="comment" and (.error or .j==221 or .j==788)) |
  {phase,j,readerSlot,commentTarget,error}' "$out/actions.jsonl"
bun --no-env-file scripts/engine-capacity-report.ts "$out/actions.jsonl" "$((rate * 30))" "$rate" "$out/timing.log"
exit "$status"
```

Require a successful preflight for 2,000 sampled Tasks and 400 readers. Compare `commentSampleSha256` across arms to detect a change in ordered Task IDs, even at equal counts. Both arms must use tracing because it adds a scoped read before timing. A reference failure invalidates the run. Preserve the diagnostic and investigate on the frozen copy. Do not resample, change grants or bypass the check.

| Stream | Expected comment | Reader | Sample index | Issue |
| --- | --- | ---: | ---: | --- |
| Repeated, 600 actions per window | Arrival 221 in all three windows | 233 | 1971 | FHIR-28018 |
| Varied, 1,200 actions per window | Restart arrival 788 | 324 | 440 | FHIR-28028 |

Compare `preflightVersion` and `involvedAtPreflight` for the selected targets. These fields describe the single snapshot before the first window. The [comment writer](../src/engine/service/comments.ts) updates the parent only when adding a participant. If the sender was already involved, a successful comment can skip the parent update. For evidence of that update, check a first successful write by an initially absent sender and the resulting Task participation. Later repeats can already include that sender. The archived failure is a target for investigation. A matching schedule cannot reconstruct the discarded VM's permissions or guarantee an HTTP 422.


## R103 · Generation 15 publication

A disposable PostgreSQL 16 copy completed 14→15 in 10,059.53 seconds. The independent index check finished at 10,649.30 seconds elapsed. Both counted 2,206,961 heads and 22,779,475 terms. Resource count and version sum were unchanged. Repeat upgrade was a no-op, the previous slot was retained and the database occupied 44,586,507,287 bytes. New fingerprint `6b1a9e211929487a840bdf45c7ea99f1bec7a72dbe14bd1f40ab7ccd9ecaa5bc`.

The publication guard through commit took 4,992.83 ms. A concurrent preview write waited and took 5,083.18 ms. Five idle previews took 4.89–5.86 ms. This measures a writer stall during index publication. It gives no estimate of normal search latency or user capacity.

Both live sites still use generation 5. The [offline route](../src/engine/generations/README.md#offline-migration-of-the-shipped-generation-5-release-to-15) passed a small archived-code PG16 test. Full-corpus space, downtime, restore and catch-up remain open.

## R105 · Woodear generation 5 backup

The [release-specific offline route](../src/engine/generations/release5.ts) starts with a read-only snapshot of the actual Woodear database on build `3074b58d6fae810d`. Its source definition begins `9edfaece`. This is a separate experiment from the 14→15 clone above.

| Stream | Rows | Bytes |
| --- | ---: | ---: |
| Resource heads | 2,201,154 | 284,985,705 |
| Revisions | 2,230,301 | 7,620,769,123 |
| Receipts | 0 | 0 |
| Outbox | 12 | 885 |

The database export finished after about seven minutes. The old attachment pass failed before completing the workspace manifest. Bun 1.4.4 readline treats U+2028 and U+2029 as record boundaries inside valid JSON. A separate byte scan matched all four SHA-256 digests, sizes and row counts and found 22 occurrences of these characters in the revision file. The [shared reader](../src/engine/archive/lines.ts) splits only on LF and rejects incomplete records. The corrected pass over the same snapshot completed in 55.45 seconds, with zero external objects. The shipping definition package and inventory were then sealed together. A [regression test](../src/engine/recovery/index.test.ts) restores both separators in a restricted Task alongside an external file.

The isolated PostgreSQL 16 restore started at 23:17 CST. It uses an empty database, a read-only source mount, no public network and no traffic. The [archive reader](../src/engine/archive/index.ts) processes up to 64 records or 2 MiB per batch, permitting an oversized individual record. It flushes deferred checks after 1,024 heads within one transaction. An injected failure after that boundary rolled back the fixture. The full run must complete index verification, space history checks, a second index readback and an independent backup matching all four original streams and the object inventory. Check that the two new delivery tables are empty. A successful snapshot restore would still leave changes since the snapshot to reconcile.

The first attempt slowed from 1.22 seconds for the second 1,024 Appointment heads to 9.03 seconds for heads 24,577–25,600. On a disposable PG16 replay of the first 7,168 appointments, `pg_stat_xact_user_tables` recorded 25,686,528 sequential tuple reads in `appointment_listing`, exactly the sum of all preceding rows for each insert. The deferred refresh deletes the old listing by key. A cached plan for an empty table scanned it repeatedly as the transaction filled it. Discouraging sequential scans alone failed to improve the timings.

Collecting [statistics as tables fill](../src/engine/archive/README.md#large-offline-restores) reduced those reads to 523,776, all in the first 1,024 heads. The other 6,144 used indexed lookups. The same check on 7,168 Communication heads saw the text listing use 6,144 indexed lookups after its first flush. Both sample runs intentionally rolled back. These counts measure listing reads during restore only.

Stopped the first full import after it reported 63,488 heads. The isolated database then had zero heads, revisions and terms. Started another empty database at 23:22 CST with the same authenticated backup and the statistics change. The [operator procedure](../src/engine/generations/README.md#offline-migration-of-the-shipped-generation-5-release-to-15) now uses the original database exporter, corrected object reader and original definition writer together. The release fixture includes Unicode separators, historical attachments and all six streams.

On the full archive, the same 25,600 Appointment heads between the progress reports at 1,024 and 26,624 took 122.924 seconds initially and 22.636 seconds after the change (5.43× faster). The batch ending at 25,600 took 9.03 and 0.98 seconds respectively. This is a single pair on the same host and source, excluding attachment scanning, startup, other resource types and verification. It measures restore throughput for this slice only.

## R106 · Catch-up and storage limits

The same generation 15 restore slowed again as the database grew beyond the 1 GiB buffer pool. With WAL and tables on one rotating disk, the batch ending at 59,392 took 1.32 seconds. At 148,480 the batch took 61.81 seconds. PostgreSQL reported WALWrite, WALSync and DataFileRead waits. Changing background write frequency alone did not recover sustained throughput. Paused that isolated writer. A separate PG16 run uses the same archive and code, 4 GiB shared buffers and a separate SSD for WAL. The data files remain on the rotating disk. Full page writes, synchronous commit and fsync are on. A space guard stops this isolated instance if the SSD has 4 GiB free or less. The new run changes several storage settings, so timing differences cannot be attributed to a single one.

The first SSD attempt hit the reserve while a separate legacy import check filled the local disk with Docker logs. We removed that temporary container, disabled log capture for the filtered extraction and verified that the stopped restore had zero heads, revisions and indexed terms. Both live metadata routes responded with HTTP 200 afterward. We compressed three earlier scratch exports after verifying they round-tripped byte for byte.

The replacement restore uses a fresh isolated database with the same pinned input. The first 148,480 heads took 322.80 seconds including initialization, down from 774.46. The last 1,024 of those took 13.72 seconds. Checkpoint sync alone took 47.82 seconds during the overlapping checkpoint. The import still slows as it proceeds. Elapsed times for a single batch do not establish sustained throughput, a cutover window or interactive capacity. The full archive comparison and index readback are pending.

The [catch-up procedure](../src/engine/generations/README.md#catching-up-an-isolated-generation-5-restore) compares a previously verified destination with a later authenticated export. It stages changed heads and intervening revisions, compares the destination with the original snapshot, then reprojects changed keys and verifies all portable streams in one transaction. The independent history and full index checks follow commit. The operator must still establish source identity, take a final writer fence, drain drafts, verify application state outside these streams and measure the full outage.

* The archived-generation fixture tests two edits to one Task, a scope move, resurrection, creation and deletion, a changed delivery queue, an interrupted transaction, lost response after commit and a rewritten timestamp. The resulting six stream digests match the later export.
* A four-stream fixture tests changes across cursor boundaries, a conflicting receipt and a missing middle version. Removing one reader from an authority Group revokes search, read and version-specific read of an unchanged Task. The remaining reader retains all three.
* [Comment contention](../src/engine/service/comment-contention.md) reproduced the R84 422 on both synthetic Tasks with hidden Group references. Six concurrent public-reference requests returned 201 with four unique comments. A separate race returned a saved 201 after a queued author's access changed. The fix returned 401 after deactivation and 404 after policy removal. The original VM is unavailable. Repeat on a disposable candidate with full mixed traffic before drawing a capacity conclusion.

## R116 · Building the exact-match index after the load

The full generation 5 restore was waiting on PostgreSQL data file reads during inserts into `indexed_term`. The destination and a second isolated source restore share a rotational disk. Both continued on their original software. The following measurements describe a **separate local experiment**, with no change to the running restore or live service.

For a reproducible sample, take the first 16,384 version 1 `Task/jira-fhir-` heads in the R108 combined head stream. Sort those keys in C order. Preserve each original Task body and scope in a four-stream database fixture, using the original `meta.lastUpdated` in UTC with six fractional digits for the recorded time. The receipt and outbox streams were empty. This sample exercises 634,952 terms on relatively dense Tasks. It omits the many Communications, Provenances, page revisions and objects of the full release.

All arms used fresh PostgreSQL 16 containers on memory-backed storage with 32 MiB shared buffers. Restore times include the initial logical verification, any index construction and commit. Each trial checked the index definitions before and after. The exploratory runs built the deferred indexes at the end of the transaction. The [integrated comparison](../src/engine/archive/README.md#building-the-exact-match-index-after-the-load) reversed the order and built the index after the last deferred trigger flush, before analysis and verification.

| Run in execution order | Restore seconds | Term index blocks read | WAL bytes | Term index bytes |
| --- | ---: | ---: | ---: | ---: |
| Exploration, original | 61.643 | 42,066 | 716,203,376 | 294,060,032 |
| Exploration, defer `exact_term` | 60.225 | 10,460 | 638,308,304 | 270,196,736 |
| Exploration, also defer `owner_terms` | 59.407 | 10,614 | 596,568,528 | 270,475,264 |
| Exploration, defer all eleven secondary indexes | 55.683 | 5,114 | 468,550,184 | 201,949,184 |
| Integrated, defer `exact_term` | 58.129 | 10,464 | 638,303,416 | 270,196,736 |
| Integrated, original | 59.334 | 42,049 | 716,220,712 | 294,060,032 |

PostgreSQL reported 75% fewer index blocks read, 11% less WAL and 8% less term index space for the integrated change. Elapsed time fell by 2% in this pair. The block counters measure reads into PostgreSQL buffers. OS caching and the cost of the sequential heap scan and temporary sort files matter on physical disks. The pairs do not establish a full restore duration, a production speedup or interactive request capacity.

Only the fresh offline generation 5 upgrade requests the deferred exact-match build. In the first run, `exact_term` accounted for 29,274 index reads and `owner_terms` for nine. Keep the per-key index during listing construction. The all-index result is worth testing on a mixed disk-backed workload before considering its extra heap scans. Each sparse partial index can scan the entire mixed table, and this particular sample favors Task indexes.

The PostgreSQL tests injected failures before construction and during verification. In both cases the original index identity, full term index definitions and empty destination returned together. On success the index identity changed and its definition remained the same. The tests verified search with different scopes, a complete second export and a separate migration from the pinned older application with private history, receipt, delivery and Binary state.

## R120 · Distinct meeting participants

Can a meeting run across twenty rooms with 450 separate accounts? Both local protocol runs finished the 72-second schedule. Each room had twenty followers and two or three active editors. The fifty editors produced 3,600 edits. Both runs delivered all 77,760 expected peer updates and verified all twenty final drafts. Neither reported retries, duplicate deliveries, missed ticks, divergent replicas, incomplete schedules or cleanup errors. Each opened 900 issue views, created and resolved four issues and opened 180 pages.

| Operation | Samples per run | [Stoke native](../scripts/engine-wgm-hapi/native-distinct.jsonl) p95 ms | [Stoke with HAPI](../scripts/engine-wgm-hapi/hapi-distinct.jsonl) p95 ms |
| --- | ---: | ---: | ---: |
| Join | 450 | 36 | 41 |
| Peer receives edit | 77,760 | 8 | 7 |
| Scheduled draft checkpoint | 140 | 53 | 91 |
| Issue filter | 20 | 19 | 130 |
| Issue view | 900 | 13 | 16 |
| Page open | 180 | 17 | 24 |
| Search palette | 90 | 26 | 155 |
| Space outline | 90 | 7 | 9 |

The [driver](../scripts/load-wgm.ts) checks distinct IDs before opening streams and logs the actual count on join. The earlier 450-tab community profile shares twenty followers across rooms and uses seventy accounts. Both profiles use a separate shared recorder for issue decisions. A decision is a workflow action on a new issue. This exercise does not cover ballot voting.

Both paths use Stoke's live collaboration service. HAPI stores public synthetic FHIR resources behind the proxy. It does not implement Stoke's native authorization model. The results cover the protocol path, excluding browser paint, WAN latency, restricted readers and full-corpus search. One run per engine on a shared host during two background migration jobs gives functional load evidence. The timing difference cannot be assigned to a specific database optimization. See [test setup](../scripts/engine-wgm-hapi/README.md) for JVM, container and network differences.

Run sequentially from the workspace root. The first two runs verified 3,888 peer deliveries, two drafts and one decision apiece. The second pair reversed the order. Require a zero exit and the expected counts in each log. Preserve the historic community profile for earlier comparisons.

```sh
bash scripts/engine-check.sh --workspace --wgm pair
bash scripts/engine-wgm-hapi/run.sh pair
bash scripts/engine-wgm-hapi/run.sh distinct
bash scripts/engine-check.sh --workspace --wgm distinct
```

## R121 · Archive consistency under a full scan

While exporting the restored generation 5 database, PostgreSQL 16 chose a nested loop for the original head check. A valid 2,201,154-resource database required an indexed current-version lookup and a second check for later versions per resource. The archived generation 5 code remains unchanged.

The new [generation 15 check](../src/engine/archive/index.ts) counts exact, deletion-consistent heads in one join and also requires zero versions above a head. The primary key on revision key and version guarantees each resource contributes at most one exact match. The query projects a Boolean tombstone before the join so large FHIR bodies stay out of temporary hash batches.

| Local synthetic PG16 check | With EXPLAIN ANALYZE | First timed run | Second timed run | Temporary blocks read |
| --- | ---: | ---: | ---: | ---: |
| Correlated later-version lookup | 540 ms | 497 ms | 491 ms | 0 |
| Narrow hash join | 145 ms | 128 ms | 126 ms | 936 |

The standalone comparison used 120,000 resource keys in unsorted MD5 order, 124,800 revisions, 640-byte synthetic bodies, a second revision on every 25th resource and a deleted head on every 53rd. Use a fresh PG16 database with 32 MiB shared buffers, 4 MiB work memory, no parallel query workers and memory-backed storage. Analyze first. Run the old and new statements with `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)`, then time new, old, old, new. The initial wider hash join read 5,713 temporary blocks on this fixture. The numbers measure the head check alone. Full backup wall time includes ordered revision export, attachments, hashing and storage contention.

The [archive tests](../src/engine/archive/index.test.ts) cover a newer revision than the recorded head, an inconsistent tombstone, a valid deletion and a correctly checksummed export pointing past its last revision. [Release recovery](../src/engine/generations/release5.test.ts) also retries an old generation 5 transaction with the generation 15 writer after another edit. The returned receipt must match and all portable streams must remain identical. Reusing the same key for different content must fail.

## R123 · Original schema readback

The PostgreSQL 16 generation 5 clone finished its original-schema backup. The four stream manifests matched, with 2,201,154 resources, 2,230,301 revisions, no receipts and 12 outbox rows. The full root digest, including the definition package and empty object inventory, matched the authenticated original `a10f71d682e486443584d2f0c16a9a53215ccd911cbfe11315b60814974eac1c`.

On this hard disk the ordered revision cursor used the primary key with a physical ordering correlation of about −0.39. The export advanced from 55.1 MB to 74.6 MB in 17 minutes 27 seconds. A temporary read-only cache on the isolated restore host held the heap, TOAST and index files in memory, with a stop condition on host memory and a one-hour limit. An initial pass released the pages on low headroom. With a second pass the export reached 7,620,769,123 bytes at 04:04:31 Central on December 16. Both runs occurred while the separate target import continued. This observation measures backup progress under changing disk contention. It is insufficient to estimate serving capacity or downtime. The application, PostgreSQL configuration and exported bytes were unchanged.

The earlier rehearsal now proceeds to five intervening writes on the isolated source. The [target check](#r106--catch-up-and-storage-limits) must also complete before the upgrade is considered verified.

## R124 · Later source snapshot

The isolated generation 5 clone accepted two issue edits, a comment, a private binary and its deletion. The second complete backup finished at 10:17 UTC on December 16. Its sealed inventory added two resource keys, five revisions, five receipts, five pending events and one historical object. [The issue comparison](community-full-rehearsal.md#r124--recovery-after-intervening-edits) independently scanned all 2,201,156 heads and 2,230,306 revisions of the later cut.

The generation 15 import reached 2,201,154 heads at 10:21 UTC after 16,852 seconds. It loaded the original 12 outbox rows and began index verification. Import completion does not establish a successful restore. Keep the original comparison, target catch-up and second comparison ordered. Verify receipt replay, deleted binary history and both intermediate and final issue text on the target.

## R126 · First comments and full readback

The R103 generation 15 lab already contained both participants on version 2 of the affected Tasks. A successful repeat there could miss the parent update entirely. The [first-comment replay](../scripts/engine-capacity-comments.md#replay-first-comments-on-the-original-task-versions) uses the R121 original Task bytes and public revision history from R103. The pinned issue export SHA-256 was `1a9c25b2edbaabc3f3a9674e43de0809749c6b11ca9359b63fa7c00b25beba5d`. The MD5-ordered key list hashed to `9d60c385d0e89a3ec2526fdb24330f9fd03af20cc3a3f0a36d6f35f0b2aac95e`.

Two extractions matched at 3,086 heads and 3,595 revisions. Both excluded the same 275 later Task revisions. Fixture SHA-256 `20b0531089f0033e0248e173e1bf385c08786e76704340583f647652c943dfe1`, ordered JSON sample SHA-256 `3c3084fafc21db865267cc7ff58ba693a472c05603456fca8bcc16e2861922ea`. The shared schedule agreed with the two archived schedules on all 5,400 ordinals, action kinds, reader slots and scheduled times.

| Source window | Previously failing arrival | Concurrent submissions | Parent revisions added | Receipts | Provenance | Errors |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Seed 274461, initial | 221, FHIR-28018 | 15 | 15 | 15 | 30 | 0 |
| Seed 923747, restart | 788, FHIR-28028 | 30 | 29 | 30 | 59 | 0 |

Both focused arrivals started at version 1 without the actor. One pair in the second burst shared the same actor and Task. It created two comments and one new participation. The isolated PG16 run used eight workflow connections and two listeners in one process. Both bursts passed again. Neither burst establishes the cause of the original VM failures.

A separate physical backup of the isolated R103 lab is in progress with SHA-256 verification. After verification and the placement trial, run the two full mixed schedules on independent database copies. Keep the existing involvement flags visible in the report. These developmental runs share a host and use external disk. They cannot establish capacity on the public demo.

The independent Woodear generation 5→15 readback completed after 18,797 seconds elapsed on the upgrade clock. It checked 2,201,154 resources, 2,230,301 versions and 22,723,033 terms. Compare the fresh export against the sealed source before catch-up, then compare with the later source including five intervening writes.

The first re-export database manifest matched the source digest and row count for each of the four streams, including 12 outbox entries and zero receipts. Both new event queue streams were empty. The independent archive reader must still confirm the bytes.

## R127 · Upgrade and application rollback

The sealed generation 5 Woodear source `a10f71d682e486443584d2f0c16a9a53215ccd911cbfe11315b60814974eac1c` completed the generation 15 restore and re-export in 19,652.593 seconds. The container exited with status 0, no restart and no memory kill. The [independent checker](../scripts/engine-upgrade-readback.md) finished at 11:11:48 UTC and verified the exported root `34c4ba19573651ba16d573855d197b770a80cc7d7ed67990d07e5e82771f39af`. It confirmed the four original streams, two empty delivery streams, 2,201,154 heads, 2,230,301 versions, no tombstones, no external objects and the logged 22,723,033 indexed terms. Catch-up started on the isolated destination at 11:12 UTC. It must still verify the five intervening writes and the later archive.

### Paired application packages

The [new release test](../scripts/engine-release-pair.sh) accepts a trusted matching generation 5 application package and its separately recorded digest. It creates disposable databases and runs both packaged demo entry points with synthetic users in an isolated Docker network. Run from a checkout with installed dependencies. The two packages must use the same Bun lockfile for this harness.

```sh
bash scripts/engine-release-pair.sh "$previous_tar" "$previous_sha256"
```

Tested the served `9cf07fcfbd5335df762b4dc1c6c588de7d82dba529c02c74a4ad9586accc3773` against local `9d81f865e8cc5bff755b636bb6411d7246dc958680e0e4202e3d5c63f20aeb78`. The [journey](../scripts/engine-release-pair.ts) edits a shared draft from two accounts on either side of a backup and deactivates one reader group. Both wrong worker/database combinations refused startup. The candidate served the preserved edits and applied the access change on direct read and search. A separately authorized reader kept access. With new writes still drained, the old package served the same state after rollback. Back on the candidate, the first review returned 409 and the latest review published successfully. Both authors, the draft, the new page and its original revision survived a process restart.

The rollback point ends when the candidate starts accepting writes. Reverting the application and database pointers after that point would lose changes. This test switches a single endpoint on a small fixture. It leaves the full-size catch-up, actual proxy switch, draining live editors and post-write recovery to the deployment rehearsal. The measured restore duration is offline preparation time. Even applying five subsequent writes currently involves full scans. Measure those separately before committing to a maintenance window.

## R128 · Recovery after accepting writes

The [packaged journey](../scripts/engine-release-pair.ts) now exercises both sides of the first candidate write. Run the R127 command with the current generation 5 archive and its independently recorded digest. The shipped build `a2ab83ef2d991c77ac0b60554f2c579f9fc0454d91baf92d87b7104a9c1013f4` and local candidate `c064a602bb66e15b4eb96994eca8df8798b041e37d10e330884bd00ff964e70d` passed on disposable PostgreSQL 16.

After publishing version 2, the test uploads a file and creates its DocumentReference through the running server. It then stops the worker, backs up the new database and recovers to a third empty database and independent object directory. A valid pre-publish backup fails the digest check. The intended backup passes, with matching index counts and a byte-identical root manifest on re-export. The recovered application serves both draft versions, the original and published page, Provenance, the file reference and exact bytes at both download URLs. The revoked reader stays excluded on direct read and search. A further edit and publication creates version 3 and a second provenance record. A separate selected-scope export fails whole-workspace recovery but remains usable for portable import.

[Operator procedure](../src/engine/recovery/README.md). The recovery point ends at the snapshot. Later writes still require independent capture or replay. This small example measures neither full-corpus recovery duration nor a live proxy switch. The [source comparison experiment](engine-cutover-delta.md) addresses only one part of the maintenance window. Keep the full archive comparison until change capture, target checks and abort behavior are proven together.

## R129 · Full catch-up and second comparison

The [five intervening changes](#r106--catch-up-and-storage-limits) on the isolated generation 5 Woodear copy survived the move to generation 15. After the original round trip, target catch-up began at 11:12 UTC on December 16. The index readback passed at 11:36 UTC with 2,201,156 heads and 22,723,038 terms. Target export finished at 11:43 UTC. The [independent comparison](../scripts/engine-upgrade-readback.ts) finished at 11:48 UTC.

| Checked item | Result |
| --- | --- |
| Later source inventory SHA-256 | `630d67ebc45a024397070760a0d91925a4c84533048ade2bfcfa008a66306d00` |
| Upgraded re-export SHA-256 | `99aba37295eacf8a16a90db71f7fc470f85b9737fc4ca7649cb87f704f12e2c2` |
| Compared content | 2,201,156 heads, 2,230,306 revisions, one deleted resource, one retained historical object, five receipts and 17 outbox rows |

The two inventories encode different generations. The comparison checks the authoritative records and object bytes. This exercised a fixed second snapshot on a closed network. A live switch still needs a final write drain and a verified recovery point. The timings include concurrent disk work and cannot predict site downtime.

## R130 · Draining the application before restart

The previous shutdown handler could flush analytics and exit while a draft save was still executing. The server now stops accepting requests, closes live editor streams, waits for accepted handlers including disconnected requests, and flushes counters before stopping the local database worker. See [request tracking](../src/serverDrain.ts) and the [release exercise](../scripts/engine-release-pair.ts).

The same generation 5 build `0dd6608ade3adfe3` is live on Woodear and stoke.exe.xyz. Only the application changed. On isolated PG16, `CHECK_PREVIOUS_DRAIN=1` tested that build and the generation 15 candidate `906922b2eec739d9`. Hold a real draft PUT behind a database lock with an open editor stream, send SIGTERM, verify that the listener closes, release the lock, require clean exit and restart. Both saved draft version 1 and left the page unpublished. Wrong generation, switch back, backup recovery and publication checks passed too.

For a planned change, stop the application with SIGTERM, allow handlers to finish, and check for a successful exit before taking the final snapshot or switching databases. A forced kill or a browser edit that has yet to reach the server falls outside that guarantee. A verified physical copy for the mixed workload finished at 12:01 UTC on December 16. Those runs still wait on the separate placement trial.

Both live sites passed the 390 and 1366 pixel journeys for search expansion, author and profile links, issue paging, Back, Forward and reload. One initial Woodear search exceeded the 20 second browser timeout. A later public sample showed a browser network change. The timeout remains unexplained. In a subsequent 12 fresh browser contexts first results appeared in 271–315 ms on Woodear and 880–964 ms on the public demo. These measurements describe a single client on warm services.

## R131 · Public source and package checks

The two sites continued to serve generation 5 package `0dd6608ade3adfe3`. The [operator command](../scripts/engine-backup-release5.ts) captured a read-only snapshot of stoke.exe.xyz with the deployed generation 5 exporter. The root digest is `04e4d468f79edc022188873de2685b34a15a4ae272ad25cf4c668cabf4e9b073`. The export finished at 12:28 UTC on 16 December in about five minutes. It records 2,201,185 heads, 2,230,374 revisions, 85 outbox rows, zero receipts and no detached objects. Copies are private. No writers were fenced. The public and Woodear workspaces have separate histories. Retain subsequent edits on each before switching.

The public host had about 21 GiB free before this 7.4 GiB export. A second populated database, its indexes, temporary space and WAL require separate capacity. Keep the current database serving while checking the proposed assignments offline. Budget space for a measured restore on a separate volume or target before scheduling a switch.

Local PG16 package `89f2e5748cd62848` passed the [signed administration check](../scripts/engine-release-admin.sh) and the previous/current pair with `CHECK_PREVIOUS_DRAIN=1`. The pair rejected mismatched generations, switched back after draining, recovered a pinned backup and exercised publication, assignment and orderly restart. The signed identities and records were synthetic. See the [mixed workload plan](stoke-delivery.md) for the separate capacity work.

## R142 · Fresh import and development copies

The first preview load put the 8.1 GiB staged input, PostgreSQL data and WAL on a single rotating disk. Six idle benchmark databases in a dedicated Docker volume had tied up 134 GiB on the SSD. After retiring that cluster, we restarted the same frozen PostgreSQL 16 restore on NVMe. We kept the same archive and index verification. The container memory limit also rose from 3 to 6 GiB, shared buffers from 512 to 1,536 MiB, WAL budget from 3 to 6 GiB and the checkpoint timeout from 5 to 15 minutes. These are comparisons between configurations.

| Current resources read | Original elapsed | SSD elapsed |
| ---: | ---: | ---: |
| 65,536 | 64.69 s | 56.54 s |
| 131,072 | 217.47 s | 111.30 s |
| 163,840 | 1,466.14 s | 339.05 s |

On the old run, 117 of 120 quarter-second samples during a slowdown showed file reads or file growth. The rotating disk was busy throughout a separate 12-second sample. On SSD, one of 107 observations of an active query in the first 30-second sample showed an I/O wait. Of the others, 45 were term insertion and 45 were deferred constraint and trigger processing. These samples cover different parts of the import. The main restore uses one connection and transaction. The rows are ordered by resource type. In particular the interval ending at 163,840 includes most of the 31,397 wiki pages. Extrapolating from one interval is unreliable.

### Cost of relationship checks

A disposable experiment used the first 16,384 Provenance, 8,192 QuestionnaireResponse, 2,048 Communication, 2,048 Task, 1,024 DocumentReference and 512 Composition keys and all their revisions in archive order. The resulting 30,208 resources had 32,842 revisions and 302,789 indexed terms. Each run used a fresh PostgreSQL 16 container on tmpfs with 256 MiB shared buffers while the full SSD restore ran. Both paths used the existing bulk exact-term index build, then independently re-extracted and compared search terms. The experimental loader deferred six foreign keys on the four core tables by recreating them with validation before commit and comparing definitions.

| Order | Current restore | Bulk foreign key validation |
| --- | ---: | ---: |
| Current first | 31.993 s | 26.374 s |
| Experiment first | 32.108 s | 27.321 s |

The experiment saved 15–18% on this slice. Retain current checks in the release. A separate bulk path needs full-size measurements and tests for broken input, schema metadata and transactional rollback before adoption.

PostgreSQL copied the verified sample in 0.293 s with `CREATE DATABASE ... TEMPLATE ... STRATEGY FILE_COPY`. The copy contained all 30,208 resources and 302,789 terms. This timing is for the RAM-backed sample only. Use [isolated trial copies](engine-preview-reset.md#reuse-a-verified-preview-for-development) for repeated development tests. The PostgreSQL transfer test verifies successful and failed jobs leave only the template.

On the same staged archive the SSD reached 753,664 current resources in 815.91 seconds compared with 5,180.45 seconds on the original host configuration. These times exclude the original placement and staging pass (1,047 seconds), which itself consumed previously converted FHIR. They are lower bounds on the cost of the old pipeline. See the [rebuild target](engine-preview-reset.md#ten-minute-rebuild-target).

The archive has 1,212,934 Provenance resources. Of these, 558,021 reference a Task and QuestionnaireResponse together, 396,476 reference a Task alone and 110,038 reference a Communication. Imported attribution is part of the history to preserve during optimization.

## R143 · Parallel offline import

[Run the comparison](engine-preview-reset.md#reproduce-the-comparison) with Bun 1.4.4, PostgreSQL 16 Alpine and Docker on the local NVMe host. The PostgreSQL container had a 2,300 MiB limit, 192 MiB shared buffers and 128 MiB maintenance work memory. The normal preview build was also using the host. Each pair is a single observation with the existing restore first, so cache warmth and load can affect the differences. Timings start at a local FHIR archive. Both paths validate revisions and independently extract and compare search terms. A separate comparison checks 22 aspects of database state.

| Input | Existing bulk restore | Five COPY workers | Comparison |
| --- | ---: | ---: | --- |
| 30,208 selected heads, 32,842 versions, 302,789 terms | 39.19 s | 16.77 s | Passed |
| 110,049 heads selected by hash, 119,467 versions, 1,127,203 terms | 142.58 s | 63.24 s | Failed on the page listing |
| Same 110,049 heads after fixing page author order | 151.05 s | 62.76 s | All 22 checks passed |

The larger trial used stride 20 across all resource types. It caught an unordered aggregate of page authors. The source bytes, ordered search terms and remaining tables matched. The revised listing uses term ordinal for author order in both incremental and bulk maintenance. A test checks order after ordinary writes and after rebuilding. The revised loader also groups intermediate WAL flushes and commits the final index synchronously.

The final run spent 1.68 s splitting the inputs, 36.89 s on concurrent COPY, 8.05 s analyzing and validating relationships, 6.55 s rebuilding listings and 9.58 s on overlapping index creation and readback. The extra 11.64 s for cross-database comparison is separate. The loader spent about 59% of its time in COPY, including extraction of terms, transfer, generated columns, remaining indexes and writes. Grouping WAL flushes produced no material gain between these two runs.

At this rate, a linear extrapolation to 2,201,745 heads gives about 21 minutes for the database stage alone. This is a scale check, not a measured duration or an end-to-end estimate. The host was also handling the full preview build. For a ten-minute database stage, one twentieth of the data would have to finish in about 30 seconds. A complete ten-minute rebuild allows even less unless additional work overlaps. Measure a full run on an otherwise idle SSD before selecting a release default.

### Timing boundary

The earlier staging run took 17 min 27 s before PostgreSQL. It used the previous storage configuration. Of that, 5 min 49 s went to replaying reviewed assignments and 5 min 51 s to sorting and writing the archive after the last unsorted input. That workflow already starts with prepared exports. A [clean ten-minute run](engine-preview-reset.md#ten-minute-rebuild-target) must include source conversion too. It needs to combine work during conversion, validation and loading to avoid repeatedly serializing the full data set.

For the source side, the [historical page benchmark](confluence-history.md) used 14,767 recovered versions. The warm single-worker conversion and hashing pass fell from 40.08 s to 26.72 s with identical output. In the parallel benchmark, one and two workers took 26.92 and 18.48 s and produced the same digest. The shared converter has the new traversal. Worker partitioning is confined to the benchmark. For Jira, all 542,193 text inputs from the 161,255 eligible issues matched in a paired markup comparison, with markup time falling from 4.44 s to 3.37 s. These checks omit live identity resolution, attachment delivery and a full replay of the source workflows.

## R144 · Full preview workload

On December 16, the driver ran against a **disposable restore** of the clean generation 15 preview for build `ef1580b24c8206b4`. The clone included 161,255 imported issues, 2,940 participants and 189 reviewed policies and appointments. The database ran on local SSD, PostgreSQL 16.16 in a 1,280 MiB container with 256 MiB shared buffers, on a Ryzen 5 3600 host with 12 logical CPUs. One application worker used the native engine. These figures represent local action times including response handling and readback. They exclude browser rendering and internet latency.

Use the [converted data procedure](engine-preview-reset.md#mixed-workload-on-converted-data) with seed 985. The driver loads the Community search capability flags from the same directory request as the application. Expanded discovery uses the same All mode and pinned result count as the UI. Earlier driver errors from missing capabilities and mismatched continuation parameters are excluded.

Each run scheduled 40 actions per second, with permission changes and search expansion enabled. After setup, repeats on this test copy checked the installed policies and reused the synthetic fixtures. The application started anew each time. The first run used a smaller pool during background analytics work. Pool size, cache warmth and competing I/O varied, so these observations do not isolate the effect of pool size.

| Run | Pool / searches | Actions | Failed | Median | p95 | p99 | Maximum |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Constrained diagnostic | 4 / 2 | 480 | 45 | — | — | — | — |
| Preview settings, warm database | 10 / 5 | 480 | 0 | 19 ms | 248 ms | 698 ms | 2,235 ms |
| One minute | 10 / 5 | 2,400 | 0 | 19 ms | 264 ms | 621 ms | 2,549 ms |
| After PostgreSQL restart | 10 / 5 | 1,200 | 0 | 20 ms | 197 ms | 492 ms | 2,329 ms |
| One minute with filing and comments | 10 / 5 | 2,400 | 0 | 22 ms | 225 ms | 555 ms | 2,430 ms |

The constrained run had 32 HTTP 503 responses and 13 incomplete discovery actions. In the first minute-long run 400 distinct simulated readers issued 229 distinct discovery queries and 120 thread queries. Three discovery actions and one comment thread exceeded two seconds. The restart leaves the host filesystem cache intact and the driver performs setup queries before timing. The results do not establish a concurrency ceiling or performance on the smaller public host.

With `--contributions --sampled-writes`, 30 FHIR filings including form population and readback took 93 ms median, 247 ms p95 and 334 ms maximum. All 60 comment actions succeeded on 39 discussions, with 67 ms median and 202 ms p95. The 30 page writes were separate. Discovery was still the slowest action by p95 at 604 ms. All test writes were isolated from both deployments.
