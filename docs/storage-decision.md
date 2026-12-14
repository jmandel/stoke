# Read access and FHIR storage

**Recommendation for review.** Keep HAPI as the system of record. Treat HAPI partitions as a candidate search optimization. Require an independent authorization boundary before mixing public and private content. Avoid installing row policies across HAPI's internal tables. Keep the custom store as an alternative if HAPI cannot meet a concrete requirement.

See the [Stoke engine proposal](stoke-engine.md) for the alternative architecture and review questions.

## What changed our assessment

- [Partition experiment](hapi-partition-spike.md) demonstrated globally ordered search and paging across permitted partitions. A separate synthetic relational query returned six primary matches instead of the two permitted. This configuration fails the isolation gate.

- [HAPI SQL traces](hapi-authz-spike.md) show that ordinary searches can find candidate IDs without reading the main resource table. A policy confined to that table cannot guarantee correct matches or counts. The same test demonstrated that adding a security label to one Task search narrowed its total before paging. Who supplies that constraint and how every other read is covered remain open.
- [PostgreSQL experiment](access-pg-spike.md) shows that a small schema designed around ownership can enforce visibility on resources, historical records and both ends of links. In the broadest synthetic query, a statement-level lookup brought median count time to within a millisecond of an explicit predicate. This measures the database portion only.
- [Purpose-built store design](fhir-store-spike.md) identifies which HAPI responsibilities would move into Stoke. Reusing 28 custom search expressions helps with indexing. It still leaves search semantics, concurrency, history, conformance, files, migration and recovery.

## The same policy applies whichever store wins

Resolve the caller's grants as described in the [read-access plan](read-access-plan.md). A membership or co-chair term change updates eligibility. Store a stable boundary on the data, never one label or partition per person, term or grant. Use one public boundary and one per independently restricted root. The owner of a page is its space. The owner of an issue is its tracker. A workgroup filter has no authority to enlarge a result set.

For example, a co-chair with ADMIN access and no OPS access can see private minutes. An embedded issue search must omit OPS even if the issue names that co-chair's workgroup. A scoped agent assisting with one OPS issue must have a separate parent restriction even when its owner can read the entire tracker.

| Option | How the database limits matches | Main decision risk |
| --- | --- | --- |
| HAPI native partitions | Derive the visible partition set for reads and one target partition for writes | Shared definitions, cross-partition references and scoped agent reads |
| HAPI security labels | Trusted server adds a mandatory search predicate and independently authorizes outputs | Reference chains, secondary reads, history and unsupported operations |
| Row security on HAPI internals | Propagate scope to every database transaction and guard every relevant index and relation | Tight dependency on HAPI implementation, background workers and non-SQL paths |
| Purpose-built store | Scope every projection and join within the same transaction | Taking responsibility for the supported FHIR contract and migrating every version |

## Remaining comparative test

Use isolated fixtures for public work plus ADMIN and OPS. Keep the API requests identical. Record unsupported cases as failures or deliberate restrictions. Run with the deployed search settings, including Lucene. Use [HAPI partitioning](https://hapifhir.io/hapi-fhir/docs/server_jpa_partitioning/partitioning.html) only in the partition variant.

1. Read a private Task that references a shared Practitioner and a shared Questionnaire. Verify unauthenticated, named reader and single-issue agent behavior. Determine where a genuinely private form definition can live.
2. Search across public and permitted private trackers. Compare full ID sets, totals, sort order, all pages, chained matches, includes and text hits with a separately computed expected set. Repeat on a reused connection after revocation.
3. Resolve a Task with its QuestionnaireResponse and Provenance in one transaction. Check exact version references, stale submission rollback, history, attachment access and the live event after a role changes.
4. Verify the public analytics snapshot stays unchanged. Exercise the ordinary UI, page tree, agent API, subscription and cache paths. Compare latency against the public baseline. Preserve the current behavior for public content.
5. Prefer the HAPI option that passes with the smallest maintenance burden. If neither passes, implement the isolated issue journey in the native store and compare before deciding on a migration. Keep confidential content out of the demo regardless of outcome.
