# Compare Stoke searches with HAPI

Run `bash scripts/engine-diff/run.sh` from the checkout with Docker, OpenSSL and Bun. The script starts the [pinned HAPI image](../../deploy/docker-compose.yml) on an internal network and two disposable PostgreSQL 16 databases. The engine's database uses a random loopback port and generated password. HAPI has no host port. The script removes the containers and network on exit.

## What is compared

The [oracle](../../src/engine/oracle) supplies 19 synthetic resources, expected ordered IDs, related people and access contexts. Stoke's HTTP adapter receives Requests against the complete dataset. The harness uses HAPI's R4 HTTP endpoint against the visible projection for each case. Before switching contexts it removes out-of-scope records individually and PUTs any newly visible resources. Referential integrity checks are disabled on this disposable HAPI server because delegated records may reference people, parents or containers absent from their projection. The harness reads current versions only.

This measures search semantics on permitted records. It cannot establish HAPI's enforcement of permissions, version parity, or performance. See the [partition experiment](../../docs/hapi-partition-spike.md) for the separate isolation question.

- Require successful HTTP status, searchset Bundles, exact totals and matches, page sizes and related Practitioner sets. Follow the server's own next links. Compare included people separately from primary matches.
- Require Stoke's logical ID tie-break on every query. Report any HAPI differences within dates that compare equal. The requests specify one date sort field, so the harness accepts either ordering within that date. Any other sorting difference fails.
- Compare the standard R4 searches. The four searches using Stoke's custom tracker or space SearchParameters run only on Stoke because the harness does not install Stoke's definitions in HAPI.

## Observed results

On 2026-12-14 the driver passed all 22 Stoke cases. HAPI 9.0.0 matched the expected primary IDs, totals, page sizes, included people and date ordering on 18 standard searches across 38 response pages. Fifteen had identical ID order. Three had only equal-date permutations.

| Oracle case | Observed permutation |
| --- | --- |
| all trackers, global order | review before request, report before check |
| ascending order keeps ascending ties | report before check |
| shared person across scopes | review before request |

The exact number of equal-date differences may vary with database execution plans. Stoke always requires ascending logical IDs within each tie.

## System-only identifiers · 15 December 2026

The [driver](diff.ts) now adds eight standard searches to the original 18. The additional fixture uses the [R4-001 cases](../../docs/engine-r4-tracker.md#minimal-fixture-for-r4-001). Stoke holds practitioners A through D and grants the reader A through C. HAPI receives A through C. All eight queries request two matches per page, constrain IDs to the fixture and sort by ID. The run checks the exact IDs, totals, page sizes and order on each backend against separate expectations. Differences are printed explicitly. An unexpected change on either backend fails the run.

| Predicate | Stoke | HAPI 9.0.0 |
| --- | --- | --- |
| `identifier=urn:members\|` | A B C | C |
| `identifier=urn:members\|42` | C | C |
| `identifier=42` | B C | B C |
| `identifier:missing=false` | A B C | B C |
| `identifier:not=urn:members\|` | None | A B |
| `identifier=urn:other\|42` | B | B |
| `identifier=\|42` | None | None |
| `identifier=urn:members\|&identifier=urn:other\|42` | B | None |

The four differences concern a system present without an identifier value. [R4 token search](https://hl7.org/fhir/R4/search.html#token) defines the system-only form by the system property. The result for B illustrates why independent repetitions matter. Its first identifier supplies the members system and its second supplies the other system with value 42. Neither identifier supplies the pair members and 42. This comparison exercises matching on a prefiltered HAPI database. It makes no claim about HAPI enforcing Stoke grants.

## Compare HTTP latency

Run `bash scripts/engine-diff/bench.sh` in a checkout with dependencies installed. This separate benchmark uses Docker and OpenSSL. All containers share a disposable internal network without published ports. It starts the pinned HAPI R4 server, the Stoke engine under Bun 1.4.4, one PostgreSQL 16 instance per server with its data on tmpfs, and a separate Bun client. Each container has a one-CPU quota.

Both databases receive the same public projection of 2,000 Tasks with distinct authored dates, two Practitioner owners and one Composition with 300 paragraphs. The loader writes HAPI transactions and uses Stoke's internal fixture loader. After PostgreSQL ANALYZE, the script restarts HAPI and starts a fresh Stoke process. It waits for both CapabilityStatements. Ingest and startup are outside the timed interval.

For each row, the driver measures one initial request and 40 repetitions per server, alternating which server goes first in each pair. It measures wall time from fetch through the last response byte, excluding JSON parsing and checks. Both paths use plain HTTP, identity encoding and a no-cache request. HAPI search reuse is also configured to zero milliseconds. Every timed request must pass the expected status and content checks. Every search requests 50 rows sorted by descending authored date with an accurate total. The driver checks ordered IDs, total, next link presence and included owners independently.

The first observation is cold for that query shape. Only the Composition read is the first content request on the fresh process. Later shapes share connections, loaded code and warm database pages. Percentiles are nearest-rank over the repetitions. The benchmark excludes further pages, concurrent users, authorization lookup, Stoke's proxy and browser rendering. Both endpoints receive only the visible data. The engine also applies a fixed public scope. The responses can differ in metadata and link sizes, so the driver reports returned bytes.

### Baseline on 2026-12-14

All 492 requests passed on HAPI 9.0.0 and the development engine. Times in milliseconds. The run overlapped a separate 90-minute WGM rehearsal on the same machine. The active checkout changed during fixture preparation. Each serving process kept the code it loaded at startup. Use this as a diagnostic sample and repeat on a quiet machine at a fixed revision before making sizing decisions.

| Request | HAPI first | Stoke first | HAPI p50 | Stoke p50 | HAPI p95 | Stoke p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Composition, 20 kB | 193.04 | 70.41 | 11.60 | 4.27 | 66.13 | 12.63 |
| Task by ID | 78.64 | 2.50 | 6.08 | 2.84 | 76.02 | 4.56 |
| All Tasks, 2,000 | 464.44 | 22.29 | 79.19 | 15.08 | 154.57 | 24.41 |
| Requested, 1,000 | 33.98 | 127.18 | 25.19 | 127.88 | 72.80 | 151.60 |
| Requested with two owners included | 74.90 | 155.90 | 23.46 | 34.16 | 51.56 | 155.96 |
| Owner family Vale, 667, one owner included | 40.07 | 117.81 | 21.16 | 107.44 | 28.56 | 124.75 |

Stoke served individual reads and the unfiltered sorted page faster here. HAPI had lower medians and p95s for all three filtered searches. The large spread for Stoke's filtered include and the change in median when adding the include warrant a query plan comparison. Stoke builds its complete ordered snapshot of matching IDs and versions on the first request. The driver checks the first page and leaves subsequent retrieval work unmeasured. This run cannot attribute the timing differences to any one step.

### Inspect PostgreSQL execution plans

Run `bash scripts/engine-diff/bench.sh explain` to seed only the disposable engine database and print the exact SQL, bound parameters and PostgreSQL EXPLAIN ANALYZE plans for the three sorted searches. This uses the reader role, the same public scope and a read-only repeatable snapshot. It measures the ordered ID and version query, excluding include lookup, response assembly and HTTP. Each query runs first with normal planner settings, then with a transaction-local preference against nested loops as a diagnostic control.

With the generation-backed term view, the initial planner estimated one filtered match and repeatedly scanned the aggregated sort terms. For 1,000 status matches it discarded 1,013,802 pairs in the sort join. For 667 owner matches it discarded 661,822 pairs. Discouraging nested loops reduced execution times from 155.75 to 10.10 ms and from 116.35 to 8.83 ms. A separate per-key lookup experiment also showed that differing key collations prevented an indexed equality lookup across the two tables.

Aligning the key collations and joining the sort terms before aggregating by resource removed those rejected pairs. With ordinary planner settings the same three queries took 6.41 ms for all Tasks, 11.84 ms for requested Tasks and 15.35 ms for the owner chain. These are individual EXPLAIN observations. No planner setting changes are required by the application.

### HTTP rerun after the sort change

On 2026-12-14, driver `01da6ee` passed all 492 checks using the sort and schema from `1c0f60b` with the generation-backed reader. The serving process started while the generation changes were in the working tree. The closest committed reproduction is `47ebd51` (includes `2f7ddb5`). This was a shared development checkout during the WGM rehearsal, so the exact running build had no single recorded Git ID. The run preceded the separate indexed reference experiment in `a4e7f5f`.

| Request | HAPI first | Stoke first | HAPI p50 | Stoke p50 | HAPI p95 | Stoke p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Composition, 20 kB | 158.46 | 26.12 | 11.62 | 3.97 | 66.94 | 9.01 |
| Task by ID | 8.41 | 2.51 | 6.02 | 2.83 | 56.28 | 4.21 |
| All Tasks, 2,000 | 393.47 | 25.54 | 75.40 | 14.41 | 143.03 | 19.64 |
| Requested, 1,000 | 67.35 | 19.51 | 46.18 | 16.67 | 80.33 | 25.15 |
| Requested with two owners included | 198.84 | 59.31 | 26.20 | 36.14 | 94.99 | 43.12 |
| Owner family Vale, 667, one owner included | 38.89 | 40.60 | 23.34 | 42.38 | 52.54 | 49.21 |

Stoke's median filtered request fell from 127.88 ms to 16.67 ms. HAPI retained lower medians for both searches with includes. Both sets of measurements use milliseconds and the same HTTP checks.

## Free-text retrieval

Run `bash scripts/engine-diff/bench.sh text`. This enables local Lucene with the analysis configuration from the deployment Compose file. Each endpoint gets the same 2,000 Task narratives and four Communication payloads. The [fixture](text.ts) lists expected IDs independently of both analyzers. For example, a user looking for a tracker reference should find both the hyphenated key and the same number separated from the prefix by a space. Word variants and accented names are intentional recall tests. These are product preferences, not FHIR conformance rules.

The driver alternates the two HTTP endpoints. Each JSON line includes first request time, warm median, warm p95 and maximum warm time in milliseconds over 20 repeats. It checks stable results and complete retrieval for the twelve small searches. The final two searches return eight candidates ordered by authored date, with exact totals. A first request for a query can benefit from earlier requests. The servers restart after loading and reuse warmed database caches.

Compare the missing and extra IDs as well as timings. Different hit counts imply different hydration costs. The driver does not evaluate the application's title-first candidate selection, session history or final ranking. It uses synthetic data and has no network hop to a remote user.

### December 14 baseline

[Raw results](text.baseline.jsonl) cover 588 requests. HAPI 9.0.0-1 with Lucene matched 18 of 20 expected query/document pairs with one extra. Stoke matched 16 with no extras. HAPI returned the exact intended set on 10 of 12 queries and Stoke on 8. The median of the twelve warm medians was 11.6 ms for HAPI and 21.0 ms for Stoke. This gives each distinct query equal weight. The host was also running the endurance rehearsal.

HAPI found the plural, accented and inflected variants in the fixture, along with a QuestionnaireResponse for Questionnaire. Stoke missed those variants. HAPI missed both references for FHIR-1234, while Stoke found the hyphenated version. These are body mentions. Direct navigation by issue key uses a different path.

For the two broad Task queries both servers counted 405 and 1,983 hits. With descending authored date requested, Stoke returned the eight newest matches for both. HAPI returned different orders in this configuration. Compare the IDs in the raw results before treating these searches as interchangeable. Use `bash scripts/engine-diff/bench.sh text-plan` to inspect the PostgreSQL reader plan.

### Stored search vectors

In the scoped reader plan for `minutes`, PostgreSQL used the term code index to retrieve 2,000 rows and evaluated the narrative predicate for every candidate, rejecting 1,997. The expression GIN index was unused. Storing the simple dictionary vector at write time brought the same three-hit plan from 12.79 to 1.59 ms. The broad `review` plan went from 25.20 to 10.46 ms. Reader policies stayed in force. The predicate still scans candidates, and the stored vectors cost space. Reinitialize the disposable database when switching schema versions.

The [repeated HTTP run](text.vectors.jsonl) preserved every Stoke result ID and count. The median of the twelve warm medians dropped from 21.04 to 7.01 ms. HAPI measured 10.59 ms on this pass. For the 1,983-hit search HAPI had a lower median (14.37 vs 17.46 ms) and a different first page. Both large HAPI first pages changed across restarts. The small searches returned identical sets to the first run on both engines.

## Timed comparison with live access decisions

Run `bash scripts/engine-diff/bench.sh parity --threads` for the separate two-engine comparison of reverse chaining and includes. It checks ordered matches, totals and related comments against an independent fixture for each reader. The adapter constrains HAPI's primary matches. Comments in this test share their parent's visibility. See [the fixture, limitations and results](../../docs/engine-hapi-parity.md#r38--finding-and-including-comments).
