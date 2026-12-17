# FHIR R4 search compatibility and improvement tracker

**Baseline · 16 December 2026 · native PostgreSQL reader · FHIR 4.0.1**

Stoke can answer sophisticated questions across issues, comments and pages. Three limits matter most for broader adoption. A successful search can still omit a valid match. Most resource types have no type-specific search parameters. A long search depends on the worker that produced the first page.

**R150 review · 54 items verified locally, one accepted limit and four open out of 59.** [Generation 14](engine-capacity.md#r85--search-catalog-upgrade) passed full-corpus readback on a disposable clone. Generation 15 adds [local terminology](engine-search.md#local-terminology) and Community placement references. Its [full rehearsal](engine-capacity.md#r103--generation-15-publication) passed on the isolated copy. The [progress log](#progress-log) records evidence and open work. [Summary and field selection](engine-search.md#request-a-summary-or-specific-fields) now cover read, vread and search. Generation 12 adds searches within a single repetition. [Upgrade evidence](engine-capacity.md#r73--search-within-a-single-repetition) covers an isolated clone. [Both preview sites](stoke-delivery.md#site-verification) passed a generation 15 reset. **R4-605** remains open for in-place upgrades. [R59](engine-capacity.md#r59--facets-and-graph-scale) covers facets and the remaining graph limits.

[Matching](#matching-and-request-semantics) · [Resources](#resource-coverage) · [Standard features](#standard-search-features) · [Boolean search](#filter-and-correlation) · [Text](#text-and-discovery) · [Scale](#pagination-and-scale) · [Tests](#assurance-and-release) · [Notes](#progress-log)

## What remains after the Neon handoff

The [engine work queue](engine-r4-queue.md#integration-review--16-december-2026) separates demonstrated capability, build configuration and live deployment. The broad preset selects 1,693 core assignments. The default Stoke profile remains unchanged.

The 59 items track decisions and tests for Stoke’s R4 search API. The [installed registry](../src/engine/metadata/r4.json) has 174 core resource and parameter pairs. The [inventory](../src/engine/metadata/inventory.json) identifies three more with special handling, 1,528 deferred and 13 blocked. Of the deferred assignments, 93 have demonstrated behavior and 1,435 still need verification.

| Scope | Decision and remaining work |
| --- | --- |
| R4-209 and R4-213 | Optional Quantity, Range, Age and Duration queries verified within the [documented unit scope](../src/engine/search/quantity.ts). Money is separate. Opt-in contained search passed after correcting cross-parent matches, URL binding and sort validation. It is disabled on both preview sites. |
| R4-109 and R4-110 | Offline [presets and validation](../src/engine/metadata/README.md) integrated. Each build still has a single registry. |
| R4-211 and R4-304 | All 32 quantity composites can now be selected via the generator. Tests include separate repeated Observation components. The default profile keeps its existing selections. |
| R4-103 | Practitioner contact search remains intentionally disabled on both sites. |
| R4-404 to R4-406 | Ranking, vocabulary and hybrid retrieval remain open product research. The ranking experiment regressed recent minutes. Keep stock PostgreSQL. |
| R4-605 | Verify an upgrade that preserves existing data separately from the fresh imports used for preview. |

## How to use this file

Each checkbox is one issue. Keep its ID stable. The first sentence describes the baseline. The remaining text defines what to verify or decide. Priorities are proposed for Stoke.

| Label | Meaning |
| --- | --- |
| P1 | Address first because of correctness, operational risk or a current Stoke workflow |
| P2 | Improve interoperability or remove a significant implementation limitation |
| P3 | Pursue when a consuming workflow justifies it |
| Defect | Reproducible mismatch with published search behavior |
| Recommendation | R4 recommends different behavior or leaves discretion to the server |
| Optional | Additional standard capability outside the current contract |
| Trial | Gap in the trial-use R4 `_filter` language |
| Extension | Stoke-specific behavior that needs an explicit portability boundary |
| Operational | Precision, performance, availability or deployment concern |
| Assurance | Missing evidence or regression protection |
| Relevance | Search quality improvement outside exact FHIR matching |

Leave incomplete items unchecked. Append dated notes to the [progress log](#progress-log) with the ID, owner, state, evidence and next action. Items start **open**. Use **working**, **blocked**, **deferred**, **verified**, **accepted limit** or **reopened**. Check a box only for verified work or an explicit decision to accept a limit. Record that distinction in the log. Reopen a checkbox if the evidence changes. Add new IDs without renumbering earlier ones.

For search changes, record the revision, fixture, grant and result IDs. Verify counts and continuation pages as well as the first page. Update the generated contract and migration guidance when behavior changes. Record live rollout separately from local verification.

## Evidence and interpretation

The [R55 review](engine-r4-review.md) records 59 ordinary passes, four passing extensions, three recommendation flags, two trial-use flags and six optional omissions across 74 probes. All 18 original defect flags and both metadata flags cleared on that replay. This covers the [frozen cases](engine-r4-cases.md). The findings below include additional paths outside that suite.

The local R55 run passed 403 engine tests. The 5,256 advertised-parameter checks covered 1,314 type/parameter pairs, each with GET and form POST, a normal input and an unsupported modifier. An empty database establishes dispatch and rejection behavior. Correct membership requires populated fixtures.

The [R4 conformance rules](https://hl7.org/fhir/R4/search.html#conformance) give servers considerable latitude over parameter support. The [reader guide](../src/engine/conformance/README.md) describes the installed contract. The [search guide](engine-search.md) describes app behavior. This baseline makes no claim about which build is live.

### Earlier fixes to preserve

These are local R55 regression expectations. Reopen a related issue or add a new one if a check fails.

| Area | Verified behavior in the [R55 replay](engine-r4-review.md) |
| --- | --- |
| Wire format and selection | Empty searches omit empty entry arrays. Selected fields retain required elements, modifiers, choices and referenced contained data. |
| HTTP and metadata | Form media types, JSON negotiation, error codes, continuation formats and advertised filter and canonical definitions were corrected. |
| References and visibility | Local absolute and relative references agree across search, chains and includes. The app routes standard resource reads through the scoped reader. |
| Strings, tokens and dates | Ordinary string search folds combining accents. Exact strings retain them. Escaped token delimiters and minute-precision dates have dedicated tests. |
| Presence | A text-only concept or identifier-only reference counts as present without inventing a searchable code or target. R4-001 covers the separate system-only lookup. |

## Matching and request semantics

See the [extractor](../src/engine/metadata/index.ts), [query compiler](../src/engine/query.ts) and R4 rules for [tokens](https://hl7.org/fhir/R4/search.html#token), [references](https://hl7.org/fhir/R4/search.html#reference), [errors](https://hl7.org/fhir/R4/search.html#errors) and [HTTP search](https://hl7.org/fhir/R4/http.html#search).

- [x] **R4-001 · P1 · Defect — System-only tokens.** A Coding or Identifier with a system and no code or value loses its system during extraction. Preserve searchable system evidence without inventing a code. Verify the fixture below on ordinary, negated, Boolean and optimized paths, including updates and backfill.
- [x] **R4-002 · P1 · Recommendation — Versioned chains.** A chain evaluates the current target while a forward include can return the specified historical revision. Evaluate the referenced version or return an explicit R4 warning when falling back. Test a renamed owner, a deleted target and an inaccessible version. Keep historical include traversal terminal until historical edges are available.
- [x] **R4-003 · P1 · Recommendation — Ambiguous IDs.** `Task?owner=123` can match both Practitioner/123 and Device/123. Resolve ambiguity without disclosing hidden targets. Verify the rejection or documented policy with a shared ID, a hidden collision and typed requests. Ambiguous forward chain types already fail.
- [x] **R4-004 · P2 · Defect — Empty parameters.** `Practitioner?family=` currently fails. Ignore empty ordinary parameters consistently for GET and form POST, including repeated values. Verify the self link reflects effective criteria. Preserve rejection of malformed nonempty values.
- [x] **R4-005 · P2 · Defect — Boolean token grammar.** The compiler accepts `Practitioner?active=urn:example|true`. R4 disallows pipe syntax for Boolean, URI and ContactPoint token sources. Derive validation from the source datatype. Test valid bare values, empty systems and supplied systems.
- [x] **R4-006 · P2 · Recommendation — Token case.** Ordinary token equality uses case-sensitive comparison without CodeSystem case rules. Define a versioned policy for known and unknown systems. Keep ordinary `_id` case-sensitive and verify that converting a search to `_filter` preserves the intended semantics.
- [x] **R4-007 · P2 · Recommendation — Handling preferences.** Unknown parameters return 400 by default. [Explicit leniency](engine-search.md#handling-unsupported-parameters) drops unknown top-level filters and identifies the effective search. Test that unsupported modifiers still fail with an OperationOutcome and ignored filters never appear as applied.
- [x] **R4-008 · P3 · Operational — Timestamp precision.** Ordinary matching accepts up to 18 fractional digits and rounds to PostgreSQL microseconds. Decide whether to preserve finer precision, reject it, or retain documented rounding. Test adjacent instants, carry into the next second, sort order and equality boundaries.

### Minimal fixture for R4-001

Use synthetic data in a disposable database. Give the same reader access to A–C. Put D in a scope the reader cannot see.

| Practitioner | Identifier values |
| --- | --- |
| A | One identifier with system `urn:members` and no value |
| B | Same as A, plus system `urn:other` with value `42` |
| C | System `urn:members` with value `42` |
| D | Same as A, restricted |

| Query, shown decoded | Expected IDs |
| --- | --- |
| `Practitioner?identifier=urn:members\|` | A, B, C |
| `Practitioner?identifier=urn:members\|42` | C |
| `Practitioner?identifier=42` | B, C |
| `Practitioner?identifier:missing=false` | A, B, C |
| `Practitioner?identifier:not=urn:members\|` | None |

Generation 6 records an internal presence term for A. B already emits a token for the other identifier. Neither retains the system-only value. Repeat with Task.code containing multiple codings. A fix must preserve the association between system and code within each repetition.

## Resource coverage

Of 146 catalogued types, 18 have type-specific indexes. The remaining 128 have six common indexed fields (`_id`, `_lastUpdated`, `_profile`, `_security`, `_source`, `_tag`) plus applicable special searches. The counts below compare distinct type-specific core codes in the [installed metadata](../src/engine/metadata/r4.json) and the `SearchParameter` files in `hl7.fhir.r4.core#4.0.1` whose base includes that type. Common parameters and Stoke additions are excluded. Gaps are examples. The [complete inventory](../src/engine/metadata/inventory.json) gives the disposition of each base assignment, including inherited and blocked expressions.

| Resource | Installed / package | Gaps | Issue |
| --- | ---: | --- | --- |
| Organization | 4 / 13 | address-city, address-country, address-postalcode, address-state | R4-101 |
| PractitionerRole | 5 / 13 | endpoint, identifier, location, service | R4-102 |
| Practitioner | 5 / 17 | communication, address-city, address-country, address-postalcode | R4-103 |
| Group | 8 / 10 | exclude, managing-entity | R4-104 |
| Task | 19 / 19 | None | R4-105 |
| Composition | 16 / 18 | encounter, patient | R4-105 |
| Communication | 12 / 15 | encounter, instantiates-canonical, patient | R4-106 |
| DocumentReference | 16 / 25 | authenticator, custodian, event, facility | R4-106 |
| Appointment | 8 / 17 | appointment-type, based-on, patient, reason-code | R4-107 |
| Provenance | 9 / 10 | patient | R4-107 |
| Questionnaire | 11 / 19 | context-quantity, context-type-quantity, context-type-value, context-type | R4-108 |
| QuestionnaireResponse | 10 / 12 | encounter, patient | R4-108 |
| Basic | 6 / 6 | None | R4-109 |
| Device | 5 / 13 | location, manufacturer, model, patient | R4-109 |
| Library | 10 / 24 | composed-of, content-type, context-quantity, context-type-quantity | R4-109 |
| List | 10 / 12 | encounter, patient | R4-109 |
| MeasureReport | 8 / 9 | patient | R4-109 |
| Subscription | 6 / 6 | None | R4-109 |

- [x] **R4-101 · P1 · Optional — Organizations.** Add name, identifier, active and partof. Verify a multilevel organization tree, duplicate names and private nodes.
- [x] **R4-102 · P1 · Optional — Practitioner roles.** Add organization, practitioner, role, active and date. Verify active and expired appointments and the three searches below. Directory listings must never confer permissions by themselves.
- [x] **R4-103 · P2 · Optional — Practitioner contacts.** Decide which contact parameters are appropriate on each surface. Verify that a public names-only projection cannot reveal a private address by a match, count, chain or facet.
- [x] **R4-104 · P2 · Optional — Group criteria.** Support meaningful Group filters and test characteristic and value correlation within one repetition. Keep directory search and authorization group evaluation separate.
- [x] **R4-105 · P2 · Optional — Issue and page history.** Prioritize Task and Composition period searches and Composition relationship searches. Verify imported meeting boundaries and linked versions.
- [x] **R4-106 · P2 · Optional — Communications and attachments.** Add workflow-relevant relationship, format and medium filters. Verify them against linked issues and restricted attachments.
- [x] **R4-107 · P2 · Optional — Calendar and provenance.** Test participant, location, service and activity-period searches against actual Stoke field usage, including sealed calendar records.
- [x] **R4-108 · P2 · Optional — Forms.** Select definition and response filters for form discovery and tracing responses back to requests. Verify mixed versions and access scopes.
- [x] **R4-109 · P3 · Optional — Remaining catalog.** Publish a supported scope for the remaining rows and clinical types such as Patient and Observation. Record the workflow and index cost before expanding each type.
- [x] **R4-110 · P1 · Assurance — Metadata expansion.** Extend the [generator](../src/engine/metadata/generate.ts) with an explicit inventory of supported, deferred and unimplementable expressions. Require populated fixtures and migration checks before advertising each new parameter.

Directory acceptance queries, shown decoded. Both forward and reverse paths require every participating resource to be visible.

```http
GET PractitionerRole?organization=Organization/smart
GET PractitionerRole?practitioner.family=Mandel&active=true
GET Practitioner?_has:PractitionerRole:practitioner:organization.name=SMART
```

## Standard search features

See [R4 search](https://hl7.org/fhir/R4/search.html) and the [installed controls](../src/engine/conformance/README.md#ordinary-search-controls).

- [x] **R4-201 · P1 · Optional — Reference `:identifier`.** Match the identifier on the Reference itself. Distinguish it from chaining to a target’s identifier. Test identifier-only and unresolved references.
- [x] **R4-202 · P1 · Optional — Identifier `:of-type`.** Match type system, type code and identifier value on the same Identifier. Reject a match assembled across two identifiers.
- [x] **R4-203 · P1 · Optional — Token `:text`.** Search display and concept text without changing code equality. Cover a text-only concept and repeated codings.
- [x] **R4-204 · P2 · Optional — Value sets.** Implement `:in` and `:not-in` against a versioned terminology source. Test unknown, inaccessible and unavailable expansions separately from an empty expansion.
- [x] **R4-205 · P2 · Optional — Subsumption.** Define terminology support for token `:above` and `:below`. Test ancestors, descendants, equivalence and unrelated systems.
- [x] **R4-206 · P2 · Optional — URI hierarchy.** Generalize the existing `from-template:below` path matching. Test segment boundaries, exact matches and unsupported schemes for URI `:above` and `:below`.
- [x] **R4-207 · P1 · Recommendation — Canonical versions.** Versioned QuestionnaireResponse.questionnaire works. Questionnaire and Library reject `url=http://example.org/q|1`. Match definition URL and business version together. Test unversioned, exact and version-prefix `:below` behavior independently of resource history.
- [x] **R4-208 · P2 · Optional — Approximate comparisons.** Specify date and number `ap` tolerances, clock, precision and boundary fixtures. Share the semantics with R4-301.
- [x] **R4-209 · P3 · Optional — Quantities.** Define unit-aware comparison and UCUM conversion scope. Test equivalent units, incompatible dimensions, missing units and precision before claiming general clinical support.
- [x] **R4-210 · P1 · Optional — Period and Timing.** Generalize primitive date indexing to intervals and repetitions. Verify open ends, overlap, offsets, precision and each supported prefix. Needed for R4-102 and R4-105.
- [x] **R4-211 · P1 · Optional — Composite parameters.** Generalize the Composition action-owner-state implementation. Test a positive match and a cross-repetition false positive on a second resource type. Coordinate with R4-304.
- [x] **R4-212 · P2 · Optional — List membership.** Add `_list` for a visible List and test hidden entries, revoked access and multiple lists.
- [x] **R4-213 · P3 · Optional — Contained search.** Decide support for `_contained` and `_containedType`. Test match identity and container selection separately from preserving contained references during projection.
- [x] **R4-214 · P2 · Optional — System search.** Support the base endpoint and `_type` with shared parameters. Check mixed-type visibility, ordering, page boundaries and invalid parameter combinations. Application-wide discovery is a separate interaction.
- [x] **R4-215 · P2 · Optional — Compartments.** Decide which R4 compartments to expose. Verify membership and authorization independently. Stoke spaces are not automatically FHIR compartments.
- [x] **R4-216 · P2 · Optional — Summary modes.** Add `_summary=true`, `text` and `data` beyond count and false. Test modifiers, mandatory elements, SUBSETTED tags and incompatible controls.
- [x] **R4-217 · P2 · Optional — Field selection.** Evaluate `_elements` on instance reads and repeated lists. Protect required, choice and contained fields. Preserve full includes for ordinary unqualified search lists.

## Filter and correlation

The [R4 filter language](https://hl7.org/fhir/R4/search_filter.html) is trial-use. Stoke supports left-to-right Boolean logic, chained paths and same-target constraints. Separate ordinary `_has` clauses may match different children. Two clauses alone cannot establish that one author wrote a particular comment.

- [x] **R4-301 · P2 · Trial — Approximation and containment.** Add `ap` and number/date `co`. Distinguish containment in the stored value’s precision interval from ordinary equality and the Stoke `within` operator.
- [x] **R4-302 · P2 · Trial — String ordering.** Implement and test `gt`, `ge`, `lt` and `le` using the published string comparison rule. Include whitespace, case and non-ASCII examples.
- [x] **R4-303 · P2 · Trial — Terminology operators.** Share terminology and version handling with R4-204–205 for `in`, `ni`, `ss` and `sb`. Test empty and repeated values, including negation.
- [x] **R4-304 · P1 · Trial — Repeated structures.** Add non-reference bracket correlation. Use Group.characteristic and DocumentReference.relatesTo to prove that the filter and selected child belong to the same occurrence.
- [x] **R4-305 · P2 · Trial — Namespace shortcuts.** The compiler binds `loinc` literally. Test equivalence with full URIs for `loinc`, `snomed`, `rxnorm` and `ucum` in token comparisons.
- [x] **R4-306 · P2 · Extension — Portable operator boundary.** Document and negotiate typed hops, reverse predicates, bracketed reverse correlation, URI comparisons, `exact`, `within`, `match` and `phrase`. A client must preserve semantics or show a clear unsupported-query result on another server.
- [x] **R4-307 · P1 · Assurance — Compiler equivalence.** Compare ordinary parameters, Boolean predicates and workbench unions on missing and repeated values, casing, escaping, precision, sorting and grants. Retain `Task/$or` until equivalent queries agree on membership, order, totals, facets and exports.

One Stoke extension worth preserving is the ability to require one visible comment to satisfy both conditions.

```http
GET Task?_filter=_has:Communication:part-of[sender re Practitioner/p and _content phrase "ballot review"]
```

Keep these distinctions in the tests. `ne` requires an unequal value. `not (x eq y)` succeeds when no equal value exists, including when x is absent. Date equality considers precision and the supplied zone. A literal pipe inside a JSON-quoted token needs both JSON and FHIR escaping. See FLT-03 and FLT-04 in the [replay interpretation](engine-r4-review.md).

## Text and discovery

[R4 text search](https://hl7.org/fhir/R4/search.html#text) distinguishes narrative from resource content. Stoke indexes rendered narrative for `_text`. This is the correct target. The [application](../client/discovery.ts) ranks grouped results separately.

- [x] **R4-401 · P1 · Defect — Narrow `_content` semantics.** Generation 13 implements [whole-resource content](engine-discovery.md#r76--communication-content-and-date-order) on Communication only. Use `payload-text` for one comment body. Tests cover non-payload values, excluded data, grants, edits, deletion and upgrade rollback.
- [x] **R4-402 · P2 · Recommendation — Text grammar.** Simple word matching and quoted phrases do not express `(bone OR liver) and metastases`. Define the grammar and test Boolean precedence, literal operators and malformed input.
- [x] **R4-403 · P2 · Recommendation — String normalization.** Review punctuation and insignificant whitespace in ordinary matching. Test O’Brien, OBrien, repeated spaces and tabs. Preserve `:exact` and compare projected and general plans.
- [ ] **R4-404 · P2 · Relevance — Ranking.** Define a stable score and tie-breaker before offering `_sort=_score`. Verify continuation ordering and deduplication across title and body hits.
- [ ] **R4-405 · P2 · Relevance — Vocabulary and mistakes.** Evaluate synonyms, stemming, abbreviations and typos against real imported minutes and issue titles. Keep deterministic filters exact.
- [ ] **R4-406 · P2 · Relevance — Hybrid search.** Compare lexical, semantic and combined ranking using the [passage experiment](../scripts/engine-discovery/passages.md). Grade the full first page across groups with human reviewers. Prioritize issues and minutes. Check private candidates, snippets, edit freshness, storage, CPU and latency before enabling embeddings interactively.

## Pagination and scale

See [cursor storage](../src/engine/search/cursors.ts), [search execution](../src/engine/store.ts), [limits](../src/engine/conformance/README.md#limits) and [capacity measurements](engine-capacity.md). R4 permits server-managed paging links and treats `_total` as a hint. These limits affect reliability even when the wire behavior is valid.

- [x] **R4-501 · P1 · Operational — Multiple workers.** Cursor state and encryption keys live in one process. Replay a next link against a different worker, then after a restart. Establish a shared continuation mechanism or an explicit routing and recovery contract. Never relax identity or authorization checks.
- [x] **R4-502 · P1 · Operational — Large ordered searches.** The snapshot ceiling is one million matches or 32 MiB compressed. Test a ten-row first page above both thresholds. Compare PostgreSQL keyset pagination with stored snapshots under concurrent edits, deletions and equal sort keys. Document consistency guarantees.
- [x] **R4-503 · P1 · Operational — Total and first-page cost.** Ordinary `_total=none` still generally materializes results. Compare first-page work and query plans against bounded `_maxresults` requests. Preserve continuation and exact count-only behavior. Fresh offset windows can shift during edits.
- [x] **R4-504 · P1 · Operational — Graph and facet scale.** Facets, reverse or iterative includes and in-memory union sorts cap matches at 100,000. Reverse and iterative rules can build the entire graph before returning a page. Test high fan-out, cycles, hidden intermediates, breadth and depth. Verify explicit errors instead of truncated results.
- [x] **R4-505 · P2 · Operational — Cursor lifetime and pressure.** Next links last two minutes from issuance. Exercise expiry, local cache capacity, changed grants and restart. The UI must preserve loaded results, distinguish expired searches from transient failures and offer a working restart.
- [x] **R4-506 · P1 · Operational — Mixed traffic.** Measure fresh and warm app loads, synchronized bursts and sustained independent users. Vary queries, actors, page depth and writes. Report errors, queue time, p50/p95/p99 and completed interactions. Include the cost of rebuilding changed indexes.

## Assurance and release

- [x] **R4-601 · P1 · Assurance — Independent oracle.** Build a small reference evaluator independent of optimized SQL and posting extraction. Generate populated fixtures and minimize disagreements into durable tests. Compare IDs, versions, order, totals, includes, facets and next links across general and projected paths.
- [x] **R4-602 · P1 · Assurance — Authorization matrix.** Exercise public, restricted, delegated and revoked readers through GET, form POST, batch, chains, includes, negation, totals, snippets and pagination. Change membership while pages are in flight. Hidden data must not influence visible responses. The review established no bypass. These tests remain necessary.
- [x] **R4-603 · P1 · Assurance — Differential tests.** Expand the [HAPI comparison](../scripts/engine-diff/README.md) beyond 18 standard searches. Use identical data, supported features and explicit access conditions. A database prefiltered to permitted records tests matching only. Report enforcement independently.
- [x] **R4-604 · P2 · Assurance — Capability inventory.** Pair every advertised parameter with a populated positive, negative and hidden fixture. Exercise supported modifiers and unsupported ones, both HTTP methods, combined URL/body parameters, self links, error codes and limits.
- [ ] **R4-605 · P1 · Operational — Upgrade evidence.** Record the generation, build, index verification and smoke tests per environment. Use the [generation 11 instructions](../src/engine/generations/README.md#upgrading-to-search-modifiers-generation-11) for a generation 8 source. Choose the [generation 8 migration](../src/engine/generations/README.md#upgrading-to-periodtiming-date-intervals-and-directory-search-generation-8) for the actual stored fingerprint. The targeted upgrade requires the exact generation 7 source. A clean fresh install alone cannot verify migration.

### Local verification commands

From the repository root, select the checks that cover the changed behavior. The engine harness uses disposable PostgreSQL databases. Keep service rollout separate.

```sh
bun scripts/engine-conformance.ts --check
bash scripts/engine-check.sh --advertised
bash scripts/engine-check.sh --focus src/engine/search/presence.test.ts src/engine/query.test.ts
bash scripts/engine-check.sh --workspace --mixed --ballots
ENGINE_HISTORY_SCALE=1 ENGINE_GRAPH_SCALE=1 bash scripts/engine-check.sh
bash scripts/engine-diff/run.sh
```

## Progress log

Append a row for each material change. Link the regression test, run report or decision. For an accepted limit, give the reason and revisit condition.

| Date | Issue | State | Owner | Evidence and next step |
| --- | --- | --- | --- | --- |
| 2026-12-15 | Baseline | Recorded | Engine | [R55 replay](engine-r4-review.md) cleared the original defect and metadata flags. Preserve the [R53 log](engine-r4-cases.md) for comparison. |
| 2026-12-15 | R4-001 | Open | Unassigned | In-memory extraction emitted only `@present` for an identifier with a system and no value. The planner requires an indexed system. Add the A–D database fixture before changing the extractor. |
| 2026-12-15 | R4-005, R4-207, R4-305 | Open | Unassigned | Compiler inspection accepted a system-qualified Boolean, rejected a version-qualified definition URL and bound the literal alias `loinc`. Add HTTP regressions. |
| 2026-12-15 | R4-605 | Open | Unassigned | [R55 migration evidence](engine-r4-review.md) covers disposable databases. Record each environment’s actual rollout separately. |
| 2026-12-15 | R4-001, R4-002–005 | Working | Neon, engine review | R57 source snapshot `6ac555b` includes R56. [Independent token checks](../src/engine/oracle/token.test.ts) reproduce the public practitioner omission. GET for system `urn:members` reports 2 (C, H) instead of 5 (A, B, C, H, J). D and I are restricted. Review individual commits before integration. |
| 2026-12-15 | R4-601, R4-602 | Working | Engine | The token fixture computes membership directly from repeated pairs and compares GET pages, form POST, versions and totals for public and delegated readers. Extend to other predicates, includes, facets and revocation. |
| 2026-12-15 | R4-506, R4-605 | Working | Engine | [R56 capacity runs](engine-capacity.md#r56--search-after-the-r4-changes) cover an isolated generation 6 upgrade, burst and sustained mixed traffic. Verify the index against the imported heads and record deployment checks separately. |
| 2026-12-15 | R4-501 | Verified | Engine | [Routing contract](engine-search.md#routing-native-snapshot-requests) and [process regression](../src/engine/store.test.ts) on the R57 baseline. Public viewer sees Basic/a then Basic/z on the issuer. Another process, a restart and a changed grant epoch receive 410. Fresh search recovers both visible hits. Requires instance affinity. Shared snapshot storage remains open for future scaling. |
| 2026-12-15 | R4-505 | Verified | Engine | [Cursor pressure tests](../src/engine/search/cursors.test.ts) cover expiry, cost and count limits. The focused reader run passed 53 tests, skipping two unrelated scale cases. `STOKE_REQUIRE_NATIVE_PAGING=1 node scripts/check-discovery.cjs` passed at 1366, 390 and 320 px on the local native workspace. Both views preserved prior rows, retried offset 40 after 502 and refreshed from zero after 410. |
| 2026-12-15 | R4-506 | Verified | Engine | [R56 queue analysis](engine-capacity.md#where-the-time-goes-under-bursts) completes the requested measurements for the generation 6 baseline. The burst queue remains slow. Repeat for changed index generations. |
| 2026-12-15 | R4-605 | Working | Engine | [Full post-load verification](engine-capacity.md#post-load-verification) passed on the isolated generation 6 clone, including 2,203,102 heads. No serving environment was upgraded or verified by this run. |
| 2026-12-15 | R4-001 | Verified | Neon + engine review | Neon `ef9f974` plus local [view refresh](../src/engine/generations/index.ts) and [set-based migration](../scripts/engine-presence.ts). [A–D](../src/engine/search/presence.test.ts) returned A/B/C for the public reader and A/B/C/D with ops. Public [oracle](../src/engine/oracle/token.test.ts) returned A/B/C/H/J as expected. [Upgrade details](engine-r4-review.md#r57-system-only-tokens) cover retained slots and direct rebuild. Local PG16 only. |
| 2026-12-15 | R4-004 | Verified | Neon + engine review | `e87297b` and [local HTTP tests](../src/engine/store.test.ts). Public reader sees p1/p2 over two pages and never private p3. Both URL/form orderings of blank family plus Garcia return only p1. Checked self links, controls, malformed filters and repeated values. |
| 2026-12-15 | R4-005 | Verified | Neon + engine review | `c66a35b`, `0783f20` and local test import correction. [Compiler tests](../src/engine/query.test.ts) cover datatype resolution and chains. [HTTP tests](../src/engine/store.test.ts) return p1 for public active=true and reject empty or supplied system qualifiers on GET and POST. URI and ContactPoint token sources use datatype tests pending new advertised fields. |
| 2026-12-15 | R4-603 | Verified | Engine | [HAPI comparison](../scripts/engine-diff/README.md#system-only-identifiers--15-december-2026) now covers 26 standard questions, including eight from A–D. Four known differences are checked separately. HAPI receives the allowed projection. Native enforcement is tested independently. |
| 2026-12-15 | R4-002 | Verified | Neon + engine review | `8024273`, `1d1c084`, `1e75fea` and local [consumer tests](../src/scan.test.ts). [Public and ops](../src/engine/search/includes.test.ts) checks cover renamed, deleted and hidden targets, t-ren and t-ren-2 across two pages, count suppression and historical inclusion. The warning covers the visible path. 415 engine tests and 82 app tests passed at this stage. |
| 2026-12-15 | R4-003 | Verified | Neon + engine review | [Collision fixture](../src/engine/search/includes.test.ts) from `ff6a0ff` and preserved follow-up patch SHA256 prefix `a575d9022367` against `1e75fea`. Public t-hid-prac and t-hid-pubsrc, total 2 and Practitioner include remain identical after a hidden Device appears. Ops sees 400 for the ambiguous ID. Typed requests succeed. Focused run passed 215 with two scale tests skipped. |
| 2026-12-15 | R4-503 | Verified | Engine | [First two pages and PostgreSQL plans](engine-capacity.md#r57-first-page-cost) for five public queries on the idle imported clone. Bounded windows avoid most cost for broad queries. Stable traversal across edits remains separate work in R4-502. |
| 2026-12-15 | R4-605 | Working | Engine | [Generation 7 verification](engine-capacity.md#post-load-verification) and five first-page smoke checks passed on the isolated clone. Each serving environment still needs its own migration and verification. |
| 2026-12-15 | R4-502 | Verified | Engine | [R58 results](engine-capacity.md#r58--stable-id-paging) and [scale test](../src/engine/search/id-scan.test.ts) reproduce both packed-snapshot limits and return ten visible originals per page across deletion on a million-row fixture. Earlier tests compare versions, equal sort keys, retries and revocation. Keyset support is limited to unfiltered type scans in logical ID order. Other orderings retain the explicit limits. |
| 2026-12-15 | R4-210, R4-101, R4-102 | Working | Neon + engine review | The original Neon swarm confirmed receipt of the integrated R58 source snapshot `9d55b57`. Its search worker is starting with date intervals for PractitionerRole. Review each patch and reproduce the results locally before checking off any of these three items. |
| 2026-12-15 | R4-504 | Verified | Engine | [R59 scale results](engine-capacity.md#r59--facets-and-graph-scale) cover 161,311 visible Tasks, [graph boundaries](../src/engine/search/includes.test.ts), hidden intermediates, cycles and depth. Status facets work with stable and bounded pages. A graph with 100,000 visible edges returns complete pages. The next edge fails with 422. Reverse and iterative graphs and custom in-memory sorts still reject more than 100,000 roots. |
| 2026-12-15 | R4-601 | Verified | Engine | The [generated reference cases](../src/engine/oracle/relations.test.ts) use raw JSON for 24 Tasks, 4 owners and 48 comments. They check ordered IDs, versions, included resources, buckets, totals and continuation boundaries for general GET, projected POST windows and the supported batch subset. The [token oracle](../src/engine/oracle/token.test.ts) preserves the earlier system-only counterexample. This suite covers a defined vocabulary, with no claim about every R4 search parameter. |
| 2026-12-15 | R4-602 | Verified | Engine | [Three grants](../src/engine/oracle/relations.test.ts) cover positive and negated chains, independent and same-comment predicates, excerpts, facets, includes and pagination. Adding an invisible Task, owner and comment preserved first-page responses, apart from randomized cursor bytes. The [membership fixture](../src/engine/access/index.test.ts) revokes and regrants membership between requests. Old links remain invalid. Reverse expansion runs through standalone requests because the batch contract allows only direct includes. |
| 2026-12-15 | R4-210 | Working | Neon + engine review | Review of `b8062dc` identified a [Timing](https://hl7.org/fhir/R4/search.html#date) interval mismatch, choice-type detection and upgrade instructions to resolve. The directory patches `d14de3c` and `6cd9980` are under review together. |
| 2026-12-15 | R4-101 | Verified | Neon + engine review | `d14de3c` and [populated Organization cases](../src/engine/search/directory.test.ts) cover aliases, duplicate names, identifiers, active flags, nested partof chains, hidden intermediates and paging. [Planner regression](../src/engine/query.test.ts) checks explicit Practitioner and Organization targets for polymorphic name chains. |
| 2026-12-15 | R4-102 | Verified | Neon + engine review | `6cd9980` and [PractitionerRole tests](../src/engine/search/directory.test.ts) cover all three acceptance queries via GET and POST, expirations, role codes, private records and isolation from authorization. Across 146 types, 1,323 parameter pairs passed 5,292 empty-database dispatch checks. R4-604 still needs populated coverage across the catalog. |
| 2026-12-15 | R4-210 | Verified | Neon + engine review | `b8062dc`, `2e0da20` and local [date tests](../src/engine/search/date.test.ts) verify interval bounds, supported prefixes, offsets, precision, early years and PostgreSQL rounding. PractitionerRole exercises Period on the HTTP path. Timing uses a test definition and outer limits, with no installed Timing parameter or recurrence expansion. |
| 2026-12-15 | R4-605 | Working | Engine | [R60 rehearsal](engine-capacity.md#r60--directory-upgrade) upgraded the isolated clone in 105 ms. A [queued writer regression](../src/engine/generations/directory.test.ts) reproduced stale metadata under READ COMMITTED and verified the two-statement fix. The integrated engine run passed 435 tests with history and graph scale enabled. The separate million-ID case was skipped. The typed-chain regression also passed separately. Pending per-environment verification and rollout. |
| 2026-12-15 | R4-207 | Working | Neon + engine review | Reviewed `92f7737`. Same-resource URL/version correlation works. Requested [canonical identity and version](https://hl7.org/fhir/R4/search.html#reference) corrections for descendants, fragments, URNs, escaped separators and consistency with string-backed token searches. |
| 2026-12-15 | R4-602 | Verified | Engine | The [ordered month regression](../src/engine/generations/index.test.ts) exposed different results on the legacy path for a malformed grant containing the internal authority scope on a standalone database. The reader now strips that scope after resolving access. Fresh databases also exclude it in the base visibility policy. Dedicated application roles already had restrictive policies. |
| 2026-12-15 | R4-207 | Verified | Neon + engine review | Integrated `92f7737` and `249a229`, including local corrections for a [contained canonical](https://hl7.org/fhir/R4/references.html#canonical) and an escaped pipe in a version. [Populated tests](../src/engine/search/canonical.test.ts) check definition and reference matching, fragments, version prefixes, grants, negation, paging and GET/POST. All 143 focused tests and 5,292 advertised-parameter requests passed. See R4-006 for the separate token case policy. |
| 2026-12-15 | R4-201, R4-202, R4-203 | Working | Neon + engine review | Modifier candidates `c034acc`, `51a30f7` and `b6c849f` add derived terms. Keep out of the reader contract pending replacement and deletion fixtures, a joint migration rehearsal and checks that earlier upgrade tools cannot promote incomplete indexes. |
| 2026-12-15 | R4-201, R4-202, R4-203 | Verified | Neon + engine review | Integrated `c034acc`, `51a30f7`, `b6c849f` and `6971708` with local fixes to the token text capability list and legacy system-only term ordering. [Modifier cases](../src/engine/search/modifiers.test.ts) include scoped reads, replacement and deletion. The integrated engine run passed 458 tests with graph and history scale enabled, one optional case skipped. All 5,292 advertised GET and POST probes passed. |
| 2026-12-15 | R4-605 | Working | Engine | [Generation 8 to 11 rehearsal](engine-capacity.md#r63--reference-and-token-modifier-upgrade) took 659 seconds on 2.2 million live heads. Allow for writer blocking, WAL and a full independent verification. No serving installation upgraded. |
| 2026-12-15 | R4-206 | Verified | Neon + engine review | Integrated `cc382f1a` with a cumulative 1 MiB plan budget on expanded ancestor text. [URI hierarchy](../src/engine/search/uri-hierarchy.test.ts) and canonical cases cover path boundaries, query and fragment behavior, invalid schemes, paging, grants and a combined expansion over budget. |
| 2026-12-15 | R4-305 | Verified | Neon + engine review | Integrated `b954738e` with [case-insensitive namespace expansion](../src/engine/search/filter-namespaces.test.ts) for eq and ne. The Stoke exact operator preserves ordinary literal systems for workbench expressions. Together with URI and conformance checks, 17 PostgreSQL and compiler tests passed. No generation change. |
| 2026-12-15 | R4-302 | Working | Neon + engine review | Held `10859a34` for correction. Its whole-string comparison differs from the trimmed initial character rule in the [R4 comparison table](https://hl7.org/fhir/R4/search_filter.html). Test same initial, whitespace and non-ASCII cases on both plans. |
| 2026-12-15 | R4-208, R4-301 | Verified | Neon + engine review | Integrated `db5e3db` with [numeric tolerance and interval containment](engine-search.md#ordinary-parameters-and-boolean-expressions). [PostgreSQL fixtures](../src/engine/search/approx-containment.test.ts) cover precision, offsets, extreme years, open periods, visibility, shared batch time and continuation. No schema change. |
| 2026-12-15 | R4-302 | Verified | Neon + engine review | Corrected with `42d7d97` and aligned trimming in JavaScript and SQL. [Comparison fixtures](../src/engine/search/filter-string-order.test.ts) cover initial characters, names, accents, whitespace, repetition and grants. |
| 2026-12-15 | R4-307 | Verified | Neon + engine review | Extended `ff73cb3` with [full facet comparisons, complete cursor traversal and CSV](../src/engine/search/equivalence.test.ts). Three grants agree on the tested query pairs, including listing projections and full resources. Retain `Task/$or` while other expression families and workbench behavior remain outside these cases. |
| 2026-12-15 | R4-605 | Working | Engine | [R65 offline verification](engine-capacity.md#r65--mixed-traffic-after-generation-11) passed on the full upgraded clone after mixed reads and writes. Live installations still require environment-specific verification. |
| 2026-12-15 | R4-007 | Verified | Neon + engine review | Reviewed `bc4dc6d` and kept modified controls and malformed chains strict. [Preference tests](../src/engine/search/handling.test.ts) cover GET, form POST, batch, self links, warnings, counts, continuation and grant isolation. |
| 2026-12-15 | R4-110 | Verified | Neon + engine review | Extended `53fabab` to cover inherited definitions and all 128 catalog-only types. [Promotion checks](../src/engine/metadata/README.md#promotion-checklist) and [independent registry tests](../src/engine/metadata/inventory.test.ts) cover 1,397 definitions and 1,718 base assignments. The active registry was byte-identical. All 5,292 advertised probes passed. |
| 2026-12-15 | R4-006 | Verified | Neon + engine review | Reviewed `8a78f58` and kept ordinary and Boolean token comparisons distinct. [Policy v1](engine-search.md#token-comparison-policy-v1) documents the limitation for case-insensitive CodeSystems. |
| 2026-12-15 | R4-008 | Verified | Neon + engine review | Adapted boundary tests from `4c6ebce`. Retained the binary conversion after the [million-case PostgreSQL comparison](engine-search.md#timestamp-precision). |
| 2026-12-15 | R4-212 | Verified | Neon + engine review | Adapted `e795c83` to check [current membership](engine-search.md#list-membership) in authorized List revisions. Tests cover deleted entries, union, intersection, scoped reads, batch, paging and revocation. |
| 2026-12-15 | R4-604 | Verified | Neon + engine review | Expanded `c1e06c2` to [populated fixtures for all 146 types](../src/engine/search/capability-inventory.test.ts). All 1,323 advertised search pairs have GET, POST, combined URL and body, self link, restricted visibility and invalid modifier checks. Applicable modifiers use focused fixtures including Patient for shared parameters. This does not exhaust every modifier combination or validate clinical profiles. |
| 2026-12-15 | R4-402 | Verified | Neon + engine review | Adapted `5e7318d` with [pasted titles and explicit Boolean text](engine-search.md#text-and-relevance). [Both transports](../src/engine/search/full-text.test.ts) preserve literal operator words, partial input and quoted phrases while testing grouping, precedence, negation, malformed expressions and grant filtering in `_filter`. |
| 2026-12-15 | R4-404 | Working | Neon + engine review | [Whole first-page review](engine-discovery.md#r71--would-narrative-relevance-alone-improve-discovery) of the plain narrative formula in `9d9cfc8` found serious recent-minutes regressions. Exact score execution remains experimental. No support advertised. |
| 2026-12-15 | R4-211, R4-304 | Working | Engine | R72 [component inventory](../src/engine/metadata/README.md#composite-component-review) retains 96 ordered parts across 46 composites. The pinned DocumentReference relationship pairs the paths with incompatible parameter types. Start with Group for standard composite search. No extractor or API change. |
| 2026-12-15 | R4-104, R4-211, R4-304 | Verified | Engine | R73 [shared occurrence matching](engine-search.md#matching-one-repetition) covers Group criteria and DocumentReference relations. [Tests](../src/engine/generations/repetitions.test.ts) cover split witnesses, protected rows, edits, deletion, rollback and an edit during the [upgrade](engine-capacity.md#r73--search-within-a-single-repetition). Group membership evaluation is unchanged. The conflicting DocumentReference composite stays unadvertised. |
| 2026-12-15 | R4-216, R4-217 | Verified | Engine | R74 [reader parity across 146 resource types](../src/engine/search/capability-inventory.test.ts) and [focused cases](../src/engine/search/projection.test.ts) cover mandatory fields, modifiers, choices, referenced contained resources, includes, batches, versions, repeated lists, visibility and tagged replacement protection. [Payload and timing results](engine-capacity.md#r74--projected-reads-and-lists) use 2,100 imported pages. |
| 2026-12-15 | R4-401 | Working | Engine | R75 [public comment scope comparison](engine-discovery.md#r75--which-text-should-comment-search-find) separates the explicit `payload-text` contract from pending whole-resource matching. The app uses the new field when advertised. Legacy `_content` remains payload-only. |
| 2026-12-15 | R4-401 | Verified | Engine | [R76](engine-discovery.md#r76--communication-content-and-date-order) verified 110,671 Communication heads, eleven public count pairs and 48 matched date-order comparisons on an isolated clone. Live cutover remains under R4-605. |
| 2026-12-15 | R4-403 | Verified | Engine | [R77](engine-search.md#r77--string-normalization) checked projected and ordinary matching, exact comparisons, access and migration on the local clone. |
| 2026-12-15 | R4-103 | Accepted limit | Engine | Retain the five Practitioner fields on both deployments. Keep contact search unadvertised. [Person visibility tests](../src/engine/search/person-visibility.test.ts) exercise GET and POST on the same public Practitioner with restricted account and role data. The public R81 clone had 4,260 visible Practitioner heads with no telecom, address, photo, identifier or literal @. Reopen before importing contact fields or adding contact lookup. |
| 2026-12-15 | R4-405 | Working | Engine | [R81](engine-discovery.md#r81--partial-issue-matches) probes English stemming and missing terms on issue summaries and descriptions. Partial lexical matches can mislead. Keep suggestions experimental. Vocabulary and mistake handling remain open. |
| 2026-12-15 | R4-306 | Verified | Neon + engine review | Adapted `866bdda` to classify extensions during compilation, including repeated fields and payload text. [Profile negotiation](engine-search.md#checking-portable-filter-operators) and [tests](../src/engine/search/filter-profile.test.ts) cover GET, form POST, batch, counts, facets and continuations. Public Task results were a then b, total 2, excluding private hidden. Switching an extended query's cursor to the R4 profile returns 400. Local PG16 passed 152 focused tests and all 5,316 advertised probes. No reindex required. |
| 2026-12-15 | R4-204, R4-205, R4-303 | Blocked | Neon + engine review | Held `61270dd`, `31482ee` and `5ef4be9`. Replayed the latter's extraction helpers locally with synthetic data. An expansion with total 2, offset 1 and only B yielded a usable set containing B. Both a fragment and a part-of hierarchy with A containing B yielded A and B as descendants or self. Reject incomplete expansions, unsupported hierarchy meanings and ambiguous visible versions before testing negation. The 50,000-member guard still needs an aggregate request budget. No terminology operators enabled. |
| 2026-12-15 | R4-404 | Working | Neon + engine review | Keep `9d9cfc8` experimental after [R71](engine-discovery.md#r71--would-narrative-relevance-alone-improve-discovery). Neon’s follow-up on `5e7318d` found that merging title and body vectors lost two phrase hits (919 vs 921). Rehearse separate vectors with exact phrase membership, a bounded scoring plan, repeated pages and hidden high scores before advertising a sort. |
| 2026-12-15 | R4-214 | Verified | Neon + engine review | Adapted `464d3c8` for the native reader. [System search](../src/engine/search/system-search.test.ts) verifies GET and form POST, mixed types, shared IDs, pagination, projection, grants and filter negotiation. The [delegated HTTP test](../src/engine/service/index.test.ts) excludes the private sibling and protected authority records. [Binary results](../src/engine/blobs/index.test.ts) return authorized bytes without storage pointers. Local PG16 passed 236 tests with three optional scale tests skipped. No reindex required. |
| 2026-12-15 | R4-215 | Verified | Neon + engine review | Adapted `13849eb` for the [Practitioner compartment](../src/engine/search/compartment.test.ts). Ten types have complete indexed links. Revisit DocumentReference after indexing authenticator. R4 excludes Task from this compartment. Hidden, deleted and missing owners all return zero results. Only visible resources enter the results, including wildcard searches. The shared local run above also checked invalid member types and cross-compartment cursor rejection. |
| 2026-12-15 | R4-214, R4-215 | Verified | Engine | [Mixed host journey](../scripts/engine-mixed.ts) passed on disposable PG16 with `--workspace --mixed --browser`. GET and form POST returned the same visible IDs for anonymous, observer, member, guest and delegated readers. A bearer grant remained issue-scoped alongside a browser identity. Revocation removed private results and rejected the old credential. A hydrated Binary followed by other resource types retained JSON objects throughout the page. |
| 2026-12-15 | R4-105 | Verified | Neon + coordinator | [History](../src/engine/search/history-params.test.ts) tests Task and Composition periods, open meetings, offsets and repeated links to versions. See [R85](engine-capacity.md#r85--search-catalog-upgrade) for actual import gaps and upgrade evidence. |
| 2026-12-15 | R4-106 | Verified | Neon + coordinator | [Communication and DocumentReference](../src/engine/search/comm-doc-params.test.ts) exercise medium, based-on, format, period and security labels with restricted targets. The composite relationship remains deferred. |
| 2026-12-15 | R4-107 | Verified | Neon + coordinator | [Calendar and Provenance](../src/engine/search/calendar-provenance.test.ts) cover sealed records, target types, signature and time offsets. The [source census](engine-capacity.md#r85--search-catalog-upgrade) found no actor references or occurredDateTime. No inference from host codes or recorded. |
| 2026-12-15 | R4-108 | Verified | Neon + coordinator | [Forms](../src/engine/search/forms-params.test.ts) cover definition metadata, mixed versions, extension subjects, requests and grants. |
| 2026-12-15 | R4-109 | Verified | Neon + coordinator | [Catalog fixtures](../src/engine/search/catalog-params.test.ts) and [scope](../src/engine/metadata/README.md#generation-14-scope). Require workflow, authorization and index cost evidence for further clinical types. [R85](engine-capacity.md#r85--search-catalog-upgrade) covers the local release checks. R4-605 remains open. |
| 2026-12-15 | R4-209 | Working | Quantity reviewer | Original tests passed on an isolated port. Additional probes exposed incorrect affine-unit approximation, inequalities, invalid range handling and a stale migration guard. No quantity support enabled. |
| 2026-12-15 | R4-209 | Held | Coordinator | Revised scratch candidate passed 182 focused tests and 5,468 advertised probes. The last change narrowing extraction to useContext passed 35 focused checks. Only Library and Questionnaire context-quantity would benefit. Revisit with a named workflow and a combined rebuild, including concurrent migration and independent unit validation. |
| 2026-12-15 | R4-213 | Held | Coordinator | Four supplied cases passed. Ten of 14 independent cases failed, including counts, child sorting, a missing sibling reference and a facet error. Parent grants held under delegated and revoked access. Keep nested files away from standalone blob hydration. Rework through the ordinary planner with parent identity intact, then verify a full rebuild covering all possible container types. |
| 2026-12-15 | R4-204, R4-205, R4-303 | Held | Coordinator and terminology reviewers | R87 isolated rebase rejects incomplete expansions before negation, unresolved semantic primitive metadata and version-required hierarchies. Per-plan limits separately bound raw input, materialized pairs and escaped SQL bytes. The [combined trial](stoke-delivery.md#r87-coordinator-review) passed. Canonical resolution still scans visible revisions. Require an indexed lookup and retest under reader permissions before integration. |
| 2026-12-15 | R4-204, R4-205, R4-303 | Working | Coordinator and engine reviewers | [Indexed URL trial](engine-terminology-trial.md) uses the existing active term index. One warm 10k URL lookup fell from 405.5 to 1.67 ms. Staged only. Verify the combined generation, restore and wider target population before acceptance. |
| 2026-12-15 | R4-204, R4-205, R4-303 | Verified | Neon + coordinator | R92 generation 15, fingerprint `6b1a9e211929487a`. [Scope and limits](engine-search.md#local-terminology). The [populated tests](../src/engine/search/terminology.test.ts) and [canonical regression](../src/engine/search/terminology-canonical.test.ts) passed on PG16, 24 tests with 670 assertions. On the public grant both searches returned t-arm, t-brain, t-multi for flt-set 1.0, six for its complement, four for each hierarchy query. Exact counts and two-row continuations agreed. Both public and private grants exercised hidden targets and definitions. Full rollout belongs to R4-605. |
| 2026-12-15 | R4-605 | Working | Coordinator | R92 verified [generation 14](engine-capacity.md#full-rehearsal-on-the-original-publication-code) on the isolated copy. Generation 15 passed 268 joint tests and 5,472 advertised API probes. Verify the next full rebuild, rollback, worker coordination and serving installations before closing. |
| 2026-12-15 | R4-605 | Working | Coordinator | R103 verified 14→15 with 2,206,961 heads and 22,779,475 terms. A competing preview took 5.08 seconds. The shipped generation 5 route passed the small archived fixture. Full offline restore and live migration remain open. |
| 2026-12-15 | R4-605 | Working | Coordinator | [R105](engine-capacity.md#r105--woodear-generation-5-backup) sealed the actual generation 5 Woodear archive after repairing Unicode record framing. Isolated 5→15 restore started. Independent verification, intervening writes, rollback and live rollout remain open. |
| 2026-12-15 | R4-605 | Working | Coordinator | [R106](engine-capacity.md#r106--catch-up-and-storage-limits) exercised catch-up against four- and six-stream snapshots, including queue-only drift, revocation, rollback and lost response. Full-size storage comparison and verified readback remain open. |
| 2026-12-16 | R4-405 | Working | Coordinator | [R118](engine-discovery.md#r118--finding-a-remembered-title) compared 1,934 full and partial title attempts on the public clone. Corrected transpositions recovered 245 of 256 full targets and 140 of 254 fragment targets. A real typo occurs in the vocabulary. Require explicit confirmation of suggestions, independent human assessment and scoped timing before rollout. |
| 2026-12-16 | R4-605 | Working | Coordinator | R118 verified historical placement on 13,114 selected heads and replayed 3,744 policy checks. The [full upgrade](engine-capacity.md#r105--woodear-generation-5-backup) still needs completed readback, intervening writes and rollout. |
| 2026-12-16 | R4-204, R4-303 | Verified locally | Coordinator and terminology reviewer | R125 added one local ValueSet canonical per standalone include or exclude. [Coverage](../src/engine/search/terminology-compose.test.ts) includes version selection, deletion, missing or hidden dependencies, ambiguity, cycles, repeated expansion budgets and negation. Three PostgreSQL terminology suites passed 30 tests. Generation 15 unchanged. |
| 2026-12-16 | R4-404 | Working | Discovery implementer and coordinator | [R127](engine-discovery.md#r127--grouped-search-continuation) fixes empty filtered windows, short-cursor offsets and response-order ties. Client tests include 72 unique destinations per type. A stable server score and snapshot ordering remain open. |
| 2026-12-16 | R4-605 | Working | Coordinator | [R127](engine-capacity.md#r127--upgrade-and-application-rollback) verified Woodear 5→15 restore, index readback and re-export. Both packaged workers passed the small switch, restricted-reader change, rollback and restart journey. Full catch-up, placement, recovery and serving rollout remain open. |
| 2026-12-16 | R4-404 | Working | Search implementer and coordinator | [R128](engine-discovery.md#r128--meeting-and-identifier-search-on-generation-5) shipped date and alias handling, issue keys with related page matches and excerpt highlighting to both sites. Cross-window ranking and newer server contracts remain open. |
| 2026-12-16 | R4-605 | Working | Coordinator | [R128](engine-capacity.md#r128--recovery-after-accepting-writes) recovered a post-publication backup on fresh storage, verified access and historical bytes, then published again. Full second-cut verification, placement and rollout remain open. |
| 2026-12-16 | R4-404 | Working | Search implementer and coordinator | [R129](engine-discovery.md#r129--paging-through-edits) rechecks grouped previews and preserves versions when paging on the local candidate. Verified independent title and narrative cursors, access changes and retry. No global score ordering. Measure full-corpus cursor cost before promotion. |
| 2026-12-16 | R4-605 | Working | Coordinator | [R129](engine-capacity.md#r129--full-catch-up-and-second-comparison) verified the full second cut including five intervening mutations. Package tests served a committed placement fixture. Verify full placement through the application and coordinate the serving release. |
| 2026-12-16 | R4-404 | Working | Search implementer and coordinator | [R130](engine-discovery.md#r130--opening-and-continuing-large-page-searches) improved broad ordered page searches. Check selective regressions and cursor pressure on mixed workloads. |
| 2026-12-16 | R4-605 | Working | Coordinator | [R130](engine-capacity.md#r130--draining-the-application-before-restart) verified planned restart during a blocked draft save in both releases. Full placement, serving and mixed traffic checks remain. |
| 2026-12-16 | R4-404 | Working | Search implementer and coordinator | [R131](engine-discovery.md#r131--mid-sized-search-snapshots) reached the existing 2,048 snapshot cap on mid-sized searches. Verify mixed traffic separately. |
| 2026-12-16 | R4-605 | Working | Coordinator | [R131](engine-capacity.md#r131--public-source-and-package-checks) captured the public source and verified signed steward operations on an isolated package. Populated serving, capacity and cutover remain. |
| 2026-12-16 | R4-605 | Working | Coordinator | [R142](stoke-delivery.md#r142--packaged-browser-checks) verified 11 packaged journeys on isolated data. Full-data performance and site promotion remain open. |
| 2026-12-16 | R4-605 | Working | Coordinator | [R144](stoke-delivery.md#r144--full-source-and-database-checks) verified the fresh PG16.16 generation 15 import, 22,567,195 indexed terms, ownership and history checks and an identical re-export before simulation setup. Per-site verification remains open. |
| 2026-12-16 | R4-605 | Working | Coordinator | [R144 deployed](stoke-delivery.md#site-verification) on Woodear and stoke.exe.xyz using build `ef1580b24c8206b4`. Both verified the generation 15 reset and live smoke checks. A retained-state upgrade was outside this preview. |
| 2026-12-16 | R4-109 | Verified | Coordinator | Adapted Neon `191583a` for [offline catalog selection](../src/engine/metadata/README.md#configuring-a-candidate-build). R149 kept all 174 assignments and the generation 15 fingerprint `6b1a9e211929487a`. The registry and inventory matched byte for byte. PG16 passed 834 tests with five skips and 5,472 advertised checks. The final metadata suite passed 20 tests, including output isolation and union handling. A separate Device.manufacturer build (`a2994f60f2cb9364`) returned one visible device to the public reader, both to the private reader and zero for a different manufacturer. No runtime selection or expanded deployment. |
| 2026-12-16 | R4-211, R4-304 | Review | Coordinator and Neon | Expansion beyond R149 held for revision on board #370. The old branch would lose Group.characteristic, Group.value and Group.characteristic-value. The first revision split FHIRPath unions and returned duplicate located values for matching Organization names and aliases or Device names and displays. The [regression](../src/engine/metadata/index.test.ts) failed on that revision and passed on R149. Existing verified composite searches remain in place. |
| 2026-12-16 | R4-211, R4-304 | Verified | Coordinator and Neon | Integrated Neon's revised `c425f25` locally. [Candidate tests](../src/engine/search/composite.test.ts) use the shared offline generator, one registry per build and fresh PostgreSQL databases. Independent Library checks passed 31 assertions covering same-occurrence matching, grants, capabilities, edits and a rebuild. The default catalog and fingerprint stayed unchanged. [Scope](../src/engine/metadata/README.md#testing-an-additional-composite) includes 38 deferred assignments. Quantity and contained-resource work remain separate. |
| 2026-12-16 | R4-209 | Verified | Coordinator and Neon | [Quantity](../src/engine/search/quantity.test.ts) and [composite](../src/engine/search/quantity-composite.test.ts) fixtures run against generated profiles. The default demo profile is unchanged. |
| 2026-12-16 | R4-213 | Verified | Coordinator and Neon | [Optional contained search](engine-r4-queue.md#additional-review-of-contained-search) verified on both opt-in profiles, including parent-specific correlation and shadowed child ids. |
