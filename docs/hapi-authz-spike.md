# HAPI and PostgreSQL read authorization

**Decision.** A PostgreSQL row policy on HAPI's current resource table cannot scope Stoke searches. Test native HAPI partitions next, alongside a mandatory security label for simple searches as a baseline. Keep the [policy model](read-access-plan.md) independent. No private data should enter the public deployment based on this experiment.

## What ran

Run `bash scripts/spikes/hapi-authz.sh` from the checkout with Docker, GNU date and Python 3. It starts the [pinned HAPI image](../deploy/docker-compose.yml) and PostgreSQL 16 on a disposable internal network with no host ports. It creates one synthetic Practitioner and four requested Tasks, labels two with k1 and two with k0, asserts Bundle counts, prints abbreviated SQL and removes both containers. The server reported HAPI 9.0.0 revision 28e4e97ccf. No application database or real identity is involved.

This traces ordinary queries without enabling partitions, RLS, Lucene or a custom interceptor. It establishes where predicates must apply. It does not establish authorization or production performance.

| Request | Observation |
| --- | --- |
| Task status=requested | Four matches. Candidate IDs come directly from HFJ_SPIDX_TOKEN |
| Same with accurate totals and page size two | Total four, two entries. The server persisted four IDs in HFJ_SEARCH_RESULT despite zero configured search reuse |
| Task owner:Practitioner.family=Proof | Four matches. HFJ_RES_LINK joins HFJ_SPIDX_STRING without either side reading HFJ_RESOURCE |
| Task _security=urn:demo\|k1 | Two matches. HFJ_RESOURCE joins HFJ_RES_TAG |
| Status plus that security filter with accurate totals and page size one | Total two, one entry. The tag and status predicates appear in the candidate query before its fetch limit |
| Direct Task read | Separate HFJ_RESOURCE and HFJ_RES_VER lookups |
| Version-specific read | HFJ_RES_VER joins HFJ_RESOURCE by resource ID with a version predicate |

In the status search HAPI later joined the resource and version tables to load bodies. Visibility enforced only there would come too late to determine which IDs matched. A root label alone also says nothing about the visibility of a chained target.

## Preferred next test — native partitions

Assign one stable partition to public content and one per restricted container. Bun resolves eligible partitions using current membership and agent scope. Pass only authenticated internal scope to a custom HAPI interceptor, stripping client assertions. Select one trusted owner on create, constrain updates to that owner and return a [set of readable partition IDs](https://github.com/hapifhir/hapi-fhir/blob/v9.0.0/hapi-fhir-base/src/main/java/ca/uhn/fhir/interceptor/model/RequestPartitionId.java#L490-L502) on read. Deny missing context. An issue-scoped agent needs an additional resource constraint or a dedicated exact-read path. A partition is too broad for that delegation.

Source findings from 9.0.0 guide the experiment.

- [Partition resolution](https://github.com/hapifhir/hapi-fhir/blob/v9.0.0/hapi-fhir-storage/src/main/java/ca/uhn/fhir/jpa/partition/BaseRequestPartitionHelperSvc.java#L56-L150) has special treatment for system requests and shared resource types. Questionnaire is explicitly non-partitionable. Use public definitions with private responses in the proof. A confidential form definition requires a separate solution.
- [Partition settings](https://github.com/hapifhir/hapi-fhir/blob/v9.0.0/hapi-fhir-jpaserver-model/src/main/java/ca/uhn/fhir/jpa/model/config/PartitionSettings.java#L163-L179) default to forbidding cross-partition references. Test private Task to public Practitioner and mixed transaction Bundles before adopting this model. Keep references from public content to private targets out of public payloads.
- [SearchBuilder](https://github.com/hapifhir/hapi-fhir/blob/v9.0.0/hapi-fhir-jpaserver-base/src/main/java/ca/uhn/fhir/jpa/search/builder/SearchBuilder.java#L624-L661) can take IDs directly from Hibernate Search. Partitioning forces nonempty full-text matches through a database stage on this path. Verify with Stoke's Lucene settings and mixed-visibility hits.
- [Search execution](https://github.com/hapifhir/hapi-fhir/blob/v9.0.0/hapi-fhir-jpaserver-base/src/main/java/ca/uhn/fhir/jpa/search/exec/BaseCacheAwareJpaSearchBundleProvider.java#L427-L513) passes partition scope through transaction, count and cached-result paths. Test subsequent pages after membership changes. Bind every continuation to actor, delegation and policy revision. Invalidate stale cursors and bypass shared Bun caching for private results.

## PostgreSQL alternative

An RLS design would need ownership for current rows, every version, searchable index rows, both endpoints of links and stored search state. A derived resource PID to immutable scope mapping must exist in the same write transaction as dependent records. Test insertion order, reindexing, deletes and restores. The SQL-only approach still needs controls for Lucene, binary downloads, exports, live events and background jobs.

Use separate migration and runtime roles. The [PostgreSQL RLS rules](https://www.postgresql.org/docs/16/ddl-rowsecurity.html) exempt superusers and BYPASSRLS roles, and normally owners. Replace the bootstrap database credential for runtime. Install trusted scope transaction-locally with [SET LOCAL](https://www.postgresql.org/docs/16/sql-set.html) on the physical connection after begin, before the first protected statement. Never apply session-wide identity in a pool. [HAPI transaction handling](https://github.com/hapifhir/hapi-fhir/blob/v9.0.0/hapi-fhir-storage/src/main/java/ca/uhn/fhir/jpa/dao/tx/HapiTransactionService.java#L266-L416) manages partition context and retries. A Spring transaction integration would have to cover every new transaction, retry, worker and nested boundary, with missing context denying access. A servlet hook alone cannot establish those guarantees.

**Gate.** Require exact expected rows and totals for public, single and multiple partitions, chained targets, includes, history, search continuations, pooled connection reuse, revoked access and mixed writes. Test against a small synthetic corpus with an independent expected-results matrix before timing large workloads. If native partition semantics cannot preserve ordinary Stoke references and workflow transactions, compare the cost of maintaining HAPI-specific controls with the [purpose-built store](fhir-store-spike.md) before extending the database schema.
