# R4 wire boundary

For an incoming resource or Bundle, use `parseResource(text)` on the original UTF-8 JSON text. Resolve local references, assign logical IDs, update metadata and then call `validateResource(resource)` before commit. Use `serializeResource(resource)` everywhere a lossless copy leaves memory, including the full response Bundle. Store those bytes in a text or byte column. Avoid JSONB round trips for authoritative history.

The parser rejects duplicate property names, malformed JSON and nesting deeper than 96 objects and arrays. It requires a runtime with JSON reviver source text and rawJSON support. Bun is tested. It preserves numeric spelling, including trailing zeroes and exponents. Whitespace and JSON escapes can change.

Ordinary scaled numbers carry a symbol on their parent object. Object spreads on that parent retain its scale hints. Replacing a value with a different number invalidates its old hint. Replacing a value with the **same** number keeps its scale. Parse replacement text separately when changing only scale. Numbers that would lose precision or change spelling through a JavaScript conversion are immutable boxed values with their original token. Treat these as opaque when walking a graph. An unsafe integer supplied as a bare JavaScript number fails. Arithmetic and numeric search require their own decimal semantics.

Do not use structuredClone, ordinary JSON.parse/stringify, or array reordering on primitive arrays to copy precision-bearing data. Deep-copy through `parseResource(serializeResource(resource))`. Ingesting previously rounded data cannot restore lost precision. Use the separate parsed search projection when native JavaScript numbers are sufficient.

## Validation scope

The [generator](generate.ts) uses HL7's CC0-1.0 R4 base StructureDefinition snapshots for 146 concrete resource types, their backbones and datatypes. The projection stores primitive patterns and per-element shape codes. A leading `!` means required, `*` means repeating and `|` separates choice types. A local backbone path identifies its own child structure. The source digest covers the base snapshots in filename order and the terminology definitions visited as their bindings are processed.

The same generator writes [optional root modifiers](modifiers.json) for type-qualified search projections. Required fields already appear in the shape. All supported types retain implicit rules and modifier extensions when present. Keeping the projection metadata separate preserves the wire definitions recorded in existing backup manifests.

The validator checks known fields, required elements, array shape, nested resources, mutually exclusive choices, primitive syntax, calendar dates, integer ranges, extension structure and aligned primitive values. It accepts ordinary R4 primitive extensions. It assumes JSON data and does not enforce payload byte limits. Limit the request size before decoding.

The generator resolves 339 of the 352 required primitive `code` bindings from the package. It selects explicit concepts or walks complete local code systems, including nested concepts, to materialize 211 distinct value sets. This catches a workflow label such as `triaged` in `Task.status` while leaving `Task.businessStatus` available for local codes. The 13 paths in `r4.json` under `deferred` use external MIME types or currencies. Their syntax is checked but membership requires another validator. Other unsupported expansion forms stop generation.

Selected invariants cover empty elements, mutually exclusive extension content, attachment data with a content type, and contained resource boundaries. Each Bundle entry or Parameters resource has its own set of contained IDs. Forward references within that set work. Duplicate IDs, unresolved local references, nested containment and contained version, timestamp or security metadata fail. A bare `#` points back to the containing resource only inside a contained resource. This follows the parent reference convention also made explicit in the later snapshot's `ref-1` expression.

The application still owns authorization, transaction semantics, external references, profiles, complex terminology bindings, modifier interpretation and most FHIRPath invariants, including orphan detection for contained resources. XHTML needs a separate safety check. Base64 validation checks alphabet and framing only. Run a qualified validator for conformance.

## Partial representations

The generator writes [summary flags](summaries.json) from the same R4 snapshots as the wire shapes. This selection policy lives outside the archived wire grammar. Base choice names are expanded to actual JSON fields. Preserve required fields, modifiers, selected datatypes, primitive companions and reachable contained targets. The [shared projector](../search/projection.ts) runs after authorization and graph traversal, before file hydration. A projection is for reading. Fetch the full version for edits.

## Release boundary

The engine reads R4. The [fixtures](index.test.ts) keep these choices visible when evaluating later releases. The comparison uses local base StructureDefinition snapshots from `hl7.fhir.r6.core#6.0.0-snapshot1` solely for design review.

| Element | R4 contract | R6 snapshot 1 |
| --- | --- | --- |
| Task.focus | One optional Reference | Repeating backbone with a Reference or canonical value |
| Composition.subject | One optional Reference | Repeating Reference |
| Composition.author and title | Both required | Both optional |
| QuestionnaireResponse.questionnaire | Optional | Required |
| Attachment.size | Numeric unsignedInt | integer64 with a JSON string representation |

A future release needs an explicit package and codec selection before parsing, plus matching reference and search projections. Keep original version bytes tied to the source release. Do not infer a release from the supplied fields or silently rewrite historical resources.

From the repository root, check the projection against the local package cache and run fixtures.

```sh
bun src/engine/wire/generate.ts --check
bash scripts/engine-check.sh
```

The generator accepts a package directory containing package.json. It defaults to `~/.fhir/packages/hl7.fhir.r4.core#4.0.1/package`. Omit `--check` to regenerate and review changes.

## Application validation

Stoke's transition handler [checks the issue Task](../validation/issue.ts) before committing a decision. It reads direct cardinalities and open identifier and extension slices from the published Issue differential. This enforces one issue key, space and tracker. The workflow checks the supplied answers and permissions. Other Task uses may have different profiles.

For an additional required profile or terminology check, supply a [RequiredCheck](../validation/index.ts) on the trusted writer or scoped service. The validator receives each final serialized resource with its assigned ID, version, timestamp and rewritten references. It must return an R4 OperationOutcome. Use a pinned local validator with stable definitions and terminology, honor the abort signal, and make it safe to repeat on serialization retries. Validation runs inside the transaction and holds its locks. Keep the deadline short. A timeout, malformed response or exception yields 503. A negative result yields 422. Neither writes a receipt or queues a change. An authorized replay of a committed operation returns its original receipt.

The default rehearsal has no external validator configured. This hook covers new transaction revisions. Import, recovery and byte storage have separate verification paths. Binary payloads staged in external storage require independent content checks.

For a validated body read directly from the revision table, `parseRevision` skips the duplicate-name and nesting scan already performed at ingestion. Both parsers use the lossless reviver whenever a fractional number, exponent, negative zero or long integer may be present. Keep `parseResource` at trust boundaries, including restore and imported input.

HTTP search can copy the stored JSON of authorized whole revisions directly into Bundle entries. This preserves the original decimal precision and avoids constructing and serializing an intermediate resource object. Projections, includes and Binary handling use the parsed path.
