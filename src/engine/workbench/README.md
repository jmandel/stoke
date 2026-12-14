# Native Task workbench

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
