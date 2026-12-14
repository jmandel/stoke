# Search parameter registry

The [offline generator](generate.ts) selects 120 standard SearchParameters from HL7's CC0-1.0 package `hl7.fhir.r4.core#4.0.1`. It keeps the original FHIRPath and canonical, limiting the bases to the selected workspace types. The checked-in projection runs without a package cache. The [Stoke definitions](../../conformance/search-params.ts) are imported directly from the registry used by the publisher.

From the repository root, verify against a local R4 package and run the independent fixture checks.

```sh
bun src/engine/metadata/generate.ts --check
bun test src/engine/metadata
```

Pass the directory containing the package's `package.json` as an argument to use another cache. Omit `--check` to regenerate. Review the diff. The source digest covers the selected source resources in filename order. The exported generation additionally includes the installed definitions, interpreter version and extractor revision. Rebuild derived indexes when it changes.

- `parametersFor(type)` enumerates installed extraction definitions, including inherited Resource searches. A planner must separately validate each supported operator and modifier.
- `extract(resource)` returns distinct rows of code, type, lexical value and optional system. The caller supplies a structurally valid R4 object. Original date precision, token systems and reference versions remain visible. Match intervals, normalized text and resolved edges belong to the query and storage layers.
- `extractLocated(resource)` retains interpreter node paths such as `Composition.extension[5].extension[1].value` for same-item comparisons within one revision. FHIRPath unions still remove duplicate values. Use the individual component expressions for correlation. Computed scalars without a source node carry the resource root.

This first inventory excludes periods, quantities, terminology expansion, remote resolution and full text. JavaScript numbers cannot recover decimal precision lost before extraction. Authoritative JSON storage requires separate lossless handling.
