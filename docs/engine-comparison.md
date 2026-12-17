# Two Stoke engines, one workload

The public demo runs Stoke's native PostgreSQL engine. HAPI remains a separate reference implementation. The discovery comparison below and the subsequent storage experiments answer different questions.

## Which indexes should live in PostgreSQL?

Neon's later 334k-resource lab compared its own PostgreSQL 16 implementation (PG-Turbo R3) with an in-process bitmap index backed by PostgreSQL (Bitmap-PG). These are measurements from Neon's lab. They cannot be used to predict browser times on the demo VM.

| Observation | PG-Turbo R3 | Bitmap-PG |
| --- | ---: | ---: |
| Mixed read/write load, read p95 | 70.9 ms | 24.5 ms |
| Quoted phrase “block vote” across four types | 143 ms | 1,912 ms |
| Dotted path “Patient.name” across four types | 32.5 ms | 1,650 ms |
| Application memory | 84–215 MiB | 1.93–2.11 GiB |
| Application index rebuild on startup | None | 34–55 s |

The bitmap prototype capped per-document token coverage and lacked word positions. It could lose matches in long documents and had to verify phrase candidates. Its structured search latency is a useful target. PostgreSQL retains word positions and avoids a second mutable index in the application process.

The [local field experiment](engine-evidence.md#can-one-index-serve-arbitrary-fields) tests a compact integer dictionary with GIN. A deployment decision also needs permission checks during concurrent changes, multivalued fields, exact counts, stable ordering, disk use and write costs. Test changes against both the ordinary reader and the current Task listing. Compare on identical grants and snapshots.

## Can people find their work?

Both engines ran the [same eight inputs](../scripts/engine-discovery/queries.json) on matching SHA-256 manifests. The snapshot contains 55,294 Tasks, 31,214 Compositions across 46 spaces and 25,822 Appointments. Space supplies context here. These runs measure global discovery, separate from testing explicit scope restrictions.

One independent agent reviewed the complete first pages in randomized order without engine names. The [rubric](../scripts/engine-discovery/review.md) scores the useful group for each job. One query tests two jobs. Both engines got 3/3 for four issue jobs, three minutes jobs and the call check. Both got 1/3 for finding the annual SDC minutes index. Ten individual meetings crowded out the index.

| Query | Local median ms | Neon median ms | What the reviewer could find |
| --- | ---: | ---: | --- |
| minutes in FHIR-I | 274 | 246 | Today's minutes at positions 5 and 7 respectively |
| FHIR-54978 | 123 | 14 | Exact issue first in both |
| exchange asynchronous | 142 | 88 | Relevant issues at 6 and 8 locally, 3 and 4 on Neon |
| SDC minutes 2026 | 153 | 127 | Neither surfaced the annual index |
| search prefixes in FHIR-I | 147 | 62 | FHIR-60118 first in both |
| FMG agenda/minutes | 130 | 253 | Upcoming and previous meeting first and second in both |
| questionnaire enableWhen | 150 | 26 | Same two leading issues |
| FHIR Infrastructure | 151 | 187 | Latest minutes and next call first in their groups |

Ten warm rotations on different machines gave pooled median/p95 of **145/275 ms locally** and **108/290 ms on Neon**. These include retrieval, hydration and ranking. They exclude network and rendering. No controlled speed winner follows from this. Neon's separate HAPI relevance test used a different corpus and scoring method.

Both teams independently found that row security blocked useful GIN plans for their text searches. Both moved candidate lookup into narrow privileged SQL functions with explicit visibility checks and retained row security for hydration. The [local evidence](engine-evidence.md) covers access and generation tests. Compare plans for rare terms and exact keys next. Test whether the year and page hierarchy can surface index pages without demoting today's minutes. Use held-out groups for that check.

## What happens during a meeting?

* **Local** at dd2c87e completed 90 minutes with 450 clients across 20 rooms. All 5,832,000 peer deliveries arrived and every final draft matched. Checkpoint p95 was 234 ms. A 6.12 s maximum remains unexplained. Capture admission wait, query time, WAL, GIN maintenance and runtime pauses before attributing it.
* **Neon** at 0f70bdc reported a three-minute comparison on its two-vCPU VM. Checkpoint p95 fell from 1,030 to 102 ms against HAPI's 420 ms. Issue filter p95 was 25 ms against 444 ms. PostgreSQL write-ahead log volume fell from 62.31 to 29.06 MB, still above HAPI's 13.06 MB. This measures a short burst. It cannot settle sustained reliability.

Neon changed both index maintenance and searchable content. Its typed projections compare old and new values. Its content extractor also excludes Markdown and generated section narrative. Our [commit path](../src/engine/commit.ts) replaces a resource's terms on every change. Compare unchanged-term suppression separately, retaining published body search, checking visibility changes and reconciling projections after rebuild. A changed 48 KB body still costs a rewrite. Measure that case separately from status-only edits.

## What should carry over?

Keep serializable writes with compatible admission before snapshot acquisition. A retry takes exclusive writer admission across pools. This recovered the earlier failure at minute 59. Watch for contention between unrelated writers.

Neon uses read committed with sorted resource locks, conditional locks and a policy generation. In direct review Neon identified two gaps. Equivalent conditional searches can acquire different locks, and some gateway writes omit dependencies on authority read earlier. Test concurrent equivalent conditions and a revocation racing an authorized write at the HTTP boundary. Business identifier uniqueness needs an explicit rule wherever required. Even serial execution can create duplicates through a later unconditional write.

Borrow Neon's per-phase profiling and automatic reduction of failing test cases. Its PostgreSQL-heavy timings make query plans and write amplification better first targets than a language port. Repeat both paths on the same machine with the same visibility rules before changing the default backend.

## What did Neon's generalized PostgreSQL experiment add?

The December 14 run on `stoke-neon` used 336,692 resources and a snapshot of the parent engine taken **before** the later exclusion and chaining changes. Its scorecard is `~/load-research/lab/r4-field-ref/results/r4-suite-full-334k.md`. The experiment compared five PostgreSQL alternatives with that snapshot under the same access rules. Every alternative matched totals and ordered keys on all 61 queries with an answer from the reference. A 62nd query excluding the ballot tracker timed out on the reference. We subsequently reproduced it locally and changed [how the listing handles exclusions](engine-evidence.md#negation-and-arbitrary-fields).

| Selection, median ms | Parent snapshot | 64-bit hash GIN | Dictionary with intarray |
| --- | ---: | ---: | ---: |
| Workgroup | 10.91 | 31.69 | 31.53 |
| Specification | 47.64 | 65.99 | 64.54 |
| Common change impact | 129.40 | 76.79 | 74.39 |
| Comment sender | 103.49 | 37.54 | 37.99 |
| Field missing, no other filter | 2,862.78 | 153.33 | 181.56 |
| Public plus a one-item allowlist | 6.58 | 21.51 | 20.88 |

Existing typed columns still won on common workgroup and specification searches. The hash approach needed about 250 MiB and the dictionary about 282 MiB versus 109 MiB for the parent projection. The strongest case for another index is the long tail of fields and references. First measure their frequency and latency on actual user paths. A hash hit must be checked against the original terms to guarantee exact answers. Any shared index must enforce visibility before returning keys, counts or facets.

Twenty simultaneous serializable writes all committed with 19 retries and 2.57 seconds p95. The lab exercised the candidates together, so this is not the write cost of any one design. The harness passed scope changes, revocation and ordered results after switching and rolling back. Its rebuild took 985 seconds and generated 26,502 MiB of WAL. Six reads succeeded during staging. No staged writer success or pruned rows were recorded, and the synthetic history phase was skipped. Those remain gaps in the evidence.

Neon's follow-up (`rls-gin-probe-full-334k.md`, PostgreSQL 16.16) found 14 collisions for 345,774 distinct terms truncated to 32 bits and none observed at 64 bits. Keep the exact recheck at either width. Direct queries under row-level security skipped the single-column array GIN in both policy variants tested. A combined slot, scope and hash index appeared in one plan, with 55.84 ms execution versus 54.39 ms for the original index configuration under the same policy. Check the actual index conditions and timings as the application role before budgeting for a wider index.

### Neon R5 and the next comparison

Neon ran its own SQL workload against the R5 source snapshot (manifest SHA-256 a6aef9fd2e4f26ade46facb1874bbbcf09495cb4ddcfc827c95bcb8f9314ed5a). Its r5-full-report.md covers 68,102 rows, 500 identities, a 4,000-member roster and 20 rooms. At concurrency 40 the per-request authorization baseline had p95 172 ms and the SQL index 36 ms. A snapshot cache had p95 43 ms. Zero stale grants in one revoke test does not establish expiry safety for time-limited grants. Recheck with the actual engine resolver and changing periods.

Sharding serializable writes raised throughput from 180 to 238 commits/s but contended p95 rose from 355 to 417 ms. The scoped read-committed experiment reached 351 commits/s. Its isolation guarantees still need independent validation before any change to Stoke. The refresh experiment verified 16 background writes through switch and rollback and pruned one slot in 7.3 s. These are isolated experiments with a separate driver and implementations of key operations. Do not use them to estimate application capacity or compare directly with HAPI.

### Reproducing Neon's R6 authorization result

Neon verified the 838-file parent-r6 manifest and exercised the real resolver in a disposable PostgreSQL 16 database. Its report at `~/load-research/r6-findings.md` compared 450 concurrent calls with a pool of eight. With a 4,000-member roster and 500 unrelated authority records, the targeted SQL experiment reduced p95 from 513 to 270 ms with 50 group policies and from 946 to 294 ms with 200. Its separate cache experiment demonstrated two invalidation hazards. Sub-day expiry and deleting a Basic root can each change access without changing a day-based or guard-based cache key. Stoke still evaluates the decision in each transaction.

The R7 implementation used partial GIN expression indexes on immutable authority Basic revisions, retaining current-head checks and all competing policies. This avoids managing another current-policy table. Unlike Neon's projection, it indexes historical revisions too. Lots of policy edits could make that trade-off expensive. An initial attempt used the indexed expressions directly from the workflow login. PostgreSQL's RLS barrier prevented the intended plan and the 1,000-policy case took 6,468 ms at p95. A scoped SQL function now runs the two index probes as the schema owner. Only the trusted workflow role receives execute access. The final decision, proof digest and reader role are unchanged. [Installation and invariants](../src/engine/access/README.md) cover the deployment implications.

Run `bash scripts/engine-check.sh --access` locally. Each pair below compares the previous R6 access code with the new version on fresh identical fixtures. These are two separate runs under the actual workflow login. The test verifies each of 450 readers' grants, launches all reads together and measures elapsed time including waiting for one of eight connections. Results are p95 milliseconds for that burst, not a single SQL call.

| Fixture | R6 run 1 | New run 1 | R6 run 2 | New run 2 |
| --- | ---: | ---: | ---: | ---: |
| 50 group policies | 289 | 209 | 259 | 218 |
| Add 4,000 members | 230 | 200 | 210 | 206 |
| Add 500 unrelated Basic resources | 264 | 194 | 244 | 211 |
| Grow to 200 group policies | 604 | 208 | 544 | 217 |
| Grow to 1,000 group policies | 3,944 | 193 | 3,708 | 201 |

The 200- and 1,000-policy cases add unrelated groups. A reader who legitimately sees most of the scopes will still require evaluation of most policies. These numbers exclude transport and content retrieval. Report application-level timings separately.

For a manager named on all 1,001 policies, 15 serial workflow calls took 60 ms median on the previous resolver and 71 ms median on the new one. The host was running other checks during these samples. This control is important because a large audience set erodes the advantage of candidate selection. Retest managers and shared roles before budgeting for administrative bursts. The workload does not rely on repeated reads sharing an authorization decision.

### Current policy metadata on R8

Neon's R7 experiment found that old grants could dominate candidate lookup. R8 keeps only current audience, scope and root metadata in PostgreSQL and still reads the authoritative revision for the decision. A deferred constraint rejects omitted or inconsistent metadata, which could otherwise hide a competing policy.

Run `bash scripts/engine-check.sh --access --deep` with the same benchmark script on each baseline. On the first local pair the all-scope manager median fell from 72 to 32 ms. For 450 readers after 4,000 policy revisions, p95 fell from 1,007 to 292 ms. Adding 200 co-chair policies gave 2,169 vs 347 ms. Subsequently adding 200 signed-in policies gave 3,288 vs 1,028 ms. Each stage retains the previous data. These are authorization timings only.

The 4,000 revisions in 50 transactions took 8.2 seconds on R7 and 61.9 seconds on R8. This write regression needs investigation before adoption. The stress workload repeatedly replaces the same head 80 times per transaction. Measure ordinary single changes separately.

A repeat took 9.5 seconds on R7 and 55.5 seconds on R8 for the same writes. Reader p95 after those writes was 1,076 vs 209 ms. The R7 repeat overlapped another application workload on the host.

### Bounding integrity checks to one revision

With PostgreSQL 16, pg_stat_statements tracking nested statements and track_functions enabled, six batches of 80 updates plus setup caused 2,461 deferred checks. Each metadata function ran 83,652 times. PostgreSQL could compare extracted JSON fields before rejecting historical versions. Materializing the single current revision before comparison reduced this to 4,442 calls, exactly one per projection write (1,981) and check (2,461). Tests reject missing rows, old versions, changed audiences, missing roots and changed scopes.

With the change, two 4,000-revision runs took 13.03 and 10.86 seconds. Reader p95 after those writes was 260 and 218 ms. Fifty subsequent single commits on separate keys with 81 versions each took 3.26 and 3.36 ms median, 7.18 and 8.97 ms p95. The historical R7 control took 7.26 seconds for the batch, 957 ms reader p95, and 2.51/6.07 ms single-commit median/p95. These are sequential local measurements on a shared host with temporary database storage. The reader improvement still costs extra writes. The exact extraction counts give stronger evidence of the scaling change than the wall times alone.

A follow-up combined the audience, scope and root selectors into one PostgreSQL function over a single JSONB value, retaining the bounded current-version check. The 4,000 revisions took 9.18 seconds and the reader p95 was 321 ms. The next 50 individual commits took 3.08 ms median and 6.86 ms p95. Those commits write fresh versions with unchanged membership. This experiment retains the deferred checks for every event, including projection edits outside the revision trigger. Changes to visibility during ordinary use are exercised separately by the membership rotation workload.

Neon independently reproduced the historical revision scan on R8. Its F1b forced primary-key lookups and skipped superseded deferred events only when a final version would still be checked. The 4,000 revisions took 7.69 seconds there. F1c also skipped nested trigger updates and measured 7.55 seconds. Keep the local single-pass extractor and explicit final-head join for now. Trigger nesting alone cannot establish which function changed a row. Compare alternatives on the same host before accepting that extra dependency. Neon ran these experiments on its R8 copy, independently of the R9 changes.

## Independent write experiments

Neon's R13 lab used 435,164 resources on PostgreSQL 16 with a two-CPU quota. With 24 simultaneous issue creates sent directly to the command layer under READ COMMITTED, an early counter lock took 764 ms, a late counter lock 565 ms and a sequence 424 ms. These omit the HTTP reads, authorization orchestration and contention in [the local two-worker test](engine-capacity.md#transaction-batching-and-contention-between-workers). A sequence can consume numbers on abort. Neon's serializable sequence run lost 11 numbers.

The most promising experiment moves number allocation closer to commit, keeping the critical section small. First reproduce it with full application checks and serializable isolation. A switch to READ COMMITTED requires explicit protection of cross-row constraints such as organizational seat limits. Moving participant tracking out of Task would also reduce contention on comments. If this changes a returned Task without changing its version, caches and conditional writes can disagree with the representation. Evaluate a separately versioned projection or keep participation on the versioned Task. The local candidate preserves current FHIR versions and preconditions.

## Neon R16 replication

Neon verified the parent R16 source checksums and ran its two-worker experiments on an independent 4.35 GB import with 161,196 Tasks, 535,164 revisions, 41 restricted scopes and PostgreSQL 16 with two CPUs, 1.5 GiB memory and 256 MiB shared buffers. Its report is in `~/load-research/r16-findings.md` on the research VM. The local mixed workload uses a larger database, a smaller buffer pool and different traffic.

Neon measured a 24-create cold burst of 5,800 ms with the parent and 3,911 ms with M4. The corresponding 24 comments took 1,933 and 1,595 ms. M4 combined a direct in-process bridge, shorter advisory lock intervals, a separate tracker counter, incremental term maintenance and batch persistence at serializable isolation. With four busy keys, the p95 time to create on an unrelated tracker fell from 1,757 to 971 ms. Compare these as combinations. The experiment changed multiple variables at once. M1 retained versioned tracker updates and took 4,607 ms on the cold create burst. Prefer reproducing those changes first. Deriving tracker counters at read time needs an explicit contract for history and validators. A separate participant resource also changes the meaning of a Task edit during an active conversation.

### Which scans reproduced?

The old Appointment startup plan on Neon read 61,721 shared blocks. Bounding revision keys to the Appointment range cut this to 5,585. On the larger local clone both plans already used a nested loop and 26,694 indexed revision lookups. The custom plans took 68 and 72 ms respectively. The reader now supplies the key bounds on both relations so a hash join can also restrict its revision input.

History polling was more sensitive to the plan. Locally we used EXPLAIN with ANALYZE, BUFFERS, TIMING OFF and row-level authorization, once with forced generic and once with forced custom prepared plans. The cutoff selected 108 recent revisions. Removing the optional OR clauses alone left the generic timestamp estimate at one third of the table. Both generic versions scanned the entire relation in about 2.1 seconds. With a custom plan, the direct predicate used the history time index and took 0.13 ms. The type-only Appointment count under a custom plan fell from 2,184 to 12 ms by replacing split_part with the half-open C-collated key range. Equality on an individual key also avoids a generic full scan. These are count plans, excluding response bodies. They demonstrate possible slow plans and do not establish how often automatic planning selected them.

The revised reader reuses a parameterized predicate for history totals and page reads. It sets custom planning only inside the history transaction. The snapshot visibility test, stable ordering and cursor authorization remain in place.

The local end-to-end reader comparison used an idle mixed clone, the public reader and pages of at most 50 entries. A recent poll covered the last ten seconds of recorded data. The comparison checks totals and digests of complete entries. Use [engine-history-bench.ts](../scripts/engine-history-bench.ts) on a disposable copy with `STOKE_CAPACITY_CLONE` set. Repeat with `--generic` for the session-level stress case. The revised reader locally overrides this setting inside the transaction.

| History scope | Total | Original auto ms | Revised auto ms | Original forced generic ms | Revised generic session ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Recent changes | 110 | 11.8 | 3.1 | 2,173 | 13.5 |
| Appointments | 26,694 | 3,946 | 24.1 | 5,044 | 131.6 |
| FHIR-45425 | 1 | 2.9 | 1.8 | Timed out at 30 s | 2.6 |

These are the first completed calls in each sequence, including constructing the returned entries. The original generic run timed out before the Task result. All comparable digests agreed. Six revised calls per case were stable. Database caches were reused, and we ran the original auto comparison last. These timings exclude network and browser work.
