# Stoke FHIR resource map

## Architecture

Use Stoke's `/fhir` endpoint for reads and writes. The native PostgreSQL engine or a configured upstream FHIR server stores R4 resources, executes searches and commits transaction Bundles. Bun checks the actor, scope, current version and business rules. It implements workflow operations, publication, live delivery and agent access. Read `/fhir/metadata` for the endpoint's capabilities.

For a change, read the current version and send its weak ETag in `If-Match` where applicable. On a conflict, read the new version and reconcile the intended change. For a workflow action, load its form and submit the answers through the operation. A generic Task update cannot perform a transition.

See the [agreed community model and proposed FHIR mapping](community-model.md) for the planned identity, unit, assignment and permission changes. The [FHIR and PostgreSQL migration](community-engine-plan.md) identifies the contract changes. The mappings below describe the existing records.

## Resource mappings

| Workspace concept | FHIR R4 representation | How to follow it |
| --- | --- | --- |
| Space | Group | A work group's pages refer to this Group. Members and associated trackers are separate relationships. |
| Account | Practitioner | Follow the author, owner or requester reference. An agent acts through a Device on behalf of a Practitioner. |
| Tracker | Basic with code `tracker` | Supplies a key prefix and counter. References the shared workflow and field set. |
| Workflow and field set | Basic with code `workflow` or `field-set` | Resolve the tracker's definitions to interpret states, permitted actions and custom fields. |
| Issue | Task | An issue keeps its tracker and key when responsibility moves between spaces. |
| Transition | Questionnaire and QuestionnaireResponse | The response points to the versioned form and names the Task as subject. The transition record identifies the action and states. |
| Discussion | Communication | Follow `partOf` to the subject. `sender` controls editing, sender search and issue involvement. An imported comment can carry a reviewed byline in `https://stoke.exe.xyz/fhir/StructureDefinition/credited-author` as a Practitioner reference. Only the importer sets it. |
| Saved issue search | Basic with code `filter` | The owner maintains the query. Running it retrieves current results. |
| Published page or template | Composition | The subject is the space. The parent reference and page order locate it in the tree. Sections carry Markdown. |
| Shared draft | Preliminary Composition | `Composition/{page-id}-draft` points to the published page. Publish with `POST Composition/{page-id}/$publish`. |
| Action item | Checklist line on a Composition | The server derives searchable action metadata from the page. Edit the line or use the page action operation. |
| Connectathon event and tracks | Compositions in the FHIR space | Follow the event's child pages. A track keeps its event reference when moved. |
| Track participation | QuestionnaireResponse | The track page is the subject. Its generated Questionnaire supplies roles and scenarios. |
| Meeting attendance | Questionnaire and QuestionnaireResponse | A group can record sessions on a schedule and answers per attendee. A separate Group can record membership terms. |
| Files | Binary and DocumentReference | The Binary holds the content. The DocumentReference associates an attachment with a page or issue. |
| Change attribution | Provenance | Search by target. Compare with resource history and any submitted answers. |
| Live registration | Subscription | Use Stoke's stream or webhook channel. Browser tab registrations expire in proxy memory. |
| Saved analytics recipe | Library | Save a new definition to share a revision without replacing an existing link. |

### Issue fields

| Meaning | Task element |
| --- | --- |
| Issue key | `identifier` in the issue-key system. The logical Task ID can differ from the key. |
| Tracker and responsible space | `issue-tracker` and `issue-space` reference extensions |
| Summary and Markdown description | `description` and `note[0].text` |
| Issue type | `code` |
| Workflow state | `businessStatus` carries the workflow code. `status` carries the corresponding R4 Task status. |
| Resolution | `statusReason`. Inspect the workflow state before treating a proposed disposition as final. |
| Assignee and reporter | `owner` and `requester` |
| Priority | `priority` |
| Parent issue | `partOf` |
| Created, updated, resolved and due dates | `authoredOn`, `lastModified`, `executionPeriod.end` and `restriction.period.end` |
| Custom field | Repeated `issue-field` extensions carry the field key, typed value and search token where available. |
| Submitted page | `focus` references the Composition. The `submitted-page` input preserves the exact history URI. |

To inspect an issue, first resolve the key to a Task. Use the returned logical ID in these relative searches.

- `Communication?part-of=Task/{id}` finds discussion.
- `QuestionnaireResponse?subject=Task/{id}` finds answers, including transition records.
- `Provenance?target=Task/{id}` finds attributed changes.
- `Task/{id}/_history` returns stored versions. Bulk imports can represent several historical transitions with one Task version.
- `Task?link-target=Task/{id}` finds incoming issue links. The source Task stores the link in an `issue-link` extension.

## Forms

A Questionnaire has a canonical URL and a business version. Each published form version has its own resource ID. Preserve the response's versioned canonical when interpreting older answers. Search for `QuestionnaireResponse?questionnaire={url}` across versions or add the version after a pipe for an exact match. URL-encode the parameter value.

A request to fill a form is a Task with code `fill-form`. The owner names the recipient and an input names the form. The response uses a `form-request` extension to refer back to the request. Submitting it can close the Task and record the response in its output.

A form configured to create issues maps selected answers to issue fields. Bun commits the response, linked issue and counter update together. Read the response's `response-issue` reference before creating any further work.

## Search and indexing

The [search parameter definitions](../scripts/search-params.ts) specify how HAPI indexes Stoke extensions. For example, `Task?tracker=Basic/{id}` follows the tracker and `Task?space=Group/{id}` follows the responsible group. They can be combined. The [issue query engine](../src/orSearch.ts) combines searches that require multiple branches.

### Full-text search

The [narrative builder](../src/narrative.ts) places searchable content in resource narratives. Use `_text` for narrative search and `_content` for indexed resource content. Restrict page results to published statuses when searching for published text. The Lucene index is derived from HAPI data. After restoring data without a matching index, use HAPI's administrative `$reindex` operation and verify representative searches before serving traffic.

## Query limits

A search Bundle can contain only part of the result set. Follow the returned next links through Stoke. For an exhaustive scan, check unique IDs against an independent count while writes are quiescent. Concurrent edits can change page boundaries. Use the analytics snapshot for repeatable cross-resource analysis.

A user-facing search may rank a bounded candidate set. For a known issue key, identifier or reference, query that field directly. Inspect an OperationOutcome before retrying an unsupported search or a rejected write.
