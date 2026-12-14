# Should Stoke replace HAPI?

**Continue development and keep HAPI authoritative.** The strongest case for the engine is consistent access control over one relational query, including the count, sort, facets, next page and included people. The biggest remaining risk is the boundary between that reader and the rest of Stoke. The [mixed browser rehearsal](../scripts/engine-mixed.ts) now covers restricted issue search, account changes, delegated HTTP decisions, page trees, rendered agendas and Binary downloads. Several secondary operations still support public data only.

## Evidence against the [plan](stoke-engine.md)

Local evidence from 2026-12-14 uses synthetic resources. At `ed7e013` the [engine suite](../src/engine/README.md) passed 194 tests and the workspace rehearsal passed in Chromium. These are separate from the longer timing runs.

| Gate | What ran | What it establishes |
| --- | --- | --- |
| Search | [Explicit visibility by example](../src/engine/oracle/visibility.json), six separately seeded databases, 22 queries | Scoped indexed searches match the physical subsets page by page. A separate evaluator checks IDs. [HAPI](../scripts/engine-diff/README.md) agreed on all 18 comparable searches, with three permutations within date ties. Four custom searches ran on Stoke alone. |
| Decisions | [Decision fixtures](../src/engine/decisions/README.md) and [scoped HTTP](../src/engine/service/index.test.ts) | Concurrent resolution, reopen, revote, authenticated retry, revoked grants and notification checks. Rejecting the final Provenance rolls back the Task, response, receipt and outbox. [Validation scope](../src/engine/wire/README.md) is narrower than full R4. |
| Everyday work | [Browser driver](../scripts/engine-browser.cjs), [workbench](../scripts/engine-workbench.cjs), [analytics](../src/engine/analytics/) | Two editors publish 20 quarters of shared minutes. Both remain attributed. The mobile reader shows all quarters. The workbench verifies 29 ordered issues, paging, a bookmark, filters and counts. The suite builds a public Parquet catalog. |
| Operations | [Scale run](../scripts/engine-scale.md), [operator recovery](../src/engine/recovery/README.md), [file tests](../src/engine/blobs/index.test.ts) | Rebuilt 1,091,716 terms with eight concurrent changes. Dropped the source and recovered 102,187 versions in 130 seconds. Independent term audit passed. Separate small fixtures exercise queues, deleted versions, checksums, interrupted copy and abandoned upload cleanup. |
| Adoption | [Roles](../src/engine/roles/README.md), [HAPI workload](../scripts/engine-wgm-hapi/README.md) and the [storage comparison](storage-decision.md) | These describe the trust boundary and baseline. A full rehearsal still needs final replica and durable checkpoint verification. |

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

No production code has been retired. At `ed7e013`, tracked TypeScript and SQL under `src/engine` account for 5,773 lines outside tests and 4,104 test lines. This includes fixtures and generators and excludes the scripts and generated JSON. The new maintenance responsibilities include R4 metadata, index migrations, authorization, delivery leases, file integrity and recovery. Count savings only after removing competing implementations of union search, facets and history paging.

Keep the isolated database disposable. To abandon the trial, stop the rehearsal process and discard its generated database and object directory. HAPI keeps serving the workspace. There is no live dual write. A future switch needs a rehearsed write freeze, verified final copy and a tested route back for every new write before reopening. Redirecting traffic alone after accepting new writes would lose work.

Before proposing adoption, exercise mixed-access browser and agent operations together, qualify profile and terminology checks, measure physical storage and concurrent export costs, and compare sustained workloads on equivalent hosts. Preserve the fixture JSON, HTTP expectations and recovery format as the starting contract for a Rust implementation. Review the authority decision with the project owner.
