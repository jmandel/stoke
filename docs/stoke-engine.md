# The Stoke FHIR engine

## Manifesto

**A work group should be able to take its work home.** Give it the FHIR resources, versions, files and definitions. On another machine it should be able to reconstruct what it decided, who acted, which text they saw, and what remains open. It should even be able to build a better tool for the next meeting.

**A decision is worth more than a status.** A proposal, a vote, a reopening and a second vote are four events. Let someone follow the evidence a year later. Make the everyday view as simple as showing the decision that stands today.

**One question deserves one answer.** Ask for unresolved issues across the community in the workbench, in an agenda, or through an agent. With the same permissions, query and snapshot, get the same ordered set. A private tracker should disappear from the answer as completely as if it had never existed.

**Spend machine time to save volunteer time.** Twenty people opening the same issue should be cheaper than twenty independent searches. Publishing a correction should make the next read correct. A large historical export should never stall the person taking minutes.

**Let AI make the implementation more ambitious and the contract easier to inspect.** Give independent builders the same standard, fixtures and acceptance tests. Have them implement a clear reference evaluator and a fast execution path separately. When they disagree, reduce the failure to a tiny FHIR Bundle someone can understand. Keep every hard-won example. A claim of correctness should outlive the model that wrote the code.

## Goals

Build the engine inside Stoke. HAPI stays authoritative while we compare implementations. Judge the engine by the work it makes possible for HL7 and the application code it lets us retire.

1. **Make the standard executable.** Give profiles, SearchParameters, Questionnaires, OperationDefinitions and SQL on FHIR ViewDefinitions distinct, testable jobs. Publish the supported interactions in a CapabilityStatement. A normal FHIR client can perform ordinary work.
2. **Make the common question fast.** Cross-space and cross-tracker searches are ordinary queries. Support exact totals, correlated predicates, facets, bulk selection and attributable writes through the same access boundary.
3. **Make every committed change explainable.** Preserve full resource history, deletion markers, precise references, attribution and source evidence. Recover after a crash without losing a decision or counting it twice.
4. **Make trust explicit.** The user, delegated scope, operation, resource and current policy determine access. Apply it before matching, counting, ranking, linking or notifying.
5. **Make the implementation replaceable.** Restore a workspace from documented exports. Rebuild every search index without a model, a SaaS dependency or the original application process.

The first release would serve Stoke's documented R4 interactions. General-purpose clinical hosting, arbitrary FHIR releases, a terminology server and unrestricted server-side scripting are outside this proposal. Keep a qualified validator for profile and terminology work. A claim of full R4 support would require a much larger scope.

## Architecture

**One Bun service, one PostgreSQL database, one immutable file store.** Start with the existing TypeScript domain logic and a typed persistence interface. Keep search, write and authorization decisions in the same transaction where they need the same facts. Add another process only for measured isolation or throughput needs.

```mermaid
flowchart TB
  UI[Browser] --> API
  Agent[External agent] --> API
  API[R4 HTTP and operations] --> Context[Identity, delegation and policy]
  Context --> Read[Typed search plan]
  Context --> Write[Validate proposed change set]
  Definitions[FHIR definition package] --> Read
  Definitions --> Write
  Read --> PG
  Write --> PG[(PostgreSQL transaction)]
  Write --> Files[Staged immutable bytes]
  PG --> Versions[FHIR revisions and current pointers]
  PG --> Index[Search values, edges and hot projections]
  PG --> Queue[Committed delivery records]
  Queue --> Live[Recheck access and notify]
  Versions --> Export[Authorized snapshot]
  Export --> Views[ViewDefinitions to Parquet]
```

### Three promises at the storage boundary

| Operation | Promise |
| --- | --- |
| Read a version | The resource and its version identity travel together. The same history reference continues to resolve after reindexing and restore, subject to current access |
| Find a set | Match only visible facts. Determine one set of logical IDs, then order, count and page that set. Hydrate just the requested rows |
| Commit a change | Check the final graph and record all versions, search changes and pending deliveries together. A rejection leaves the workspace unchanged |

The application knows what resolving a FHIR issue means. The engine knows how to commit the resulting Task, QuestionnaireResponse and Provenance together. Changing a vote rule should require no engine migration. Adding an index should require no change to the form or client.

### What “pure FHIR” means here

- Every durable **workspace fact** is recoverable as a FHIR resource, a version, or bytes addressed through Binary. Preserve local profiles and extensions with stable public definitions. A private SQL column must never be the only place to find a membership, disposition or approval.
- Use [R4 HTTP and Bundles](https://hl7.org/fhir/R4/http.html) for exchange. Publish Stoke-specific operations for semantics that exceed standard search. Return OperationOutcome with machine-readable issues. Keep a documented history manifest for lossless backup because a generic FHIR create cannot recreate server-assigned versions and timestamps.
- PostgreSQL indexes, query plans, delivery leases, credentials and recovery journals are infrastructure. They have their own controls and retention. Live cursor positions and uncommitted edit deltas use a low-latency protocol. A saved shared draft has a FHIR representation. Never report an unsaved edit as durable.
- Authoritative resources use lossless [FHIR JSON](https://hl7.org/fhir/R4/json.html). Test decimal precision, partial dates, primitive extensions, markup, choice fields and reference versions across every parse, patch and export. A regular JavaScript number round trip loses the distinction between 2 and 2.00.

## Design from the work down

### A chair opens the agenda

The agenda embeds a workgroup query. The group may be responsible for both FHIR and CDA items. The chair can also read an internal tracker. Another attendee cannot. Neither has to pick a database or run three searches.

The page block, issue query language and an external agent all produce the same FHIR search or documented operation. The engine compiles it to a common plan. A workgroup is a filter. The owning tracker decides which issues can enter the result. Resolve visibility for each linked resource separately. An excluded issue cannot affect the total, a facet, a suggestion or the existence of a matching parent.

### A scribe records a decision

The scribe opens the resolution Questionnaire on version 12 of a Task. While they type, another chair changes the proposal. The original submission must fail its version precondition. Retain the answers locally and show precisely what changed before resubmission. No orphan response, stale vote, notification or audit claim of success.

On a successful retry, one commit records the new Task, the response bound to the applicable form version and attribution to the actor and any delegated Device. The first reader after acknowledgement sees the new version. A later reopening leaves the earlier decision available by version. A ballot submission linked to the issue keeps its own lifecycle.

### Two people edit minutes while an agent takes attendance

Send live edits immediately. Coalesce durable checkpoints by document and track the last acknowledged edit frontier. A writer reconnecting after a crash reconciles against that frontier. Attendance is a linked QuestionnaireResponse with its own version and authorization. It can update on screen without rewriting the whole week's minutes. Publishing identifies exactly which draft and response versions the published record cites. Ordinary cross-references may remain live when the author intends a live list.

### A workgroup leaves Stoke

Export authorized current resources, version history and deletion markers, referenced bytes, the definition package, policy references and checksums at one consistent cut. Enumerate omitted dependencies without disclosing private targets. Restore in an isolated database and repeat the same searches and history traversals. A portable archive is a release test.

## Design from the database up

### Store versions once

Use an internal integer identity for joins and a unique pair of resource type and logical ID at the boundary. Keep an append-only revision table and a narrow current pointer. Separate the opaque FHIR version string from the internal ordinal. Store a tombstone on delete. Keep imported Jira events and Confluence revision claims distinct from native FHIR versions.

Keep large bodies out of the hot scan. The current issue projection contains the internal ID, owner scope, tracker, responsible group, workflow state, sort keys and modification time. The page projection contains the parent, space, title and ordering information. Project facts from the FHIR body under versioned definitions. A projection must name the source revision and generation it represents. Detect divergence by independently recomputing sampled projections.

### Compile the definitions

1. Pin the R4 package, terminology dependencies and Stoke artifacts by canonical, version and digest. Validate inheritance, extension paths, choice types, search targets and dependency cycles at build time.
2. Compile each supported SearchParameter into a typed extractor. Preserve the identity of the repeating element that produced each value. Keep type-aware token, reference, string, date interval, quantity and numeric handling. Reject an unsupported expression during installation.
3. Use a simple interpreter as the executable reference. Compare every specialized extractor with it over fixtures and generated resources. Record the failing definition and minimal resource on disagreement. Test the interpreter itself against independent expected answers.
4. Generate the supported search inventory, client hints, agent guide and compatibility tests from the same versioned package. Keep SDC calculations, search matching and analytical projections separate even when they share a FHIRPath evaluator.
5. Install a new extraction generation beside the active one. Backfill by bounded ranges, replay concurrent changes, compare counts and values, then switch the active generation atomically. Retain the previous generation until its readers drain. Never serve a mixture of generations within one query.

**A concrete win.** Suppose a page has Alice's open action and Bob's completed action. A search for a completed action belonging to Alice must miss. Store the repeating element's identity alongside each extracted value. Correlate components only for a composite or an explicit same-element operation. Separate ordinary search parameters retain their standard independent meaning. This could eventually retire the [combined owner and completion token](../src/conformance/search-params.ts) without changing the meaning of existing links.

### Compile one visible set

Parse GET and POST search into typed terms before SQL generation. Validate modifiers, types and limits. Combine ordinary conjunctions and alternatives, same-child tests, reverse references and branch unions in one relational plan. Preserve FHIR semantics for missing values, negation, date precision and token systems. Apply each criterion at its declared level.

```text
visible Tasks
  → intersect responsible group and workflow criteria
  → test existence of a visible child satisfying both predicates
  → union additional branches and deduplicate by logical ID
  → exact total and facets when requested
  → stable sort with unique tie-breaker
  → requested window of IDs and versions
  → fetch bodies and separately authorized includes
```

Use indexed existence tests for sparse filters, ordered index walks for shallow pages, and explicit deduplication for true unions. Benchmark each against skewed data. The query planner can change algorithms without changing meaning. Use a single snapshot for a page and its exact total. Honor [R4 search controls](https://hl7.org/fhir/R4/search.html) and keep estimates explicitly distinct. Do not expose a lower bound as an exact count.

Support random offset jumps for the workbench. Use a bound, expiring continuation with an ordered ID/version snapshot for repeatable multi-page scans. Bind continuations to the query, actor, delegation, policy revision and index generation. Expire on access changes. A stable sort alone cannot prevent a moving issue from skipping pages. Limit concurrent snapshot space and fail explicitly when a repeatable scan cannot be retained.

### Make authority part of planning

Resolve verified facts inside the request and constrain the scope before every match. One stable ownership key per independent boundary is enough. A narrow delegation also constrains the object and permitted children. A role change invalidates the authorization decision without touching the governed documents.

Use a non-owner runtime role, transaction-local scope and row policies on all independently readable tables. The [PostgreSQL experiment](access-pg-spike.md) supports evaluating the scope once per statement. Avoid a permission service call per row. Recheck the source and target of links. Reject publication of restricted display text in public resources. Keep management records under their own rules. An inaccessible direct read and an absent ID have the same external response.

For revocation, serialize local policy changes against dependent writes using a shared policy generation lock or an equivalent validated conflict. Compute term expiry independently of explicit writes. Reauthorize live recipients and subsequent pages. An external identity feed has a freshness limit that must be documented. No claim of immediate revocation before Stoke learns of the change.

### Commit one graph

Preflight size, syntax and expensive deterministic form checks outside the write transaction. Inside it, resolve conditional identities, allocate logical IDs, rewrite local Bundle references, lock affected records in deterministic order and recheck all read dependencies. Use unique constraints or serializable predicate checks for competing conditional creates. Include policy, workflow and questionnaire versions in that read set.

Validate the final graph, apply version preconditions, append revisions and update exact indexes, ownership and delivery records in one commit. Return transaction responses in original order. Retry only internal conflicts with bounded attempts. A stale external precondition remains a 412. Deduplicate an ambiguous client retry through a documented operation identifier bound to actor, action and payload. Reject reuse with different content. Recheck access before returning a retained result.

Stage immutable file objects before the database commit. Authorize byte delivery via the referenced FHIR object. Garbage-collect abandoned uploads after a grace interval, respecting versions, backups and in-flight transactions. Restore tests must verify byte digests.

### Make recovery routine

Use an outbox in the same transaction as the resource change. Multiple consumers claim work with leases. A preallocated sequence is not commit order. Reconcile by resource version and unacknowledged records, with a snapshot resync for gaps. Deliver at least once with idempotent consumption. Never treat a notification as the decision itself.

Start with exact indexes updated at commit. If text indexing later moves off that path, publish a watermark and merge the small committed tail for read-your-writes. Start private responses uncached. Coalesce identical public reads only at the same generation. A stale in-flight fill may never overwrite a newer version. Durable operations, presence and background scans have separate queues and explicit overload behavior.

## Engineering standard

### A workload and a budget

The [90-minute rehearsal](load-driver.md#90-minute-quarter--december-14-2026-utc) used 450 participants in 20 rooms, 50 editors and 400 followers. It delivered 5,832,000 peer edits and checked 300 decisions. It also recorded a timing failure. Relay recovery and CPU steal were confounders. Use the same workload for both engines and alternate the run order.

| Journey | Earlier protocol p95 | Proposed protocol p95 target |
| --- | ---: | ---: |
| Peer edit | 348 ms | 150 ms |
| Durable draft save and announcement | 2,169 ms | 500 ms |
| Filtered issue list | 1,438 ms | 400 ms |
| Issue, discussion and attachments | 781 ms | 300 ms |
| Resolution submission | 1,116 ms | 500 ms |

These are proposed goals. Collect browser input-to-paint separately. Report cold and warm p50, p95, p99 and worst case, scheduled start delay, errors and data correctness. Record query shape, rows examined, heap reads, WAL bytes, connection wait, validation, serialization, fan-out, GC and network time. Compare on equal CPU, memory and storage. Run with background import and analytics separately. An improvement in SQL cannot explain away a slow keyboard or relay.

### A test for every search optimization

Build two small databases from the same fixtures. The first contains all data. The second contains only the resources and references the fixture says the caller may see. Construct the second offline from explicit expected visibility, independently of the production policy evaluator. Execute the optimized scoped query on the first and the reference query on the second.

Compare match IDs in order, exact totals, page boundaries, included IDs, facets and suggestion order. Add a hundred invisible matches, including some with a shared public author. The answer should stay identical. A full-text scorer using global document frequencies can fail this test even when it removes hidden hits. Prefer deterministic field and recency scoring or compute statistics within the visible corpus. Compare opaque cursors by following them. Test errors and private-dependent cache invalidation separately.

The [partition experiment](hapi-partition-spike.md) gives this test a concrete starting point. Its ordinary cross-partition search succeeded while a related-resource query returned too many primary matches. A correct implementation must pass both.

### How AI earns its place

Keep a checked-in corpus of small FHIR examples with expected visible IDs, precise versions, failures and durable side effects. Assign separate implementations to generate adversarial combinations of ordinary data, interpret the definitions and optimize execution. Have an independent reviewer translate the written intent into expected results before seeing the implementation. Minimize disagreements to permanent fixtures. Pin generated artifacts and review diffs. An LLM is never required to authorize a read, calculate a vote or restore a backup.

For each fast path, require the slow equivalent, a repeatable benchmark, a resource budget and a way to turn it off. For each data migration, prove restore first. For each advertised operation, run a browser-independent agent journey through the published endpoint. Verify that the same task with narrower authority reveals no extra facts.

## Implementation plan

### Decisions from review

- Keep the engine internal to this repository. Give it a clean embedded interface and a FHIR HTTP adapter. Extract a separate project once stable if useful. External adoption does not determine scope.
- Ship R4 first. Pin the core package and make release-dependent types, search definitions, validation behavior and wire semantics explicit. Review R6 evolution at these boundaries. Record intentional differences, with fixtures where they affect design. Make no R6 compatibility claim.
- Support generic resource storage across R4 types. Prioritize deep behavior for the interactions Stoke uses. Validate on entry. A pinned external Java validator is acceptable initially. Isolate its lifecycle and failure modes behind an interface returning OperationOutcome. Record which checks require external terminology. Reject a write when a required check cannot run.
- Build in TypeScript on Bun with PostgreSQL and filesystem or S3 storage. Plan for a Rust port after the TypeScript implementation works. Keep the contracts, examples, expected results and benchmark inputs language-independent. Avoid a second implementation until the first is sound.
- Run beside HAPI in disposable environments. Compare behavior against the standard and independent expected answers. HAPI differences need explanation. Replace HAPI only after review. Avoid permanent dual writes and fallback reads that mask missing capability.

### Milestones and exit criteria

| Stage | Deliverable | Evidence to proceed |
| --- | --- | --- |
| 1. Search and isolation | A runnable embedded engine backed by disposable PostgreSQL. Load pinned R4 and Stoke SearchParameters, project Tasks and Compositions, search across scopes and include shared people | Exact match and include sets, totals, global order, ties and continuation pages agree with independent fixtures. Invisible additions cannot change results. Repeat with one delegated issue and access revoked between pages |
| 2. Decisions | Versioned storage, entry validation, transaction processing and a narrow R4 HTTP surface. Resolve, reopen and revote using existing workflow definitions | Race two submissions. Prove one winner, one 412, no partial writes, exact historical attribution, idempotent retry and correct post-commit reads after restart |
| 3. Everyday work | Wire the existing client and agents to the isolated engine. Expand search, forms, attachments, draft checkpoints, live events and analytics by observed use | Replay a week of minutes and a cross-tracker workbench journey. Verify public exports, scoped subscriptions and revocation. Publish the tested CapabilityStatement and a list of gaps |
| 4. Operational proof | Repeatable offline import, export, restore, reindex and failure recovery. Compare identical workloads against HAPI | Reconcile versions, tombstones, bytes and search results. Run cold and warm benchmarks and the 90-minute rehearsal. Quantify application code retired and remaining maintenance cost |
| 5. Decision | Recommend keeping HAPI, continuing the engine or adopting it. Document rollback and outstanding risks | Human review before any change of authority. Once behavior is stable, reuse the fixtures and performance profiles to scope the Rust port |

### First checkpoint

Start with the [partition experiment](hapi-partition-spike.md). Check in portable synthetic FHIR fixtures with a public and two restricted trackers, two spaces, shared people, linked children and expected results by identity. Resolve scopes in trusted test code independently of client query parameters. Keep a PostgreSQL projection and a simple evaluator over prefiltered resources. Compare both with the expected results. Exercise the engine through the embedded API and one HTTP search path. Provide a command that creates and tears down the test database, plus a minimal example showing how to inspect a match.

The first checkpoint is deliberately small enough to review before expanding the write path. Report what actually ran, any differences from HAPI, measured query costs and unsupported behavior. Keep the [implementation inventory](fhir-store-spike.md) and [storage comparison](storage-decision.md) as background.
