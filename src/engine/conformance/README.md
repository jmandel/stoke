# Stoke engine reader guide

Generated from `hl7.fhir.r4.core#4.0.1` and the installed Stoke definitions. Run `bun scripts/engine-conformance.ts --write` after changing the search contract. Use `--check` to detect drift, `--inventory` for JSON client hints and `--bundle` for the R4 metadata and Stoke definitions.

GET metadata describes this R4 reader. Use GET Type or POST Type/_search with application/x-www-form-urlencoded parameters. Read one resource with GET Type/id or one version with GET Type/id/_history/version.

GET _history, Type/_history and Type/id/_history accept _since (inclusive recording instant) and _count (1–1000, default 100).

For Binary reads, request application/fhir+json for the FHIR resource. GET and HEAD also support native downloads.

Repeated ordinary filters intersect. Comma-separated alternatives within a filter form a union of up to 1,000 values. Escape commas and pipes in literal values with a backslash before URL encoding.

Use one typed forward hop such as owner:Practitioner.family or one reverse hop such as _has:Communication:part-of:sender. Each reverse clause may match a different visible child.

Follow the next link unchanged. Each search or history link lasts two minutes from issuance and binds the snapshot to the caller and access revision. Each page issues a fresh next link when more results remain. A restart or changed access may require a new query.

## Search filters

All 146 resource types support `_id`, `_lastUpdated`, `_profile`, `_security`, `_source`, `_tag`. Use `_text` on rendered narrative except for `Binary`, `Bundle`, `Parameters`. Use `_content` only on Communication to search individual payload strings. Both accept plain words or a quoted phrase.

- **composite** — Match owner and completion status on one action item with Practitioner/id$true or Practitioner/id$false.

- **token** — Exact code, system|code, |code or system|. Supports :not and :missing.

- **string** — Case-insensitive prefix by default. Supports :contains, case-sensitive :exact and :missing.

- **reference** — Relative references can use a bare logical ID or Type/id. Versioned references and absolute URLs match literally. Supports :not and :missing.

- **uri** — Literal URI. Supports :missing.

- **date** — Use eq, ne, gt, ge, lt, le, sa or eb. Partial dates use UTC. Time precision extends to microseconds. Supports :missing.

- **number** — Use eq, ne, gt, ge, lt or le. Equality uses the supplied precision. Supports :missing.

- `_id` — Logical ID without a resource type or system. Supports :not and :missing.

- `_profile` — Canonical URL with optional |version. Supports :missing.

- `from-template` — Exact URI or :below for a template prefix. Supports :missing.

- `questionnaire` — Canonical URL with optional |version. Supports :not and :missing.

### Boolean expressions with `_filter`

Every resource type accepts the following subset of [R4 expressions](https://hl7.org/fhir/R4/search_filter.html). Combine indexed parameters with `and`, `or` and `not (...)`. Both binary operators have equal precedence and run left to right. Use parentheses to group conditions. String and token equality ignore case. Tokens take code or system|code. The reference operator excludes canonical questionnaire URLs. Other operators, modifiers, chains and nested paths are unsupported. Each expression allows 8,192 UTF-16 code units, 127 comparisons and logical operators combined, and 16 levels of parentheses.

- Any noncomposite parameter — `pr true`, `pr false`
- Token — `eq`
- String — `eq`, `co`, `sw`, `ew`
- Date or number — `eq`, `gt`, `lt`, `ge`, `le`
- Reference — `re`

For example, find tasks whose summary contains a phrase and that are either requested or assigned to a particular practitioner. Quote phrases as JSON strings, then URL-encode the whole expression as one parameter.

`(status eq requested or owner re Practitioner/person) and summary co "search prefixes"`

### Additional filters by resource type

**Appointment**

- token — `identifier`, `part-status`, `status`
- reference — `actor`
- date — `date`

**Basic**

- token — `code`, `identifier`
- reference — `author`, `subject`, `tracker-workflow`, `tracker-field-set`
- date — `created`

**Communication**

- token — `category`, `identifier`, `status`
- reference — `part-of`, `recipient`, `sender`, `subject`
- date — `received`, `sent`

**Composition**

- composite — `action-owner-state`
- token — `category`, `confidentiality`, `context`, `section`, `status`, `identifier`, `type`, `property`, `action-done`, `action-owner-done`
- string — `title`
- reference — `attester`, `author`, `entry`, `subject`, `parent-page`, `link-target`, `involves`, `mentioned`, `action-owner`
- uri — `from-template`
- date — `date`

**Device**

- token — `identifier`, `status`, `type`

**DocumentReference**

- token — `category`, `contenttype`, `status`, `identifier`, `type`
- string — `description`
- reference — `author`, `related`, `subject`
- uri — `location`
- date — `date`

**Group**

- token — `actual`, `code`, `identifier`, `type`
- reference — `member`, `tracker`

**Library**

- token — `identifier`, `status`, `version`
- string — `name`, `title`
- uri — `url`
- date — `date`

**List**

- token — `status`, `code`, `identifier`
- string — `title`
- reference — `item`, `source`, `subject`
- date — `date`

**MeasureReport**

- token — `identifier`, `status`
- reference — `measure`, `reporter`, `subject`
- date — `date`

**Practitioner**

- token — `active`, `identifier`
- string — `name`, `family`, `given`

**Provenance**

- token — `agent-role`, `agent-type`
- reference — `agent`, `entity`, `target`
- date — `recorded`

**Questionnaire**

- token — `code`, `identifier`, `status`, `version`
- string — `name`, `title`
- reference — `space`
- uri — `url`
- date — `date`

**QuestionnaireResponse**

- token — `identifier`, `status`, `transition`
- reference — `author`, `part-of`, `questionnaire`, `source`, `subject`
- date — `authored`

**Subscription**

- token — `status`, `type`
- string — `criteria`

**Task**

- token — `business-status`, `code`, `group-identifier`, `identifier`, `intent`, `performer`, `priority`, `status`, `label`, `resolution`, `field`
- string — `summary`, `text`
- reference — `based-on`, `focus`, `owner`, `part-of`, `requester`, `subject`, `sprint`, `tracker`, `space`, `link-target`, `involves`
- date — `authored-on`, `modified`, `due`
- number — `rank`, `priority-order`, `status-order`

## Ordinary search controls

- `_count` — Page size from 0 to 1000, default 50. Zero returns only the count.

- `_offset` — Start a fresh search at this zero-based offset, up to 2147483647.

- `_summary` — Use count for the exact total without rows or false for a normal page.

- `_total` — Accepts accurate, estimate or none. The reader always supplies an exact total.

- `_elements` — Comma-separated top-level names. Reduced matches carry a SUBSETTED tag.

- `_sort` — Up to 12 comma-separated indexed fields. Prefix a descending field with a minus sign. Missing values sort last. Logical ID breaks ties.

- `_include` — Repeat Type:reference for visible local targets. No wildcard or iteration.

- `_facet` — Task and Task/$or accept repeated _facet values or comma-separated codes. Counts include every distinct visible Task in the result before paging. Repeated values count once per Task.

- `_cursor` — Opaque continuation, used alone on the original endpoint.

For ordinary searches, sort on indexed fields other than composites, `_filter`, `_text` and `_content`. Use `_facet` only on Task.

Use _has:Task:part-of:stoke-query with a URL-encoded query of up to 16 simple filters and 2,048 characters to constrain one Task.partOf child. Use this filter only once and in a single branch.

## Task/$or

GET a sorted, deduplicated searchset using repeated branch parameters. GET Task/$or accepts the following parameters. Use branch for an initial search, or _cursor alone for a continuation. Use _has:Task:part-of:stoke-query with a URL-encoded query of up to 16 simple filters and 2,048 characters to constrain one Task.partOf child. Use this filter only once and in a single branch.

- `branch` (in, string, 0..24) — An initial request needs 1–24 URL-encoded Task? searches containing filters only. Put controls outside the branches.

- `_count` (in, unsignedInt, 0..1) — Page size from 0 to 1000, default 50. Zero returns only the count.

- `_offset` (in, unsignedInt, 0..1) — Start a fresh search at this zero-based offset, up to 2147483647.

- `_summary` (in, code, 0..1) — Use count for the exact total without rows or false for a normal page.

- `_total` (in, code, 0..1) — Accepts accurate, estimate or none. The reader always supplies an exact total.

- `_elements` (in, string, 0..1) — Comma-separated top-level names. Reduced matches carry a SUBSETTED tag.

- `_sort` (in, string, 0..1) — Defaults to -_lastUpdated. Use up to 12 fields from _lastUpdated, authored-on, code, identifier, modified, summary, due, priority-order, status-order. Use _id alone for logical order.

- `_facet` (in, string, 0..*) — Task and Task/$or accept repeated _facet values or comma-separated codes. Counts include every distinct visible Task in the result before paging. Repeated values count once per Task.

- `_cursor` (in, string, 0..1) — Opaque continuation, used alone on the original endpoint.

- `return` (out, Bundle, 1..1) — A searchset Bundle with exact total and optional facet counts in meta.extension.

## Task facet buckets

Task and Task/$or accept repeated _facet values or comma-separated codes. Counts include every distinct visible Task in the result before paging. Repeated values count once per Task.

Each nonzero bucket uses Bundle.meta.extension with URL https://stoke.exe.xyz/fhir/StructureDefinition/task-facet. Hidden reference targets contribute no values. A field without a visible indexed value counts as missing. More than 10,000 buckets fails with 422.

Supported fields are authored-on, based-on, business-status, code, focus, group-identifier, identifier, intent, modified, owner, part-of, performer, priority, requester, status, subject, sprint, label, resolution, tracker, space, field, link-target, due, involves.

Each bucket contains a field, a count and exactly one of value or missing.

- `field` (code) — The Task search code.

- `value` (Coding or Reference or dateTime) — The exact indexed token, visible target or date.

- `missing` (boolean) — True when no indexed value is visible.

- `count` (integer) — The distinct matching Task count for this bucket.

## Examples

```http
GET Composition?action-owner-state=Practitioner%2Fperson%24true
GET Task?owner:Practitioner.family=smith&_include=Task:owner
GET Task?_filter=%28status+eq+requested+or+owner+re+Practitioner%2Fperson%29+and+summary+co+%22search+prefixes%22
GET Task/$or?branch=Task%3Fstatus%3Drequested&branch=Task%3Fowner%3DPractitioner%2Fperson&_facet=status&_count=20
```

## Limits

Ordered searches allow up to 1 million matches or 32 MiB compressed, whichever comes first. Facets, includes and in-memory union sorting allow 100,000 matches and up to 100,000 distinct includes. Oversized snapshots fail with 422. Counts without facets do not allocate a snapshot.

The reader omits system search, batch, transaction, resource writes, terminology expansion, remote reference resolution and _revinclude.

Only the listed parameters and modifiers are supported. Text search uses PostgreSQL simple word matching and quoted phrases without relevance ranking.
