# R4 wire boundary

For an incoming resource or Bundle, use `parseResource(text)` on the original UTF-8 JSON text. Resolve local references, assign logical IDs, update metadata and then call `validateResource(resource)` before commit. Use `serializeResource(resource)` everywhere a lossless copy leaves memory, including the full response Bundle. Store those bytes in a text or byte column. Avoid JSONB round trips for authoritative history.

The parser rejects duplicate property names, malformed JSON and nesting deeper than 96 objects and arrays. It requires a runtime with JSON reviver source text and rawJSON support. Bun is tested. It preserves numeric spelling, including trailing zeroes and exponents. Whitespace and JSON escapes can change.

Ordinary scaled numbers carry a symbol on their parent object. Object spreads on that parent retain its scale hints. Replacing a value with a different number invalidates its old hint. Replacing a value with the **same** number keeps its scale. Parse replacement text separately when changing only scale. Numbers that would lose precision or change spelling through a JavaScript conversion are immutable boxed values with their original token. Treat these as opaque when walking a graph. An unsafe integer supplied as a bare JavaScript number fails. Arithmetic and numeric search require their own decimal semantics.

Do not use structuredClone, ordinary JSON.parse/stringify, or array reordering on primitive arrays to copy precision-bearing data. Deep-copy through `parseResource(serializeResource(resource))`. Ingesting previously rounded data cannot restore lost precision. Use the separate parsed search projection when native JavaScript numbers are sufficient.

## Validation scope

The [generator](generate.ts) uses HL7's CC0-1.0 R4 base StructureDefinition snapshots for 146 concrete resource types, their backbones and datatypes. The projection stores primitive patterns and per-element shape codes. A leading `!` means required, `*` means repeating and `|` separates choice types. A local backbone path identifies its own child structure. The source digest covers the selected definitions in filename order.

The validator checks known fields, required elements, array shape, nested resources, mutually exclusive choices, primitive syntax, calendar dates, integer ranges, extension structure and aligned primitive values. It accepts ordinary R4 primitive extensions. It assumes JSON data and does not enforce payload byte limits. Limit the request size before decoding.

This boundary omits application authorization, transaction semantics, reference integrity, profiles, value set binding, most FHIRPath invariants and modifier interpretation. XHTML needs a separate safety check. Base64 validation checks alphabet and framing only. Keep the qualified validator for conformance.

From the repository root, check the projection against the local package cache and run fixtures.

```sh
bun src/engine/wire/generate.ts --check
bun test src/engine/wire
```

The generator accepts a package directory containing package.json. It defaults to `~/.fhir/packages/hl7.fhir.r4.core#4.0.1/package`. Omit `--check` to regenerate and review changes.
