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

A filter compiles into parameterized SQL over visible indexed terms. Parentheses preserve grouping without expanding combinations into branches. Use `not (field eq value)` to exclude the value across the entire set of repeated entries. A token equality comparison folds case and preserves an explicit system. Ordinary token search still compares exact values. Digest lookups verify candidates against the stored value. Nested Task predicates can instead use the same scoped term indexes as facets. Recreate disposable databases built with the old case-sensitive digest column before running this reader.

Use `bash scripts/engine-check.sh --filter` for a paired benchmark with 12,000 Tasks. Set `EXPLAIN=1` to inspect the scoped native plans. It compares identical logical-ID ordering, accurate totals and first pages. The workbench's natural key order, multiple sort fields, mixed full-text branches and same-child constraints need separate parity checks.

## Issue compiler

The browser enables native issue compilation when the directory response carries `x-stoke-issue-filter: 1`. This also applies to issue lists embedded in pages. With no signal the previous branch compiler remains available.

* A native `hasChild = "done = false AND assignee IS EMPTY"` uses a single `_has:Task:part-of[...]` inside `_filter`. This keeps both tests on the same visible child. Independent clauses can match different children. The child query supports Boolean logic and excludes recursive hasChild and inner ORDER BY.
* When expansion would exceed the branch budget, ordinary top-level conjuncts stay in ordinary parameters. The remainder uses one Boolean expression. Native `exact` preserves case and token namespaces. Native `within` uses ordinary numeric or date equality. Negating a multi-valued match wraps the whole predicate in `not (...)`.
* Native filtered searches use ordinary Task sorting. Explicit key ordering can differ from the natural numeric key ordering of the branch merge. Do not assume identical sort behavior for every explicit ORDER BY. The native index has no resolution date parameter yet.
* The existing visible term view supplies child references, token values and presence checks. Disjoint small and oversized scans match the PostgreSQL facet indexes, including values over the 1,800-byte index budget. No derived authorization state is cached.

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

The total is exact even without `_total=accurate`. In-memory union sorts allow up to 100,000 matches. Logical ID order uses the compact snapshot with a limit of one million matches or 32 MiB compressed. Use `_offset` for a fresh random jump. Follow the opaque next link for a pinned result with the same ID order, versions, totals and facet counts. The reader checks access again on each continuation. A saved search should retain its expression or original URL. Continuation URLs expire.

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

All facet requests aggregate directly over a scoped SQL subquery. A page and its counts share a PostgreSQL snapshot. A count alone needs no pinned result IDs. Adding facets to a paged search preserves that search’s ordinary snapshot limits. Continuations reuse the initial breakdown. The 10,000-bucket limit still applies. On engine workspaces the directory response advertises this with `x-stoke-task-facets: 1`. The issue workbench requests one status breakdown, including for cross-tracker searches. The HAPI workspace continues using individual count queries.

The [grouped count projection](../../../docs/engine-capacity.md#grouped-task-counts) accelerates status breakdowns and totals when the entire condition can be evaluated from grouped dimensions and the grant covers whole scopes. The compiler keeps the individual-key path for delegated access, unrepresented conditions and reference facets. Both plans use the same database snapshot as the authorization check.

### Refreshable issue lists

The issue navigator goes straight to a numbered page and refreshes after edits. On workspaces advertising `x-stoke-bounded-search` version 2 or 3, it requests a single window with `_maxresults` equal to `_count`, an explicit `_offset` and `_total=accurate`. PostgreSQL counts the visible matches in the same snapshot as the page. Only the requested hits cross the database connection. A new request sees intervening edits, so an item can move between pages.

Version 3 also supports `_total=none` with an offset. Discovery requests one extra match per page to decide whether to offer Next. Each request reads only the requested window and its includes.

For stable traversal across edits, omit `_maxresults` and follow the returned next links. Bounded searches pin included resources for the returned page. A Task window with `_facet` still counts every matching visible Task, even with `_total=none` or an offset past the last match. A fresh window recomputes those counts. Omit `_facet` for a cheap preview. Unions do not support bounded windows.

A compact Task index carries tracker references, statuses, resource scope and every workbench sort value. It stores numeric priority and status ranks, dates, folded summary and both extrema for repeated codes and identifiers. Multi-column sorts use the same columns. Other filters, including workgroup, can still use the term indexes on the same Task keys. Unsupported orders use the full term compiler. A foreign key checks the copied scope against the resource. The index uses the same visibility policy as the base tables. A deferred trigger reads the final terms at commit, including on deletion and during generation builds. No refresh timer is involved.

For an open tracker, the reader can seek in descending modification order. The [optional indexes](../search/task-orders.sql) also cover ascending priority rank, status rank, due date, summary and identifier, and descending creation date. Each seek uses the resource key as the last tie breaker. Separate scans handle singleton and repeated tracker references. For text order, the singleton scan splits again. Nulls and values up to 512 bytes fit in the ordered index. A separate partial index locates longer values to sort in full with the same collation. If the combined preview has fewer rows than the limit on each scan, all scans are complete and the preview size is exact. Otherwise the reader obtains the scoped total in the same snapshot. Narrow grants still require key-level checks. Other sort directions and additional sort columns retain the full ordering plan.

The reader can share an ordered list of keys and versions between concurrent public searches with identical SQL, bindings, PostgreSQL snapshot and index generation. It resolves each caller's grant first. Restricted or narrowed grants bypass sharing. Each reader loads bodies under row security and receives independent continuation tokens bound to its identity and credential epoch. Each engine keeps separate budgets for numbered windows and ordinary searches. Each budget allows up to 128 entries and 32,000 retained hits. Lists above 1,000 hits are shared only during execution.

For ordinary cursor searches the first execution streams ordered hits through a PostgreSQL cursor. Except for text and `_filter` searches, if a statement finishes in less than one chunk, subsequent executions can use a bounded, prepared SELECT with different parameter values. On reaching the limit, the engine discards the probe and streams the full query in the same snapshot. That statement stays on the streaming path until eviction. This decision table holds up to 256 parameterized SQL shapes. Correctness and access checks are independent of the chosen execution strategy.

The [HTTP admission queue](../search/admission.ts) limits broad searches to half the pool size, rounded down with a minimum of one. All HTTP readers on a pool share the limit. This leaves capacity for other traffic without requiring separate database pools. An abandoned waiter leaves the queue. After four seconds waiting, the HTTP reader returns a transient 503 and Retry-After. The wait budget ends when a slot opens. In-flight SQL continues to completion. The transaction and permission checks start after admission. Direct in-process calls to `Engine.search` bypass this HTTP queue.

For a summary substring, the planner checks up to 4,097 authorized index matches. Up to 4,096 keys drive individual lookups. If the probe overflows, PostgreSQL checks the full listing with all filters in place. A substring without three consecutive ASCII letters or digits takes the scan path directly. The threshold affects execution cost only. Neither path truncates the search. Repeated summary predicates use one probe and check remaining words on the matching rows. Single-valued titles use one substring probe with the other words checked on the same term. Other text searches intersect candidate sets before reading resources. Comma-separated alternatives retain their original OR semantics.

### Facet execution

Count requests can draw both status dimensions from the same authorized Task listing. Group equal arrays before unnesting distinct codings. A page with a pinned hit list uses the ordinary term path, which also supplies all other dimensions. The mixed case reuses the live hit set for both.

The ordinary aggregation binds the requested field codes explicitly. It reads the active, permission-filtered term view in two disjoint ranges matching the [covering index and overflow index](../search/indexed.sql). The C-collated interval from `Task/` inclusive to `Task0` exclusive contains exactly the Task keys. The byte bound includes every variable-size index attribute. Longer fields still match with their full system and value. Changes to the bound must keep the two query arms complementary and replace both partial indexes.

Check each distinct referenced target under the same grant before counting. Grouping sets compute distinct Tasks per bucket and per field. Subtract the latter from the hit total to get missing counts. A field with no visible postings contributes a missing count for every hit. The [regression tests](index.test.ts) compare this with the paging path, including delegation, long values, repeat codings and inaccessible targets.
