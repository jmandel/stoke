# Analytics in Stoke

[Analytics](https://stoke.exe.xyz/analytics) follows one issue from a FHIR Task to a chart. The SQL on FHIR ViewDefinition for [issues](https://stoke.exe.xyz/analytics/definitions?view=issues) projects Task.authoredOn into the created column. The exporter writes these rows to Parquet. The [resolution query](https://stoke.exe.xyz/analytics?report=time_to_resolution#tab=sql) joins issues to transitions in DuckDB-Wasm in your browser. [Vega-Lite](https://stoke.exe.xyz/analytics?report=time_to_resolution#tab=vega) maps the resulting columns to marks. Change a SQL alias and the corresponding field in the specification together.

## Find a chart, query or table

The same three menus appear throughout Analytics, including on phones.

| Menu | What opens | Where to go next |
| --- | --- | --- |
| **Charts** | Interactive charts and workgroup dashboards | On a chart, **Rows** shows its query result before visual filtering. **SQL** and **Vega-Lite** show how the chart was built. Links under the tabs identify each source table or precomputed table read by that SQL. |
| **Queries** | Built-in SQL and public queries saved by users | A built-in query runs in your browser. **View precomputed table** opens its exported snapshot. Review saved SQL and select **Run query** to execute it. |
| **Tables** | Source tables projected from FHIR resources and precomputed results of built-in queries | Search by table, source column, or resource. Select **Open built-in query** on a precomputed table to see its SQL. **Explore rows** previews the data. **Definition and joins** explains its mapping. **Data dictionary** lists all definitions. |

For example, [Editing calendar](https://stoke.exe.xyz/analytics?report=page_editing#chart=1) reads the [precomputed page_editing table](https://stoke.exe.xyz/analytics?report=page_editing&snapshot=1). Its [built-in query](https://stoke.exe.xyz/analytics?report=page_editing) explains how Stoke aggregates the source data. The chart runs its own SQL over that table. Editing a query in the browser leaves the snapshot unchanged.

Existing URLs use `report=` for a query or a chart associated with it. Existing wiki embeds and API clients retain this term. Server query endpoints remain available to API clients.

The selected month or work group travels with a shared chart link.

- [Ballot feedback by month](https://stoke.exe.xyz/analytics?view=ballot_links#chart=1) shows when issue links changed. Select a month for daily additions and removals and the number of distinct issues affected. A blank cell means no recorded changes. Several links can refer to one issue. Vote counts are separate.
- [Age of open FHIR feedback](https://stoke.exe.xyz/analytics?view=issues#chart=2) ranks the 12 work groups with the most pending issues at least 1,095 days old on the snapshot date. The denominator includes submitted, triaged and waiting-for-input issues. Each issue counts once under its first work group alphabetically. Select a bar to inspect the five oldest issues.

Start with the [SQL on FHIR data dictionary](https://stoke.exe.xyz/analytics/definitions). Search for a column, pick a resource type or open [workflow history](https://stoke.exe.xyz/analytics/definitions?view=transitions). **Run in browser** loads only that view’s Parquet file and executes the example locally using DuckDB-Wasm. **Open in SQL editor** opens the general query editor. Each entry links to the current canonical ViewDefinition and the exact JSON for the displayed snapshot. Use the listed join conditions to follow references between tables. Where a definition has a forEach expression, the fields beneath it are relative to each match.

[Open Analytics](https://stoke.exe.xyz/analytics). Pick a built-in query, inspect its SQL, change it and run it. The table shows a preview. The Parquet link downloads every row of the selected published dataset. Each built-in query and data view has a machine-readable **Definition**. For a page, open Versions → Activity history. For an issue, open History → Activity history.

Start with [time to first resolution](https://stoke.exe.xyz/analytics?report=time_to_resolution), [workgroup voting](https://stoke.exe.xyz/analytics?report=vote_activity#chart=1) or [readership](https://stoke.exe.xyz/analytics?report=readership). Readership sums observed anonymous opens. There is no original Confluence browser log. The [activity guide](analytics-history.md) explains how the timeline was built.

## Prepare for a FHIR work group call

Open **FHIR dashboards** from Issues or Analytics. Choose the group and specification. The URL carries both choices. Issue links open in a separate tab so your list stays in place.

- [Meeting preparation](https://stoke.exe.xyz/analytics#dashboard=agenda) breaks open issues down by time in state. Select a **Proposed** cell to find dispositions to discuss. Submitted and Triaged items with a resolution value are still open. Waiting for input takes precedence. **Comments after request** finds conversations worth checking, including possible automated comments. Scheduling labels and in-person requests are hints. Check their context before scheduling a vote.
- [Decision flow](https://stoke.exe.xyz/analytics#dashboard=flow) shows twelve seven-day periods ending yesterday UTC. Select a week to inspect arrivals above the line and departures below it. New and returning issues add to the queue. Resolution actions and other exits subtract from it. Other exits include direct application, deferral, withdrawal and duplication. Moving among the three open states has no effect. One issue can return several times. These are recorded workflow events. Counting individual votes requires different evidence.
- [Changes to apply](https://stoke.exe.xyz/analytics#dashboard=delivery) follows resolved changes until application. Select older unassigned work or non-compatible changes and inspect the issue before assigning follow-up. Days measure time since entry to the current state, regardless of edits or previous owners. Missing entries have unknown age.

All three use current work group and specification, including for transferred issues. The group comes from the responsible Organization on the Task. Unassigned issues remain visible. Only legacy issues with an issue-space reference use the imported work group or space as a fallback. Transition history includes replayed Jira actions. These views describe the FHIR workflow. Other trackers use different states.

Each dashboard opens an editable chart with the underlying rows for the selected group and specification. Table search and cell selections are local drilldowns. Across these dashboards the browser registers Parquet files on demand from the same snapshot in DuckDB-Wasm. It joins `issues` to `trackers`, `units` and legacy `spaces`, pivots `issue_fields` once per issue, and reads `transitions` and `comments` for event times. A worker keeps that data available when switching dashboards. The loading bar measures Parquet bytes. Starting DuckDB and joining the data can continue after the files arrive. A browser can privately cache generation-specific Parquet files. Each reuse requires server validation against the published snapshot. The catalog remains uncached. Dashboard queries run entirely in the browser. **Agent** supplies the download commands, SQL and snapshot. **Chart agent** adds the current Vega-Lite source.

### Link to a view

Use **Copy link** on a dashboard or **Copy chart link** in a preset. A link opens the latest snapshot with your controls restored. Counts can change. The fragment after `#` stays in the browser. Anyone you share the URL with can read it, including the search text.

- [Older proposals for FHIR Infrastructure](https://stoke.exe.xyz/analytics#dashboard=agenda&group=FHIR+Infrastructure&slice=proposed-180-plus-days) uses a matrix cell. Add `&spec=FHIR-core`, `&q=FHIR-` or `&page=2` to narrow or page through results. Selecting a week preserves the 12-week window using `until` as the exclusive UTC end date.
- [FHIR-I editing calendar](https://stoke.exe.xyz/analytics?report=page_editing#chart=1&p.groupPick=FHIRI) selects the first example and a single space. Each `p.<name>` maps to a declared Vega-Lite parameter. Multiple points and numeric brushes use URL-encoded JSON. Brush ranges are in data units, so they travel across screen sizes. Use `tab=sql` or `tab=vega` to share the corresponding editor.

Links refer to published presets. Use **Spec + data** for custom edits. Links never run SQL or Vega-Lite code supplied in the fragment.

## Write and reuse a query

Try this in **New query** to see proposals that left the issue in its existing state. Choose **Tables**, select a source, and open **Columns** from its actions menu to see the underlying FHIRPath.

```sql
SELECT u.title AS responsible_group, count(*) AS proposals,
       count(DISTINCT t.issue) AS issues
FROM transitions t
JOIN issues i ON t.issue = 'Task/' || i.id
LEFT JOIN units u ON i.responsible_unit = 'Organization/' || u.id
WHERE t.action = 'propose' AND t.from_state = t.to_state
GROUP BY u.title
ORDER BY proposals DESC
```

Use **Copy SQL link** to share an edited query for inspection. The URL contains the SQL. Use **Save SQL** to create a public R4 Library and a Provenance record. A change saves a new query so old links keep their meaning. All queries on the demo are public. Keep confidential information, tokens and personal details out of SQL and titles. Opening a shared custom query in the editor requires an explicit Apply.

Opening an input and using Back restores your SQL and Vega-Lite edits for review. Stoke keeps the last 30 edited entries in memory in this tab for the same account. Reopening an edit requires an explicit run. Reloading or closing the tab clears the drafts. Use **Save SQL** to publish a query or **Save recipe** to keep a chart file.

Choose **Copy embed** on a built-in or saved query. Paste the block in a page's Markdown source. A page reader sees results from the snapshot available when the page loads. An embed uses a report name, never arbitrary SQL in Markdown.

```report
reopens
```

## Choose the right rows

- **Issues** exposes current ownership and state. Join references with their resource prefix. Tracker, responsible group and assignee today may differ from those at the time of a decision. JIRA is the fallback space for unmapped workgroups.
- **Workflow history** uses QuestionnaireResponse.authored. Jira replay can involve reconstructed steps. Original Jira status changes describe exceptions to that mapping. Adding both counts would double count some work.
- **Issue votes** gives individual tallies. One motion may cover several issues. **Imported ballot links** records link additions and removals, with no inference of position, eligibility or current membership.
- **Pages** includes published templates. Filter page_type = 'wiki-page' for ordinary pages. Page versions reflect actual retained FHIR versions, including import maintenance. Their count cannot establish how many edits people made. The same applies to imported issue updates.
- **Comments** and **Page actions** provide structured metadata. Bodies, drafts, attachment bytes, credentials and the account directory are excluded. Resource references can still identify people. Only explicitly modeled events appear in attendance, track participation, ballot and form views. A zero-row table can mean that a historical process used free text.
- View columns are UTF-8 strings or null, including dates, numbers and booleans. Use try_cast for arithmetic. Keep the original date precision where important. Aggregated reports can have numeric columns. Independent repeating elements have separate tables to avoid multiplying rows.

## Files, API and external tools

GET [the catalog](https://stoke.exe.xyz/analytics/catalog.json) once per job. Resolve the relative definition and parquet paths against the site origin. Read all files from the same generation. The public service builds hourly at 12 minutes past the hour UTC and retains the two most recent successful generations. Save files you need for longer. On HTTP 410, get a new catalog and restart the entire download. The snapshot field is the database clock at the beginning of extraction. An older timestamp can mean a refresh failed.

```sh
base=https://stoke.exe.xyz
curl -fsS "$base/analytics/catalog.json" -o catalog.json
for name in issues transitions; do
  path=$(jq -er --arg name "$name" '.views[] | select(.name==$name) | .parquet' catalog.json)
  curl -fS "$base$path" -o "$name.parquet" || exit 1
done
duckdb -c "SELECT state, count(*) FROM 'issues.parquet' GROUP BY state"
```

Stoke implements a subset of the [SQL on FHIR 2026 operations](https://build.fhir.org/ig/HL7/sql-on-fhir/en/operations.html) on the R4 proxy. The guide is evolving. Stoke publishes ViewDefinition JSON directly and uses SQLQuery Library resources for reports. Built-in definitions are generated from source and served at their canonical paths. User reports are R4 Libraries. A ViewDefinition here describes projection over an already selected public corpus, with historical versions for page_versions. Recorded changes are a SQLQuery Library at `/fhir/Library/analytics-activity`.

- GET /fhir/metadata advertises the operations. GET /llms-full.txt?section=analytics gives agent instructions.
- GET /fhir/$sql-run?subject=reopens&_limit=100 supports catalog names, subjectCanonical, or subjectReference such as Library/analytics-reopens. For a saved report use subjectReference=Library/{id}. POST also accepts FHIR Parameters. The preview defaults to 100 rows and is bounded at 1,000 rows and 4 MB. _format supports json, ndjson and csv. Treat spreadsheet cells as untrusted data.
- POST /analytics/query with application/json accepts {"sql":"SELECT count(*) FROM issues","limit":100}. This Stoke extension runs one DuckDB SELECT or WITH statement. The optional generation query parameter pins previews and custom queries to a catalog. Do not include semicolons except at the end.
- POST /fhir/Library with a signed-in identity to save an active SQLQuery Library with a title and one base64 UTF-8 application/sql attachment. Use the SQLQuery profile from a catalog report. Stoke regenerates the canonical URL, name and declared catalog dependencies. GET /fhir/Library?_profile=http://hl7.org/fhir/uv/sql-on-fhir/StructureDefinition/SQLQuery lists community reports.
- POST /fhir/$sql-export returns 202 and Content-Location. GET that URL and follow the 303 to the Parameters manifest. Each output contains name and location. These are prebuilt Parquet exports of built-in subjects only. No persistent per-request job or cancellation is needed. Unsupported filters, inline subjects and other export formats are rejected. There is no patient/group scoping or incremental _since feed. GET /fhir/$sql-export?subject=issues&subject=transitions is also supported.

```json
{
  "resourceType": "Parameters",
  "parameter": [
    {"name":"subject","part":[{"name":"subjectCanonical","valueCanonical":"https://stoke.exe.xyz/fhir/ViewDefinition/analytics-issues"}]},
    {"name":"subject","part":[{"name":"subjectCanonical","valueCanonical":"https://stoke.exe.xyz/fhir/ViewDefinition/analytics-transitions"}]},
    {"name":"_format","valueCode":"parquet"}
  ]
}
```

## Run and maintain

Use a public-only, disposable Stoke dataset. Never enable this on a database containing confidential resources. A direct database read bypasses proxy authorization. The extractor excludes security-labeled resources and filters drafts and archives, but it cannot implement user-specific access. Limit publication at the source. A security change requires retiring old downloads as well as refreshing the data. Users may already have copies.

On the Linux demo host, install DuckDB CLI 1.5.x, bubblewrap, util-linux, Bun and Docker. Set STOKE_ANALYTICS_DIR for both worker and server. For the native engine, set STOKE_ENGINE_DSN and run `bun scripts/analytics.ts --engine`. For a HAPI workspace use `scripts/workspace.sh analytics` or set ANALYTICS_DB_CONTAINER and run `bun scripts/analytics.ts`. Build a new snapshot before switching the web process. Older catalogs with an AuditEvent activity view return HTTP 410, including pinned downloads. Saved SQL should use `readership.views` for opens and `activity.event_kind` for changes. Remove filters on retired scenario and action columns. Keep the directory outside the web root. Launch only one worker per directory. The public demo uses deploy/stoke-analytics.service and deploy/stoke-analytics.timer. Check the worker journal and the catalog timestamp after an upgrade.

The worker uses one read-only repeatable-read PostgreSQL snapshot with bounded cursor fetches. The native adapter reads public records and checks referenced targets before projection. The HAPI adapter reads resource JSON from `HFJ_RES_VER.RES_TEXT_VC` and restores IDs, timestamps, version IDs and current tags. Historical tagged page versions are omitted. Projection uses R4 FHIRPath. DuckDB builds the query database and compressed Parquet files. A successful generation replaces the current pointer atomically. A failed generation leaves the previous one available. A hard stop may leave an unpublished building directory for the operator to remove.

The web process does not query PostgreSQL for analytics. Each API preview runs in a new network-isolated bubblewrap namespace with a read-only analytics database, DuckDB safe mode and process limits. Three workers can run concurrently. A host that cannot start the sandbox fails closed. No query can request a connection to HAPI. For larger analyses download the files.

Run `bun test src/analytics` with STOKE_ANALYTICS_DIR pointing to a built snapshot for integration checks. Run `node scripts/check-analytics.cjs` with playwright-core and Chromium installed against a running server. Set STOKE_ORIGIN to choose the server.


## What counts as a view?

Set STOKE_COUNT_VIEWS=1 on the public demo server to enable counting. Opening a current page or issue for 350 ms in a visible tab sends only its FHIR reference, without credentials or a referrer. Reopening counts again. Search results, API reads and version previews do not count. The analytics collector retains no IP, user identity or visitor token. Counts cannot measure distinct visitors or prove someone reviewed an issue.

Stoke accepts targets from the latest snapshot and flushes batches to R4 MeasureReport every five minutes. Sum `CAST(views AS BIGINT)` in `view_counts` by target and UTC hour. The next hourly snapshot makes them available. Newly created pages may miss opens until indexed. Abrupt shutdown, blocked scripts or prolonged storage outages can lose counts. Automated browsers and repeated requests can inflate them.

## What counts as a revision?

The importer keeps the current Confluence snapshot and any earlier versions recovered from the source. A gap in version numbers tells us revisions are missing. It cannot tell us their content or timing. The Versions panel offers the latest 50 Stoke records. The page_versions export includes all retained eligible published Composition versions of currently public pages and templates, including maintenance. It exposes metadata only.

## Explore page editing

Open [Page revision history](https://stoke.exe.xyz/analytics?report=page_history) to compare the original version number, confirmed revisions, unavailable versions and work still pending. Follow a target to Activity history and choose **Confirmed Confluence revisions** for the original numbers and timestamps. [Page editing by month](https://stoke.exe.xyz/analytics?report=page_editing) counts confirmed source versions plus distinct later Stoke publication timestamps, grouped by the current space. Repeat edits are publications after the first for that page in a given month and source. Historical coverage is partial and changes with each backfill.

For the FHIR-I homepage, try this query.

```sql
SELECT CAST(source_version AS INTEGER) AS version, edited, availability
FROM source_revisions
WHERE target = 'Composition/cf-40743450'
ORDER BY version DESC
```

The underlying R4 List entries contain only page references, version numbers, availability and verified dates. No old text or identities are copied. A missing version has a null date. The snapshot marks the latest version in the source export. A Stoke page can still be based on an earlier import. Source dates and Stoke publication dates remain distinct when they differ. The separate page_versions view uses Stoke resource version IDs. Never join those numbers directly to Confluence ordinals.

## Visualize a Parquet snapshot

Open the [workgroup activity calendar](https://stoke.exe.xyz/analytics?report=activity#chart=1) for daily, weekday and hourly counts over 365 complete UTC days. It counts documented events for page publication and editing, issue creation and editing, transitions and comments. It excludes reads and recognized inferred Jira steps. Pages use the current space. Issues use the same current responsible group as the dashboards. Issues without a group appear under Unassigned.

Open [page editing](https://stoke.exe.xyz/analytics?report=page_editing#chart=1). Select a work group in the calendar to update the detail chart. Try brushing a region of the [proposal queue](https://stoke.exe.xyz/analytics?view=issues#chart=1) scatterplot to rank the selected groups by proposals. Historical editing counts depend on which revisions were recovered.

The chart gallery includes a workgroup dashboard with three tabs. The resolution chart starts with issues opened in 2020. Many earlier records have nearly identical creation and decision timestamps, so the raw table retains those rows for inspection. Recent cohorts favor quicker decisions while slower issues remain unresolved.

Views open as tables. Choose **Vega-Lite** to write a specification, draft one using the result columns or load a recipe. An empty object returns to the table. **SQL** operates on any combination of catalog files from one snapshot in a DuckDB-Wasm worker. Use the table name and columns shown above the editor. One SELECT or WITH statement can return up to 50,000 rows for plotting. Aggregate larger populations in DuckDB. **Vega-Lite** accepts a [Vega-Lite 6 specification](https://vega.github.io/vega-lite/docs/) with `"data": {"name": "stoke"}`. Use transforms, layers, facets, parameters, selections and linked charts. Choose Apply or press Ctrl/⌘ + Enter. For example, on issues use this query

```sql
SELECT state, issue_type, count(*) AS issues
FROM issues
GROUP BY state, issue_type
```

and this specification

```json
{
  "data": {"name": "stoke"},
  "width": "container",
  "mark": {"type": "circle", "tooltip": true},
  "encoding": {
    "x": {"field": "state", "type": "nominal"},
    "y": {"field": "issue_type", "type": "nominal"},
    "size": {"field": "issues", "type": "quantitative"}
  }
}
```

**Save recipe** downloads the editable SQL and Vega-Lite JSON without result rows. **PNG** captures the current chart. **Spec + data** downloads a portable Vega-Lite file with the query result, including columns the chart may hide, plus SQL and the table name in usermeta.stoke. Check the file before sharing. **Load spec** opens JSON for review. Apply reruns the saved query against the currently open snapshot. Reloading or closing the tab clears local edits. **Save SQL** stores the SQL alone in a FHIR Library.

The first visualization downloads the chart runtime and selected Parquet file. The proxy fetches and verifies pinned Parquet and ICU extensions from DuckDB on first use. After loading, interactions stay in the tab. The chart frame uses an interpreted expression runtime and blocks external data URLs. Memory and rendering capacity depend on the device. The chart editor converts SQL integers and decimals to JavaScript numbers, so use Parquet for exact high-precision work.

## Work with an agent

Pick a chart on the analytics homepage to open an editable SQL and Vega-Lite pair. Try [Voting patterns](https://stoke.exe.xyz/analytics?report=vote_activity#chart=1), [Editing calendar](https://stoke.exe.xyz/analytics?report=page_editing#chart=1), or [FHIR proposal queues](https://stoke.exe.xyz/analytics?view=issues#chart=1).

**Query agent** on a query or source table prepares a prompt with the underlying dataset, the snapshot and its SQL. **Chart agent** also copies the current visualization editor text, including unapplied changes. The prompt omits transient hover and brush selections. Check the instructions before sharing, especially if your own SQL or JSON contains sensitive information. Choosing **Copy prompt** puts text on the clipboard. Public downloads and local analysis need no token.

An agent can fetch [charts.json](https://stoke.exe.xyz/analytics/charts.json) for all examples. The response identifies the generation, timestamp and each chart's table, Parquet path, definition, SQL, specification and UI path. Use the same generation for [catalog.json](https://stoke.exe.xyz/analytics/catalog.json) and charts.json by appending `?generation=<generation>`. If a snapshot expires, refetch all inputs together. Saved queries and edited SQL can require multiple catalog files. Their results have no dedicated Parquet file.

Ask for a .vl.json file with the SQL and table in usermeta.stoke. On a source table, open **Vega-Lite** and choose **Load spec**. Check the SQL and Vega-Lite tabs before applying. Embedded queries on wiki pages also have a **Query agent** action. Existing Markdown blocks still use the `report` fence.

### Confluence import review

Open [Import review](/analytics#review=imports) to find widely referenced pages with conversion losses. Choose a space and problem, sort by distinct referring pages or confirmed source revisions, and share the filtered URL. The browser joins five snapshot files in DuckDB. Expand “What the counts mean” for the SQL. The page_imports definition reads the original bounded conversion note on published Compositions. Pages without a retained grade are outside the denominator. Flags overlap and can undercount when the note was truncated. A later manual fix can leave the original grade intact.
