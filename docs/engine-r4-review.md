# Stoke search compatibility with FHIR R4 4.0.1

## R57 system-only tokens

Neon commit `ef9f974` against source snapshot `6ac555b` preserves the system on an Identifier or Coding that lacks a value. The [raw-pair test](../src/engine/oracle/token.test.ts) checks the same input through ordinary GET, form POST, count, negation, Boolean expressions, repeated elements, compact Task listings and delegated access. It compares the ordered IDs and versions from every page. Before the change the public reader got two practitioners for `urn:members|` instead of five. The corrected engine passes 852 assertions. The [presence tests](../src/engine/search/presence.test.ts) also cover edits, chains, facets, restricted records and rollback.

We created disposable PostgreSQL 16 databases with the previous reader and SQL, seeded 299 Tasks with system-only identifiers and business status, and retained two index slots. Every third Task starting at zero belonged to ops. The public reader was entitled to 199 Tasks. The in-place migration appended 1,196 postings across both slots, appended zero on rerun, and preserved all 199 matches after rollback. Before the local correction, a full rebuild verified raw postings but left the old SQL view in place. Ordinary search counted 199 while `_filter` counted zero. The [rebuild test](../src/engine/generations/index.test.ts) exercises a stale view. Refreshing that view before staging restored counts of 199 for both forms in the prior-database rehearsal. The offline migration uses PostgreSQL to select affected keys and refresh listing rows without collecting all the keys in Bun.

Existing databases require the [generation 7 migration](../src/engine/generations/README.md#upgrading-to-system-only-token-indexing-generation-7). These checks cover local integration. Track rollout separately in the [R4 tracker](engine-r4-tracker.md#progress-log).

## R55 integration · 15 December 2026

The [R53 log](engine-r4-cases.md) preserves the original assessment. Neon worked in a separate Git checkout based on the R54 search code. The IDs below refer to that checkout. An independent reviewer checked all nine commits and the local integration corrections.

| Area | Change and verification |
| --- | --- |
| Empty results · `a5a9a6c` | The HTTP encoder omits empty Bundle.entry on search, count, history and batch responses. Internal consumers keep an array. All four WIRE cases passed on replay. |
| Selected fields · `fe6d2a1` | An unqualified field list retains required fields, modifiers, choice values and transitive local references. It leaves included resources intact. A type-qualified list opts into projecting includes too. The header shortcut retrieves a pinned full revision when a retained local reference needs it. Both ELM cases passed. |
| HTTP · `a438dcc`, `aa4fa33` | Parse form media types case-insensitively. The reader rejects XML-only requests with 406, preserves explicit JSON format on self and continuation links, and maps HTTP failures to OperationOutcome codes. A specific refusal of FHIR JSON takes precedence over a wildcard. The HTTP helper accepts generic JSON as an alias, emits FHIR JSON and ignores media parameters other than quality weights. |
| Logical IDs · local | Accept `_id=\|abc` as an explicit empty-system spelling of `_id=abc`. Preserve [case-sensitive equality](https://hl7.org/fhir/R4/search.html#id) and reject nonempty systems and typed paths. |
| Metadata and canonicals · `de97210` | Detect canonical elements by pinned R4 structure. MeasureReport.measure now matches canonical versions and no longer advertises local reference includes. Corrected the special _filter definition and exposed Task.issue-discovery. The empty-database dispatch test now spans 1,314 pairs and 5,256 checks. |
| App proxy · local | A private Organization returned 404 to its authorized reader because only ten resource types used the scoped reader for ordinary browser requests. Route standard reads by the R4 resource catalog. Preserve dedicated subscription handling, generated analytics libraries and Stoke operation definitions. Verify direct read, version read, form search, GET search, read-only batch, delegated identity and revocation via `bash scripts/engine-check.sh --workspace --mixed --ballots`. |
| References · `5675441` | Treat this server’s absolute URLs and relative references consistently in direct, chained, included and projected searches. Test other origins, base paths, historical versions and inaccessible targets. Bare IDs still match across eligible target types. A thousand tracker choices bind as arrays in a constant-size condition. |
| String search · `419d666` | PostgreSQL folds combining accents for ordinary matching. Exact matching retains case and accents. The reviewer found a remaining discrepancy in a multi-branch Task search. A failing two-branch café test now passes with both the listing and general plan. The application-side comparator for custom Task unions still sorts lowercased strings with accents retained. |
| Dates and URIs · `3b786a5` | Minute precision spans a minute. Unzoned input uses UTC, fractional input rounds to PostgreSQL microseconds and URI descendants use segment boundaries. Additional tests cover malformed canonical values and rounding across bounds. |
| Literal separators · local | The issue compiler escapes token components before JSON encoding. Ordinary search and filter tests check literal pipe and comma values with both general and projected plans. |
| Complex values · `c7ac570` | Search and counts agree on presence for text-only concepts, display-only references and other meaningful complex values. The new posting supplies no value to token matches, chains or facet buckets. Per-issue presence checks bypass grouped counts when the grouping omits this information. |

### Local replay and rollout

On PostgreSQL 16 the same 74 frozen probes produced 59 ordinary passes, four Stoke extension passes, three recommendation flags, two trial-use flags and six optional omissions. All 18 defect and both metadata flags cleared. Inspect the returned IDs when reading the original harness output. REF-02 and CHAIN-01 still print the original warning about `t-3` even when `t-3` is present. REF-04 checks reference presence. It does not establish support for the `:identifier` modifier, which still returns 400.

The three remaining recommendations concern strict rejection of unknown parameters even in lenient mode, full-text behavior and punctuation folding. The optional probes cover system search, wider content search, approximate dates, instance field selection, summary modes and additional filter operators. Keep the two trial-use results below for comparability.

The advertised-parameter check passed all 5,256 GET and POST outcomes on 146 resource types. It checks routing and rejection of unsupported modifiers on an empty database. The synthetic replay and database-backed tests check membership and visibility separately. The mixed-access application test also passed signup, voting and rejection of stale submissions during permission changes.

The final local run of `ENGINE_HISTORY_SCALE=1 bash scripts/engine-check.sh` passed 403 tests across 38 files, including both 100,000-row checks. Neon’s isolated checkout lacked `scripts/analytics.ts` and reported one CLI failure. That test passed in the complete local checkout. The 14 issue compiler tests, TypeScript check and generated guide check also passed.

**Upgrade required for existing databases.** Follow the [generation 6 procedure](../src/engine/generations/README.md#upgrading-to-complex-value-presence-indexing-generation-6) before switching runtimes. In two disposable databases seeded with the prior generation 5 code, we ran the folding migration or full listing rebuild, then the presence backfill. We checked rejection before upgrade, cursor stamp changes, repeatability, exact matching, accent folding, sorting, private-row exclusion and a subsequent edit. No deployed database was modified.

For a performance cross-check of the reference change, we replayed 32 read-only queries on a local imported capacity clone, with one initial and three alternating timed samples per query. The ordered first-page hashes and counts agreed in all 32 cases. The sum of per-query medians moved from 2,741 to 2,632 ms. A rare sender went from 1.5 to 3.4 ms and a frequent sender from 38 to 43 ms. This small run isolates reference handling before the string and presence changes. It does not establish a speedup or capacity under load.

Interpret the historical cases against the published [R4 filter rules](https://hl7.org/fhir/R4/search_filter.html). FLT-03 compares equivalent instants with different time zone offsets. Equality requires matching precision and zone, so the empty result is appropriate. URI comparisons in the filter language extend the published operator table. Ordinary URI searches have their own [R4 rules](https://hl7.org/fhir/R4/search.html#uri). FLT-04 includes a JSON string with an invalid `\|` escape and a token with an extra unescaped separator. The valid forms `code eq urn:a|a\|b` and `code eq "urn:a|a\\|b"` both preserve the literal pipe. Keep the frozen replay and the corrected regression tests separate.

## Review of R53 · 15 December 2026

**Prioritize silent omissions and invalid responses.** A client can ask for an installed parameter, receive HTTP 200 and miss local references, accented names or a requested choice element. Fix those paths before expanding the clinical catalog. Keep the core reader, the permission-aware service and the app proxy distinct when measuring support.

### Scope and repeatability

Neon verified the frozen R53 baseline (754 files), tested synthetic fixtures over loopback HTTP and left a [case log](engine-r4-cases.md). The baseline file-list checksum is `ec9496953f7034c6b41160ba07fafc734a37d9f2fbf2fff25745b20a2d069996`. I reran all 74 cases on local copies of both R53 engine code and the R54 planner build in disposable PostgreSQL 16. All 74 status codes and observations agreed on both reruns after normalizing the loopback port. Most searches use Engine with a fixed grant. The scoped service receives a much smaller set of probes. There is no claim of deployment, authorization or proxy parity.

| Evidence | Result | What it establishes |
| --- | --- | --- |
| Definitions in the [R4 package](https://hl7.org/fhir/R4/searchparameter-registry.html) | 120 installed, 0 differences in the fields Neon compared | URL, code, type, expression and target agree for these definitions. Extraction and execution are separate. |
| Resource-specific parameter assignments | 118 of 232 across Stoke’s 16 covered types, including 16 of 19 for Task | Count a shared definition once per applicable type. The other 130 types expose only common searches. R4 does not require implementing every parameter. |
| [Advertised parameter check](../scripts/engine-r4-advertised.ts) | 1,313 type and parameter pairs × two methods × two inputs = 5,252 expected outcomes | On an empty database one plain sample returned a searchset with a matching self link and one invented modifier returned 400 OperationOutcome for every pair. This checks dispatch, including Stoke extensions. It does not validate wire format or matching. |
| Neon’s selected cases | 34 ordinary passes, 3 Stoke extension passes, 18 flagged defects, 2 metadata flags, 8 recommendations, 3 trial-use gaps, 6 optional omissions | These are the original harness labels. Several cases cover the same underlying bug or mix independent assertions. Do not turn the counts into a compliance percentage. |
| Existing engine tests | Neon ran 369 tests. 366 passed, two scale tests were skipped, one analytics CLI test failed because the snapshot omitted its script. | The complete local checkout previously passed 369. The generated inventory check passed on Neon. |

### Fix order and acceptance criteria

1. **Return valid JSON for empty results.** Zero matches, `_count=0`, `_summary=count` and empty history all emitted `entry: []`. Omit the property at serialization, preserve totals and links, and validate real HTTP bodies through both services. Internal code can keep arrays. [R4 JSON](https://hl7.org/fhir/R4/json.html)
2. **Resolve references consistently.** A stored local absolute owner disappeared from a relative query, a chain and an include. Test both directions, versioned links, distinct resource types sharing an ID and external servers with identical suffixes. Only the configured local base should be equivalent. Recheck permissions on each target. A bare ID matching a Device is not by itself a defect. [R4 reference search](https://hl7.org/fhir/R4/search.html#reference)
3. **Match advertised canonical support.** A report referencing `https://example.org/Measure/m|1` did not match the unversioned canonical. The versioned query returned 400 and the advertised `_include=MeasureReport:measure` omitted the Measure. QuestionnaireResponse handled both forms. Derive canonical handling from metadata and advertise include paths only when they work. R4 recommends canonical matching. Treat the advertised path as a separate promise. [MeasureReport](https://hl7.org/fhir/R4/measurereport.html) · [R4 reference search](https://hl7.org/fhir/R4/search.html#reference)
4. **Use one projection for standard and qualified field lists.** `Observation?_elements=value` returned only resource type, ID and metadata. `_elements=Observation.value` retained valueQuantity, status and code. Likewise an unqualified title left Composition without status. Preserve requested choices and required fields, mark subsets and leave included resources intact. [R4 elements](https://hl7.org/fhir/R4/search.html#elements)
5. **Index normalized strings and presence consistently.** Default and contains searches missed accented forms. Preserve distinctions for `:exact`. Separately test text-only CodeableConcepts and identifier-only references before deciding how to index presence for `:missing`. Those values currently behave as absent. Keep unsupported `:identifier` distinct from missing-value semantics. [Strings](https://hl7.org/fhir/R4/search.html#string) · [Modifiers](https://hl7.org/fhir/R4/search.html#modifiers)
6. **Correct capability metadata and HTTP handling.** The 4.0.1 package defines `_filter` as `special` at `http://hl7.org/fhir/SearchParameter/filter`. Stoke reports string. Neon’s probe expected the wrong canonical ending in Resource-filter. Do not require that URL. Document or expose the working Task.issue-discovery extension. Handle form media types case-insensitively and test whitespace before the semicolon. Review XML-only Accept requests, strict and lenient handling, empty input, time precision and missing time zones independently. [R4 search errors](https://hl7.org/fhir/R4/search.html#errors) · [HTTP](https://hl7.org/fhir/R4/http.html#mime-type)

### What works and what remains optional

The cases exercised repeated and comma-separated parameters, token systems, escaping, ordinary string modifiers, partial dates and numeric precision, typed references, nested reverse search, iterative includes, sorting and continuation. All five paired Task queries agreed across the listing and general plans. A two-page test returned each of four records once, a bad cursor returned 410, and an oversized page returned 400. The [reader guide](../src/engine/conformance/README.md) gives the actual limits, including a default page size of 50 and a maximum of 1,000. The tests do not cover all limits or all combinations.

Keep [trial-use filter behavior](https://hl7.org/fhir/R4/search_filter.html) separate. Boolean logic, reference comparisons and several string and date operators worked in the samples. URI comparisons, equivalent date instants with different offsets and escaped pipe handling need review. System search, general content indexing, additional summary modes, terminology membership and approximate comparison are separate scope decisions. Reject unsupported modifiers explicitly.

### Reproduction and available suites

Run `bash scripts/engine-check.sh --advertised` on a Docker host for the 5,252 dispatch checks. The command provisions a fresh temporary database. Use `bun scripts/engine-conformance.ts --check` to check generated documentation. On Neon the original 74-case lab is under `~/load-research/lab/r53-conformance` with a disposable-container launcher `bash run.sh`. The original assessment is in `~/load-research/r53-findings.md`.

[Inferno US Core](https://inferno.healthit.gov/test-kits/us-core/) measures a clinical implementation guide outside this application’s declared scope. The [shared HL7 cases](https://github.com/FHIR/fhir-test-cases/tree/c5875b72e3fdd4c9a80d6faebf8506849e33bce0/r4) include GraphQL searches and examples. We found no directly applicable general REST search runner there. Neon did not run a hosted Touchstone assessment or port the clinical Crucible cases. These results are an internal review.

## Initial local findings · 2026-12-15

The R53 [generated inventory](../src/engine/conformance/README.md) names 146 resource types and 149 search parameter definitions, including Stoke extensions. Those counts describe the surface under review. They give no coverage percentage. The engine suite passed 369 tests across 37 files. It covers additional areas outside search.

### Reproducing the first check

Use a fresh disposable PostgreSQL 16 database and [initialize and seed it](../src/engine/store.ts) with five active Practitioners. Each has a single name with one family string. Use p0 García, p1 Garcia, p2 GARCIA, p3 García and p4 Wong. Give p3 private scope and the others public scope. Call Engine.handle with a fixed public grant. Metadata reports 4.0.1 and includes Practitioner.family.

Run each row as a GET to Practitioner and as a form POST to Practitioner/_search, URL encoding the parameters. These exercise the native handler directly. No network, proxy, or credential checks were involved. The two methods agreed in all nine pairs.

| Parameters | Observed on both | Interpretation |
| --- | --- | --- |
| `family=Garcia` | p1, p2 | Misses p0 |
| `family=García` | p0 | Misses p1 and p2 |
| `family:contains=cia` | p1, p2 | Misses p0 |
| `family:exact=Garcia` | p1 | Expected distinction |
| `family:bogus=x` | 400 OperationOutcome | Correct rejection |
| `family=` | 400 OperationOutcome | R4 describes ignoring the empty parameter |
| `family=gar&other=1` | 400 OperationOutcome | Default is stricter than the R4 recommendation for unknown parameters |
| `family=gar&_count=0` | Total 3, zero entries, self link | Count only |
| `family=gar&_count=1` | Total 3, p0, self and next links | First page only |

The most consequential finding in this sample is silent omission of permitted names for [ordinary and contains string searches](https://hl7.org/fhir/R4/search.html#string). The public reader should find all three spelling variants. The private record must remain invisible. Preserve the exact modifier’s case and accent distinction. Evaluate index and normalization costs before changing the engine.

The [R4 search error rules](https://hl7.org/fhir/R4/search.html#errors) distinguish an unknown parameter from an [unsupported modifier](https://hl7.org/fhir/R4/search.html#modifiers). Rejecting unknown filters can help prevent an unexpectedly broad search. Review strict and lenient client preferences separately. This sample did not set Prefer.
