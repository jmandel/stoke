# Search parameter registry

The [offline generator](generate.ts) selects 170 standard SearchParameters from HL7's CC0-1.0 package `hl7.fhir.r4.core#4.0.1`. It keeps the original FHIRPath and canonical, limiting the bases to the selected workspace types. The checked-in projection runs without a package cache. The [Stoke definitions](../../conformance/search-params.ts) are imported directly from the registry used by the publisher.

From the repository root, verify against a local R4 package and run the independent fixture checks.

```sh
bun src/engine/metadata/generate.ts --check
bun src/engine/metadata/generate.ts --report
bun test src/engine/metadata
```

Pass the directory containing the package's `package.json` as an argument to use another cache. Omit `--check` to regenerate. Review the diff. The source digest covers the selected source resources in filename order. The exported generation additionally includes the installed definitions, interpreter version and extractor revision. Rebuild derived indexes when it changes.

- `parametersFor(type)` enumerates installed extraction definitions, including inherited Resource searches. A planner must separately validate each supported operator and modifier.
- `extract(resource)` returns distinct rows of code, type, lexical value and optional system. The caller supplies a structurally valid R4 object. Original date precision, token systems and reference versions remain visible. Quantity terms retain exact raw and canonical UCUM `numrange` bounds when eligible. Other match intervals, normalized text and resolved edges belong to the query and storage layers.
- `extractLocated(resource)` retains interpreter node paths such as `Composition.extension[5].extension[1].value` for same-item comparisons within one revision. FHIRPath unions still remove duplicate values. Use the individual component expressions for correlation. Computed scalars without a source node carry the resource root.

This default catalog installs no quantity parameters; scalar `Quantity`, `Range`, `Age` and `Duration` parameters (including `Observation` `Quantity | SampledData` choice unions, which index `Quantity` and skip `SampledData` without emitting `@present`) and all 32 quantity-bearing composites are unblocked as `deferred` for candidate builds while pure-`Money` scalar definitions (`ChargeItem.price-override`, `Invoice.totalgross`, `Invoice.totalnet`) stay `blocked:unsupported-quantity-type`. Supported UCUM conversions cover eight exact dimensions (mass, length, volume, time, mass concentration, pressure with `mm[Hg] = 133.322 Pa`, ratio, and affine temperature `K`/`Cel`/`[degF]`); all other UCUM and non-UCUM codes fall back to literal `(system, code)` matching without conversion. Terminology expansion, remote resolution and full text remain outside this inventory. Generation 8 generalizes date extraction to `Period` and `Timing`. Use the wire decoder to retain decimal tokens. Generation 5 reads the original token from the parent of each decimal node. JavaScript numbers cannot recover precision discarded before ingestion.

### Configuring a candidate build

[configs/stoke.json](configs/stoke.json) lists the exact reviewed core assignments. The generator reads this file offline. The running engine loads one generated catalog along with the build's selected Stoke custom definitions. Selecting a site or switching users cannot replace the registry.

Two ways to configure an isolated candidate build are supported offline:

1. **Legacy exact additions** — a JSON file containing only an `include` array of additional direct-path `ResourceType.code` pairs on top of `stoke.json`:

```sh
scratch=$(mktemp -d)
printf '%s\n' '{"include":["Device.manufacturer"]}' > "$scratch/extra.json"
bun src/engine/metadata/generate.ts --config "$scratch/extra.json" "$scratch/candidate"
diff -u src/engine/metadata/r4.json "$scratch/candidate/r4.json"
```

2. **Versioned offline presets (`"version": 1`)** — checked-in examples live in [configs/minimal.json](configs/minimal.json) and [configs/broad.json](configs/broad.json). A versioned preset supports:
   - `base`: `"minimal"` (6 required common `Resource.*` fields), `"none"` (must include all 6 `Resource.*` fields explicitly), `"stoke"` (reviewed 174 core assignments), or `"all"` (all supported non-blocked core assignments).
   - `resources`: optional concrete resource subset bounding wildcards, canonical selectors, `base: "all"`, custom searches, lists, compartments, chains, includes, workbench and sorting.
   - `include` / `exclude`: exact `ResourceType.code`, wildcards (`Type.*`, `*.code`, `*.*`), and R4 canonical URLs (`http://hl7.org/fhir/SearchParameter/...`). Exclusions always win; excluding a required `Resource.*` parameter or breaking a dependency fails fast with explicit diagnostics.
   - `custom`: `true`, `false`, or an explicit list of Stoke custom `ResourceType.code` keys (enforcing `Composition.action-owner-state` component dependencies and `resources` bounds).
   - `require`: declarative offline checks for `list`, `compartments` (`Practitioner`), `chains` (`Source.ref->Target.param`), `includes` (`Source:ref[:Target]`), `workbench`, `sort` (`Type.code`), and `canonicalDefinitions` (`url` → `version`).

Inspect exact selected counts and omission reasons without writing any files using `--explain`:

```sh
bun src/engine/metadata/generate.ts --explain src/engine/metadata/configs/broad.json
bun src/engine/metadata/generate.ts --config src/engine/metadata/configs/broad.json "$scratch/broad"
```

The output directory must be new. Use the resulting `r4.json` in an isolated source copy with a fresh database (or run `rebuildGeneration(db)` after seeing `503` on a stale generation). Each build gets a single immutable registry and its own index fingerprint; Practitioner compartment exposure and workbench sort keys adapt automatically to the build's installed parameters. The default inventory continues to describe the reviewed build. No runtime configuration switch is available.

To promote a tested addition, follow the [promotion checklist](#promotion-checklist), update the reviewed config and regenerate both files. Check the extraction digest, the generation migration and the advertised searches together.

### Contained search

Set `"contained": true` in a versioned offline profile to index children under their parent and occurrence. This changes the profile fingerprint. Rebuild the index before serving the new profile. The default Stoke profile leaves it disabled.

For example, a profile with Organization name search can use `Organization?_contained=true&_containedType=contained&name=Example`. The default return mode is `container`, which deduplicates parents. Use `_contained=both` to also search standalone resources. A child's search result uses the parent URL and fragment. The parent's visibility determines access.

The [planner](../query.ts) rejects combinations it cannot execute, including system and compartment searches, unions, reverse chaining, reverse or iterative includes, facets, list and filter queries, excerpts, result caps and includes in container mode. The [profile tests](../search/contained-optin.test.ts) run on disposable databases with independent builds.

## Reviewing a proposed search parameter

The [offline generator](generate.ts) and [profile validator](config.ts) share one `assignmentDisposition()` / `unsupportedReason()` classifier so `inventory.json` and `resolveProfile()` cannot drift. For `phonetic` string parameters (`Patient`, `Person`, `Practitioner`, `RelatedPerson`, `Organization`, `InsurancePlan`), the engine indexes Metaphone codes (accent- and apostrophe-folded): default matches Metaphone code prefixes, `:exact` matches exact Metaphone code equality (not original spelling or case), and `:contains` matches a Metaphone code substring.

[The generated inventory](inventory.json) records each canonical definition once in `definitions` (preserving its `bases` routing disposition map) and separates **engine capability**, **configuration**, and **serving state** per `(url, base, code)` assignment in `assignments`, listing zero-base definitions separately in `unbound`. A union expression can be installed on one type, deferred on another and blocked on a third. The file is offline review material. Only [the registry](r4.json) feeds the runtime extractor.

Run `bun src/engine/metadata/generate.ts --report [package]` to print a reproducible Markdown summary of reconciled counts without modifying any file.

| Disposition | Meaning |
| --- | --- |
| `installed` | The registry contains this base, code, type, URL and expression. Resource parameters are inherited by each concrete resource. |
| `special:…` | The query compiler handles this parameter separately. Narrative requires a resource with text. Content currently covers Communication payloads. The filter grammar has its own operator table. |
| `deferred` | No known blocker surfaced during static review. Runtime semantics and query cost still need testing. |
| `blocked:…` | The suffix names a missing capability or a property of the expression that needs investigation. For example, a reference resolution needs an authorized target lookup. |
| `missing-base` | The package gives no base assignment. Preserve the definition in `unbound` for review without guessing a resource type. |

Each row in `assignments` reports three separate dimensions alongside routing `disposition`:

- **`capability`**: distinguishes `demonstrated` (populated positive, visible nonmatch and hidden-grant tests in this repository), `candidate` (unverified or partial candidate with explicit `selector` — `direct-path` vs `outside-direct:*` — and `untested` list), `gap` (known engine implementation gap), and `source-definition` (defect or omission in `hl7.fhir.r4.core#4.0.1`), together with `type`, `sourceTypes`, supported `modifiers`, `limits`, backfilled `evidence` and historical `trackerIds`.
- **`configuration`**: lists checked-in `profiles` (currently `["stoke"]`), any verified `alternativeProfiles`, structural `dependencies` (such as composite component parameters or `url` → `version`), and `omission` (`choice` only where a working alternative profile exists; otherwise `unverified` or `blocked`).
- **`serving`**: records whether the assignment is `advertised` or `not-advertised` on the default build, `inheritedAcross` (counted separately from declared assignments), `stage` (`workspace-integrated`, `local-candidate` or `unintegrated`), and `deployment` (`untracked-in-source`, keeping local verification distinct from live site deployments).

The 4.0.1 package contains 1,400 SearchParameter files. The generator excludes the three named examples, includes the separately versioned `_filter` definition, and records all 1,397 remaining definitions (37 multi-base, 10 unbound in `unbound`). The bound definitions make 1,718 declared `(url, base, code)` assignments. Inherited concrete pairs are counted separately in `summary.inherited` (1,166 total: 876 Resource common, 146 `_filter`, 143 `_text`, 1 `_content`), yielding 1,373 advertised concrete searches on the default build including 37 Stoke custom parameters and 2 Stoke special text searches. The 128 types in `catalogOnly` have no installed type-specific core expression; they still support inherited and special parameters.

### Generation 14 scope

The [coverage table](../../../docs/engine-r4-tracker.md#resource-coverage) lists the 18 types with specific indexes. History, calendar, form, attachment and catalog lookups justify the current selection. Patient and Observation are among the 128 common-only types. A clinical search rollout would first need a named workflow, populated visibility tests and a measurement of term fan-out, bytes, write latency and rebuild time at the intended scale. In particular, test repeated categories, components, quantities and unit semantics before relying on Observation filters.

The [extractor](index.ts) adapts a small set of pinned package expressions. It selects all matching choice values on repeated relationships and evaluates extension presence without assuming a singleton. Target-type filters on references use the literal type (including versioned references), a same-resource contained target or a logical reference's declared type. They never fetch a remote resource or establish that a target exists. A chain or include still requires visibility of the target. Subscription contact values are unqualified tokens. Provenance `when` follows the package expression for `occurredDateTime` only.

### Promotion checklist

1. Exercise populated PostgreSQL fixtures. Include a match, a visible nonmatch and a matching resource outside the caller's grant. Check the applicable modifiers, chains, ordinary and Boolean comparisons, counts and continuation. Check the real consumer when it uses a projection.
2. Verify an upgrade from the prior extraction generation. Include existing resources, concurrent edits and deletes, final index verification and a second run. Record the migration method and its write availability in the generation notes.
3. Regenerate the registry and reader documentation. Compare the advertised searches against the explicit fixture cases. Run the commands above, `bun scripts/engine-conformance.ts --check`, `bash scripts/engine-check.sh` and `bash scripts/engine-check.sh --advertised`. The advertised probes check syntax against an empty database. Populated fixtures establish membership.
4. Link the fixture, upgrade run and reader results in the [tracker](../../../docs/engine-r4-tracker.md) before approving a changed registry digest in [the independent test](inventory.test.ts). Regeneration cannot update this approval. The digest detects a change in active definitions. A reviewer still has to evaluate the evidence.

To review one resource, for example Task, from the repository root run

```sh
bun -e 'for (const d of require("./src/engine/metadata/inventory.json").definitions) if (d.bases.Task) console.log(d.code, d.bases.Task, d.expression)'
```

## Composite component review

The package inventory preserves the ordered `component` list for 46 composites. Each of the 96 entries identifies both a SearchParameter and an expression relative to a selected parent. The [inventory test](inventory.test.ts) resolves every canonical and checks unambiguous simple paths for a code paired with a reference parameter or a Reference paired with a token parameter. Choice types, casts, unions and expressions involving the resource root still need review.

The pinned R4 package defines `DocumentReference-relationship` with `code` pointing to `DocumentReference-relatesto` (reference on target) and `target` pointing to `DocumentReference-relation` (token on code). A generator that trusts one side silently swaps the component order or applies the wrong matcher. Keep it out of the registry pending an explicit compatibility decision. This does not prevent matching the two fields in one selected `relatesTo` repetition with a correlated filter.

Generation 12 supports `Group-characteristic-value`. Its ordered paths are `code` and `value`. The value component selects only the CodeableConcept and boolean branches specified by `Group-value`. Extract each repetition separately before deduplication. Retain its original array index on matching terms and an internal `@repeat` marker, even for a choice with no token. [Bracketed filters](../../../docs/engine-search.md#matching-one-repetition) use the same index to correlate fields.

### Testing an additional composite

The [composite tests](../search/composite.test.ts) use the offline generator to build a separate source tree and a fresh database. Set `R4_PACKAGE_DIR` if the 4.0.1 package is outside the usual cache. Run `bash scripts/engine-check.sh --focus src/engine/search/composite.test.ts` and check that the candidate test ran. The [fixture](../../../scripts/engine-composite-fixture.ts) checks paired and three-part searches, grants, errors, advertised parameters, writes and index rebuilding.

The engine resolves each component by canonical URL on the same resource type. Each component must be installed there. All parts of a match must come from the same repetition. The query joins terms on the revision key and occurrence once for the entire list of alternatives. The existing Group and Composition indexes keep their layout. Other composites store internal component terms for complete repetitions only. Adding one to a build changes its index fingerprint.

Of the 72 core composite assignments, Stoke installs one. The inventory leaves 70 for review (38 non-quantity and 32 quantity-bearing) and blocks one with swapped definitions (`DocumentReference.relationship`). Deferred searches are absent from the default CapabilityStatement. In particular, test multiple Observation components before considering `combo-code-value-concept`. Its separate scalar expression uses singleton casts across a union. This build preserves existing scalar FHIRPath semantics.
