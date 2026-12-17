# Comparing Task search with HAPI

**The [concurrent comparison](#concurrent-varied-searches) verified all 432 responses.** The serial comparison verified 1,344 responses. Native median latency was lower in all eight live-policy comparisons, ranging from 7.9 to 16.5 ms versus 27.2 to 39.3 ms through the HAPI adapter. See the [R7 repeat](#r7-repeat) for the scope of this comparison. Earlier measurements on the larger corpus favored unrestricted HAPI on owner includes before Stoke changed how it retrieves included resources.

The [comparison driver](../scripts/engine-diff/parity.ts) measures the cost of returning the same first page to the same reader. Both databases receive identical FHIR R4 JSON. An independent calculation from the fixture checks the exact total, all 50 Task IDs in order, their statuses, descriptions, owners and security codes, and the set of included Practitioner IDs. A discrepancy fails the run.

## What the HAPI comparison proves

**Stoke computes the permissions on both paths.** In the policy trials, the [benchmark adapter](../scripts/engine-diff/parity.ts) resolves the test actor in Stoke’s own authority tables, finishes that transaction, then adds one `_security` filter to the Task request sent to HAPI. HAPI matches the supplied labels. The native reader resolves permissions and queries the resources in one PostgreSQL snapshot.

The timings compare the cost of delivering equivalent results for these fixtures. They do **not** establish equivalent authorization implementations. For example, a private comment on a public Task would require a separate visibility check during both reverse matching and inclusion. The thread fixture deliberately gives the comment and Task identical visibility. No adapter timing here covers a general HAPI enforcement layer.

## What each reader can see

The fixture contains 4,000 Tasks, 24 public Practitioners, two team roots, two Groups and two read policies. Each Task carries one security code. The native loader also assigns the corresponding storage scope. Half the Tasks are public. Alpha and Beta each have another quarter. The three active readers belong to both teams, Alpha only, or neither team. All included Practitioners are public so these searches exercise access filtering on the Tasks only.

| Path | How visibility is applied |
| --- | --- |
| HAPI raw | All Tasks, only for the reader who can see every Task. No access predicate. |
| HAPI labels | The driver supplies the reader's allowed codes as a single OR list in the standard FHIR `_security` parameter. |
| Native fixed | PostgreSQL row security enforces the same precomputed scope set. |
| Stoke adapter + HAPI | A test adapter runs Stoke's [reader resolution](../src/engine/service/index.ts) and forwards those scopes to HAPI as `_security`. |
| Native with policy | Stoke resolves the same reader from the same authority tables and enforces the grant in the transaction that reads the Tasks. |

The fixed paths compare search costs given an allowlist. The two policy paths include active Practitioner lookup and [Group and policy resolution](../src/engine/access/index.ts). Neither path verifies a credential. The adapter makes an extra HTTP hop and uses two database snapshots. This comparison works because the fixture is immutable. A real access layer must also handle concurrent revocations, visible reference targets, direct reads, paging, history and writes. A label parameter alone does not secure HAPI.

## Measurements

All 1,344 responses passed the checks in one local run on December 14, 2026. Each cell is **median / p95 in milliseconds**. The fixture uses one unique authored date per Task. Requested filters on status `requested`. Owner surname filters on `owner:Practitioner.family=Vale`. A plus sign indicates `_include=Task:owner`.

| Reader | Search | Matches | HAPI labels | Native fixed | Stoke adapter + HAPI | Native with policy |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| All | Newest | 4,000 | 29.0 / 65.8 | 12.8 / 22.1 | — | 13.3 / 21.4 |
| All | Requested | 2,400 | 33.4 / 61.4 | 11.4 / 16.3 | — | 12.0 / 19.9 |
| All | Requested + owners | 2,400 | 36.0 / 68.2 | 30.7 / 50.5 | — | 29.6 / 42.9 |
| All | Owner surname + owners | 1,335 | 32.7 / 43.4 | 31.4 / 45.2 | — | 28.8 / 44.7 |
| Alpha | Newest | 3,000 | 25.3 / 49.4 | 11.5 / 16.0 | 30.9 / 48.7 | 13.6 / 17.1 |
| Alpha | Requested | 1,800 | 31.3 / 41.0 | 7.7 / 11.6 | 30.8 / 67.2 | 9.8 / 15.5 |
| Alpha | Requested + owners | 1,800 | 33.2 / 56.7 | 27.8 / 39.2 | 40.1 / 67.2 | 26.6 / 41.6 |
| Alpha | Owner surname + owners | 1,001 | 30.9 / 74.0 | 22.1 / 33.7 | 30.7 / 73.9 | 26.2 / 37.8 |
| Public | Newest | 2,000 | 24.9 / 85.7 | 6.7 / 10.4 | 26.0 / 86.0 | 8.2 / 13.6 |
| Public | Requested | 1,200 | 22.8 / 95.8 | 6.6 / 9.2 | 26.3 / 81.4 | 8.2 / 11.0 |
| Public | Requested + owners | 1,200 | 27.5 / 55.4 | 22.0 / 30.2 | 30.8 / 59.8 | 19.6 / 29.9 |
| Public | Owner surname + owners | 668 | 32.6 / 73.6 | 19.6 / 29.2 | 39.5 / 77.0 | 22.5 / 29.5 |

For the reader with full visibility, the fourth variant was **HAPI raw** in place of the HAPI policy adapter. In table order, its median / p95 was 21.6 / 58.1, 20.8 / 53.6, 25.5 / 34.3 and 28.2 / 35.9 ms. Adding a label predicate that still allowed all Tasks increased the four observed medians by 4.5–12.6 ms.

The shared resolver took **1.37 ms median and 2.07 ms p95** across 480 timed invocations. This timer covers the reader and policy lookups after opening a transaction. It excludes row security, search, response assembly and network transit to the application. The fixture has only two policies and two small Groups. The [larger authority benchmark](../scripts/engine-access-bench.ts) exercises broader membership and concurrency.

In the Alpha case, including owners raised the native fixed median from 7.7 to 27.8 ms for the same 50 Tasks. This increase is larger than the observed grant lookup time. It includes fetching, serializing and transferring the extra resources. Independent samples can also yield a lower median with extra work, as in the Public reader’s status search with included owners. Use the resolver timer for the lookup cost.

## Resolving owners one page at a time

Stoke used to look up owners for every matching Task before returning the first page. A search for 50 open FHIR Tasks probed the term index 5,256 times on the imported corpus. PostgreSQL memoized the repeated owner reads, but the probes still dominated elapsed time.

For ordinary forward includes, [the reader](../src/engine/store.ts) now resolves references for just the current page. It saves the original PostgreSQL visibility boundary alongside the ordered match versions. If that boundary changes before the next page, the reader extracts references from the original source revisions and [looks up target revisions](../src/engine/search/includes.ts) visible at the original boundary. Each page runs under a fresh grant check and row security. Typed, reverse and iterative include graphs still pin all edges at the first read.

A separate local native comparison alternated the old and new handlers with a fresh engine per request and a warm PostgreSQL pool. Each pair returned the same total and ordered Bundle entries. The measurements include serialization and reading the full response in process. They exclude the HTTP network hop. These are warm medians in milliseconds. HAPI was not rerun for this follow-up.

| Search | Matches | Before | After |
| --- | ---: | ---: | ---: |
| Alpha, requested | 1,800 | 6.0 | 6.0 |
| Alpha, requested + owners | 1,800 | 21.1 | 7.9 |
| Alpha, owner surname + owners | 1,001 | 16.6 | 9.9 |
| FHIR, open + owners | 5,256 | 36.2 | 12.0 |
| BALLOT, open + owners | 65,135 | 299.3 | 63.9 |
| HTA, open + owners | 81 | 6.1 | 4.8 |
| Comments mentioning quorum + parent issues | 42 | 12.1 | 8.3 |

The Alpha rows use the synthetic fixture above with live policy resolution, two warm-ups and 13 observations. The remaining rows use the imported corpus with a fixed public grant, one warm-up and seven observations. The tracker cases add `_include=Task:owner` to the [tracker benchmark](../scripts/engine-tracker-bench.ts) first page. The comment search uses `Communication?_sort=-sent,_id&_count=50&_content=quorum&_include=Communication:part-of`. A client that reads every page still incurs reference lookups across all matches.

## Reproduction

Run from the repository root with Docker, OpenSSL, installed Stoke dependencies and the runner's images already present locally.

```sh
bash scripts/engine-diff/bench.sh parity
```

The [runner](../scripts/engine-diff/bench.sh) uses an internal Docker network without published ports, separate PostgreSQL 16 containers backed by memory, HAPI starter 9.0.0-1 and Bun 1.4.4. Each container has a one-CPU quota. HAPI uses a 768 MiB Java heap ceiling. Both databases run ANALYZE after loading. HAPI restarts before measurement. HAPI search reuse is disabled and Stoke starts each request with a fresh cursor store. Both retain warm database pools.

Each request asks for full resources, newest authored date first, 50 matches and an accurate total. The driver rotates reader, query and endpoint order with one request in flight. It measures elapsed HTTP time through the final body byte, before parsing and validation. Four warm-up rotations precede 24 measured rotations. The JSON lines report nearest-rank median and p95 in milliseconds. The p95 is the second slowest of 24 observations.

The serial run covers individual requests. Neither synthetic run measures browser rendering, history volume or Lucene. It complements the [imported-data measurements](engine-evidence.md), where the two backends had different histories and machine limits.

## R7 repeat

The December 14 local repeat used the same 4,030 records and driver after the include and policy changes. All 1,344 responses passed. The table reports median / p95 milliseconds over 24 measured observations per cell. The public reader here is a signed-in practitioner without a team grant. The live HAPI adapter resolves visibility in PostgreSQL and applies labels in a separate HAPI request, so the matching results establish static visibility parity only. Other isolated tests ran on the host at the same time. The shared resolver measured 2.29 ms median and 3.80 ms p95 over 480 samples.

| Reader | Query | Matches | Stoke adapter + HAPI | Native with policy |
| --- | --- | ---: | ---: | ---: |
| Alpha | Newest | 3,000 | 28.80 / 65.42 | 12.84 / 25.95 |
| Alpha | Requested | 1,800 | 34.26 / 75.83 | 9.74 / 12.80 |
| Alpha | Requested + owner | 1,800 | 39.30 / 73.15 | 13.17 / 17.26 |
| Alpha | Owner surname + owner | 1,001 | 34.14 / 84.23 | 16.47 / 24.54 |
| Public | Newest | 2,000 | 27.35 / 65.16 | 7.86 / 13.78 |
| Public | Requested | 1,200 | 27.22 / 75.43 | 8.28 / 12.48 |
| Public | Requested + owner | 1,200 | 31.69 / 73.37 | 10.87 / 15.38 |
| Public | Owner surname + owner | 668 | 33.29 / 55.65 | 14.22 / 22.56 |

## Concurrent varied searches

On December 14, R22 compared the paths with live policy resolution over the same 4,030-resource fixture. Run `bash scripts/engine-diff/bench.sh parity --varied`. The revised reader and HAPI adapter both used the updated PostgreSQL [policy lookup](../src/engine/access/members.sql).

Each client kept up to six searches in flight. All 24 practitioners took turns, including a manager, readers of one team and people who could only see public Tasks. The driver varied the lower and upper authored dates, sort direction, status, owner surname chain and owner includes. Each of 216 different search URLs ran once per endpoint. The driver independently derived the expected matches and checked totals, ordered first-page IDs, status, description, owner reference, security code and included owners. All 432 responses matched, including the first 24 per endpoint reserved for warmup.

| Run order after warmup | Requests | Median ms | p95 ms | Searches/s |
| --- | ---: | ---: | ---: | ---: |
| Stoke adapter + HAPI, series 1 | 96 | 438 | 607 | 13 |
| Native with policy, series 1 | 96 | 109 | 287 | 43 |
| Native with policy, series 2 | 96 | 111 | 225 | 42 |
| Stoke adapter + HAPI, series 2 | 96 | 311 | 412 | 17 |

Each container had a one-CPU quota. The HAPI path adds a forwarding hop from the adapter to the Java server and resolves the policy in a separate database transaction. Native reads select data and permissions in one snapshot. HAPI improved materially in series 2, so JVM warmup may still affect the measurements. Other isolated tests ran on the same host. These are short runs with six clients issuing their next search as soon as a previous one finishes. The data and rules stayed fixed. Use the [mixed workload](engine-capacity.md) for pressure from concurrent changes and queued arrivals.

## R38 · Finding and including comments

On December 15 the [live-policy driver](../scripts/engine-diff/parity.ts) loaded the same 8,073 resources into each engine. It added 4,043 Communications to the existing fixture. A Task had zero, one, two or seven comments from 24 public practitioners. Each comment had the same scope and security code as its single parent. The test selected among all 24 readers. The adapter applies HAPI's security predicate to the matching Tasks. A more restrictive child would require independent enforcement and falls outside this comparison.

Run `bash scripts/engine-diff/bench.sh parity --threads`. The harness uses disposable containers with a one-CPU limit each, PostgreSQL 16 and HAPI 9.0.0. It restarts HAPI after seeding, runs 24 warmup searches per engine, then runs two sets of 96 queries at six in flight. Each engine sees the same 216 unique searches. Each set varies date ranges, order, reader, requested includes and, on the reverse queries, sender. HAPI goes first in series 1 and last in series 2. All 432 responses passed independent checks of authorized totals, ordered Task IDs and selected fields, complete included IDs, comment parents, authors, text, status and security labels. Timings run through receipt of uncompressed bytes. The client also verifies responses before requesting more work.

| Operation | Stoke adapter + HAPI p95 ms, series 1 / 2 | Native p95 ms, series 1 / 2 |
| --- | ---: | ---: |
| Tasks with a comment by a specified sender | 591 / 401 | 184 / 185 |
| Tasks with all comments included | 996 / 796 | 482 / 394 |
| Sender filter with all comments included | 998 / 786 | 199 / 189 |
| Requested Tasks with owners and comments included | 1,096 / 790 | 315 / 423 |
| All operations | 1,008 / 790 | 396 / 392 |

Combined throughput was 10 / 13 searches per second through the HAPI adapter and 33 / 34 on the native path. Each operation has only 24 samples per series. The HAPI adapter has an extra forwarding hop and reads grants in a separate transaction. The fixture remains unchanged during reads. These numbers measure the application paths on the stated resource mix. They cannot establish the speed of Lucene versus PostgreSQL text search, mixed write behavior, or private child isolation.
