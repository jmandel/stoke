# Can optional PostgreSQL search improve Stoke while Stoke stays MIT?

**Isolated experiment assigned on 15 December 2026.** The existing Neon swarm accepted the brief under the separate-installation boundary below. Approval covers the research VM only. Deployment, packaging and license changes remain out of scope.

The `paradedb-spike` worker tracks progress at `~/load-research/paradedb-status.md` on the research VM. Both arms start from `~/load-research/parent-paradedb/stock`, a typechecked source snapshot combining the generation 11 R65 candidate engine and publication rehearsal with the current application and capacity harness. The transferred `STOCK.SHA256` manifest has SHA-256 `cc7dbdb5a7be931fbed79de0ef2ecea6eded831ba06961518ec5209a4ffb095e`. Each file was verified on arrival. Record any necessary setup changes for both arms. The [R71 ranking review](engine-discovery.md#r71--would-narrative-relevance-alone-improve-discovery) documents recent-minutes regressions to guard against.

## First correctness run on Neon

The existing swarm ran the synthetic visibility checks on PostgreSQL 16.16 with pg_search 0.28.0. The raw results are in `~/load-research/lab/paradedb-out/correctness-report.json` on the research VM. These are preliminary findings from Neon. Local independent reproduction and the relevance and capacity comparison are pending.

| Index design | What changed for the same reader | Decision |
| --- | --- | --- |
| Shared BM25 across scopes | Adding 150 hidden documents reversed two visible results. Their scores went from 12.37 and 7.48 to 4.80 and 8.38 respectively. No hidden snippet appeared. | Use this design for the experiment. Document how shared statistics affect the ordering of visible results. |
| BM25 with `partition_by='scope'` | Adding 100 hidden documents changed a visible score by 0.47735. | No demonstrated isolation benefit to justify extra complexity. |
| Partial index on live public documents | Adding 100 hidden documents produced zero measured change in visible scores. | Retain as a control. It cannot serve a user whose accessible documents are mostly restricted. |

The single-hidden-document probe uses `oracleScore`, a different query from `idfOrder`. The stored values of 7.475271 and 6.983125 confirm a 6.58% reduction in the visible score. Repeat with a no-change control. This is a synthetic sensitivity measurement. It does not establish how often a typical search would change.

### C4 decision

For phases 2–4, use one shared BM25 index for the workspace under `engine_reader` RLS. A reader’s grants can span any mix of public and private spaces and change over time. The import gives no basis for assuming a particular public share. Keep the partial index as an experimental control only.

The original frozen plan grouped two different checks under C4. Preserve that plan, its SHA-256 digest, the raw Phase 1 result (`allPassed=false`, `hardSafetyPassed=true`) and the held-out jobs. Record this decision alongside those results when evaluating each variant.

- **Accepted ranking effect.** Aggregate document frequencies and lengths within the active workspace may change the order of visible hits. Record score and rank changes in the lab report alongside a no-change control. Confirm that shadow and retired generations cannot influence serving statistics. Never send raw BM25 scores to discovery clients, including in the network response.
- **Required isolation.** Any unauthorized row, excerpt, highlight, metadata or count fails the variant. Enforce grants before limiting hits. Compare to the exhaustive authorized reference to detect starvation. Keep the C1, C2, C3 and C5 checks mandatory, including fresh results after edits, revocation, deletes and rollback, and a clean restore and rebuild.
- **Coverage.** Exercise restricted-heavy and public-heavy workspaces with changing memberships and delegated keys. Apply the same rules to lexical, vector and hybrid results in previews, expanded search and pagination.

## Decision for the main thread

Stoke's [license](../LICENSE) is MIT. The objective is to keep all original Stoke code available under MIT, including the FHIR engine, UI, search client, database queries and backup tooling. Users should be able to deploy a fully functional Stoke using stock PostgreSQL. If downstream users must also be able to redistribute the entire database stack on permissive terms, stop here and skip ParadeDB Community.

If an optional, separately installed AGPL database component is acceptable, test **unmodified** ParadeDB Community as a replaceable backend for ranked discovery. Keep its binaries and source outside Stoke's distribution. Run the experiment on an isolated clone. Do not fork ParadeDB, link against its libraries, copy its code into Stoke, or change Stoke's default dependencies. No additional search service is required for this design.

### Why this boundary is plausible

- The Bun process already speaks the standard PostgreSQL protocol. Use independently authored, parameterized SQL over that connection. Exchange query text, filters, embeddings, result keys, versions and scores. Keep extension-specific DDL and queries in an optional adapter. Do not share internal data structures or load extension code into the application, including any future Rust port.
- Keep ordinary PostgreSQL discovery working and tested with the extension absent. Installation and removal are operator choices. Prove both backends satisfy one application contract. Separate directories or containers alone do not determine copyright scope.
- [ParadeDB's AGPLv3](https://github.com/paradedb/paradedb/blob/dev/LICENSE) permits running and modifying the program. Sections 0, 2, 5, 6 and 13 distinguish network use, separate works, distributing binaries and modifying the program for network use. Merely querying a separately operated unmodified database does not by itself require licensing a separate application under AGPL. A combined or derivative work raises a different question. MIT attribution on individual files alone would not preserve permissive terms for a combined AGPL work.
- If someone ships an image containing the extension, assess notice and corresponding-source obligations for that exact binary. If someone modifies the extension, review Section 13's source offer for remote users of the modified software, including any required build scripts. Pause for legal review before either packaging change or tighter integration. This proposal is an engineering assessment, not a legal opinion.
- The [edition comparison](https://www.paradedb.com/docs/operate/deploy/enterprise) reserves built-in physical replication of ParadeDB indexes for Enterprise. Community permits self-hosting. Independently written automation may back up PostgreSQL data and recreate derived indexes after restore. Test recovery from authoritative data on a fresh database and measure rebuild time. A ready-to-serve standby is a separate operational requirement. Do not assume a live filesystem copy of index files is safe.

## Experiment for Neon

**Question.** Can we improve discovery of issues and meeting minutes enough to justify an optional dependency? Keep precise FHIR queries, counts, filters, permissions and publication transactions on their existing paths. Avoid changing the UI or adding a second search model for the masthead.

1. **Establish parity.** Use a separate worktree and disposable PostgreSQL 16 instance on the research VM. Record the shared source snapshot and patch digest, corpus fingerprint, active generation, versions, resources and extension package provenance. Use approved data per the [discovery harness](../scripts/engine-discovery/README.md), synthetic restricted fixtures and local CPU inference. Exclude private directory data, secrets and drafts. Keep raw results and vectors out of Git. Check actual Community capabilities on a pinned release before coding. If unavailable, report the gap.
2. **Compare lexical retrieval first.** A is current Stoke with stock PostgreSQL. B adds ParadeDB BM25 over the same authorized, current title and body fields with the same grouping, context, date signals, candidate limits and rendering. Use existing transactional projections where possible. Preserve exact-key navigation. Compare a matched candidate window and a full eligible corpus search separately to distinguish scoring from retrieval depth. Verify index use with representative query plans. Stop if correct access filtering cannot be achieved.
3. **Isolate the value of semantics.** On identical passages compare BM25 alone, vectors alone and hybrid retrieval. Reuse the [MiniLM encoder and exact pgvector reference](../scripts/engine-discovery/passages.md) with matching hashes and cosine distance. Include BM25 plus pgvector as a control against ParadeDB native vectors. Collapse passages to one result per destination before fusing the two rankings. Start with reciprocal rank fusion at the existing constant of 20. Let a vector-only hit reach first place. Return its supporting excerpt. Measure encoding on the request path separately. [Native vector guidance](https://www.paradedb.com/docs/reference/vector/quickstart) recommends 0.28.0+ and mostly static data. Verify update behavior on the installed build.
4. **Implement one vertical slice.** Run the best variant behind a lab-only backend selection through the actual API, [shared discovery client](../client/discovery.ts) and Chromium. Keep pages, issues and comments grouped. Test the first preview, expansion, repeated append, cancellation, expired continuation and grant changes. Do not ship any part of the lab setup.

### Mandatory correctness checks

Use the existing engine reader and visibility policy. Apply version, active generation, grants, delegated-key limits and explicit space filters before limiting eligible results. Derive scope from the server. A top-K followed only by dropping inaccessible hits can starve permitted results. Test sparse grants with many higher-scoring hidden hits. Compare against an exhaustive authorized reference. Verify the correct plan runs with the actual reader role and RLS enabled.

Exercise edits, deletes, replacements, space moves, revocation during pagination, group membership changes, transaction rollback, concurrent writes and delayed embedding jobs. Tie vectors to the exact resource version, model and chunking configuration. A late job cannot resurrect stale text. A newly edited page remains lexically searchable while its vector is pending. Apply the [C4 decision](#c4-decision) to scoring. Measure underfill separately from unauthorized disclosure. Any authorization-induced underfill, disclosure of protected data or stale evidence disqualifies the variant.

### Evidence and decision

- **Quality.** Freeze the [existing jobs and rubric](../scripts/engine-discovery/review.md) and add global minutes, Epic body matches, a pasted long title, a paraphrase and a rare scoped query. Review the entire first page in both surfaces, blinded to method. Score only groups relevant to the job. Report per-job grades, effort, rank, duplicates and useful excerpts. Keep issue and minutes results separate. Identify agent versus human review. Reserve a held-out set before tuning.
- **Capacity.** Reproduce [R65 and R67](engine-capacity.md) with identical seeded snapshots per arm and reversed run order. Start with two shared CPUs, PostgreSQL limited to 1,280 MiB and 256 MiB shared buffers, 400 identities, 40 scheduled actions/s, 5% writes and membership churn. Charge inference against the same total resources. Distinguish varied from repeated traffic, app restart from disk-cold tests, and API from rendered timings. Report p50/p95/p99, errors, first useful hit, complete search, append, write latency, freshness, CPU, memory, I/O, index size and build and restore time. Record any deviations. R67 varied warm p95 was 78/206/303 ms for first hit, complete search and expansion. Rerun locally for the control.
- **Proposed gate.** Require passing correctness and recovery checks, preserved exact-key and recent-minutes navigation, and either clear blinded gains on multiple held-out jobs or a repeatable 20% p95 improvement on varied searches at comparable quality. Investigate any material write or tail-latency regression. Report uncertainty and operating costs. A close result favors stock PostgreSQL.
- **Return for review.** Supply a reproducible lab patch, commands, version manifest, representative plans, paired measurements, anonymized review packet, failing cases and a recommendation for stock PostgreSQL, lexical-only acceleration or hybrid search. Document exactly what an operator installs and what downstream Stoke users receive. Leave live systems and the main branch unchanged.

## R83 · Review of the completed experiment

**Keep stock PostgreSQL as the default.** Neon completed phases 1–4 on the research VM. Its report and inputs are under `~/load-research/lab/paradedb-out/`. The locked lab revision was `1e69b9a1db071afa8d07b01f2721611b67cfd372`. I recomputed warm latency and error counts from all eight capacity logs, using the same percentile index as Stoke's report. The eight runs contain 21,600 scheduled actions across all windows. The following are warm windows only.

| Actions/s | Arrival stream | First arm | Stock p95 ms | ParadeDB p95 ms | Failed actions stock / ParadeDB |
| ---: | --- | --- | ---: | ---: | ---: |
| 20 | Repeated | Stock | 193 | 293 | 1 / 1 |
| 20 | Varied | ParadeDB | 380 | 429 | 0 / 0 |
| 40 | Repeated | Stock | 7,232 | 8,115 | 85 / 130 |
| 40 | Varied | ParadeDB | 7,522 | 8,283 | 46 / 83 |

The shared HTTP 422 on a repeat-stream comment did not recur in the [local replay](engine-capacity.md#r84--replaying-the-failed-comment). A [controlled reproduction](engine-capacity.md#follow-up--failed-comment-reproduction) tied all 14 failures to issues referencing the Security space. Why the prior database lost access remains unknown. At 40/s neither arm was usable on that VM. Order was reversed across seeds, so stream, seed and order change together. A causal claim about the extension alone requires more pairs. Statement counters in the report show reduced waits in text matching and increased overall execution time and page reads at 20/s. Neon measured 422 MiB additional storage for the projection and index. Further work should examine the total memory and write cost under concurrency. The [local generation 13 result](engine-capacity.md#r83--varied-mixed-traffic-on-generation-13) uses a different build, machine, corpus history and I/O conditions. It cannot establish capacity on the demo server.

On the ten locked jobs the agent review scored stock 2.00 and the routed BM25 variant 1.90. Issues tied at 2.20. Time-sensitive minutes favored stock 1.80 to 1.60. The difference is small and human calibration remains open. The report's semantic experiment recovered two substantive answers among five on the quorum paraphrase where lexical search found none. Exact terminology could regress. Isolate partial matching for issue discovery from the ranking implementation, preserve exact FHIR search membership and chronological page navigation, and test paraphrases separately. These results do not establish a universal ranking rule.

I checked the capacity summaries above against raw logs on the research VM. Independent reproduction of the ranking, isolation and restore trials remains open. No extension or lab patch was installed in Stoke.
