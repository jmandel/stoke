# OpenSearch for discovery

**Deferred.** PostgreSQL remains the default. No experiment is scheduled.

Revisit OpenSearch if people repeatedly miss relevant documents because they
use different terminology, or if measurements show that text retrieval or
facet computation limits capacity. For example, [Stoke’s issue search
probe](../engine-discovery.md#r81--partial-issue-matches) missed “webhook
credentials” but found the issue with “endpoint authorization”.

The [ParadeDB experiment](../neon-paradedb-spike.md#r83--review-of-the-completed-experiment)
reduced waits in text matching without improving application latency or
demonstrating better relevance. A separate search service would let us test
independent resource allocation and hybrid retrieval. It would also add a
second copy of searchable content to operate and keep current.

## What would justify adopting it?

Compare PostgreSQL and OpenSearch on the same corpus and total hardware
budget. Use human-reviewed tasks, including paraphrases, exact issue keys,
recent minutes and searches across several spaces. Measure end-to-end
latency under mixed reads and writes, indexing lag, memory and recovery cost.
Look for a clear gain on held-out tasks or a repeatable reduction of at
least 20% in p95 latency at comparable relevance.

Keep authoritative resources, permissions and exact FHIR search in PostgreSQL.
Apply current scope and delegated access restrictions before ranking, limiting
and counting facets. Rechecking returned IDs alone cannot protect counts or
recover visible results displaced by stale hits. Test moves into private
spaces, revocations, edits, deletes, rollback and rebuilds with indexing
deliberately delayed. Fall back to PostgreSQL whenever freshness or visibility
cannot be established.
