# Search in Stoke

Use the [generated reader guide](../src/engine/conformance/README.md) to look up a resource, parameter, modifier or limit. This guide explains which questions the native PostgreSQL engine can answer, where the application adds behavior and which gaps matter next. The workspace gateway also checks credentials, scopes and permitted operations. A valid reader query alone grants no access.

Use the [R4 search tracker](engine-r4-tracker.md) to record progress and decisions. The [R4 compatibility review](engine-r4-review.md) preserves the probe results and upgrade evidence.

Generation 14 adds 36 core parameters across 14 resource types. See [coverage by type](engine-r4-tracker.md#resource-coverage) and the [upgrade procedure](../src/engine/generations/README.md). Check the running server’s CapabilityStatement before using these on an older installation. An indexed field can still be absent from historical imports.

## Which search should I use?

| Job | Entry point | What determines the answer |
| --- | --- | --- |
| Find today's FHIR-I minutes from a few remembered words | [Global discovery](../client/discovery.ts) | Look across resource groups. Page titles and narrative provide different evidence. [Application ranking](../client/rank.ts) orders candidates. |
| Review open issues for a work group across trackers | [Issue workbench](../src/query.ts) | Structured conditions determine membership. A work group can span several trackers. Sort order, counts and export must agree for the same data and permissions. |
| Fetch every visible match for an integration | [FHIR reader](../src/engine/query.ts) | Use supported parameters and follow the opaque next link unchanged. A bounded window is only one page. Request an accurate total when needed. |

Discovery may reorder promising results. A vote count, saved filter or agent export needs reproducible membership. Keep those contracts separate even when they use the same indexes.

## What works now

The examples below show decoded parameters for readability. URL-encode each value before sending it. The [planner tests](../src/engine/query.test.ts) check these examples.

### Handling unsupported parameters

By default Stoke returns 400 and an OperationOutcome for an unknown search parameter. A misspelled filter in a saved query or export should be visible. The [R4 search preference](https://hl7.org/fhir/R4/search.html#errors) `Prefer: handling=strict` requests this explicitly.

Use `Prefer: handling=lenient` only when a broader result is acceptable. The native reader can drop a syntactically valid, unknown top-level parameter on a type search, including form POSTs and searches in a batch. If that was the only constraint, every resource of that type visible to the caller can match. Check the effective self link and `Preference-Applied` response header. Search results carry a warning entry naming ignored parameters. Count-only bundles omit entries. Known parameters still require valid modifiers, paths and values. Controls and Boolean expressions keep their usual validation. `Task/$or` retains strict branch handling.

### Checking portable filter operators

To check a query against the [R4 trial-use operator table](https://hl7.org/fhir/R4/search_filter.html), send `Prefer: filter-profile=r4` with GET, form POST or a batch. This Stoke preference limits `_filter` operators and paths. The [generated guide](../src/engine/conformance/README.md) lists excluded features. Ordinary search parameters and their modifiers remain unchanged. Keep strict handling to catch unsupported parameters.

Check the destination's CapabilityStatement for the parameter definitions and the `filter-portable-boundary` extension on `rest`. Require `filter-profile=r4` in `Preference-Applied` on successful searches, including continuations. Inspect individual batch statuses. An excluded feature returns 400 with an OperationOutcome. A cursor from a default query using an extension also fails that check. If support or acknowledgement is missing, report “This server cannot guarantee this filter” and keep the original expression. Dropping a typed hop, splitting a correlated condition or replacing `exact` with `eq` can change results.

### References and relationships

Follow local reference edges in mixed directions, including repeated resource types. The reader checks each intermediate and final resource for visibility. A versioned reference joins its current logical target. Cycles stop at the end of the specified path.

For forward chains, the HTTP reader adds a warning if a visible link on the queried path points to an older version of a visible target or a visible deleted target. This check covers the path across the reader's scopes, including records outside the final results. A warning indicates possible differences. It does not identify affected matches. A forward include can still return the historical version. Count-only responses omit the warning. Consumers must keep entries with `search.mode=outcome` out of rows, totals and offsets.

```http
Task?owner:Practitioner.family=Mandel
Task?_has:Communication:part-of:sender=Practitioner/cf-jmandel
Task?_has:Communication:part-of:payload-text=quorum
Task?_include=Task:owner
Task?part-of.owner.family=Mandel
Task?_has:Communication:part-of:sender.family=Mandel
Task?_has:Task:part-of:_has:Communication:part-of:sender=Practitioner/cf-jmandel
```

The first query matches an owner's family name by prefix. The next two find Tasks with a matching sender or payload respectively. The fourth asks for visible owners alongside matching Tasks. The last three find issues by a parent's owner, a commenter's family name and comments on a child issue.

A typed reference can also match a logical ID directly. `owner:Practitioner=p,q` is equivalent to `owner=Practitioner/p,Practitioner/q`. Typed matching checks the stored reference directly. For a bare ID with multiple possible types, the reader checks live targets in the same authorized snapshot. Two or more visible types sharing that ID produce HTTP 400. Hidden and deleted targets do not count toward ambiguity. A public reference string can still match when the referenced resource is unavailable. The request allows up to 4,096 distinct target type and ID pairs for this check. Larger requests return HTTP 422. Supply Type/id to disambiguate and avoid the check. The native reader treats an absolute URL under its configured FHIR base like the corresponding relative reference, including for chaining and includes. A different scheme, host, port or base path stays external. External URLs support literal matching only. Canonical references use their URL and optional version.

An omitted forward type requires either a single declared target or exactly one declared target with the next installed search parameter. For example, this reader currently indexes family on Practitioner alone among Task owner targets. Use an explicit type for stable queries as more indexes become available. Ambiguous paths such as `owner._id` fail before SQL. Inside `_filter`, Stoke also accepts typed forward hops such as `part-of:Task`. This extends the R4 grammar.

**Two reverse conditions can match different children.** If Josh wrote “approved” and Pat wrote “quorum”, combining the two reverse clauses above can still find the issue. To answer “Where did Josh mention quorum?”, use a bracketed reverse filter below or search Communications directly and follow their visible parent references.

```http
Communication?sender=Practitioner/cf-jmandel&payload-text=quorum
```

The workbench has a [correlated child query](../src/childSearch.ts) specifically for Task children linked by part-of. The action-item composite likewise pairs owner and completion on one action. Neither provides arbitrary correlated comment queries.

### List membership

Use [R4 list search](https://hl7.org/fhir/R4/search.html#list) with a logical List ID. For example, `Task?_list=review&_list=next,urgent` returns Tasks on the review list that also appear on either the next or urgent list. Every resource type supports this control. A missing, deleted or unreadable List contributes no matches. Each target must also be readable. Membership checks run in the same database snapshot as the other predicates, so a follow-up request after a committed change sees current entries. Continuations follow the normal snapshot and grant rules.

The query reads only the selected current List revisions and extracts references in PostgreSQL. Ordinary `List.item` postings lose [entry.deleted](https://hl7.org/fhir/R4/list-definitions.html#List.entry.deleted), which can mark an item as removed in a change list. Membership skips those entries. A relative or same-server versioned reference matches the logical resource. External URLs and references with only identifiers do not contribute. This tests the supplied lists as written. It does not reconstruct prior lists from a change log or resolve named lists such as `$current-allergies`.

Each occurrence spends one unit of the shared traversal budget and accepts up to 1,000 comma-separated IDs. The cost also depends on the size of the selected documents. In the [imported list check](engine-capacity.md#r68--searching-by-list-membership), one 500-entry list took 7.1 ms at the median and combining all 239 took about a second. Bulk throughput remains unmeasured. See the [PostgreSQL cases](../src/engine/search/list.test.ts).

### Directory relationships

Generation 8 adds [Organization and PractitionerRole searches](../src/engine/search/directory.test.ts). These queries find organizations by name or alias, roles whose period overlaps a day, and practitioners with a role at a matching organization.

```http
Organization?name=SMART&active=true
PractitionerRole?organization=Organization/smart&date=ge2026-12-15&date=le2026-12-15
Practitioner?_has:PractitionerRole:practitioner:organization.name=SMART
```

The role's active flag and its period are independent. Add `active=true` to require both. Directory matches do not grant access. A chain cannot traverse a hidden organization.

Both Practitioner and Organization now support `name`. Specify the intended target in `Task?owner:Practitioner.name=Mandel` or `Communication?sender:Organization.name=SMART`. Ambiguous `owner.name` and `sender.name` paths fail with HTTP 400 in ordinary search and `_filter`, even when every visible target happens to be a Practitioner.

### How combined searches run

The native planner now keeps reference searches as sets of visible keys. For example, find issues owned by or commented on by someone whose name starts with Josh.

```http
Task?_filter=owner:Practitioner.name sw Josh or _has:Communication:part-of[sender:Practitioner.name sw Josh]
```

PostgreSQL combines the two key sets before looking up issues. An intersection requires membership in both sets. An alternative requires membership in either, with one output per issue even if multiple people or comments match. Nested expressions combine keys at the resource where the expression is evaluated. This keeps two checks on the same comment together. Ordinary chains, reference predicates inside `_filter` and reference-only branches of `Task/$or` share this logic.

A selection of spaces can map to a mixture of direct space references, trackers and workgroups. If all branches of a workbench union share the same text conditions, the planner extracts them once. For example, a pasted title can contain both “description” and a standalone hyphen. A selective word can locate candidate titles first, and the hyphen still has to occur. Distinct branch filters remain inside their alternatives. On a current Task listing, `space=Group/one,Group/two` and `_filter=space re Group/one or space re Group/two` can both test the logical references in the listing. The reader must independently have access to the issue.

A reverse hop starts at the visible reference term. Its key and scope reference the resource through a composite foreign key. The active generation and the reader's row policies apply to terms, including restricted keys. Writers remove terms on deletion. Rebuild verification checks the terms against the current revision, including tombstones. This avoids an extra resource lookup per matching edge. The outer resource must still be independently visible. Forward hops still resolve visible targets, including targets that have no indexed value for a tested field.

For a small number of candidate issues, an independent reverse text condition can check visible comments directly. On large discussions the [adaptive plan](engine-capacity.md#r37--choosing-the-direction-of-a-reverse-text-search) compares the size of the text posting with the incoming references before choosing which side to walk. The threshold changes execution only. All matching issues remain eligible.

Task summary alternatives in ordinary search and `_filter` share a bounded probe on the listing path. For example, `summary:contains=minutes,ballot` and `_filter=summary co minutes or summary co ballot` share the same plan. The planner chooses one indexable group, preferring fewer alternatives and then longer terms. If it obtains a 4,097th posting, it scans the visible listing instead. Duplicate postings can cause an earlier switch. Every branch still evaluates the whole condition. Short literals without an indexable trigram use the listing directly if no other group can drive an index lookup. A summary inside a mixed disjunction or negation stays in place and can use the folded listing column. See [measurements and limits](engine-capacity.md#reference-queries-and-summary-alternatives).

Task `_filter` can also evaluate Boolean combinations of tracker references, status codes, workflow codings, summary comparisons and presence tests directly on the same PostgreSQL listing used for ordinary searches. A local unversioned tracker reference matches a pinned reference to that tracker. Explicit version queries still compare the indexed reference. Case-insensitive workflow comparisons keep the system and code on the same coding.

For example, if a Task has both open and closed codings, `business-status ne open` matches because one coding differs. `not (business-status eq open)` excludes that Task and accepts one with no codings. A missing tracker also satisfies `not (tracker re Basic/tracker-fhir)`. The compiler keeps Boolean grouping, including inside mixed expressions with reference or full-text searches.

Only complete scopes and predicates that survive grouping can use the weighted counts. A condition on an owner, summary, referenced resource or comment requires individual keys. Grants limited to specific keys also require individual checks. For some bounded pages in modification order, the planner can count the entire matching set and read just the newest keys in the same transaction. A short prefix always falls back to the full ordering, including undated Tasks. See [the comparison](engine-capacity.md#boolean-task-filters).

### Including related resources

[R4 includes](https://hl7.org/fhir/R4/search.html#include) add visible resources to each result page. Use a forward rule for the owner of each Task. Use a reverse rule to get Communications pointing to each Task, then an iterative forward rule to get the senders of those comments.

```http
Task?_include=Task:owner:Practitioner
Task?_revinclude=Communication:part-of&_include:iterate=Communication:sender
Task?_revinclude:iterate=Task:part-of
```

The last query walks descendants. Each rule applies to matching roots. Only rules marked `:iterate` also apply to included resources. Repeat a parameter for multiple rules. The reader accepts an optional target type after the reference name and supports [wildcards](https://hl7.org/fhir/R5/search.html#include) over installed local reference parameters. The CapabilityStatement lists the supported joins for each type.

For example, return all visible local references indexed on one issue, together with Communications referring to it through any supported field.

```http
Task?_id=example&_include=*&_revinclude=Communication:*
```

`Source:*` restricts the wildcard to one source type. `*` covers every applicable source and reference field. A direct forward include reads only the current page, including for typed and wildcard requests. Reverse or iterative requests pin the graph for the entire search. For a live preview, use a bounded window such as `_count=20&_maxresults=20&_total=none` to restrict graph construction to 20 roots. Independent windows can move between requests.

The reader pins visible edges and resource versions in the same snapshot as the matches. Each page follows the edges from that page's matches and returns each resource version once. Match status wins over include status. `_count`, `_offset`, totals and unqualified `_elements` apply to matches. A forward versioned reference retrieves the specified revision. An older revision ends that path because current indexed links could describe a different revision. Reverse includes match unversioned links or links to the current matching version.

**Traversal budget.** A search gets 64 units across ordinary chains, Boolean expressions, union branches and include rules. A step costs its depth, starting at one, so a ten-hop path costs 55. This allows more independent short paths while bounding deeply nested joins. An include costs one per applicable field at validation, with a minimum of one per expression. Iterative rules spend the new depth per applicable field when following further links. The graph expands visible logical keys once, even in cycles. Reverse and iterative includes allow 100,000 visible edges and 200,000 logical lookups per snapshot. For each visible root or intermediate resource, a forward field costs one lookup and a reverse field costs two to check unversioned and versioned references. Each reverse lookup probes both relative and local absolute spellings. These limits also bound work on sparse graphs. Direct forward includes allow 100,000 distinct targets per page. Exceeding a budget returns 422. These are initial work limits, not latency guarantees.

### Request a summary or specific fields

The native reader accepts [R4 summary and field selection](https://hl7.org/fhir/R4/search.html#summary) on type searches, instance reads and versioned reads. The same controls work in read batches. For a page label, use `Composition/{id}?_elements=title`. To ask for more fields, combine comma-separated lists, including across repeated `_elements` parameters.

| Mode | Returned information |
| --- | --- |
| `_summary=true` | Base R4 summary fields, including choices and nested backbone selections |
| `_summary=text` | Narrative, identity, metadata and essential fields. Incompatible with forward and reverse includes |
| `_summary=data` | Everything except the resource’s own narrative |
| `_summary=false` | Normal representation, with field selection if requested |
| `_summary=count` | Search total only. Invalid on instance reads |

Use one reduced summary mode or explicit field selection per request. Summaries apply to included resources as well. All partial resources retain mandatory and modifier fields, including `implicitRules`. A field may have a companion primitive extension such as `_birthDate`. Selected datatypes remain intact. Retained references to contained resources bring along their transitive local targets. A projected Binary read returns FHIR JSON and can skip the object store if the data field is omitted.

The transactional writer rejects a replacement bearing the reader's standard `SUBSETTED` tag with 422 even when the version matches. Re-read the full resource before modifying it. See [examples and boundary cases](../src/engine/search/projection.test.ts) and the [payload measurements](engine-capacity.md#r74--projected-reads-and-lists).

### Request fewer fields from included resources

The native R4 reader adopts [type-qualified element selection from R5](https://hl7.org/fhir/R5/search.html#elements). For example, comment search needs a parent’s identifier for the issue link or a page title and archive status for the wiki link.

```http
Communication?payload-text=quorum&_include=Communication:part-of&_elements=Communication.partOf,Communication.sent,Communication.payload,Task.identifier,Composition.title,Composition.category
```

With a type prefix anywhere in the list, the reader restricts both matches and includes. Bare names then apply across types. Even types without a named selection keep identity, metadata, mandatory and modifier fields. Use a choice base name like `Observation.value` to include its actual JSON property. For either form, the reader retains required and modifier fields, associated primitive extensions and any contained resources referenced by the remaining fields. Each reduced resource carries a SUBSETTED tag. Fetch a full revision before editing.

The reader resolves authorized edges and versions before removing fields. The same rules apply to later pages. The client uses this form when the directory response advertises `x-stoke-typed-elements: 1`. It retains the existing full parent request on other servers.

### Can the standard express a same-child reverse query?

[R4 filter expressions](https://hl7.org/fhir/R4/search_filter.html) can constrain a path with brackets. The grammar has no reverse-chain production. [R5](https://hl7.org/fhir/R5/search_filter.html) and the [FHIR development build](https://build.fhir.org/search_filter.html) support reverse comparisons, but the `hasSpecifier` ends with a single index name. There is no place for a nested Boolean predicate on that reverse edge. [Independent reverse searches](https://hl7.org/fhir/R4/search.html#has) can still match different children.

The reader accepts the R5 single-index reverse comparison alongside R4 expressions. Forward brackets bind predicates to one visible reference target.

```http
Task?_filter=_has:Communication:part-of:sender re Practitioner/cf-jmandel
Task?_filter=part-of[status eq completed].owner.family sw Mandel
```

The second query requires the **same parent** to be completed and have an owner whose family name starts with Mandel. Two separate path tests can instead match different parents.

The native reader supports a **Stoke extension** inside `_filter`. Use one pair of brackets for each referring resource that must satisfy a group of conditions.

```http
Task?_filter=_has:Communication:part-of[sender re Practitioner/cf-jmandel and payload-text co "quorum"]
Task?_filter=status eq requested or _has:Task:part-of[status eq completed and owner re Practitioner/q]
```

The first query returns each visible parent Task once, including when several comments match. Here `payload-text co` means a case-insensitive literal substring within one payload. Ordinary `payload-text` uses word or phrase matching. The second query includes requested Tasks and any Task with a visible completed child owned by q. Two separate bracketed conditions can still match different children. They share the Boolean expression budget. Nested reverse paths and forward references share the traversal budget.

The [optional PostgreSQL lookup](../src/engine/generations/README.md#optional-reverse-lookup-for-conversations) keeps a comment’s parent references and sender together. It can answer a disjunction of logical sender IDs directly, including when a comment has no payload. Version-specific sender tests, mixed predicates and chains still check the child’s indexed terms. Every lookup checks visibility of the comment and the root separately. Both grammars use this path. The choice of index never turns two independent conditions into a same-comment search.

**Presence checks apply to the entire path.** `_has:Task:part-of:owner pr false` means no visible child has an owner, including when there are zero visible children. `_has:Task:part-of[owner pr false]` means at least one visible child lacks an owner. Similarly, `owner.family pr false` matches when no visible owner has an indexed family name.

### Ordinary parameters and Boolean expressions

GET and form POST combine repeated ordinary search parameters. The reader ignores an empty value on a recognized ordinary parameter and removes it from the self link. For example, `family=&family=Garcia` searches for Garcia. Unknown names, unsupported modifiers, malformed nonempty values and empty controls such as `_count=` still fail. The same rule leaves write preconditions unchanged.

Use bare Boolean tokens such as `Practitioner?active=true`. Both `active=|true` and `active=urn:example|true` fail. The [R4 token grammar](https://hl7.org/fhir/R4/search.html#token) also requires the bare form on URI and ContactPoint token sources. Canonical references handle versions separately.


Repeated ordinary filters intersect. Comma alternatives within one ordinary filter form a union. Use `_filter` when the alternatives cross fields.

```http
Task?_filter=(status eq requested or status eq in-progress) and summary co "subscription" and not (priority eq routine)
```

The [parser](../src/engine/filter-parser.ts) gives `and` and `or` equal precedence, evaluated left to right. Group mixed expressions explicitly.

| Value | Ordinary search | Inside `_filter` |
| --- | --- | --- |
| String | Case- and accent-insensitive prefix or contains. Exact preserves both case and accents | Case- and accent-insensitive equality, inequality, contains, starts or ends with. Ordering compares the lowercased first character after trimming by Unicode code point |
| Token | Exact code and optional system, negation | Case-insensitive equality and inequality. Stoke adds case-sensitive `exact` |
| Date and number | Precision-aware equality, inequality and range comparisons. Both support `ap`. Dates also support starts after and ends before | Range comparisons, equality, inequality, `ap` and `co`. Dates also support starts after, ends before and period overlap. Stoke adds `within` for ordinary equality |
| URI | Exact URI, plus segment-aware `:below` and `:above` for hierarchical URLs | Stoke extends the grammar with case-sensitive `eq`, `ne`, `sw`, `ew` and `co` |
| Reference | ID or reference, plus chaining | `re` for noncanonical references |
| Presence | Parameter-specific missing modifier | `pr true` or `pr false` for noncomposite indexed parameters |

The native issue compiler can keep a Boolean query in one search even when it needs ordinary token or range semantics. These two operators are Stoke extensions. Use them only with a server advertising this capability. For example, this query requires a single visible child created on February 1 with either of two exact priorities.

```http
Task?_filter=_has:Task:part-of[authored-on within 2026-02-01 and (priority exact urgent or priority exact asap)]
```

A text-only code or a reference that supplies only an identifier counts as present. For example, `Task?owner:missing=false` and `Task?_filter=owner pr true` can both find an issue with a display-only owner. It has no reference to follow in a chain. An extension on an otherwise absent primitive does not supply a value.
A search for `Practitioner?identifier=urn:members|` also matches an identifier that supplies only that system. Adding a value, as in `identifier=urn:members|42`, requires both fields on the same identifier. A value of 42 on another identifier cannot satisfy the pair. Existing installations need the [generation 7 upgrade](../src/engine/generations/README.md#upgrading-to-system-only-token-indexing-generation-7).

[Generation 11](../src/engine/generations/README.md#upgrading-to-search-modifiers-generation-11) adds three ordinary search modifiers. See the [reader tests](../src/engine/search/modifiers.test.ts) for escaped delimiters, repeated values and scope changes.

| Example | Match |
| --- | --- |
| `Task?owner:identifier=urn:staff%7C42` | The identifier carried by the owner Reference, even without a resolvable target. Use `owner:Practitioner.identifier` to search the referenced Practitioner instead. |
| `Practitioner?identifier:of-type=urn:id-type%7CEMP%7C42` | One Identifier with value 42 and a single type Coding pairing that system with EMP. |
| `Task?code:text=review` | A case and accent folded prefix of a coding display or concept text. Ordinary code equality remains unchanged. Primitive tokens without display text do not offer this modifier. |

A mechanical rewrite can change results. For example, ordinary prefix matching differs from equality. In [R4](https://hl7.org/fhir/R4/search_filter.html), `ne` requires **some unequal value**. An issue with identifiers 1 and 2 satisfies both `identifier eq 1` and `identifier ne 1`. Use `not (identifier eq 1)` to exclude every issue containing 1, including in repeated fields. Missing identifiers satisfy only the negated equality of these three tests.

In [R4 filter expressions](https://hl7.org/fhir/R4/search_filter.html), token `eq` and `ne` recognize `loinc`, `snomed`, `rxnorm` and `ucum` as system shortcuts before an unescaped pipe. For example, `code eq LOINC|1234-5` matches the full LOINC namespace. A bare code, ordinary parameter or Stoke `exact` expression keeps the literal spelling. This lets a workbench OR preserve an ordinary filter even when a system is literally named `loinc`.

In a token expression, a backslash escapes a literal pipe. In a quoted JSON string that backslash must itself be escaped. For example, `code eq urn:example|a\|b` and `code eq "urn:example|a\\|b"` both test the code `a|b`. A comma inside one filter literal is data. Ordinary FHIR parameters use unescaped commas for alternatives.

Ordinary timestamps without a zone use UTC. A time such as `2026-02-01T01:00Z` covers the whole minute. Fractional seconds accept up to 18 digits. PostgreSQL rounds them to the nearest microsecond, potentially carrying into the next second.

Ordinary `authored-on=2026` includes precise dates in 2026. Inside `_filter`, `authored-on eq 2026` requires year precision, while `authored-on po 2026` matches overlapping periods. Timestamp equality also requires the same offset, with zero offsets equivalent to Z. For token comparisons, `identifier eq urn:example|` matches any value from that system and `identifier eq |42` matches 42 only when there is no system. Brackets on non-reference elements, `in`, `ni` and terminology subsumption remain unsupported.

Ordinary `rank=2` uses the interval [1.5, 2.5). Inside `_filter`, a stored 2.50 matches `rank eq 250e-2` and differs from 2.5 because the last decimal place matters. The index reads the original FHIR JSON token. A caller supplying an already rounded JavaScript number cannot recover discarded digits. The native numeric index supports literals of up to 128 characters with up to three exponent digits.

```http
Task?_filter=rank eq 2.50 or priority-order eq 1
```

For `co`, the stored interval must contain the entire query interval. A stored month covers a day within that month. A stored 2 covers 2.04, while a stored 2.04 has too narrow an interval to cover 2. The [R4 operator table](https://hl7.org/fhir/R4/search_filter.html) also defines string ordering. Only the initial character counts. For example, `summary gt Apple` excludes Apricot.

Stoke uses the same [approximation policy](https://hl7.org/fhir/R4/search.html#prefix) for ordinary search and `_filter`. Numeric tolerance is the greater of 10% of the absolute query value and half a unit of its precision, inclusive. Thus `ap0.0` covers −0.05 through 0.05. Dates expand both ends of the query interval by 10% of the distance from its midpoint to the request clock, truncated to microseconds. A stored interval must overlap the expanded half-open interval. A batch and all its branches share one clock reading. Following a cursor keeps the original matches.

### Token comparison policy v1

For ordinary token searches, Stoke compares both the system and the value case-sensitively. This covers logical IDs, identifiers, version strings and codes. A locally stored CodeSystem, including one with `caseSensitive=false`, has no effect on the comparison. This keeps the result independent of the caller's visibility of terminology resources. It is a compatibility limit for [R4 token search](https://hl7.org/fhir/R4/search.html#token) when a system uses case-insensitive codes or the system's rules are unknown.

In [R4 filter comparisons](https://hl7.org/fhir/R4/search_filter.html), `eq` and `ne` ignore case in both the namespace and the value. Translate `version=Beta` as `version exact Beta` on Stoke. Using `version eq Beta` can also return `beta`. The [equivalence tests](../src/engine/search/equivalence.test.ts) exercise both HTTP methods, two access grants and the Task listing order. A future terminology-aware policy would need to define trusted versions and preserve equivalence across all those paths.

### Local terminology

Generation 15 resolves visible CodeSystem and ValueSet resources through the [canonical index](engine-terminology-trial.md). Check the parameter in the server capability statement first. Eligible parameters have a known Coding or CodeableConcept source, or the explicit Task.status binding. An ordinary token equality still uses the comparison policy above.

| Question | FHIR Task search | Equivalent `_filter` expression |
| --- | --- | --- |
| Does any coding belong to a particular release? | `code:in=https://example.org/vs/review\|1.0` | `code in "https://example.org/vs/review\|1.0"` |
| Does no coding belong to this set? | `code:not-in=ValueSet/review` | `code ni "ValueSet/review"` |
| Is a code this concept or a descendant? | `code:below=https://example.org/cs\|A` | `code sb "https://example.org/cs\|A"` |
| Is a code this concept or an ancestor? | `code:above=https://example.org/cs\|A` | `code ss "https://example.org/cs\|A"` |

The examples use illustrative local records. Both hierarchy directions include the concept itself. Negative membership includes absent codes. A valid empty expansion matches nothing under positive membership. An inaccessible, missing, ambiguous or unsupported definition produces HTTP 422 even under negation.

Use a complete unfiltered expansion with a matching total or a compose. Each include or exclude group can enumerate concepts for one system or reference a single local ValueSet by absolute canonical URL with an optional version. The engine combines includes and then subtracts excludes. It resolves every reference locally with the reader's permissions. All nested references share the request budgets. Repeated and excluded imports also count toward the member limit.

Each canonical must resolve to exactly one visible resource. Missing imports, ambiguous versions, cycles, filters, mixed criteria and multiple imports in one group return 422 even in a negated search. See the [nested membership tests](../src/engine/search/terminology-compose.test.ts).

A version suffix selects a ValueSet by canonical URL. Versioned member systems, mixed expansion and compose, supplements and version-required hierarchies are outside this subset. Hierarchy queries require a complete is-a CodeSystem. [Request budgets](../src/engine/conformance/inventory.ts) bound distinct lookups, members and bytes. See [tests for supported combinations](../src/engine/search/terminology.test.ts).

### Timestamp precision

A date search accepts up to 18 fractional digits. PostgreSQL rounds timestamps to microseconds for ordinary matching, ordering and sorting. A rounded instant can carry into the next year. Add `_id` to break ties. The original fractional spelling remains available to `_filter eq` and `ne`, which preserve precision and normalize zero offset to UTC. The [boundary tests](../src/engine/search/date.test.ts) compare both indexed and unindexed fields.

The Timing and approximate date helper uses binary floating-point conversion before rounding ties to even. For each integer from 0 through 999,999, pad it to six digits, append a 5 and use it as the fraction of a second at the Unix epoch. In PostgreSQL 16, converting those one million timestamps agreed with rounding the scaled float8 for every input. Rounding the decimal digits directly disagreed for 11,550, including `.0001255`. The tests pin representative disagreements and carry cases.

### URL hierarchy

`DocumentReference?location:below=https://example.org/a` finds that URL and paths starting with `/a/`. It excludes `/ab`. The reverse lookup `location:above=https://example.org/a/b` checks the URL and path ancestors on the same scheme and authority. Slashes in a query or fragment do not introduce path segments. Opaque URIs such as URNs support equality only. Composition from-template also accepts relative paths. The cumulative UTF-8 size of ancestor strings is limited to 1 MiB per plan. An oversized expansion returns 422 before execution.

### Canonical versions

```http
Questionnaire?url=http://example.org/q|1.0
Library?url:below=http://example.org/lib|1
QuestionnaireResponse?questionnaire=%23form
```

The first search requires the URL and business version on the same Questionnaire. Resource history is independent. The second includes version 1 and dotted descendants such as 1.2, excluding 10. An unversioned definition URL with `:below` uses hierarchical URL paths. For a [canonical reference](https://hl7.org/fhir/R4/search.html#reference), the canonical identity and fragment stay fixed across versions. The third example matches a [contained target](https://hl7.org/fhir/R4/references.html#canonical). Encode the hash so it reaches the server. An escaped pipe inside a version remains part of the value.

Stoke compares version text within these URLs case-sensitively. Searching the separate `version` token through `_filter eq` can differ. See [R4-006](engine-r4-tracker.md#matching-and-request-semantics).

### Text and relevance

```http
Task?_text=ballot reconciliation
Task?_text="ballot reconciliation"
Task?summary:contains=ballot
```

Pasted titles stay in ordinary search. `_text=FHIR OR CDA` requires all three words, including “or”. Typing `FHIR (draft` runs a word search while the parenthesis is still open. A complete pair of surrounding quotes requests a phrase. The same grammar applies to Communication payloads. For explicit Boolean logic, use Stoke's `match` and `phrase` operators inside `_filter`.

```http
Task?_filter=(_text match "FHIR" or _text match "CDA") and _text match "ballot"
```

Here either specification name must appear along with “ballot”. `and` and `or` have equal precedence and evaluate left to right. Parentheses change the grouping. Use `not (...)` for negation. Malformed expressions return HTTP 400. The [text tests](../src/engine/search/full-text.test.ts) exercise GET and form POST.

PostgreSQL uses the simple text configuration and GIN indexes. For newest-first page and comment previews, a single disjunction of typed references can share the text index with required references. A quoted phrase can check positions in a bounded set of recent candidates first. If too few pass, the complete query runs on the same snapshot. No candidate budget limits how many results the reader can page through. See the [multi-space comparison](engine-capacity.md#r41--searching-across-several-spaces).

For shallow, newest-first unquoted page queries the reader can intersect words with the two UTC months ending in the month of the latest visible page. It reruns the unrestricted date range with the same access checks if the prefix cannot fill the requested window. [Measured results](engine-capacity.md#r61--recent-page-text) separate SQL timings from mixed application traffic.

The first search requires both terms anywhere in the rendered narrative. The second requires them in phrase order and position. The third checks a literal substring of the indexed title. A value stored only in a structured field can be absent from the narrative. Use that field's parameter for reliable retrieval.

For small newest-first Task narrative searches the engine can check a second block of recent issues when the first has enough matches to justify looking further. Only a full ordered window can end the search early. Otherwise the engine searches the entire authorized set, including issues without dates. The [measurements on imported issues](engine-capacity.md#r46--issue-text-ordered-by-modification-time) cover first and second pages, rare queries and an optional dated index.

`payload-text` searches one Communication payload string at a time. The masthead and full results request it when the server advertises `x-stoke-payload-text: 1`. Older servers keep their previous `_content` request. Refresh older clients during the generation 13 upgrade. They would otherwise search metadata in addition to comments. The [imported comment comparison](engine-discovery.md#r75--which-text-should-comment-search-find) explains the separate parameter.

Generation 13 implements [R4 whole-resource content search](https://hl7.org/fhir/R4/search.html#text) on Communication only. `_content=completed quorum` can match a status and a note on the same resource. `_content="completed quorum"` requires the phrase in one value. The same rules apply to `_filter` with `match` and `phrase`. Literal `co` stays within one value. A reverse chain or correlated bracket also requires permission to read that Communication.

Searchable values include identifiers, codes, primitive extensions, contained resource values, rendered narrative, attachment metadata and literal references. The reader never follows links or searches the referenced record implicitly. JSON property names, the resource type discriminator, XHTML tags and attributes, base64 binary data and the sealed calendar extension are excluded. PostgreSQL's simple dictionary supplies lexemes, with the same word and position limits as narrative search.

Inside `_filter`, Stoke adds two operators for `_text` and `payload-text`. Use `match` for all words in any order and `phrase` for the same positions and order as an ordinary quoted search. Both use the same PostgreSQL dictionary as ordinary search. Quoting a value in `_filter` keeps the words together as one argument. The operator determines how to match them.

```http
Task?_filter=_has:Communication:part-of[sender re Practitioner/cf-jmandel and payload-text phrase "ballot review"]
Task?_filter=_text match "review minutes" or _has:Communication:part-of[payload-text match "review minutes"]
Communication?_filter=part-of:Task[status eq requested]._text match "ballot review"
```

The first search requires a single comment by that person with the phrase in one payload. The second finds issues with both words in the narrative or both in one comment payload. The last finds comments linked to a visible requested Task with both words in its narrative. A split across two payloads fails a single `match` predicate. Use `co` for literal substrings. See [the comparison on imported comments](engine-capacity.md#r27-correlated-comment-search).

There is no general resource JSON search, native relevance ordering, stemming, typo correction or automatic synonym expansion. “Async” and “asynchronous” are different terms.

**Issue discovery.** Scoped servers with the [Task discovery index](../src/engine/search/task-discovery.sql) advertise `x-stoke-issue-discovery: 1` on the directory response. The palette and full results can use a Stoke-specific search parameter.

```http
Task?issue-discovery=exchange asynchronous&_sort=-modified,_id&_count=21&_maxresults=21&_total=none
```

This combines narrative matches with issues whose summary and indexed specification or workgroup together supply all search words. At least one word must appear in the summary, and structured fields must add a missing word. The field check splits punctuation and folds case. A quoted phrase searches the narrative alone. Selection, access checks and ordering precede paging. A hit in both sets appears once. In grouped results, Stoke ranks the retrieved window and shows the contributing field values beside the issue key. The issue navigator's `text ~` keeps its narrative semantics. Exact keys, single words and summary-only requests use their previous queries. Other servers keep using `_text`.

**Title alternatives.** Commas separate alternative values in a FHIR parameter. `summary:contains=minutes,ballot` accepts either substring. Use `minutes\,ballot` for one literal substring with punctuation. Stoke escapes the latter before URL encoding. Repeating the parameter requires each group to match. Indexed alternatives use PostgreSQL title probes with set membership, so matches in both arms occur once. A short alternative can make a scan of the compact Task listing cheaper.

**Optional excerpts.** A scoped server advertises `x-stoke-excerpts: 1` on the directory response. A client can ask for a plain-text hint on a bounded preview. A server that also advertises `x-stoke-cursor-excerpts: 1` supports [excerpts on continuations](engine-discovery.md#r129--paging-through-edits).

```http
Composition?_text=quorum&_elements=title,subject,date&_total=none&_count=20&_maxresults=20&_stoke-excerpt=true
```

This Stoke control requires exactly one `_text` or `issue-discovery` predicate, `_elements`, `_total=none` and a Task or Composition search. For a preview, match `_maxresults` to `_count`. For a cursor, omit `_maxresults` and follow the opaque next link. The cursor retains the query and the authorized match revision. Each eligible `Bundle.entry.search.extension` uses URL `https://stoke.exe.xyz/fhir/StructureDefinition/search-excerpt` with `valueString`. The server uses only the authorized match revision, before projecting the resource. It skips includes and leaves the subsetted resource unchanged. Discovery omits the full narrative or first note from the requested elements. A title hit, missing note or noncontiguous phrase can yield a match without an excerpt. Clients render the hint as text. The same formatter runs in the browser for older services and ordinary full-body responses. See [capacity measurements](engine-capacity.md#response-size-and-first-loads).

The [passage experiment](../scripts/engine-discovery/passages.md) combines PostgreSQL lexical ranking with pgvector similarity from local MiniLM embeddings. A passage supplies evidence for its page, so several matching paragraphs can yield one page result. This is an offline experiment. Interactive search does not use embeddings.

## Priorities and boundaries

1. **Unify predicate execution.** Extend the shared reference and summary planning to ordinary parameters, Boolean expressions and [workbench plans](../src/engine/workbench/README.md) with explicit comparison semantics for each scalar type. Check missing values, negation on repeated fields, case, system and precision against fixtures. Preserve the existing syntax at each entry point.
2. **Extend bounded traversal.** Repeat the imported sender measurements under concurrent writes and with high fan-out private groups before expanding the reference index. Exercise restricted intermediate resources, cycles and high fan-out before expanding traversal. Measure breadth and depth separately for iterative includes.
3. **Retire special operations only after parity.** Compare saved queries through both compilers for ordered IDs, versions, totals, facets, empty pages and exports under different grants. Keep `Task/$or` for branch unions, legacy child searches and workbench sorting until parity is established.
4. **Test relevance separately.** Compare lexical and hybrid ranking on issue keys, partial and pasted titles, minutes, abbreviations and conceptual questions. Review the first visible page across groups and grade the intended group. Include calls as a secondary case. Measure latency, index size, edit freshness and CPU alongside relevance. Filter visible candidates before ranking or generating snippets.

Keep remote terminology services and general expansion out of the query path. Add richer text syntax when a concrete workflow justifies its semantics. Unbounded graph walks, guessing ambiguous reference types, post-filtering unauthorized hits and silently adding semantic matches to exact filters are outside the design.

## What would justify another index?

Start with PostgreSQL. Inspect actual plans, buffers and rows read. Use typed columns for sorting, indexed edges for joins and positional text for phrases. PostgreSQL can combine index scans with bitmap operations. That differs from maintaining an additional copy of issue membership in each Bun process.

The [local comparison](engine-evidence.md) checked 100 workgroup and specification queries over 161,196 Tasks. In one run, selection p95 was 28.32 ms for SQL including the local round trip and 0.199 ms for a prebuilt in-process index. Construction took 1.33 seconds and process memory grew by 89 MiB including transient allocations. Both measurements omit body retrieval and rendering. The [benchmark](../scripts/engine-bitmap-bench.ts) uses one public snapshot. It cannot establish correctness during edits or permission changes.

Keep that design experimental until it beats an optimized SQL plan end to end under varied concurrent reads and writes. Include cold starts, distinct filters, long searches, restricted readers, changes during paging, revocations and per-process memory. Require a reliable fallback when freshness cannot be proven. Any persistent derived index needs atomic updates or a versioned rebuild with verified catch-up.

The optional PostgreSQL [reference edge experiment](engine-capacity.md#following-comments-to-their-issues) accelerates some discussions with prolific authors. It maintains sender and part-of postings in the same transaction as the search terms. Both paths use the same Boolean compiler and enforce authorization on every hop. Fresh installs use ordinary terms because the measured write cost and read gains vary by workload.

## Continuing through results

The masthead and expanded search use the [same discovery and continuation code](../client/discovery.ts). All shows up to ten initial hits per group. Title and summary matches never exclude narrative results. When more titles remain, the first narrative request waits until expansion. Separate offsets advance together and results are deduplicated by destination. Show more first reveals any already-ranked overflow, then appends unique hits from the source. A group with body matches stays in full text when opened. An individual type can load near the end of the list, with a keyboard-accessible button as a fallback. Expanding one group in All is explicit so it cannot keep pushing other groups below the viewport.

The native engine can page bounded previews with offsets when the server advertises support. HAPI full-text continuations use the server's next link, bound to the same query and validated before following. Selecting a different filter cancels the old work. These live result windows can move when documents change. Use an engine snapshot for an export that needs stable membership.

### How a native search stays consistent

Unfiltered type searches in default, `_id` or `-_id` order without includes seek from the last key in the encrypted continuation. Use `_total=none` for a page and a next link without an exact count. The first page may take longer when a count is requested. Deep initial offsets still scan the skipped keys.

PostgreSQL supplies a visibility boundary when the search begins. When that boundary changes, the [ID reader](../src/engine/search/id-scan.ts) finds each key’s latest revision visible at the original boundary, then checks whether it was deleted. This excludes late commits and retains the original revision across edits. No connection stays open between pages. Each request still resolves the caller’s current access. A changed grant invalidates the continuation.

Filtering or sorting on mutable fields generally requires the ordered identities and versions from the first read. The compact snapshot holds at most one million matches or 32 MiB compressed. Exceeding a limit fails the search with HTTP 422. A bounded window with `_maxresults` avoids pinning all identities when the caller can accept fresh results on each page. See the [first-page measurements](engine-capacity.md#r57-first-page-cost).

### Routing native snapshot requests

Route a search and every link containing `_cursor` to the **same Engine instance**. Use one persistent reader per workspace or session affinity down to the process hosting that reader. Pinning to a host with multiple independently balanced workers is insufficient. A database connection can change between requests. Each request resolves the reader's grant again. Treat links as opaque, and retain the original search criteria for recovery.

Each next link is valid for two minutes from issuance. Fetching another page renews the underlying snapshot and issues a new link. Earlier links keep their original deadline. Each reader admits up to 2,048 live snapshots and a total of 500,000 [weighted units](../src/engine/store.ts). A full pool returns HTTP 503 on new allocation and preserves active snapshots. Retry transient failures with backoff while the link remains valid.

Worker loss, a process restart, an expired link or a changed grant can return HTTP 410. Stop following the old link. Start again from the original query under current permissions and replace the old sequence. Never splice a new first page into the old snapshot. An export that requires one consistent snapshot must discard partial output and restart. Rolling deployments can therefore interrupt long exports even with affinity. Shared durable cursors remain future work. The bounded discovery windows above are independent of worker affinity.

The [process test](../src/engine/store.test.ts) replays a link in a second Bun process, retries that process's link after it exits, verifies recovery and checks grant changes. The [cursor tests](../src/engine/search/cursors.test.ts) cover pressure and the two-minute boundary.

### Paging failures and recovery

The server used to keep search responses for five minutes even when they contained a two-minute continuation. In a timed reproduction, reading two batches of `epic`, waiting 123 seconds and starting the same search again produced two cache hits followed by HTTP 410. The third request was the first one that needed the expired snapshot. Retrying the same link could never succeed.

The proxy now excludes responses containing native or HAPI continuation URLs from retained entries, including compressed responses and internal reads. Repeating the experiment yielded three HTTP 200 responses. This still allows concurrent requests to share an in-flight read. A client that holds a link past its lifetime must refresh the query. The generation 5 discovery client requests independent bounded windows with one extra match for lookahead. On servers with cursor excerpts, the first server-backed expansion rechecks the preview, then follows separate title and body cursors. Both views preserve loaded rows on transient errors and offer to refresh an expired search.

Run `node scripts/check-discovery.cjs` against a local imported workspace or set `STOKE_DISCOVERY_URL` to its origin. The native browser check injects 502 and 410 responses on the third and fifth batches in both views. It checks that retry repeats only the missing cursor or offset, refresh starts from the initial position, and earlier rows stay in order without duplicates.

## Reading several resources together

The native reader accepts a small read-only [R4 batch](https://hl7.org/fhir/R4/http.html#transaction). POST a JSON Bundle to the FHIR base with Content-Type `application/fhir+json`. For example, to fetch a task and its first page of comments together, replace the sample ID in both entries.

```json
{
  "resourceType": "Bundle",
  "type": "batch",
  "entry": [
    { "request": { "method": "GET", "url": "Task/example" } },
    { "request": { "method": "GET", "url": "Communication?part-of=Task/example&_count=20" } }
  ]
}
```

Inspect each `entry.response.status` in the same order as the request. A missing or unreadable task can yield a 404 entry alongside a successful search. The reader checks the whole envelope before admitting it. A failed credential check or database transaction fails the request as a whole. Each accepted batch shares one grant and one database snapshot. Follow returned next links as independent GETs with the same identity.

The [reader guide](../src/engine/conformance/README.md) lists the envelope and result limits. Separate requests remain useful when the client can display one result before the others finish.

## Matching one repetition

A Group can have one characteristic with code `eligible` and value false and a different characteristic with value true. Ordinary `Group?characteristic=eligible&value=true` matches that Group. Both of the following require true on the eligible characteristic itself. The examples show decoded queries.

```http
Group?characteristic-value=eligible$true
Group?_filter=characteristic[code eq eligible].value eq true
DocumentReference?_filter=relatesTo[code eq replaces].target re DocumentReference/one
```

The last query checks that the same relationship both replaces and points to document one. A second relationship pointing there is insufficient. The conflicting R4 [relationship definition](../src/engine/metadata/README.md#composite-component-review) remains outside the advertised composites.

Generation 12 stores the parent occurrence on each child term and checks the fields under the reader's visibility policy. Only Group.characteristic and DocumentReference.relatesTo support this form of non-reference correlation. Group values here cover coded concepts and booleans. A quantity produces no value token. Putting `value pr false` inside the brackets requires an actual repetition missing a searchable value. A trailing `.value pr false` also matches when no repetition passes the bracket. Searching Group criteria has no effect on authorization group membership.

## R77 · String normalization

For ordinary strings and folded comparisons, Stoke removes apostrophes (including curly, modifier and fullwidth forms), trims surrounding space and collapses repeated spaces, tabs and common Unicode whitespace. O’Brien matches OBrien. Dashes, dots and literal wildcard characters remain significant. Exact comparisons retain original text. This is a local punctuation policy for [FHIR R4 string search](https://hl7.org/fhir/R4/search.html#string). It does not change token equality or full-text search.

An existing database needs the [fold migration](../src/engine/search/upgrade-fold-string.sql) even if titles were previously folded. Stop writers and follow the [upgrade instructions](../src/engine/generations/README.md). On the isolated import the transaction took 46.16 seconds and produced about 85.5 MB of WAL. It rotated the cursor stamp and changed 4,506 of 161,576 Task summaries and 776 of 31,755 Composition titles. Comparing stored projections to recomputation found zero differences. The engine run passed 658 tests with four skipped, including [string coverage](../src/engine/search/string-fold.test.ts). This measurement describes an offline upgrade.

### Practitioner contact visibility

Stoke indexes active, family, given, identifier and name for Practitioner on both deployments. Keep email, phone, telecom and address filters outside this contract. Use strict handling to detect unsupported filters. With lenient handling, an ignored filter can return the entire authorized list. A match in that list provides no evidence that the supplied address belongs to someone.

Access applies to a whole resource. A display projection or an omitted search parameter cannot protect a field on a readable resource. Only put values approved for the same audience on the public Practitioner, including its narrative, identifiers, references and history. Keep login bindings and contact-bearing records separately restricted. The private directory contact export currently joins outside FHIR and supplies no new search parameters. Staged portraits remain outside the index.

The [R81 fixture](../src/engine/search/person-visibility.test.ts) grants a public viewer a person and their board role. A restricted Basic and a separate restricted PractitionerRole carry synthetic contact evidence. A staff grant can reach them. A staff grant limited to a different key cannot. The test compares results, reverse includes, totals, continuation availability, reverse narrative matching and a Task owner facet reached through a chained login identifier. These checks cover the fixture. They cannot protect a private value accidentally copied to a public resource by an importer.
