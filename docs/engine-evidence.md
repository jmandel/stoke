# Should Stoke replace HAPI?

**Continue development and keep HAPI authoritative.** The strongest case for the engine is consistent access control over one relational query, including the count, sort, facets, next page and included people. The biggest remaining risk is the boundary between that reader and the rest of Stoke. The [mixed browser rehearsal](../scripts/engine-mixed.ts) now covers restricted issue search, account changes, delegated HTTP decisions, page trees, rendered agendas and Binary downloads. Several secondary operations still support public data only.

## Evidence against the [plan](stoke-engine.md)

Local evidence from 2026-12-14 uses synthetic resources. At `d9a385f` the [engine suite](../src/engine/README.md) passed 200 tests in 46.5 seconds and the workspace rehearsal passed in Chromium. These are separate from the longer timing runs.

| Gate | What ran | What it establishes |
| --- | --- | --- |
| Search | [Explicit visibility by example](../src/engine/oracle/visibility.json), six separately seeded databases, 22 queries | Scoped indexed searches match the physical subsets page by page. A separate evaluator checks IDs. [HAPI](../scripts/engine-diff/README.md) agreed on all 18 comparable searches, with three permutations within date ties. Four custom searches ran on Stoke alone. |
| Decisions | [Decision fixtures](../src/engine/decisions/README.md) and [scoped HTTP](../src/engine/service/index.test.ts) | Concurrent resolution, reopen, revote, authenticated retry, revoked grants and notification checks. Rejecting the final Provenance rolls back the Task, response, receipt and outbox. [Validation scope](../src/engine/wire/README.md) is narrower than full R4. |
| Everyday work | [Browser driver](../scripts/engine-browser.cjs), [workbench](../scripts/engine-workbench.cjs), [analytics](../src/engine/analytics/) | Two editors publish 20 quarters of shared minutes. Both remain attributed. A form-scoped agent records partial attendance while the draft stays unchanged. Publication pins the draft, schedule and response in Provenance. After a correction the original mark is retrievable by version and the mobile reader shows the live mark. The workbench verifies 29 ordered issues, paging, a bookmark, filters and counts. A [browser race](../scripts/engine-conflict.cjs) checks retained vote answers, explicit review after a 412 and exact retry after a lost acknowledgement. An [HTTP agent](../scripts/engine-agent.ts) discovers the forms, previews and submits a vote and retries it. The suite builds a public Parquet catalog. |
| Operations | [Scale run](../scripts/engine-scale.md), [operator recovery](../src/engine/recovery/README.md), [file tests](../src/engine/blobs/index.test.ts) | Rebuilt 1,091,716 terms with eight concurrent changes. Dropped the source and recovered 102,187 versions in 132 seconds. Independent term audit passed. A workgroup export restored three file objects across six revisions without unrelated resources, receipts or delivery state. Revoking access prevented a second export. Separate small fixtures exercise queues, deleted versions, checksums, interrupted copy and abandoned upload cleanup. |
| Adoption | [Roles](../src/engine/roles/README.md), [HAPI workload](../scripts/engine-wgm-hapi/README.md) and the [storage comparison](storage-decision.md) | These describe the trust boundary and baseline. A full rehearsal still needs final replica and durable checkpoint verification. |

## Concurrent work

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

Generate a private snapshot with `bash scripts/engine-discovery/prepare.sh "$exports" "$out"` using the community exports directory and a fresh output path outside the repository. Run `bash scripts/engine-check.sh --discovery "$out"`. Supply [the rubric](../scripts/engine-discovery/review.md) to reviewers separately from the [retrieval inputs](../scripts/engine-discovery/queries.json). Only the reviewers see the jobs. Every input searches all three types. The measurements include engine searches, hydration and ranking, excluding transport and rendering.

The first review used 55,294 Tasks, 31,214 Compositions across 46 spaces and 25,822 Appointments. A reviewer scored each of four issue jobs 3/3, although the asynchronous exchange issue took six rows to find. Three minutes jobs scored 3/3. Finding the annual SDC index scored 1/3 because all ten page results were individual meetings. The separate call check scored 3/3. The results describe one reviewer and a small set of jobs. The simulated clock controls ranking and upcoming calls. Source edits can be later than that clock.

The first scoped plan read all 112,330 narratives before finding 27 candidates for a two-word Task query. Across ten warm rotations of eight searches, the complete page took 738 ms median and 967 ms p95. A GIN index with scoped key retrieval reduced that to **145 ms median and 275 ms p95**. All eight first pages were byte-identical. Both runs used transaction-local JIT disablement. These numbers are for the discovery harness. There is no equivalent HAPI measurement on this corpus yet.

PostgreSQL cannot push its text-match operator ahead of the row security barrier. The [key lookup](../src/engine/generations/install.sql) is a fixed SQL function running with the migration owner's privileges. It returns only keys, checks scope, individual grants and active generation internally, excludes authority records and accepts only plain text or phrases. The caller still runs the resource search under row security. Review both checks together when changing visibility rules. The [generation tests](../src/engine/generations/index.test.ts) exercise the key function directly across grants, edits, rebuild and rollback.

### What semantic search might add

A local experiment used the AVX2 quantized ONNX version of sentence-transformers/all-MiniLM-L6-v2. Titles and overlapping passages of up to 126 tokens were embedded separately. The sample contained 300 random minutes pages plus pages picked for topic and date probes, 362 pages in total. A blind reviewer evaluated the pooled first ten passages from keyword, embedding and reciprocal rank fusion searches for three information needs. Each list kept one passage per document.

| Substantively useful passages among ten | BM25 | Embeddings | Combined |
| --- | ---: | ---: | ---: |
| Asynchronous processing | 3 | 6 | 6 |
| Removing personal identifiers from health data | 0 | 3 | 2 |
| Decisions when too few voting members attend | 1 | 0 | 1 |

This enriched small sample tests feasibility. Navigation needs different signals. Across 9,830 minutes titles, a date-specific FHIR-I query ranked the intended title 502nd by cosine similarity. Exact dates, workgroup aliases and issue keys should retain priority. Semantics belongs in discovery with a visible supporting passage. Saved filters, exports and counts must keep their exact membership.

The clipped minutes corpus yields 71,508 vectors or 105 MiB at 384 float32 components. A single local CPU thread encoded short queries in 2.9 ms median. A synthetic matrix scan at that size took 7.2 ms median excluding access checks, snippet retrieval and rendering. At 28 long passages per second an initial build takes roughly 42 minutes. Complete page bodies and concurrent VM workloads need separate measurement. A future index should track resource version and model digest, replace changed chunks asynchronously and exclude unauthorized or superseded passages before ranking.

## Native boolean search

The [paired benchmark](../scripts/engine-filter-bench.ts) alternates two equivalent queries over 12,000 Tasks for 30 measured pairs after two warmups. On the shared development host, median / p95 milliseconds for two matches were 16.0 / 25.0 with branches and 15.7 / 25.1 with native filters. For 1,715 matches they were 25.4 / 30.5 and 22.9 / 29.5. This measures the engine call including parsing and hydration. It covers logical ID order and verifies exact totals and the first 20 IDs. The [workbench guide](../src/engine/workbench/README.md) describes remaining differences.

## Where the workspace can shrink

1. Replace the per-state requests in [StatusCounts](../client/issues/Issues.tsx) with one scoped facet request over the query with its top-level status filters removed. Reconstruct zero-count choices from the workflow and check the coding system on each bucket. Compare nested boolean expressions and restricted trackers against the existing counts.
2. Let the [issue compiler](../src/query.ts) emit a grouped expression directly when every leaf has equivalent R4 semantics. Retain systems and use set negation for exclusions. Keep text search outside the expression when it applies to all branches. Keep the existing operation for mixed text alternatives, correlated child predicates and sorts that depend on the workbench comparator. Verify natural issue-key order, missing values, ties and continuation pages before moving these callers.
3. Put HAPI-specific page walking, count repair and branch merging behind its adapter. The engine already returns scoped totals, includes and pinned continuation links. Verify that directory, calendar, embedded blocks and page outlines all respect a grant change before removing the routing split in [the proxy](../server.ts).
4. Drive refreshes from the committed outbox. Test replay after disconnect and explicit refresh after bulk seed. Preserve the live editing protocol. Transfer tree serialization into the database only after cross-process move tests cover competing parents and permissions.
