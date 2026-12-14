# Searching across HAPI partitions

**One search can span several permitted spaces or trackers.** In an isolated HAPI 9.0.0 R4 server, a single Task search and a separate Composition search each returned globally sorted results with the right totals and next pages across two visible partitions while excluding the third. Bun did no merging.

**Do not rely on this configuration for private data.** A separate relational search with an included reference failed the visibility check. The public identity should have matched two resources. For each resource type, the Bundle reported a total of six and returned six primary resources plus the shared referenced resource. The discrepancy was in the primary matches. This experiment did not separate the effects of server configuration, interceptor implementation and HAPI behavior. It establishes a failed acceptance criterion for this fixture, without identifying an upstream cause.

## Isolated experiment

The [test driver](../scripts/spikes/partition/check.py) creates one public Practitioner and six Tasks and six Compositions pointing to that person. The dates alternate between three visibility contexts. The partition represents an access boundary. Real workgroup filters and tracker definitions were outside the test.

| Read scope | Globally descending days, separated by page | Total for each type |
| --- | --- | ---: |
| Public | 4, 2 | 2 |
| Public and ADMIN | 6, 4 / 3, 2 | 4 |
| Public and OPS | 5, 4 / 2, 1 | 4 |
| All three | 6, 5 / 4, 3 / 2, 1 | 6 |

The driver requests `_total=accurate` and `_count=2`, sorts Tasks by authored date and Compositions by document date, and follows HAPI's next links under the same identity. PostgreSQL logged an IN predicate on partition IDs before sorting and limiting rows. This is a small correctness check with distinct dates. Large result sets and stable tie breaking still need measurement.

For both resource types, ADMIN could read an ADMIN resource, its first version and its history. The public identity received HTTP 404 for each. An ADMIN transaction then completed a Task with a version precondition and created a QuestionnaireResponse and Provenance referencing the Task and public Practitioner. The Task gained a second version. ADMIN and the identity with all three partitions each saw one response and one Provenance. Public and OPS each saw zero. This tests the shape of one workflow write within a single owning partition. It does not exercise Stoke's authorization rules, rollback, mixed-owner writes or private Questionnaire definitions.

## Repeat the positive cases

Run `bash scripts/spikes/partition/run.sh` from the checkout with Docker, unzip, Python 3 and JDK 21. Set JAVAC to the compiler path if needed. The script builds the [fixture interceptor](../scripts/spikes/partition/SpikeScope.java) against the pinned starter's libraries, starts disposable PostgreSQL 16 and HAPI containers on an internal network without host ports, and removes them afterwards. The harness covers the successful cases above. It omits the failed relational case.

The starter used logical partitions, public default ID 0 and named partitions 2 and 3. Cross-partition references were enabled for the shared Practitioner. A test header stands in for trusted scope from Bun and has no authentication. Never install this fixture interceptor in a deployed server. Lucene, subscription delivery, exports, mid-session revocation, user switching and the full Stoke application were outside this test.

The [storage analysis](hapi-authz-spike.md) explains why query shape matters. A future integration would need server-side scope independent of client input, explicit coverage for every supported search shape and a separate check for every returned resource. Reject unverified operations before execution. A response check alone cannot guarantee accurate totals.
