# Native Task workbench

For boolean conditions use the [R4 filter subset](../conformance/README.md) on a regular Task search. For example, to count open work or issues assigned to a particular practitioner, grouped by tracker, use

```ts
const query = new URLSearchParams({
  _filter: "not (status eq completed or status eq cancelled) or owner re Practitioner/p",
  _summary: "count",
  _facet: "tracker"
})
const counts = await engine.search(access, "Task?" + query)
```

A filter compiles into parameterized SQL over visible indexed terms. Parentheses preserve grouping without expanding combinations into branches. Use `not (field eq value)` to exclude the value across the entire set of repeated entries. A token equality comparison folds case and preserves an explicit system. Ordinary token search still compares exact values. Both share one folded digest index and verify candidates against the stored value. Recreate disposable databases built with the old case-sensitive digest column before running this reader.

Use `bash scripts/engine-check.sh --filter` for a paired benchmark with 12,000 Tasks. Set `EXPLAIN=1` to inspect the scoped native plans. It compares identical logical-ID ordering, accurate totals and first pages. The workbench's natural key order, multiple sort fields, mixed full-text branches and same-child constraints need separate parity checks.

## Existing branch queries

Pass the output of [issueSearchPath](../../query.ts) to the embedded search or the FHIR reader. For example, a bookmarked query can select every open issue and every issue assigned to a specific person.

```ts
const path = "Task/$or?" + new URLSearchParams([
  ["branch", "Task?status:not=completed,cancelled"],
  ["branch", "Task?owner=Practitioner/p"],
  ["_sort", "priority-order,-modified"],
  ["_count", "25"],
  ["_facet", "tracker,business-status,owner"]
])
const page = await engine.search(access, path)
```

Use 1–24 nonempty Task branches. Put filters inside branches and controls on the outer operation. A same-child filter requires a single branch. The compiler tests the alternatives against each scoped Task key. A Task satisfying several branches occurs once. The reader applies the [proxy comparator](../../orSearch.ts) to projected search terms, using the first projected identifier and coding, before it fetches the requested page. The default sort is descending last update. An explicit `_id` sort uses logical keys.

The total is exact even without `_total=accurate`. The existing 100,000-match snapshot limit applies. Use `_offset` for a fresh random jump. Follow the opaque next link for a pinned result with the same ID order, versions, totals and facet counts. The reader checks access again on each continuation. A saved search should retain its expression or original URL. Continuation URLs expire.

## Facet counts

Both `Task` and `Task/$or` accept one or more `_facet` parameters, each with comma-separated Task token, reference or date search codes. Common underscore parameters are excluded. For counts alone use `_summary=count`. Apply the desired constraints before compiling a search, for example [statusBase](../../views/issueQuery.ts) to inspect the alternatives after removing top-level workflow status filters.

Each nonzero bucket is one `Bundle.meta.extension` with URL `https://stoke.exe.xyz/fhir/StructureDefinition/task-facet`. Its child extensions have these relative URLs.

| URL | Value |
| --- | --- |
| field | valueCode naming the SearchParameter |
| value | valueCoding preserving the system, valueReference for a visible target, or valueDateTime for the exact indexed date |
| missing | valueBoolean true in place of value when no visible indexed value exists |
| count | valueInteger counting distinct matching Tasks |

A Task can contribute to several values in one field. Repeated identical values count once. Hidden or unavailable reference targets contribute no keys or display text. A Task with only unavailable targets falls in the missing bucket. Results exceeding 10,000 buckets fail with 422. These counts cover the full visible match set before paging. No browser-side cache or external terminology expansion is involved.

A count-only request aggregates directly over a scoped SQL subquery. It can count more than 100,000 matches without building a page snapshot or sending matching keys through Bun. The bucket limit still applies. On engine workspaces the directory response advertises this with `x-stoke-task-facets: 1`. The issue workbench requests one status breakdown, including for cross-tracker searches. The HAPI workspace continues using individual count queries.
