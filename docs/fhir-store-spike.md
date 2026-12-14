# A PostgreSQL FHIR store for Stoke

**Design spike, no change to the running site.** A native store could make access control, cross-tracker search and live delivery simpler. The main cost is owning the FHIR contract that HAPI implements today. I would first prove a single issue journey in isolation. Switching durable storage requires an explicit decision to relax the standard HAPI requirement.

## What we actually need to replace

At revision `4249159`, `bun scripts/reference.ts` checked 183 definitions and compiled 28 custom SearchParameter expressions. Counting resources in `bun scripts/reference.ts --bundle` gives 78 StructureDefinitions, 22 each of OperationDefinition, CodeSystem and ValueSet, ten Basic resources and one Questionnaire alongside those searches. Fourteen custom searches are for Task, nine for Composition and five for other types. These counts describe the [bundled catalog](../src/conformance/catalog.ts). Standard R4 searches, installed instance definitions and arbitrary requests forwarded to HAPI extend that surface.

The [server](../server.ts) has eleven resource-specific write rules. Its public transaction handler accepts POST, PUT, PATCH and DELETE entries. It rejects batch and mixed read/write entries. It converts JSON Patch or FHIRPath Patch to a checked write. Binary uploads have a separate path. Internally the server generates more writes, including Provenance, counters and records of actions. Importers, the calendar and agent services also use storage. A generic write rule count is **not** a resource allowlist.

| Current consumer | Minimum contract to preserve |
| --- | --- |
| [Issue search](../src/query.ts), [branch unions](../src/orSearch.ts), [child predicates](../src/childSearch.ts) | Repeated parameters, token alternatives, dates, negation, missing fields, contains, chains, reverse chains, a same-child predicate, narrative text, deterministic multi-column ordering. The compiler emits up to 24 branches before a limited `_filter` fallback |
| [Page trees and scans](../src/scan.ts), [discovery](../client/discovery.ts), [requests](../client/Requests.tsx) | Accurate counts, offset and next links, `_elements`, `_include`, `_text`, `_content`, template URI prefixes. Current full-text paging explicitly checks for HAPI's `_getpages` |
| [Workflow](../src/workflow/server.ts) and [agent guide](../src/agent/llms.ts) | Read, vread, versioned update, conditional create, historical references, transition answers and atomic definition remapping of up to 2,000 Tasks plus generated entries |
| [Conformance checks](../scripts/check-conformance.ts) | CapabilityStatement, profile snapshots and real positive and negative validation via `$validate`. Retain a pinned R4 validator and package cache as an independent component |
| [Live changes](../src/live/server/backstop.ts), [analytics](../src/analytics/extract.ts), [files](binary-storage.md) | System history, consistent version snapshots and dereferencing external bytes. The existing SQL reader joins HAPI tables directly |

**Small experiment.** I compiled the catalog's 14 Task expressions with the project's `fhirpath` and R4 model. A synthetic in-progress, urgent Task with an owner, requester, description, tracker, group and one indexed field yielded nine values, including both participants and both numeric sort keys. Four runs over 1,000 fresh clones took 118, 86, 71 and 71 ms in Bun. This measures cloning and expression evaluation only. It establishes a plausible way to share definitions. It says nothing about throughput on long pages, SQL writes or search accuracy. A concrete discrepancy to resolve first is `status-order` grouping several states together while the [branch comparator](../src/orSearch.ts) orders them separately.

## Proposed boundary

Keep one external FHIR endpoint. Bun owns identity, application rules, forms, patch processing and operations. Introduce a request-scoped store interface for read, vread, history, search and transaction. A HAPI adapter keeps the baseline running. A PostgreSQL adapter receives the same validated FHIR resources and returns FHIR Bundles and OperationOutcomes. Both use the same contract tests. A deployment chooses one authority for a whole transaction. Never split writes or silently fall back to an unrestricted server.

### Storage sketch

| Relation | Key and contents |
| --- | --- |
| resource | Unique (type, logical ID), internal ID, immutable security context, owning object for narrow delegations, current revision pointer, deletion state |
| revision | Unique (internal ID, FHIR version ID), internal ordinal, commit time, verb, full R4 JSON or deletion marker, optional immutable blob key. Preserve imported versions as opaque strings |
| reference | Source, path, resolved target and optional target version. Keep canonical, local, contained and external references distinct |
| search_value | Parameter identity and source, with typed token system/code, normalized string, exact numeric, date interval, URI or reference values. Keep repeated values separate |
| issue_index, page_index | Rebuildable current projections for high-volume sorting and filtering. Index tracker, status, modified and ID together, and space, parent and title together. Use separate narrative and content text vectors |
| delivery | Transaction identifier, ordinal, changed resource and version, operation, delivery state. Rebuild payloads from authorized versions |

Store the exact serialized [R4 JSON](https://hl7.org/fhir/R4/json.html) with lossless decimal handling. Preserve precision, primitive extensions, array order, XHTML and unfamiliar ordinary extensions through the entire parser and patch path. Reject unsupported modifier semantics. Normalize only derived values. Keep a versioned extraction registry bound to the published SearchParameters. Rebuild changed indexes alongside current ones, catch up concurrent writes and switch atomically after comparing results.

Apply the [same policy model](read-access-plan.md) to both stores. Derive the internal context from the tracker for an issue and the space for a page. Resolve child ownership on the server. Enforce it on revisions, projections, both sides of references, file reads and queued work. Unknown ownership fails closed. Readers cannot supply their own context. No new security coding is necessary for the internal join. Preserve supplied legitimate security metadata and export the policy and owner references needed to rebuild the mapping. RLS needs a separate proof for connection pooling, joins and background roles.

### Walk one decision through the store

1. Load the current Task, role evidence, workflow and Questionnaire under the caller's scope. Run the existing transition engine. Pass the versions of all decision inputs into the commit.
2. In one database transaction lock affected heads in stable order, including permission and definition revisions. Recheck authorization, effective dates, agent scope, application preconditions and versions. Use uniqueness constraints for request IDs and tracker keys. Detect concurrent changes to the matching set for bulk operations with serializable isolation or a shared generation lock.
3. Resolve conditional creates, allocate IDs and map Bundle fullUrls before resolving references. Write Task, QuestionnaireResponse and Provenance targeting the exact new versions. Advance the heads, replace touched indexes and enqueue changes together. A stale If-Match returns 412 without any partial results. For deletes validate remaining references against the final graph and retain a tombstone.
4. Return [R4 HTTP](https://hl7.org/fhir/R4/http.html) status, Location, Last-Modified, ETag and requested representation. Preserve transaction response order even if execution order differs. Support historical reads, deleted-state responses and OperationOutcome details without revealing inaccessible objects.
5. Deliver after commit. Claim pending events with retries and deduplicate by resource/version and recipient. Never assume a sequence allocated before commit reflects commit order. Keep per-object ordering, recheck recipients at dispatch and reconcile SSE gaps by rereading. Live cursors and Yjs sessions remain in Bun with explicit revocation.

### Queries and paging

Translate GET and POST `_search` into one validated tree with parameterized SQL. Use correlated existence tests for repeats, joins and negative matches. Constrain every relation before matching. A hidden comment cannot cause its parent to qualify. Compile all same-child conditions against a single child. Execute `Task/$or` as a database union of distinct eligible IDs before ordering and paging. Preserve [R4 search semantics](https://hl7.org/fhir/R4/search.html) for totals, included rows and reduced resources. Reject unsupported expressions with a clear outcome and list supported features in metadata.

Use a stable ID tie-breaker. Execute accurate counts and the page under one snapshot. Keep offset support for random jumps. For exhaustive scans, retain short-lived ordered ID/version lists under an opaque cursor bound to the caller, query and policy generation. Reauthorize every page and expire on access changes. Update the HAPI-specific page parser. Benchmark PostgreSQL text search and substring indexes against actual issue keys, dotted FHIR paths, punctuation, prefixes and phrases before retiring Lucene. Declare any intentional language changes explicitly.

### Files and analytics

Stage an immutable object before committing its guarded reference. Clean up unclaimed objects only after a grace period and a check across retained versions. Keep Binary and DocumentReference behavior and backups consistent. Replace only the HAPI extraction adapter for analytics. Stream one repeatable-read public snapshot of approved current and historical versions into the existing SQL on FHIR projections, then compare Parquet rows and history coverage. Existing snapshots and direct SQL jobs need their own access review.

## Prove or stop

1. **Isolated vertical slice.** Load identical synthetic Tasks, comments, two trackers, a public workgroup, a private page and a workflow into disposable stores. Run a scoped search, include parents, resolve an issue, replay a stale submission and recover its exact history. Check the access matrix, scoped agent and a live recipient revoked between commit and delivery. Compare ID sets, ordering, totals, versions, errors, events and attribution.
2. **Measure the missing surface.** Collect sanitized method, resource, parameter and modifier shapes from local browser journeys, scripts and agent tests. Include import and restore. Add golden tests for every observed shape and document unsupported external queries. Compare latency, write amplification, storage, index rebuild time and restore time under identical rehearsal data. Require a material operational benefit before widening the experiment.
3. **Rehearse migration offline.** Freeze a disposable HAPI copy with its blobs. Enumerate versions, tombstones, identifiers, tags, profiles, security metadata, references, timestamps and files. Preserve source revision records separately from FHIR version history. Reconcile counts by type and version, digests of content and bytes, and all historical links. Flag gaps and quarantined records explicitly. Rebuild derived tables. Run the browser journeys, scoped agent tests, conformance suite and a failure/restart drill.
4. **Cutover only after review.** A demo can reset from fixtures. A retained workspace needs a write freeze, final reconciliation and a tested reverse migration for new writes before promising rollback. Retire HAPI-specific cache windows, scan workarounds and SQL jobs only after parity. Stop if the native store loses conformance, confidentiality or historical evidence, or if HAPI can meet the same requirements with less ongoing maintenance.
