# Should Stoke replace HAPI?

**The public demo runs on the native engine.** HAPI remains the comparison backend. The strongest case for the engine is consistent access control over one relational query, including the count, sort, facets, next page and included people. The biggest remaining risk is the boundary between that reader and the rest of Stoke. The [mixed browser rehearsal](../scripts/engine-mixed.ts) now covers restricted issue search, account changes, delegated HTTP decisions, page trees, rendered agendas and Binary downloads. Several secondary operations still support public data only.

See the [independent Neon comparison](engine-comparison.md) for blinded search results, write costs and concurrency trade-offs.

## Tracker navigation on imported data

The [tracker comparison](../scripts/engine-tracker-bench.ts) alternates loopback HTTP requests for the first 50 open issues, ordered by modification date and ID with exact totals. Each cell is the median of three requests. Stoke starts each request with an empty hit cache and uses a warm connection pool. The driver checks that the native cursor and numbered page return identical totals and entries.

| Tracker | Open | HAPI | Native cursor | Native numbered page |
| --- | ---: | ---: | ---: | ---: |
| FHIR | 5,256 | 419 ms | 54 ms | 23 ms |
| Ballot submissions | 65,135 | 552 ms | 147 ms | 38 ms |
| CDA | 153 | 111 ms | 14 ms | 22 ms |
| HTA | 81 | 80 ms | 12 ms | 10 ms |

The native fixture has 334,638 public heads including 109,909 Communications. PostgreSQL has two CPUs, 256 MB shared buffers and memory-backed storage. The native reader applies row security with a fixed public grant. HAPI has a separate database with history, no equivalent CPU cap and no equivalent access layer. These results describe the local configurations.

The [Task listing](../src/engine/search/task-list.sql) records tracker targets, statuses, workgroups, specifications and the workbench sort values per Task and generation. The same write transaction updates it from final terms. It occupies 108 MiB including indexes, up from 100 MiB before workgroup and specification filtering.

## Site performance audit

Run the [browser audit](../scripts/engine-surface-audit.cjs) with Node against the loopback URL of a populated local rehearsal. Repeat with `--demo-user` and supply `--analytics` when a snapshot is installed. It measures document navigation through the first visible content marker plus two animation frames. Each navigation loads a document in the same browser context. PostgreSQL and the app may be warm. These timings include browser automation overhead and exclude late content. The directory marker covers the access screen by default. Use `--directory` with a configured, authorized directory to require a rendered listing.

| Journey | Current check | Further coverage needed |
| --- | --- | --- |
| Home, spaces, inbox | Recent issues, space list, signed-in inbox | Switch identity, notifications, read state |
| Wiki | FMG hierarchy, FHIR-I page, scoped minutes discovery | Expand branches, history, edit, paste, collaborative writes and attachments on the import |
| Issues | Lists, tracker switches, counts, workgroup, summary and details | Deep pagination, large exports, transition, comment and reopen latency |
| Calendar and forms | Agenda event, form list or empty state | Space scopes, series changes, attendance and submit latency |
| Ballots | Cycle link | Bulk signup, submission, follow and tally timing |
| Directory, analytics | Access screen, optional catalog | Unlocked directory, Parquet transfer, query and chart rendering |

For writes use an isolated writable fixture. The mixed workspace tests cover permissions and correctness separately. Keep failed requests and missing markers visible. Collect first visits and repeats separately, then vary user grants, scope, result size, concurrency and concurrent writes. Report high percentiles only after enough repetitions. A first result, complete results and a confirmed write are separate milestones.

The [navigation benchmark](../scripts/engine-navigation-bench.ts) with `--workbench` compiles four filters against the eight sortable columns plus priority followed by update time. The 36 independent first pages agreed on exact totals and ordered ID/version fingerprints before and after changing the plan. Local single observations for priority order include fetching 50 bodies.

| Scope | Total | Term join | Task listing |
| --- | ---: | ---: | ---: |
| Open | 71,331 | 1,316 ms | 111 ms |
| Open FHIR | 5,256 | 984 ms | 14 ms |
| FHIR Infrastructure | 9,860 | 126 ms | 71 ms |
| Open FHIR in FHIR Infrastructure | 1,048 | 993 ms | 54 ms |

Three repeats preserved every fingerprint. This first listing left the default workgroup order slower. The [field experiment](#postgresql-field-filters) below measures the subsequent fix. It took 74 ms before and 96–103 ms after, falling to 81 ms when run last. PostgreSQL used the term index and 9,860 keyed lookups. A covering index left the warm SQL time at roughly 47 ms and was discarded. On the local browser run tracker switches took 105–142 ms and status counts 82–127 ms including the repeat FHIR visit. A [distinct issue burst](../scripts/engine-room-bench.ts) with `--http --distinct` completed 450 simultaneous issue, comment and attachment-list reads with viewer resolution in 916 ms (894 ms p95 per three-request journey, no failures). This burst cannot establish sustained meeting capacity.

With `--titles` the harness samples twelve imported minutes titles, FHIR issue summaries and ballot submissions stratified by comma presence. All twelve pasted titles came first in their group. Five-word slices returned the source title in seven cases. In the five misses every top-ten title contained those words. An ambiguous fragment needs relevance review rather than a unique answer.

## Bitmap experiment for structured filters

Run `bun scripts/engine-bitmap-bench.ts` with the local imported fixture in `ENGINE_TEST_DB`. This adapts the sparse and dense postings idea from Neon's Bitmap-PG. It runs inside one read-only PostgreSQL snapshot as a public reader. Issue ordinals follow descending modification date with key tie-breaking. A field value uses a sorted list for rare matches and a bitset for common matches. The benchmark intersects those candidates with tracker or lifecycle masks. It checks exact totals and ordered keys and versions, including offsets and empty windows.

Across 161,196 Tasks, 100 workgroup and specification queries matched the ordinary engine plan. One run took 1.33 seconds to construct the in-memory projection. The process grew by 89 MiB during construction, including transient allocations. Filter and page selection took 0.039 ms median and 0.199 ms p95 after construction. The corresponding SQL calls took 6.44 and 28.32 ms, including the local database round trip. Neither path loads the selected issue bodies or renders the UI. These timings cannot predict the full request speedup.

The deployed reader still uses PostgreSQL. A persistent accelerator would have to verify the committed index generation and a change watermark in the same snapshot as authorization. Test edits that change sort positions, deletes, scope changes, account switches, concurrent writers and rebuilds. Fall back to the normal plan whenever freshness or visibility is uncertain. Keep position-sensitive text and phrase search separate from the structured-filter experiment.

## Text search in issue lists

The [navigation benchmark](../scripts/engine-navigation-bench.ts) with `--summary` checks exact totals and ordered IDs and versions against ordinary term searches. It disables result sharing. Both orders of the words SMART and FHIR must give the same issue and page results.

| Issue summary contains | Prior SQL | Revised SQL |
| --- | ---: | ---: |
| FHIR across all trackers | 686 ms | 204 ms |
| FHIR across open issues | 726 ms | 147 ms |
| FHIR in the open FHIR tracker | 628 ms | 50 ms |
| SMART | 18 ms | 20 ms |
| draft | 2 ms | 3 ms |
| a | 1,812 ms | 162 ms |

These are medians of three PostgreSQL executions with exact counts and the first 50 keys, before loading bodies. GIN handles selective matches. Broad matches and searches without a usable word trigram can use the folded summary on the Task listing. The summary comes from the singular Task.description projection. Small regressions on selective terms are worth watching.

Separate trigram indexes for page titles and issue summaries used 31 MB combined versus 30 MB together. Splitting them reduced the two-word page lookup from about 360 ms to 16–18 ms because the title query could skip all matching issue summaries. With both changes, the mixed search test below finished two consecutive batches in 689 ms and 573 ms.

## Status breakdowns

The [navigation benchmark](../scripts/engine-navigation-bench.ts) uses the dialog's query compiler over loopback HTTP for open BALDEF issues. It checks every displayed count against a separate drill-down. The first request took 8 ms and the median of three repeats took 3 ms on the local import. The database had already served other requests. The dialog removes the Open condition to offer every replacement status, including Closed.

For the in-process FHIR and HTA breakdown the median fell from 495 to 45 ms when the listing handled multiple tracker references. The result fingerprint stayed identical. The [browser exercise](../scripts/engine-workbench.cjs) holds a request, checks that status choices are actionable, returns HTTP 503 and verifies recovery via Retry on desktop and phone layouts.

## Concurrent reads

Run both [navigation](../scripts/engine-navigation-bench.ts) and [room](../scripts/engine-room-bench.ts) workloads with and without repeated searches. The local import has 334,638 current resources. PostgreSQL ran with two CPUs and memory-backed storage. These are simultaneous bursts against a warm database. Network latency, browser rendering, real writes and sustained throughput require separate measurements.

| 100 simultaneous lists, p95 | Public | Changing snapshot | Sharing disabled |
| --- | ---: | ---: | ---: |
| Four repeated open tracker lists | 265 ms | 290 ms | 473 ms |
| 100 different workgroup and specification filters | 1,020 ms | 927 ms | 888 ms |

Run navigation with `--burst` and again with `--burst --distinct`. Each concurrent response must match the corresponding serial total and ordered entries. The second workload uses the top 25 values of each field alone and combined with tracker or status predicates. It changes both reuse and query cost. The independent control narrows the public grant to exclude additional resources, bypassing sharing on this public fixture. The changing snapshot control allocates transaction IDs every 100 ms. Small differences between bursts can reflect measurement noise.

Use `--burst --varied` to sample the ten most frequent, five middle and ten least frequent values per field. It rotates seven sort orders across the resulting 100 searches. Each burst checks ordered entries and totals against the serial result for its own query. This tests contention and reuse. It does not replace the independent query conformance checks.

Run rooms with `--http --distinct --burst` for loopback HTTP including JSON parsing. Each reader opens an issue and then retrieves comments and attachment records. Three disjoint cohorts of 450 imported issues give 4,050 different searches. The benchmark checks issue identity and comment count. It also runs a synchronized workload with 20 heavily discussed issues. The fixture has no restricted policies and only 59 active accounts.

| 450 distinct opens, p95 | Always declare a cursor | Adaptive fetch, two runs |
| --- | ---: | ---: |
| Public | 1,356 ms | 762–771 ms |
| Independent grants | 1,387 ms | 622–675 ms |
| Resolving accounts on every read | 1,582 ms | 903–1,410 ms |

Each row repeats three SQL shapes with different bindings. This tests reuse of prepared plans without sharing search results. A bounded first query on every search made broad queries run twice. The adaptive strategy keeps large results streaming. A 9,844-match minutes search took 131–152 ms on warm repetitions compared with 243–265 ms when always probing. The first time a previously small shape overflows it can still pay for both executions.

### Mixed search and issue reads

The [contention benchmark](../scripts/engine-contention-bench.ts) launches 16 distinct sorted title and summary searches while opening a different issue every 30 ms for 24 intervals. Each interval reads both the Task and a search by identifier over loopback HTTP. Narrow grants disable result sharing. The test checks issue identity and stable search results across repetitions.

| Eight database connections, two runs of two bursts | Direct read p95 | Identifier p95 | All 16 searches finished |
| --- | ---: | ---: | ---: |
| Unrestricted search concurrency | 317–526 ms | 333–551 ms | 1.14–1.35 s |
| Four concurrent broad searches, streaming text scans | 24–50 ms | 38–50 ms | 1.09–1.22 s |

A smaller result for one term was a poor predictor for the next. Probing before streaming caused a second scan and sort for the broadest terms and raised first-burst time to 1.86–1.98 s with four slots. Text and boolean searches now skip that probe. These figures measure competition within one HTTP reader process and exclude network, rendering and write contention.

The [access benchmark](../scripts/engine-access-bench.ts) creates an isolated synthetic database with 450 active accounts and 50 restricted groups. Every reader belongs to one of these groups. A second pass adds a 4,000-person verified roster covering half the active accounts. Both passes check each reader's exact scopes. Switching from full ingress validation to the committed-revision parser reduced p95 from 1,116 to 476 ms in the first pass and from 2,323 to 756 ms in the second. Each measurement covers 450 simultaneous authorization transactions with eight database connections. It excludes the content search. Using the active Basic.code and Group.member indexes then reduced p95 to 253 ms and 451 ms respectively. Adding 500 unrelated authority records gave 399 ms with the index and 758 ms when every Basic was loaded. These are individual burst measurements and vary across runs. The resolver still verifies every candidate policy and matching group in the request snapshot.

For an existing database apply the temporal migration below, [private member projection](../src/engine/access/members.sql), [reference index](../src/engine/search/reference.sql), [discovery functions](../src/engine/search/indexed.sql) and Task listing before switching readers. Run as schema owner inside a transaction with writers stopped. For an existing listing, the [psql rebuild script](../scripts/engine-rebuild-task-list.sql) replaces the discovery functions and indexes and rebuilds the listing from all retained generations in one transaction. Allow disk space for the old and new copies. Fresh databases install the schema at initialization.

## Initial read investigation on two CPUs

The public demo runs the new engine. These measurements come from a separate local PostgreSQL 16 container capped at two CPUs, with memory-backed storage, 64 MB shared buffers and 224,729 public resource heads. The fixture has 161,196 Tasks, 31,397 Compositions and 26,694 Appointments. It omits prior versions. The local HAPI comparison has history and three additional Tasks. These results describe query costs, not VM capacity.

| Operation | Original engine | Updated engine | Local HAPI |
| --- | ---: | ---: | ---: |
| Eight recent issues | 1,039–1,056 ms | 7–16 ms | 440–677 ms |
| Cold agenda, December 14–27 | 1,632–2,121 ms | 214–257 ms | 118–151 ms |
| Open FHIR workbench, first 50 of 5,256 | 1,239–1,288 ms | No targeted change | 4,066 ms first, 420–601 ms warm |

Each range covers three local requests. The agenda recreates the store and loads 180 dated calls plus 872 candidate templates and sealed calls before final visibility and overlap checks. Recent activity now requests only eight matches without a total or continuation. The regular navigator still pays for a complete ordered snapshot. The eight entries matched the full search in order and version.

The [read benchmark](../scripts/engine-read-bench.ts) uses an all-public local fixture and compares the same SQL as owner and scoped reader, alternating order and discarding the first pair. Median query time across five measured pairs was 34.5 vs 34.8 ms for dated calls and 1,160 vs 1,243 ms for the workbench. The latter still touched 846,321 buffers. Check tracker and negative status selectivity before changing permissions or hardware. This comparison isolates PostgreSQL row policies. It does not measure the cost of computing grants for a signed-in user.

The temporal index used 22 MB. PostgreSQL maintains both UTC bounds with each indexed term, in the active or rebuilding generation. For an existing database, run `bun src/engine/search/temporal.ts` to emit the one-time migration and apply it in a single transaction as schema owner before upgrading the reader. The backfill locks the term table. Allow for index creation, WAL and table growth. Fresh databases install it automatically.

## Larger local import

The disk-backed PostgreSQL 16 fixture had two CPUs, a 1.25 GiB container memory limit, 2,201,143 resource heads, 2,230,289 revisions and 1,212,655 Provenance resources. The [navigation driver](../scripts/engine-navigation-bench.ts) checks actual ordered resource identifiers and versions. All 36 workbench cases matched the smaller 334,638-head fixture. In one run the 100 distinct filtered requests had p95 578 ms. The separate varied-sort run had p95 377 ms. The two runs have different selectivity and cache state.

* **Offline import.** On a separate synthetic fixture with 5,001 Tasks, a Group, a Practitioner and one wiki page, loading three chunks took 3.66 and 3.87 seconds with the ordinary deferred listing trigger. [Projecting each chunk together](../scripts/engine-public-load.sql) took 2.66 and 2.62 seconds. Timings exclude conversion, staging and verification. All four imports passed full term verification, yielded the expected page and contained 5,001 Task listings. This change only affects offline imports that previously used the ordinary trigger. Restores already rebuilding the whole listing separately keep that behavior.
* **Page trees.** The first FMG lookup previously processed all 31,397 pending Compositions in 11.3 seconds. The [one-time upgrade](../scripts/engine-tree.ts) took 15.6 seconds offline. Counts and digests of ordered outline payloads matched in all 46 spaces. The first scoped FMG read after migration took 19 ms for 717 rows. Three repeats took 11–13 ms. Migration warmed the database. The space lookup index used 248 KiB in addition to the indexed terms.
* **Sorting.** Adding priority, status and two dates to the open-Task index increased its size from 5,960 to 7,904 KiB. Across three alternating runs per configuration, median first-page latency for priority fell from 166 to 88 ms and status from 137 to 88 ms. Ordered IDs, versions and totals matched across all 36 cases in all six passes. Type still needed full rows. Its median rose from 118 to 472 ms in the same sequence after earlier sorts stopped warming the heap. In another warm run it was 147 ms. An additional 504 KiB index on the active generation reduced buffer visits but increased median time for the full matrix. It was discarded. A separate Chromium restart with the wider index reached priority results in 397 ms. The operating-system cache was uncontrolled.
* **History.** A target lookup for FHIR-45425 scanned a broad version index in 6.7 seconds. With [target ranges](../src/engine/search/reference.sql), the [scoped SQL benchmark](../scripts/engine-read-bench.ts) returned seven entries in 0.37 ms median after warmup. A missing target took 0.22 ms. This excludes resource hydration and browser rendering.
* **Browser.** One Chromium pass on the local copy took 212 ms for FMG pages, 253 ms for the December agenda, 230 ms for issue history, 110 ms to switch to HTA and 125 ms for BALDEF counts. Priority sorting on a fresh document took 1,446 ms and scoped minutes search took 930 ms. The second pass reached the same markers in 230 and 208 ms. The tests used a public grant, skipped the analytics snapshot and checked the directory access screen. The separate mixed-permission rehearsal exercises membership changes and revocation.
* **Search.** With `--titles`, 12 of 12 pasted titles ranked first within their group. Seven of the twelve five-word fragments returned the original on the first page. This measures recovery of a known item. Other hits may also be relevant.

### Finding recent minutes

[The Chromium audit](../scripts/engine-surface-audit.cjs) holds the comments request open on an all-space search for “minutes”. It checks that page dates descend across multiple spaces and stay in order after comments arrive. On a local app restart with a previously used database the page list appeared at 169 ms across seven spaces. This is first useful content. Other groups can still be loading. The audit now observes DOM markers each animation frame because locator polling added artificial delays to previous measurements.

* The general search still requests every applicable group. For “minutes” and “meeting minutes”, the page group orders title matches by meeting day, falling back to the source date. Personal relevance breaks same-day ties. The engine retrieves candidates by source date, so this does not guarantee finding an older page whose title identifies a more recent meeting.
* The GIN index now intersects a resource type and field with words. It grew from 116 to 119 MiB. For “minutes”, 182 Task narratives survived the index lookup, down from 19,699 mixed narratives. All 24 type and query combinations matched the old lookup by count and digest. Warm candidate selection for Tasks went from 66 to 4 ms. For Compositions it went from 74 to 118 ms. These are key lookups, separate from the ordered title search and browser measurements.
* For scoped page titles, PostgreSQL can check a much smaller set of author and subject matches. Ordered keys and versions agreed for 16 combinations of space, multiple spaces, title words and author. In back-to-back runs the repeated FMG “minutes” query fell from 309 to 46 ms, while FHIR Infrastructure rose from 23 to 73 ms. Popular scopes sometimes fill the original date-ordered prefix quickly. With cold storage under contention, even the scoped plan took over a second in some trials.

## Evidence against the [plan](stoke-engine.md)

Local evidence from 2026-12-14 uses synthetic resources. The [engine suite](../src/engine/README.md) passed 211 tests in 75.2 seconds and the workspace rehearsal passed in Chromium. These are separate from the longer timing runs.

| Gate | What ran | What it establishes |
| --- | --- | --- |
| Search | [Explicit visibility by example](../src/engine/oracle/visibility.json), six separately seeded databases, 22 queries | Scoped indexed searches match the physical subsets page by page. A separate evaluator checks IDs. [HAPI](../scripts/engine-diff/README.md) agreed on all 18 comparable searches, with three permutations within date ties. Four custom searches ran on Stoke alone. |
| Decisions | [Decision fixtures](../src/engine/decisions/README.md) and [scoped HTTP](../src/engine/service/index.test.ts) | Concurrent resolution, reopen, revote, authenticated retry, revoked grants and notification checks. Rejecting the final Provenance rolls back the Task, response, receipt and outbox. [Validation scope](../src/engine/wire/README.md) is narrower than full R4. |
| Everyday work | [Browser driver](../scripts/engine-browser.cjs), [workbench](../scripts/engine-workbench.cjs), [analytics](../src/engine/analytics/) | Two editors publish 20 quarters of shared minutes. Both remain attributed. A form-scoped agent records partial attendance while the draft stays unchanged. Publication pins the draft, schedule and response in Provenance. After a correction the original mark is retrievable by version and the mobile reader shows the live mark. The workbench verifies 29 ordered issues, paging, a bookmark, filters and counts. A [browser race](../scripts/engine-conflict.cjs) checks retained vote answers, explicit review after a 412 and exact retry after a lost acknowledgement. An [HTTP agent](../scripts/engine-agent.ts) discovers the forms, previews and submits a vote and retries it. The suite builds a public Parquet catalog. |
| Operations | [Scale run](../scripts/engine-scale.md), [operator recovery](../src/engine/recovery/README.md), [file tests](../src/engine/blobs/index.test.ts) | Rebuilt 1,091,716 terms with eight concurrent changes. Dropped the source and recovered 102,187 versions in 132 seconds. Independent term audit passed. A workgroup export restored three file objects across six revisions without unrelated resources, receipts or delivery state. Revoking access prevented a second export. Separate small fixtures exercise queues, deleted versions, checksums, interrupted copy and abandoned upload cleanup. |
| Adoption | [Roles](../src/engine/roles/README.md), [HAPI workload](../scripts/engine-wgm-hapi/README.md) and the [storage comparison](storage-decision.md) | These describe the trust boundary and baseline. The full local run verified all 20 final drafts. Comparative runs on equivalent hosts remain open. |

The [restart driver](../scripts/engine-workspace.ts) kills and relaunches the proxy after each acknowledged resolution, reopening and revote. Before any retry it reads back the committed version. Each retry preserves the exact Task, QuestionnaireResponse, Provenance and authorship chain. A renderer crash with an offline edit and a concurrent peer edit also recovered both changes exactly once. These tests keep the PostgreSQL process running.

## Concurrent work

The full 90-minute synthetic rehearsal at `dd2c87e` completed with 450 clients across 20 groups. Every replica agreed and all 20 final drafts were verified from storage. The driver reported 270,000 edits, 5,832,000 peer deliveries, no duplicates or missed pacing intervals, 10,780 checkpoints, 67,500 issue views, 300 resolutions and 13,500 page opens. Nine transport retries recovered. These are local protocol clients. The host also ran other workloads.

| Operation | Median | p95 | Maximum |
| --- | ---: | ---: | ---: |
| Peer edit | 3 ms | 17 ms | 1.86 s |
| Draft checkpoint | 60 ms | 234 ms | 6.12 s |
| Issue view | 3 ms | 35 ms | 2.88 s |
| Propose | 47 ms | 166 ms | 5.78 s |
| Resolve | 43 ms | 156 ms | 367 ms |
| Page open | 1 ms | 33 ms | 2.02 s |
| Search workload | 16 ms | 61 ms | 2.27 s |

The long tail warrants tracing. This run used the rehearsal search requests and predates the new masthead. It does not measure the vector experiment below.

The initial 90-minute workload at `d0b52d5` failed near minute 59. One draft save exhausted PostgreSQL serialization retries and returned HTTP 500. All 3,836,614 expected peer updates arrived, with 9 ms p95 latency. The 7,112 successful checkpoints took 96 ms at p95. All 20 rooms stopped early, so the run established neither schedule completion nor final durable state.

The [contention test](../src/engine/contention.test.ts) synchronizes 20 distinct minutes updates with revision-specific Provenance. The first reproduction failed 13 writes in one wave. A queue in one process failed under two pools. At `d9a385f` the engine takes a compatible table lock on an empty admission table before the first query in each serializable transaction. Retried commands request a self-exclusive lock that conflicts with ordinary writers across pools. It leaves readers alone. Under sustained conflicts this can trade write latency for successful completion. The two-pool test committed 2,000 saves across 100 synchronized waves in 19.6 seconds and verified every Provenance target. A separate [browser check](../scripts/engine-access-browser.cjs) sees a delegated decision on an open phone-width page and verifies that revoking committee membership clears the issue.

The [disk run](../scripts/engine-scale.disk.json) at `8547a3d` loaded 102,179 heads in 97 seconds. Rebuilding took 122 seconds, including eight changes during staging and a 184 ms final publication transaction. After dropping the source, restoring 102,187 versions took 132 seconds. Independent index reconciliation took 20 seconds. The synthetic fixture and host page cache limit extrapolation to a deployed workload.

During the public analytics scan, the extractor emitted 51,764 Tasks and 44,235 Compositions. The concurrent reader checked 72 pairs of requests over 6.95 seconds. Median point reads rose from 1.1 ms to 4 ms and median filtered searches rose from 78.8 ms to 90.6 ms. During extraction p95 was 7.5 ms and 106.5 ms respectively. This covers the source scan only. Parquet encoding and publication are separate costs.

## Long searches

A PostgreSQL test paged through 100,003 visible Practitioners out of 100,005, in order, across an edit to a later page. The original revision remained visible throughout. A separate cursor test reused one allocation across 3,000 positions with independent link expiry. Each continuation checks the current access fingerprint.

The [packing benchmark](../scripts/engine-hits-bench.ts) measures the in-process portion separately. For 100,000 Task keys, sequential IDs took 18 ms to pack into 589,202 bytes from 3,849,759 bytes of JSON. Hashed IDs took 62 ms and 3,662,517 bytes from 6,460,869. Decoding 50 positions took 1.2 ms and 0.94 ms at p95 over 500 windows respectively. These are payload sizes. PostgreSQL still sorts and streams every matching key before the first response. See the [limits](../src/engine/conformance/README.md) for includes, facets, union sorts and compressed snapshots.

## Time to read and search

The [HTTP benchmark](../scripts/engine-diff/bench.ts) seeded 2,003 resources per database and checked 492 responses. Times below are milliseconds, shown as first request / warm median / warm p95 over 40 subsequent requests. First request means first for that query after application startup. Database caches can already be warm. The development host was shared with the endurance run. The table is a comparison of these two endpoints on a small fixture.

| Request | HAPI | Stoke |
| --- | ---: | ---: |
| Minutes | 109 / 10 / 65 | 88 / 2.3 / 8.1 |
| Task | 8 / 5.4 / 60 | 1.4 / 1.5 / 2.2 |
| Latest 50, exact total | 362 / 85 / 153 | 31 / 14 / 20 |
| Status filter | 77 / 62 / 98 | 16 / 18 / 25 |
| Status and include owner | 108 / 30 / 82 | 34 / 30 / 47 |
| Owner family name and include owner | 41 / 25 / 46 | 43 / 31 / 51 |

HAPI had a lower median and p95 for the final join. Include-heavy workloads deserve their own budget. Large runs also show a cost for keeping two projection generations online. PostgreSQL used memory-backed storage. Neither experiment forecasts disk latency.

In one Chromium run at 1366 and 390 CSS pixels, eight workbench clicks took 24–56 ms to the next paint and 93–181 ms to a frame after the expected rows appeared. Chromium Event Timing rounds durations and may omit short events. The second measure includes two animation frames after the row assertion. These smoke measurements cover a small local workspace on a desktop CPU.

## Adoption and rollback

No production code has been retired. At `dd2c87e`, tracked TypeScript and SQL under `src/engine` account for 6,293 lines outside tests and 4,420 test lines. This includes fixtures and generators and excludes the scripts and generated JSON. The new maintenance responsibilities include R4 metadata, index migrations, authorization, delivery leases, file integrity and recovery. Count savings only after removing competing implementations of union search, facets and history paging.

Keep the isolated database disposable. To abandon the trial, stop the rehearsal process and discard its generated database and object directory. HAPI keeps serving the workspace. There is no live dual write. A future switch needs a rehearsed write freeze, verified final copy and a tested route back for every new write before reopening. Redirecting traffic alone after accepting new writes would lose work.

Before proposing adoption, exercise mixed-access browser and agent operations together, qualify profile and terminology checks, measure physical storage and concurrent export costs, and compare sustained workloads on equivalent hosts. Preserve the fixture JSON, HTTP expectations and recovery format as the starting contract for a Rust implementation. Review the authority decision with the project owner.

## Workspace discovery

See the [December 14 follow-up](engine-discovery.md) for the annual index fix, first-page issue and minutes review, stronger lexical baseline and approximate pgvector results. The earlier runs below use the original title window and passage ranking.

Generate a private snapshot with `bash scripts/engine-discovery/prepare.sh "$exports" "$out"` using the community exports directory and a fresh output path outside the repository. Run `bash scripts/engine-check.sh --discovery "$out"`. Supply [the rubric](../scripts/engine-discovery/review.md) to reviewers separately from the [retrieval inputs](../scripts/engine-discovery/queries.json). Only the reviewers see the jobs. Every input searches all three types. The measurements include engine searches, hydration and ranking, excluding transport and rendering.

The first review used 55,294 Tasks, 31,214 Compositions across 46 spaces and 25,822 Appointments. A reviewer scored each of four issue jobs 3/3, although the asynchronous exchange issue took six rows to find. Three minutes jobs scored 3/3. Finding the annual SDC index scored 1/3 because all ten page results were individual meetings. The separate call check scored 3/3. The results describe one reviewer and a small set of jobs. The simulated clock controls ranking and upcoming calls. Source edits can be later than that clock.

The first scoped plan read all 112,330 narratives before finding 27 candidates for a two-word Task query. Across ten warm rotations of eight searches, the complete page took 738 ms median and 967 ms p95. A GIN index with scoped key retrieval reduced that to **145 ms median and 275 ms p95**. All eight first pages were byte-identical. Both runs used transaction-local JIT disablement. These numbers are for the discovery harness. There is no equivalent HAPI measurement on this corpus yet.

PostgreSQL cannot push its text-match operator ahead of the row security barrier. The [key lookup](../src/engine/search/indexed.sql) is a fixed SQL function running with the migration owner's privileges. It returns only keys, checks scope, individual grants and active generation internally, excludes authority records and accepts only plain text or phrases. The caller still runs the resource search under row security. Review both checks together when changing visibility rules. The [generation tests](../src/engine/generations/index.test.ts) exercise the key function directly across grants, edits, rebuild and rollback.

### What semantic search might add

A local experiment used the AVX2 quantized ONNX version of sentence-transformers/all-MiniLM-L6-v2. Titles and overlapping passages of up to 126 tokens were embedded separately. The sample contained 300 random minutes pages plus pages picked for topic and date probes, 362 pages in total. A blind reviewer evaluated the pooled first ten passages from keyword, embedding and reciprocal rank fusion searches for three information needs. Each list kept one passage per document.

| Substantively useful passages among ten | BM25 | Embeddings | Combined |
| --- | ---: | ---: | ---: |
| Asynchronous processing | 3 | 6 | 6 |
| Removing personal identifiers from health data | 0 | 3 | 2 |
| Decisions when too few voting members attend | 1 | 0 | 1 |

This enriched small sample tests feasibility. Navigation needs different signals. Across 9,830 minutes titles, a date-specific FHIR-I query ranked the intended title 502nd by cosine similarity. Exact dates, workgroup aliases and issue keys should retain priority. Semantics belongs in discovery with a visible supporting passage. Saved filters, exports and counts must keep their exact membership.

The clipped minutes corpus yields 71,508 vectors or 105 MiB at 384 float32 components. A single local CPU thread encoded short queries in 2.9 ms median. A synthetic matrix scan at that size took 7.2 ms median excluding access checks, snippet retrieval and rendering. At 28 long passages per second an initial build takes roughly 42 minutes. Complete page bodies and concurrent VM workloads need separate measurement. A future index should track resource version and model digest, replace changed chunks asynchronously and exclude unauthorized or superseded passages before ranking.

### Exact retrieval across minutes

[Reproduce the passage experiment](../scripts/engine-discovery/passages.md). With 9,830 minutes documents from 41 spaces the clipped fixture produced 71,508 passages. The PostgreSQL table and indexes occupied 213 MiB. A blind reviewer graded 62 distinct excerpts across the pooled top tens. Counts below require a directly useful excerpt.

| Need | English full text | Cosine | Fusion |
| --- | ---: | ---: | ---: |
| Asynchronous processing | 0 | 4 | 2 |
| Removing personal identifiers | 0 | 1 | 0 |
| Decisions without quorum | 0 | 3 | 2 |

The broad OR lexical baseline was weak. Fusion diluted useful vector results. The combined scan took 466 ms median and 663 ms p95. Grouping scores before retrieving snippets and adding a GIN index reduced those times to 387 and 498 ms in another run with byte-identical output. Query vectors were precomputed. Neither timing is a VM capacity estimate. Authorization and version checks excluded the hidden and outdated exact matches. For navigation, the 2026 SDC index ranked third on lexical, outside thirty on cosine and fifth after fusion.

Full body tokenization of the approved 31,214 pages across 46 spaces counted 575,083 passages, including 189,651 for minutes. That implies about 842 MiB of float32 vectors before text, heap and indexes. Only the bounded minutes set was embedded. Keep exact identifiers, titles and dates in interactive discovery. Measure a stronger lexical baseline and more efficient retrieval on the same tasks before enabling semantic ordering in the live UI.

## Native boolean search

The [paired benchmark](../scripts/engine-filter-bench.ts) alternates two equivalent queries over 12,000 Tasks for 30 measured pairs after two warmups. On the shared development host, median / p95 milliseconds for two matches were 16.0 / 25.0 with branches and 15.7 / 25.1 with native filters. For 1,715 matches they were 25.4 / 30.5 and 22.9 / 29.5. This measures the engine call including parsing and hydration. It covers logical ID order and verifies exact totals and the first 20 IDs. The [workbench guide](../src/engine/workbench/README.md) describes remaining differences.

## Where the workspace can shrink

[StatusCounts](../client/issues/Issues.tsx) already requests a single scoped facet on the native backend. Keep the per-state fallback for backends without facets.

1. Let the [issue compiler](../src/query.ts) emit a grouped expression directly when every leaf has equivalent R4 semantics. Retain systems and use set negation for exclusions. Keep text search outside the expression when it applies to all branches. Keep the existing operation for mixed text alternatives, correlated child predicates and sorts that depend on the workbench comparator. Verify natural issue-key order, missing values, ties and continuation pages before moving these callers.
2. Put HAPI-specific page walking, count repair and branch merging behind its adapter. The engine already returns scoped totals, includes and pinned continuation links. Verify that directory, calendar, embedded blocks and page outlines all respect a grant change before removing the routing split in [the proxy](../server.ts).
3. Drive refreshes from the committed outbox. Test replay after disconnect and explicit refresh after bulk seed. Preserve the live editing protocol. Transfer tree serialization into the database only after cross-process move tests cover competing parents and permissions.

## PostgreSQL field filters

Run `bun scripts/engine-navigation-bench.ts --burst --distinct --workbench` on a local import. The workbench exercises nine sort orders across four filters. The burst starts 100 distinct first-page requests together, including combinations of actual workgroup or specification values with tracker or lifecycle filters. These are local observations on 161,196 public Tasks. The measurements include loading the selected resources.

| Query | Previous plan | Indexed listing |
| --- | ---: | ---: |
| FHIR Infrastructure, newest first | 105 ms | 28 ms |
| FHIR Infrastructure, priority | 68 ms | 23 ms |
| 100 distinct lists, normal p95 | 926 ms | 515 ms |
| 100 distinct lists, independent p95 | 919 ms | 485 ms |

After splitting the tracker plan described below, the same four measurements were 23, 23, 566 and 495 ms respectively. All 36 ordered workbench fingerprints matched the original run. These compare versions of the native engine on the same local fixture. They do not measure HAPI or the deployed demo.

The listing adds 8 MiB including indexes on this fixture. It stores both fields transactionally from the same indexed terms as ordinary search. A short singleton can use a B-tree. Repeated or oversized values share a fallback bucket and require an exact array check. Unqualified tokens, mixed systems and unsupported predicates still use ordinary terms. Rebuild an existing listing with [the migration](../scripts/engine-rebuild-task-list.sql) before running that compiler.

An initial regression illustrates why the entire matrix matters. For open FHIR issues by priority, PostgreSQL scanned 71,331 open rows and discarded 66,075. Splitting the single-tracker and multiple-tracker conditions into disjoint branches restored the tracker seek. Selection SQL fell from 40 to 8 ms warm. In a repeat with this fix the 100 distinct lists took 566 ms p95, or 495 ms with independent readers.

### Can one index serve arbitrary fields?

[The field experiment](../scripts/engine-field-bench.ts) gives each exact system and value pair an integer and indexes each Task's array of integers with PostgreSQL GIN. It uses built-in arrays, with no extension or JavaScript index. Within one public reader snapshot it checked the first 50 ordered keys and versions plus total against the engine on the 25 most frequent simple values per field. The temporary dictionary and projection took 39 MiB and 5.45 seconds to build for 62,197 distinct pairs across 159,898 Tasks.

| Field | Engine median / p95 ms | Temporary GIN median / p95 ms |
| --- | ---: | ---: |
| Organization | 6.44 / 19.32 | 1.23 / 2.84 |
| Raised in version | 7.90 / 40.17 | 1.62 / 3.92 |
| Specification | 1.56 / 4.10 | 1.01 / 2.49 |
| Workgroup | 2.81 / 7.05 | 2.01 / 6.12 |

The temporary table is already filtered to the reader. This is an optimistic estimate for key selection alone. A shared implementation must verify grant checks before exposing even dictionary entries, preserve generations and handle concurrent creation of previously unseen values. PostgreSQL can decline to use an array index under row security. Verify the actual reader plan, storage and write cost before replacing B-trees or ordinary terms.

### Navigation, chaining and response sizes on the public import

These are local measurements. PostgreSQL 16 had two CPUs, 1.25 GiB of memory and 64 MiB of shared buffers. The fixture includes 31,397 pages, 161,196 Tasks and 2.23 million revisions. Timings depend on cache state and concurrent work. Use separate runs to compare query selection, resource hydration and browser rendering.

* The [read benchmark](../scripts/engine-read-bench.ts) reports the median of five warm PostgreSQL executions after one warmup. It alternates owner and reader on an all-public fixture. Both set the same public grant for authorized key functions. Only the reader has table row security. This does not measure the cost of resolving group memberships or private allowlists.
* The [navigation benchmark](../scripts/engine-navigation-bench.ts) with `--burst --varied` checks ordered page fingerprints against sequential reads for 100 distinct filters and sorts. One run gave 282 ms median and 341 ms p95, 330 ms p95 while four transactions advanced the visibility horizon without editing data and 371 ms p95 for independent reads. These are simultaneous queries in the local harness. A hundred active browser sessions would generate a different mix of work.
* The [browser audit](../scripts/engine-surface-audit.cjs) reports completed requests at the first usable screen after a cold document navigation. Interception disables browser caching. `bytes` measures decoded fetch and XHR responses. `encodedTotal` includes the document, scripts, styles, fonts and API bodies after compression. `transfer` adds browser-reported header costs. Later requests, subscriptions and analytics downloads are outside this comparison.

| Selection | Owner ms | Reader ms | What changed |
| --- | ---: | ---: | --- |
| Owner name prefix | 3.85 | 5.17 | Resolve visible targets before probing exact and pinned edges |
| Same predicate inside `_filter` | 3.76 | 5.15 | Shared traversal |
| Commenter's name prefix | 14.96 | 17.05 | Two hops across 577 matching Tasks, with an accurate total |
| Summary contains asynchronous | 1.36 | 1.41 | Reuse the authorized trigram lookup |
| Summary contains patient | 20.72 | 18.48 | Same lookup, 2,340 hits |
| Summary contains minute or network | 53.35 | 81.05 | Boolean combination with an accurate total |
| Dated appointments | 1.82 | 2.15 | Bound both sides of the existing time index |

The earlier commenter and substring queries hit a 3.5 second statement timeout in the exploratory run. The two-week appointment query used to touch 67,383 buffers in 96.5 ms as reader. Its lower bound checked only the end of each value's precision interval. An Appointment start has at most one second of precision width, so we can constrain the indexed start and retain the exact overlap test. This reduced the work to 2,644 buffers with the same 180 calls. The service returned all 180 during startup in 103 ms and in 1 ms warm.

For deletes, apply [reference.sql](../src/engine/search/reference.sql) as owner when upgrading. The new expression index took 111 seconds and 77 MiB to build on this fixture. Schedule the build with writes paused or create the same index concurrently before migration. A two-key miss took 0.86 ms. A scan of current bodies had blocked writes for over a minute. A single array predicate with LIMIT 1 could still pick that scan. The lateral query gives each key an independent GIN lookup. Historical references are rechecked against current versions. In an isolated insert test of 1,200 wiki revision bodies averaging 28.7 KB, median insertion into an otherwise empty temporary table rose from 123 to 725 ms with the index, about 0.50 ms extra per body. This measures neither WAL nor complete resource writes.

| Browser route | Earlier encoded KB | Updated encoded KB |
| --- | ---: | ---: |
| Home | 512 | 336 |
| FMG pages | 523 | 346 |
| Wiki page | 506 | 470 |
| Calendar | 601 | 353 |
| Tracker | 552 | 375 |
| Issue | 505 | 437 |

Shared assets fell from 427 to 263 KB on Home. The editor and other route dependencies load when needed. A first visit to every screen can fetch more total JS due to chunk boundaries. On loopback, issue details were 9–18 ms slower in two paired trials. Under simulated 10 Mbps and 60 ms latency, one paired run improved from 873 to 822 ms. Account lists revalidate before reuse. Private membership data stays separate.

Discovery clients that negotiate bounded search version 3 can fetch one window plus a lookahead row with an offset. In a paired Chromium check of the same 20 ordered page links, page-body responses fell from 1,548,773 decoded bytes to 219,295 at offset zero and 346,347 at offset 40. Multiple branches still require union semantics. Global minutes rendered ten pages across seven spaces in 183 ms with the comments response deliberately held back.

**Experiments left out.** A separate packed text table duplicated 478 MiB of data. [Comparing two independent imports](../scripts/engine-layout-bench.ts) with and without sorting each 2,500-page batch by code, sequence and ordinal reduced a full 19,515-hit minutes lookup from 119 to 68 ms warm. The bounded first window stayed near 6 ms and individual term reads got slightly slower. We kept the existing layout. Forcing the whole Task listing through a scan for common narrative previews also lost to ordered probes.

The browser audit also accepts `--wave` to open every non-analytics surface at once, one fresh context per route. On the native rehearsal with `--demo-user`, 16 contexts rendered their ready markers between 1.36 and 1.84 seconds with no reported errors. The directory route exercised the access screen on this fixture. The tailnet directory with contacts was measured separately. The browsers share CPU, and the acting identity is the same across contexts.

### Negation and arbitrary fields

Neon's second workload exposed a particularly costly anti-join when excluding one tracker from open issues. In the local import `tracker:not=Basic/tracker-ballot&status:not=completed,cancelled` timed out at 3.5 seconds. Complementing the existing tracker predicate in the Task listing returned 6,196 matches in 73 ms on the first run and 42 ms on repeat. The same rule works for projected workgroup and specification fields. Missing values belong to the complement. Presence checks on projected fields use their array cardinality or the null state of the typed column. The [workbench tests](../src/engine/workbench/index.test.ts) compare these to ordinary terms across grants.

A stand-alone `field:missing=true` still takes around two seconds. The listing contains only two of 42 field systems on the fixture, so it cannot prove the absence of all fields. A separate covering B-tree on short field pairs used 125 MiB for 936,355 terms. It shortened a 32,646-hit search from 247 to 133 ms and barely changed the smaller organization searches. We removed the experiment. Forcing a hash join increased one narrow search from 2 to 72 ms.

## Multiuser rehearsal and query improvements

See [the scoped capacity rehearsal](engine-capacity.md) for the workload, [matched HAPI controls](engine-hapi-parity.md) for latency, and [search coverage](engine-search.md) for the current API.

The shared title trigram index now intersects resource type with text inside the authorized candidate lookup. Previously a form-title search could probe thousands of page keys before rejecting them. On the local imported database, five-call median milliseconds for Questionnaire queries changed from 118 to 13 for minutes, 49 to 22 for FHIR, 7 to 6 for SMART, 9 to 5 for publication and 155 to 59 for US. All ten form/page probes preserved the ordered first-page IDs. Page timings were mixed (10 to 11, 15 to 21, 17 to 23, 22 to 33, 174 to 170 respectively). A 50-action/s mixed workload produced p95 of 702 then 164 ms, but the repeat gave 185 then 270 ms. These runs do not establish an aggregate win. Apply search/indexed.sql before the new query compiler. The previous four-argument interface is retained for the bounded summary probe.

For private group evidence, three alternating 450-reader bursts with the 4,000-member roster gave baseline p95 of 436, 430 and 524 ms, compared to 273, 276 and 280 ms after narrowing direct members by version and person. The 50 small policies alone regressed from 291, 317 and 337 ms to 318, 372 and 357 ms. The measurements include queue time for eight database connections. Avoid caching a final grant across requests because membership can expire without a write.

### Bounded searches past the recent prefix

On a clone with more than 1,000 consecutive newly created pages without “minutes” in the title, the first 512 dates could no longer fill a page. In a recorded full plan the title function emitted 9,844 candidates. The engine performed type, status, category and sort lookups before returning 21 hits, touching 223,656 shared buffers. Sorting candidate dates first helped, but still fetched thousands of dates. A hashed membership check on an ordered date scan improved broad matches while forcing a no-match query to walk the whole date index.

The current bounded plan checks a scalar title or summary against each ordered key before fetching other fields. Each miss needs a single term probe. It can inspect up to 2,048 recent keys for ordinary previews, retaining the larger four-page budget for large counts. Other filters and resource visibility are checked before applying offset and limit. When the prefix cannot satisfy the request the complete search still runs in the same snapshot. This budget bounds speculative work. Older matches can still be expensive.

With the same imported data and five fresh engine instances per term, ordered IDs matched across nine probes. Median milliseconds changed from 298 to 39 for minutes, 188 to 54 for FHIR, 208 to 41 for US and 125 to 32 for FHIR plus Minutes. Sparse cases cost more, including 18 to 23 for a miss and 34 to 59 for publication. These are local measurements with database buffers shared. Run `bun scripts/engine-discovery/ordered.ts` with STOKE_CAPACITY_CLONE set to an idle local journey database to compare first-page IDs against unbounded searches and record new medians.

To test the prefix boundary, a second experiment inserted 5,000 synthetic pages with unrelated titles ahead of the previously measured pages. The new prefix alone still left “minutes” at 301 ms. The complete fallback now orders authorized text keys by their latest indexed date before testing the remaining predicates, preserving nulls last and a key tie-break. A lateral lookup stops the other checks when the requested page fills. Under the same gap, “minutes” went to 187 ms, FHIR from 163 to 106, Meeting from 184 to 103, publication from 39 to 29, and a miss from 18 to 17. SMART moved from 29 to 30. All nine ordered ID lists matched full searches. The broadest cases still pay for fetching and sorting every candidate date.

### Date-ordered page titles

The local clone includes 31,397 imported pages plus synthetic pages that push relevant titles far down the recent list. PostgreSQL found 9,844 visible titles for `minutes` and did 9,844 date probes to return 21 rows. A 39 MB covering date index still required the title scan and reduced the median from 182 to 137 ms. It was removed.

The [Composition listing](../src/engine/search/composition-list.sql) took 10 MB for 39,441 rows. PostgreSQL stores the lowercase scalar title and sort date with scope, version and generation slot. A deferred index-head trigger sees final terms at commit. The active slot and reader policies constrain the listing, and the query checks the visible current resource version with every remaining predicate before applying the limit. Scope, graph, narrative and full-result searches retain the candidate plans. The [offline upgrade](../scripts/engine-tree.ts) also installs and backfills this table on existing generation 5 databases. Apply it as owner before switching readers. Fresh installations include it.

Run `bun scripts/engine-discovery/ordered.ts` with the local capacity clone. Each measurement uses five fresh engine instances and asserts the same ordered first page as the unbounded query. In milliseconds, medians with the reduced prefix and then with the listing were 182 to 31 for minutes, 90 to 30 for FHIR, 198 to 20 for US, 85 to 14 for FHIR Minutes, 100 to 18 for Meeting, 45 to 15 for 2026 and 30 to 17 for publication. SMART increased from 19 to 23 and the absent title from 11 to 23. Rare misses can scan the whole compact relation. Measure that cost again as the corpus grows.
