# Stoke engine development

Follow the [engine plan](../../docs/stoke-engine.md). The native reader uses PostgreSQL row-level security. The proxy can also run against HAPI. Check the selected backend when comparing timings.
See [search capabilities and gaps](../../docs/engine-search.md) for examples and design boundaries.


## Optional discussion search experiment

Fresh installs leave [reference-edge.sql](search/reference-edge.sql) off. To reproduce the [paired trials](../../docs/engine-capacity.md#following-comments-to-their-issues), use a disposable clone with generation support. Run `psql -1 -v ON_ERROR_STOP=1 -f src/engine/search/reference-edge.sql` once as schema owner against the clone. The transaction blocks writes to indexed_term during backfill and index creation. Each search snapshot detects the table after commit. Verify with `bun --no-env-file scripts/engine-filter-text.ts --threads --edges` and a local STOKE_CAPACITY_CLONE. The migration, visibility and generation lifecycle test runs with `bash scripts/engine-check.sh --focus src/engine/generations/index.test.ts`.

## Existing native databases

Fresh installations include the indexes below. For an existing native demo, stop the service and use its migration owner on the intended database.

1. Older Task listings without the workgroup and specification columns need `psql -f scripts/engine-rebuild-task-list.sql`. This reconstructs the listing from indexed terms for every retained generation and installs the title lookup in the same transaction.
2. For an up-to-date Task listing, apply [the search indexes](search/indexed.sql) with `psql -1 -v ON_ERROR_STOP=1 -f src/engine/search/indexed.sql`. This moves the summary trigram index to the listing and installs the projected date lookup. No data reload is needed. Then apply [the versioned reference indexes](search/reference.sql) with `psql -v ON_ERROR_STOP=1 -f src/engine/search/reference.sql`. Once all clients use range queries, the old `versioned_target` index is redundant.
3. Check the stored extraction fingerprint before starting workers. See [generation 11 upgrades](generations/README.md#upgrading-to-search-modifiers-generation-11) for the generation 8 maintenance path and the full rebuild alternative. Older generations have separate prerequisites in the same guide. The [large rehearsal](../../docs/engine-capacity.md#r63--reference-and-token-modifier-upgrade) measured about eleven minutes under the writer guard.

Task listings with `workgroups` and `specifications` but no `spaces` still use indexed terms for direct space predicates. To enable the compact lookup, rebuild as in step 1. The rebuild also drops optional order indexes. If [task-orders.sql](search/task-orders.sql) was installed, reapply it afterward. The space column records references for filtering only. The scope column and reader policy control visibility.

For databases with the current listing columns (including `spaces`) and the old per-row trigger, apply `psql -1 -v ON_ERROR_STOP=1 -f src/engine/search/task-batches.sql` as the migration owner. This swaps only the trigger machinery. The full rebuild above and fresh initialization already include it. The change requires no conversion of stored resources, no new extractor generation and no background process.

For cross-field issue discovery on an existing listing, run `psql -1 -v ON_ERROR_STOP=1 -f src/engine/search/task-discovery.sql` as migration owner during a maintenance window. The GIN build blocks writes to the listing. Restart the scoped application to advertise the capability. The service continues to offer narrative search when the migration is absent. Fresh installs and the full listing rebuild include this index. Its expression reads the summary and the same workgroup and specification codes as structured filtering. Writes, generation switches and restores need no separate synchronization.

Before using the grouped count compiler on an existing listing, check `select to_regclass('public.task_counts')`. If absent, run `psql -1 -v ON_ERROR_STOP=1 -f src/engine/search/task-counts.sql -f src/engine/search/task-count-stats.sql` once as the migration owner. Installation blocks listing writes while it computes the initial totals. Fresh databases and the full rebuild already include this step. Use a single maintenance session to run `select public.fold_task_counts()` after major write activity or a large restore. This combines signed changes for identical groups. Queries include all committed changes even before folding. The offline public loader folds automatically. For existing count projections apply only [task-count-stats.sql](search/task-count-stats.sql) as owner to collect statistics on the tracker expression. Run `analyze public.task_count_delta` after large imports and folds so the planner sees the distribution across trackers. See [costs and eligibility](../../docs/engine-capacity.md#grouped-task-counts).

Large trackers can opt into [additional ordering indexes](search/task-orders.sql) with `psql -1 -v ON_ERROR_STOP=1 -f src/engine/search/task-orders.sql`. Apply the file as one transaction after installing the listing and count projection. Index creation blocks writes to the listing. A full listing rebuild drops these indexes, so reapply the file afterwards if needed. The reader detects the date and rank indexes separately from the text indexes inside each read transaction. Existing installations of the four original indexes can run the same file again to add summary and identifier ordering. PostgreSQL maintains the set during ordinary writes and generation changes. See [date and rank measurements](../../docs/engine-capacity.md#r39--ordering-large-trackers) and [text order measurements](../../docs/engine-capacity.md#r44--ordering-open-issues-by-text).

The [outline reader](../wiki/engineTree.ts) checks the Group and selects only visible page metadata within one scoped PostgreSQL snapshot. The [extractor](search/text.ts) emits one internal entry for each published page or template with a local Group subject. It shares the normal seed, commit, delete, restore and generation paths. The browser arranges the returned rows into a hierarchy. HAPI uses the separate proxy outline service.

### Page headers for projected searches

For older databases check `select to_regclass('public.composition_header')`. If absent, use `psql -1 -v ON_ERROR_STOP=1 -f src/engine/search/composition-header.sql` once as schema owner during a maintenance window. Fresh initialization installs it automatically. Backfill reads current Compositions and blocks revision inserts until commit. Rehearse with representative page sizes and space for the derivative plus WAL. No search extractor rebuild is required. An older database without the projection still reads the requested versions directly.

The table stores a header and a separate narrative for the latest Composition revision, including a version marker for tombstones. An insert trigger updates it in the same transaction. The reader checks key, version and scope, requests the narrative for text and excerpts, and uses the original revision for requests needing section, contained resources, extensions, unindexed include extraction or a missing header. Nothing here changes authorization or which keys qualify. Use [the R30 comparison](../../docs/engine-capacity.md#r30-projected-revision-reads) to check the import on a disposable copy.

### Calendar access on native PostgreSQL

Fresh installs include the current appointment listing. To upgrade an existing database with temporal search, first check `select to_regclass('public.appointment_listing')`. If absent, run the following as schema owner during a write maintenance window. The migration locks index head writes until the backfill and trigger commit.

```sh
psql -1 -v ON_ERROR_STOP=1 -f src/engine/search/appointment-list.sql
```

Each index generation retains its current appointment bodies and dates. An index head trigger reads the final terms and revision at commit, including tombstones. The reader sees only the active generation and permitted scopes. Sealed calls retain the encrypted envelope and have no indexed date. Configure the same stable session secret on every worker serving a workspace.

Until the migration commits, readers use the existing date terms and [sealed appointment index](search/calendar.sql). Keep that index for older workers. Verify the new path with `bash scripts/engine-check.sh --focus src/engine/history.test.ts` and compare local read and write costs with `bash scripts/engine-check.sh --calendar`. Both commands use disposable databases.

The [native reader](current.ts) selects the date window, sealed appointments and referenced templates within a single scoped snapshot per request. The service checks audience and date overlap after decryption. Full calendar management and feed reads request the current list separately. The remote paged backend retains its prior cache. See [two-worker checks](../../docs/engine-capacity.md#native-calendar-consistency).

### Fresh offline public imports

Regenerate prepared rows from filtered FHIR with [the current converter](../../scripts/engine-public-load.ts) after an extraction change. Older CSV files contain precomputed terms and lack the new outline entries. Use [verifyIndex](archive/index.ts) on the staged database before publishing it.

[The offline loader](../../scripts/engine-public-load.sql) groups Task listing work by chunk. It holds a table lock while suspending the listing trigger, writing the resources and terms, deriving the listing and restoring the trigger within one transaction. A failed chunk rolls back those changes together. If an outer restore already disabled the trigger, that restore remains responsible for rebuilding the whole listing and enabling the trigger before serving traffic. Live writes always use the deferred trigger.

### Check public release dependencies

Use an isolated database with no serving traffic. Load public owners before their dependents or together in the same batch. Load referenced older versions before version-specific Provenance. After restoring all historical rows, freeze writes and run the same check over the whole public history as the database owner.

```sh
psql -X -v ON_ERROR_STOP=1 -v audit_only=1 -f scripts/engine-public-load.sql
```

Source selection must apply the Jira security veto even when an issue has an ordinary workflow state. An eligible issue with an issue key may be in Draft. Exclude unpublished editing drafts. The audit checks QuestionnaireResponse subjects, Communication parents, Provenance targets and reference-valued Provenance entities. It requires canonical relative references and a public head for each parent. Versioned links must resolve to the exact revision. A missing parent can otherwise leave an independently readable child. If the audit fails, return to the private export, quarantine all versions of affected records and their dependents, rebuild and repeat. Never publish an excluded parent to make its child pass. Test with `bash scripts/engine-check.sh --public-load`. See the [rehearsal limits](../../docs/community-full-rehearsal.md#public-dependency-audit).

## Run it

`STOKE_ENGINE_POOL_SIZE` sets the native proxy request connections per worker (integer at least two, default ten). The search scheduler can use at most half of these connections. The separate write coordination pool and loopback bridge have their own connection limits. Size for all workers sharing the same PostgreSQL CPUs. On the two-CPU test database with two workers, start with four request connections and compare both restart and steady-state performance. See [the restart study](../../docs/engine-capacity.md#r25--restarting-workers).

For multiple workers sharing a database, `STOKE_ENGINE_SEARCH_LIMIT` optionally caps concurrent scheduled searches **per SQL pool**. Use a positive integer. The default remains half the connection count rounded down, with a minimum of one. A larger setting cannot take connections reserved for other work. The limit covers the [scheduled search classes](search/admission.ts). Instance reads, cursor continuations and writes bypass this queue. Size it against the database CPU quota and the combined worker count. See the [paired load tests](../../docs/engine-capacity.md#search-concurrency-across-workers).

Choose the smallest check that exercises the change. Run these from the repository root with Bun, Docker and OpenSSL.

| Check | Command |
| --- | --- |
| Selected integration tests | `bash scripts/engine-check.sh --focus src/engine/query.test.ts src/engine/service/index.test.ts` |
| Engine suite | `bash scripts/engine-check.sh` |
| 100 waves of 20 saves across two pools | `ENGINE_BURSTS=100 bash scripts/engine-check.sh --focus src/engine/contention.test.ts` |
| Suite with a large history traversal and microbenchmarks | `bash scripts/engine-check.sh --bench` |
| 72 seconds of concurrent work in 20 rooms | `bash scripts/engine-check.sh --workspace --wgm community` |
| 90-minute endurance run on a fixed build | `bash scripts/engine-check.sh --workspace --wgm quarter` |

Run endurance tests separately from the development loop. Record the starting revision. Changes made during the run need their own checks. The two WGM commands share a local port and must run separately.

The harness starts PostgreSQL 16 on a random loopback port with ephemeral credentials and a memory-backed data directory. Each integration scenario gets a fresh database. The container is removed on exit. Plain `bun test src/engine` skips database tests when the harness is absent. Never point the harness at a retained database.

The [benchmark](../../scripts/engine-bench.ts) shows the FHIRPath origins of selected search values and times three queries with exact totals, 2,000 synthetic Tasks, 1,000 visible matches and a 50-row window. It reports a first execution and 20 subsequent samples. This is a single-client embedded API test. It includes SQL, scope setup, snapshot creation and hydration. It excludes HTTP and rendering.

The database owner installs PostgreSQL’s `pg_trgm` extension during initialization. It supports literal substring matches in titles and summaries. The [search functions](search/indexed.sql) select only authorized active-generation candidates and the resource query applies row-level security again.

For the imported public corpus, see [navigation and tracker measurements](../../scripts/engine-wgm.md#navigation-and-discovery).

## Inspect a match

```ts
import { extractLocated } from "./src/engine/metadata"
import { records } from "./src/engine/oracle"
const task = records.find(x => x.resource.id === "review")!.resource
console.log(extractLocated(task).filter(t => t.code === "owner"))
```

With an initialized disposable database and trusted access context, use the same reader directly or pass a Request to its HTTP adapter.

```ts
const engine = new Engine(db, "http://localhost/fhir")
const access = { actor: "viewer", epoch: "1", scopes: ["public"] }
const page = await engine.search(access, "Task?_sort=-authored-on&_include=Task:owner&_count=2")
const response = await engine.handle(new Request(page.link[0].url), access)
```

The host supplies the actor, access revision and authorized scopes. For narrow private delegation it also supplies the allowed resource keys in `only`. The test reader uses a PostgreSQL role with row security on resources, terms and history. The harness establishes that role from a privileged connection. The [role tests](roles/README.md) exercise separate migration, reader and workflow logins. The internal seed and commit methods require a trusted host. Never accept these grants or prevalidated transactions from a client.

## Exercise the integrated paths

- `bash scripts/engine-check.sh --workspace` starts the actual Bun proxy on loopback against a new synthetic public workspace. It submits workflow actions and checks scoped agent access and revocation. Add `--browser --wiki --workbench` with Chromium and playwright-core on the Node search path to exercise two editors, publication of 20 quarters of minutes, contributor attribution and mobile reading.
- `bash scripts/engine-check.sh --workspace --restart` crashes a Chromium renderer after an offline edit reaches browser storage and kills the disposable proxy. A second author changes the recovered draft before the first reviews their local copy. The test checks all three edits against the durable Markdown. PostgreSQL and the browser profile survive this experiment.
- `bash scripts/engine-check.sh --workspace --mixed --browser --workbench` exercises the same proxy with two public Tasks and 28 restricted ones. It switches accounts in Chromium, races a desktop proposal against a phone-width resolution, drops the successful resolution reply, verifies one recorded vote after retry, creates an issue credential through the management API, checks delegated decisions, revokes membership and then revokes the token. Omit `--browser --workbench` for a fast HTTP test.
- `bash scripts/engine-diff/run.sh` compares standard searches with an isolated HAPI fixture. See the [differential report](../../scripts/engine-diff/README.md) for tie ordering and scope limitations.
- The database suite includes [archive restore](archive/) and [native analytics](analytics/). Install DuckDB CLI for the complete Parquet build and cross-file joins. Tests use a private scratch directory.

## Where the boundaries are

The [scoped service](service/) resolves credentials and membership on each request. It exercises delegated reads, workflow transitions and durable notifications. The [proxy rehearsal](proxy.ts) uses public fixtures by default. The mixed rehearsal routes direct workspace reads, searches, issue form population and workflow decisions through scoped access. Browser account changes reload the document to clear in-memory state. The identity picker is a simulation. Never connect it to sensitive data.

The mixed rehearsal accepts single-issue grants. It stores the token Basic and its Device together in the private authority scope. The owner can list and revoke grants through the management endpoint. A credential can identify its Device in Provenance without making the token record or Device note readable. The rehearsal uses a privileged fixture connection for credential management. The limited workflow login has no authority writes.

The [scoped page adapter](service/pages.ts) builds outlines and resolves embedded lists with the same reader. In the mixed fixture, a guest sees the same agenda as a committee member and only two of the 30 issues. Both the native and FHIR representations of a private Binary require access to its space. In mixed mode Markdown images and download links request local Binary bytes with the active identity. The reader releases temporary image URLs when content changes or unmounts.

Uploads, presence and co-editing still use public data. Private decisions bypass public caches and broadcasts. The [live adapter](events/README.md#open-browser-tabs) refreshes authorized tabs over the existing SSE connection, and reloads their workspace when the visible scope set changes.

The [CapabilityStatement](capability.ts) describes the read surface. The service adds the transition operation. The [wire codec](wire/) checks R4 structure and retains number tokens. Full profile and terminology validation remain open.

Search holds ordered version IDs in process for two minutes after issuing each next link, with up to one million matches or 32 MiB compressed per snapshot. Direct forward includes use the same packed snapshots. Reverse or iterative includes and in-memory union sorting retain up to 100,000 matches. Count-only requests with or without facets skip snapshot creation. A restart requires a fresh query. History walks the immutable revision log using a visibility snapshot and keyset pagination. The [recovery tests](recovery/) cover retained versions, immutable files, definitions and pending deliveries. See the [decision fixtures](decisions/README.md) for races, retries and versioned attribution.

### Reconstruct attendance at publication

In the public workspace rehearsal, the [publication adapter](publication.ts) records source versions in the same serializable transaction as the published Composition. Read the publication's Provenance, match its versioned target, then read the historical URLs in `entity.what.reference`. The first identifies the shared draft. For each distinct weekly attendance schedule the remaining references identify the Questionnaire and its public QuestionnaireResponses. An attendee's response covers the week. Use the block's session ID to select the relevant quarter. A later correction is visible in the live panel while the publication references still retrieve the original answers.

The proxy checks permission to publish. The adapter checks the draft head again in PostgreSQL and rejects a stale source. It currently handles public weekly schedules only. The legacy inline attendance block still synchronizes Markdown and its roll together. The HAPI path still records the draft version as display text.

Run `bash scripts/engine-check.sh --workspace --browser --wiki` to exercise a form-scoped agent recording partial attendance during a two-person edit. The mixed workspace tests the same UI with a signed-in attendee because its scoped agent grants currently cover individual issues only.
