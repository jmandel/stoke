# Search index generations

## Event tracks in generation 18

The default catalog adds `Composition.track-event` to find track pages by their event reference. Use `Composition?track-event=Composition/cf-498537691&status=final,amended&category:not=archived` for the published Connectathon 44 tracks. For the simulation sites use the existing `scripts/engine-preview-collections.ts --check` with the site's preview environment, then stop the old runtime, run the same command with `--install` and start the matching runtime. The check reports candidate pages, including escaped JSON and drafts. This count can exceed the published directory count. The installer locks writes, verifies the generation 15, 16 or 17 source, reprojects affected heads, and advances the definition in one transaction. A repeat on generation 18 does nothing. This operation leaves authoritative FHIR revisions intact.


The metadata digest identifies extraction rules. A slot identifies one physical build of those rules. A new publication stamp invalidates existing cursors on every switch, including a rollback to the same slot. When changing extraction semantics, including narrative or payload indexing, bump the extractor revision in [metadata](../metadata/index.ts). A digest of definitions alone cannot detect code changes.

`initialize` installs [the migration](install.sql) with the schema owner. For an older database with the base schema only, take a trusted backup, stop old processes and call `installGenerations(db)` once before rebuilding. Installation changes the term table and needs an exclusive maintenance window. Existing data starts with an unknown definition. A new empty database starts with the current definition.

## Reader and writer contract

Call `requireGeneration(tx)` in the same repeatable read transaction as the query, before resolving access or changing role. Bind the returned stamp to any cursor. A missing or incompatible active definition raises a 503. A writer calls `requireGeneration(tx, true)` before authorization and retains a shared guard until commit. All changes must go through these guarded transactions.

The updatable `term` view selects only the active slot. Its invoker uses the underlying row policy for both slot and resource visibility. The physical table is `indexed_term`. A writer pins its insert default transaction-locally. Each `index_head` records the immutable source revision for a slot and key, including tombstones and resources producing zero terms.

## Operations

Run maintenance from a trusted owner connection. For a definition change, use the **new** runtime for the rebuild while the old runtime continues handling requests. Route requests to the new runtime on publication. Processes with mismatched rules reject requests.

```ts
import { rebuildGeneration, rollbackGeneration, pruneGenerations } from "./src/engine/generations";

const summary = await rebuildGeneration(db, {
  batchSize: 64,
  onBatch: ({ job, processed }) => console.log(job, processed),
});
```

The build fills an isolated slot in key order. A second pass compares every stored term and source version against fresh extraction and repairs changed heads. The final transaction excludes writers, catches late changes by comparing current version numbers, checks counts and publishes atomically. Existing snapshots keep their original slot. The writer pause includes a head scan, outstanding updates and exact resource and head counts. The term total comes from the complete reconciliation pass plus the net effect of late changes. Only the latter require reading old counts under the exclusive guard. See the [measurement and limits](../../../docs/engine-capacity.md#r91--publication-work-while-writers-wait). Its duration depends on corpus size and concurrent traffic. Batch size limits resource count, not bytes.

- To switch back, run `rollbackGeneration(db)` with the previous runtime. It reconciles intervening writes and verifies the retained slot before publication. FHIR versions stay intact. If the previous runtime cannot read the newer bodies, the switch fails.
- A failed job leaves the active slot intact. After a process crash, inspect `select job, building from index_state`. After confirming the worker stopped, call `discardBuild(db, job)` and retry. A stale job ID cannot cancel a replacement job.
- Call `pruneGenerations(db)` off the request path to delete retired slots. It preserves active, previous and pending builds. PostgreSQL keeps old row versions visible to existing readers. Budget disk for retained builds, the in-progress copy and delayed vacuum.
- Use [archive verification](../archive/README.md) to audit the active slot or restore from authoritative versions. Run `bash scripts/engine-check.sh` for synthetic PostgreSQL tests.

## Check or disable the narrative index

As the migration owner, apply [scan.sql](../search/scan.sql) in a single transaction to switch to the reference implementation. It reads visible terms with caller privileges and parses the rendered text at query time. Apply [indexed.sql](../search/indexed.sql), [content.sql](../search/content.sql) and, if the tagged `text_listing` is installed, [text-hits.sql](../search/text-hits.sql) in one transaction to restore the indexed lookups. Both preserve query syntax, access checks and paging. No data rewrite is needed. Keep the GIN index in place while comparing. Use the matching release's scripts for the older untagged layout.

The physical-subset test in [store.test.ts](../store.test.ts) compares both implementations, including phrase searches, grants to one issue, 100 extra invisible matches, facet counts, owner includes, pages and empty results.

## Date-ordered page title previews

Fresh installs include the trigram index on the current page listing. For existing databases first verify that `public.composition_listing` is installed. Apply [indexed.sql](../search/indexed.sql) as owner in one transaction during a write maintenance window. It installs the index and its matching `public.title_hits` implementation together. It takes a write lock during index creation. No resource re-extraction is required.

The reader checks for `public.composition_title_trgm` in the search transaction. Without it the engine walks the full ordered listing as before. To disable this optimization, drop that index as owner. Drop it before reverting to any older definition of `public.title_hits` that does not implement the page branch. The independent narrative scan toggle leaves this title index alone.

See [the comparison](../../../docs/engine-capacity.md#r26--page-title-previews) for scope and limitations.

### Scoped page titles

Fresh installs also keep the logical subject and authors in the [page listing](../search/composition-list.sql). The [view](../search/composition-terms.sql) derives these from the same generation as the title. The existing deferred listing trigger reads final terms at commit. The reader uses the scoped listing for positive, fully typed logical reference alternatives on bounded, date-ordered title previews. Queries for a specific historical version still use the full reference comparison. Active generation, visibility, version, other predicates and pagination are unchanged.

Older databases keep the reference semijoin until upgraded. Check for the column with `select exists(select from pg_attribute where attrelid='public.composition_listing'::regclass and attname='author_refs' and not attisdropped)`. If absent on an existing listing, stop writers and generation builds and apply both scripts as the owner in one transaction. This takes a table lock and updates all retained slots. Allow space for the old and new row versions and the additional index. A missing backfill row fails the NOT NULL check and rolls back the upgrade.

```sh
psql -X -1 -v ON_ERROR_STOP=1 -f src/engine/search/composition-terms.sql -f src/engine/search/upgrade-composition-list.sql
```

The reader checks the column in the same transaction as the query. Older application versions can still use their original read plan. Compare both paths with the [title workload](../../../scripts/engine-discovery/title-scope.ts) on a disposable imported clone using `--refs`, then `--refs --expanded`.

## Dated full-text results

The reader uses the projection for Composition and Communication text matches in ordinary search and in Boolean expressions, including nested references. Date-ordered previews also use the stored timestamp. Fresh databases include this projection. For an existing indexed database without `public.text_listing`, stop writers and generation builds. Run the following **once** as schema owner, from the repository root with psql connected to the intended database.

```sh
psql -X -1 -v ON_ERROR_STOP=1 -f src/engine/search/text-terms.sql -f src/engine/search/text-list.sql -f src/engine/search/text-months.sql -f src/engine/search/text-hits.sql
```

For an existing untagged dated projection with its original four-argument function enabled, use the command below instead. Check with `select to_regprocedure('public.text_hits(text,text,boolean,text,text[])')`. A non-null result means the listing already has tags. Skip the rebuild and check for the six-argument function below. The application can run against either layout. Stop writers and generation builds for the upgrade. It locks index tables, drops the old derived listing, and backfills every retained generation from indexed terms. Run all five files together so a failed rebuild rolls back. Applying only the new view to the old table would break the deferred write trigger.

```sh
psql -X -1 -v ON_ERROR_STOP=1 -f src/engine/search/upgrade-text-list.sql -f src/engine/search/text-terms.sql -f src/engine/search/text-list.sql -f src/engine/search/text-months.sql -f src/engine/search/text-hits.sql
```

Allow disk space for both copies and their indexes until commit. A tagged installation with only the four- and five-argument functions needs just the following function upgrade for reference alternatives. Check with `select to_regprocedure('public.text_hits(text,text,boolean,text,text[],text[])')`. A non-null result means this upgrade is already installed.

```sh
psql -X -1 -v ON_ERROR_STOP=1 -f src/engine/search/text-hits.sql
```

The application detects the four- and six-argument signatures in each snapshot. Older callers retain four- and five-argument entry points. Until the six-argument lookup is installed, reference filters use separate predicates. To compare with the reference path, use the [scan procedure](#comparing-the-narrative-index) above.

A deferred head trigger copies the final text terms with their sort date on commit. It requires all term replacements to update the corresponding index head in the same transaction, as normal writes, restores and builds do. Resource scope changes cascade directly. Reads use the active generation, check visible scopes and delegated keys, and recheck the resource under RLS. See [the capacity study](../../../docs/engine-capacity.md) for verification and costs.

### Optional month index on an existing tagged installation

Fresh installs use a single GIN index on words, tags and the UTC month of the stored date. This gives the planner a chronological range without reading each matching document first. The expression is maintained by PostgreSQL on the same writes that update the text listing. There is no background clock or refresh job.

For a tagged installation, run the following as schema owner in a maintenance window. This builds a replacement index while blocking writes to the listing. Allow disk for both indexes until commit. It leaves resource revisions, generation fingerprints and cursor stamps unchanged.

```sh
psql -X -1 -v ON_ERROR_STOP=1 -f src/engine/search/text-months.sql -f src/engine/search/text-hits.sql
```

Check for `public.text_listing_months` and `public.text_hits(text,text,boolean,text,text[],text[],date[])`. The reader requires both and a current Composition listing. Without them the prior preview plan remains available. The [imported benchmark](../../../scripts/engine-discovery/months.ts) checks ordered keys and versions against the complete text search at the same snapshot. Use the [R61 measurements](../../../docs/engine-capacity.md#r61--recent-page-text) for sizing and limitations.

## Upgrading to precision-aware decimal search

For an offline upgrade from extraction generation 3 or 4, stop readers and writers and use [upgradeOutlines](../../../scripts/engine-tree.ts) as the database owner. It also reprojects ranked Task heads from their stored revisions in every retained slot. Rank was the only decimal source in those versions. Rebuilding complete affected heads preserves ordinals if multiple values formerly rounded to the same number. The transaction changes the publication stamp and rejects concurrent builds and unknown generations. Older clients will require the previous extraction definition, so coordinate the service switch. The full rebuild remains available.

## Offline migration of the shipped generation 5 release to 15

The release with fingerprint `9edfaecec600b5097fac363fb8a4b1b8528628b7ed0caf0f9224391e2dee3dba` used a different search package from the generation 5 source accepted by the incremental presence migration. Its SQL schema also predates the current listings and visibility rules. Use the [release migration](release5.ts) on an isolated copy. Leave the existing slot, visibility policies and backup manifests unchanged. The staged catalog upgrade below starts at generation 13.

1. For the final snapshot, fence writers and delivery workers. A rehearsal from a running site must account for subsequent edits. Retain the source, original object store and matching release. Run the following in the new checkout with a trusted absolute `oldCheckout` path. The old exporter and manifest writer retain the original schema and definitions. The current attachment reader handles Unicode separators in imported text that break the old Bun line reader. Use a fresh private directory and authenticate the returned SHA-256 of the root manifest separately.

For the loopback demo use the [operator command](../../../scripts/engine-backup-release5.ts) from the candidate checkout on the source host. First verify the deployed package against the retained release digest. This command imports code from that package. The build ID check only compares the argument with the service environment. Supply the site's existing private environment file, verified checkout, deployed 16-character build ID and an unused path on private storage.

```sh
umask 077
bun --env-file="$service_env" scripts/engine-backup-release5.ts "$oldCheckout" "$build_id" "$archive" > "$protected_result"
```

The command checks the source and database generation, uses read-only transactions and reports the root digest, generation and counts. Keep the result separate from the archive. This captures one snapshot. Reconcile later writes before switching. For the underlying library call use the following.

```ts
import { join } from "node:path";
import { BinaryFiles } from "./src/engine/blobs";
import { backupRelease5 } from "./src/engine/generations/release5";

const oldEngine = join(oldCheckout, "src/engine");
const { digest: trustedRootSha256 } = await backupRelease5(sourceDb, new BinaryFiles(sourceObjects), archive, {
  backup: (await import(join(oldEngine, "archive/index.ts"))).backup,
  finish: (await import(join(oldEngine, "recovery/manifest.ts"))).finish,
});
```

2. Provision a fresh PG16 database with the `engine_reader` role and a separate empty object directory. Use the generation 15 owner code below. Supply the configured canonical FHIR base including the FHIR path. The helper checks the release definition package, authenticated manifest, per-file integrity and historical object inventory. It imports and rebuilds the index in one transaction, then checks historical Group references and independently verifies the committed index. A failure at any step leaves the destination unsuitable for service.

```ts
import { initialize } from "./src/engine/store";
import { installEvents } from "./src/engine/events";
import { BinaryFiles } from "./src/engine/blobs";
import { restoreRelease5 } from "./src/engine/generations/release5";

await initialize(emptyDb);
await installEvents(emptyDb);
const result = await restoreRelease5(emptyDb, new BinaryFiles(newObjects), archive, trustedRootSha256, servingFhirBase,
  (stage, rows) => console.log(new Date().toISOString(), stage, rows));
console.log(result.index, result.objects);
```

3. Compare archive streams, revision counts, histories, tombstones, object access and representative searches under authorized and denied readers. Check pending deliveries and runtime roles before enabling service. Cursors and delivery leases restart. Keep the original fenced. While the destination has accepted no new writes, rollback means returning to the original release and its unchanged database and objects. After new writes, reconcile changes before any switch back.

[Restore progress](../archive/README.md#large-offline-restores) reports the initial object pass, cumulative head imports, portable table counts and in-transaction verification. The Group history check and full committed readback follow. Wait for the returned result before judging success. Allow space for the source, full backup, fresh database and objects, WAL and temporary files. The [full Woodear readback](../../../docs/engine-capacity.md#r126--first-comments-and-full-readback) finished after 18,797 seconds on the upgrade clock. The [second comparison](../../../docs/engine-capacity.md#r129--full-catch-up-and-second-comparison) included intervening changes. Peak transaction memory and disk use remain unmeasured. The [PG16 test](release5.test.ts) builds a tiny old database from trusted release code, migrates it and compares the six portable streams including private history, retry receipts and pending deliveries. Set the variable to an absolute trusted release checkout containing its installed dependencies. The cross-release test skips without it.

```sh
STOKE_RELEASE5_SOURCE=/absolute/path/to/release/stoke bash scripts/engine-check.sh --focus src/engine/generations/release5.test.ts
```

## Upgrading to complex-value presence indexing (generation 6)

A text-only CodeableConcept or an identifier-only Reference is present even when it has no code or target to search. If an entire parameter produces no searchable terms and has meaningful complex content, generation 6 appends one internal `@present` term holding the parameter name. Ordinary modifiers and `_filter pr` consult it under the same visibility rules as all other terms. Complex Task presence tests use the per-issue listing and terms because aggregate counts omit these exceptions. Primitive status tests can still use grouped counts.

New databases include both the generation 7 extractor and PostgreSQL accent folding. For an existing generation 5 installation, follow the generation 7 maintenance procedure below (it performs both the generation 6 `@present` backfill and the generation 7 `@system` backfill in one transaction).

## Upgrading to system-only token indexing (generation 7)

Generation 7 preserves system-only `Coding` and `Identifier` repetitions (a non-empty `system` with no `code` or `value`, including elements of `CodeableConcept.coding`) by appending deduplicated internal `@system` terms (`value=<param-code>`, `system=<URI>`) after `@present` without fabricating codes or polluting sort minimums or facet value buckets. `public.task_terms` projects system-only `business-status` codings as `(system, null)` in `task_listing.business_status` so grouped `task_counts`, `task_listing`, `taskMembership` and general searches all agree on `system|`, `:not`, and `_filter` `eq`/`exact`/`ne` while facet value buckets still ignore null codes.

For a generation 5 or 6 installation with the same parameter catalog, use the following maintenance procedure with a verified backup and an owner connection. Stop readers, writers and other index jobs. Check for sufficient space and ensure no pending build remains.

1. If the database predates R77 (including older folded titles), run `psql -X -v ON_ERROR_STOP=1 -f src/engine/search/upgrade-fold-string.sql` against the intended database. This refreshes the derived Task and Composition values, functions and indexes together. For a database that also needs the full Task listing upgrade, use [engine-rebuild-task-list.sql](../../../scripts/engine-rebuild-task-list.sql) instead. Applying `indexed.sql` alone leaves stale listing values.
2. Call [upgradePresence(db)](../../../scripts/engine-presence.ts) with the new code. In one transaction it updates `public.task_terms`, reads stored revisions in batches of 256, appends missing `@present` (for generation 5) and `@system` postings after existing ordinals, refreshes any affected `task_listing.business_status` rows (updating `task_count_delta` via trigger), adds the generation 11 modifier suffix, advances every retained slot to the current fingerprint and rotates the cursor stamp. The script’s command line is restricted to isolated previews. For generations 3 and 4, use [upgradeOutlines(db)](../../../scripts/engine-tree.ts), which includes both backfills.
3. Run `ANALYZE indexed_term` so the planner sees the new distribution even if the fraction of changed rows falls below the automatic analysis threshold. Run [verifyIndex(db)](../archive/index.ts) and start the matching engine. A mismatched extraction fingerprint returns HTTP 503. Existing cursors need a new search. The in-place upgrade advances the previous slot too, so reverting to old code requires a compatible backup or rebuild.

For a full rebuild, apply the SQL prerequisites in step 1 first. [rebuildGeneration(db)](index.ts) refreshes the Task view under the publication lock before staging a build with a different extractor. Allow space for a second full slot. Coordinate the runtime switch at publication. Check a known system-only business status with ordinary search, `_filter` and count-only search. A fingerprint match and raw term verification alone cannot detect a stale listing or grouped count.

## Upgrading to Period/Timing date intervals and directory search (generation 8)

Generation 8 generalizes date extraction from primitive `date`/`dateTime`/`instant` values to `Period` (`start`/`end` stored as `"<start>/<end>"`, with `"<start>/"` open-ended and `"/<end>"` open-started) and `Timing` (outer-limits single spanning interval across `event[]` and `repeat.boundsPeriod`, with open upper bound for anchored repeats without `boundsPeriod` and `@present` when an unanchored `Timing` carries non-date content only). The `term_dates()` trigger materializes half-open UTC bounds (`date_low`, `date_high`, using `'-infinity'` / `'infinity'` for open ends), and non-primitive date parameters (including `Period`, `Timing`, and choice paths such as `effective[x]` / `occurrence[x]`) disable the primitive 1-year `date_low` floor optimization and sort ascending by `min(date_low)` and descending by `max(date_high)`.

R4-101 (`Organization`: `active`, `identifier`, `name`, `partof`) and R4-102 (`PractitionerRole`: `active`, `date`, `organization`, `practitioner`, `role`) also update `r4.json` (`sourceHash` and `definitions`), advancing the generation fingerprint beyond baseline R58 generation 7 (`664cd71a7219b55871b8d4b0b9dc267da4d658072756f5d22861869fb2b0e1b9`).

The stored generation fingerprint includes the parameter catalog. Recomputing a generation 7 constant against the new catalog gives a different value from the installed generation 7 fingerprint. Installing temporal SQL alone leaves the catalog and postings unchanged. Mismatched readers and writers return HTTP 503. Use the schema owner and choose one upgrade path.

1. **Full rebuild.** Use this for an unknown fingerprint, large directories or a system that must accept writes during backfill. Confirm the temporal schema and enabled `index_dates` trigger are installed. If absent, run `bun src/engine/search/temporal.ts | psql -X -1 -v ON_ERROR_STOP=1` first. [rebuildGeneration(db)](index.ts) refreshes the temporal function and Task view and stages a second slot. Allow disk space for that slot. Coordinate the runtime switch at publication and run [verifyIndex(db)](../archive/index.ts). Retire obsolete slots with `pruneGenerations` once the new slot is verified.
2. **Targeted upgrade.** [upgradeDirectory](directory.ts) requires the original reviewed generation 7 fingerprint and an installed date trigger. It applies the directory changes from generation 8, then scans the whole active slot for the generation 11 modifiers before publishing. Allow for the time and storage of both steps. Stop and drain old workers, including queued imports, seed and restore jobs. Finish or cancel other builds first. With the new code, run `await db.begin(upgradeDirectory)` under the default READ COMMITTED isolation level. The transaction blocks writers, refreshes the temporal function and reprojects every current Organization and PractitionerRole including tombstones. It checks the resulting terms against the current revisions and scopes before updating the active fingerprint and rotating the cursor stamp. A failure rolls back the transaction. A repeat on the current generation reports no changes. The previous slot retains its old fingerprint and cannot be used to serve the new runtime.

Start the matching workers, restart searches with old cursors and check known organization and role queries as both a permitted and a restricted reader. Record the slot, verification results and smoke tests for each installation. The targeted check covers the two reprojected types. Use `verifyIndex(db)` for a full audit.

## Upgrading to search modifiers (generation 11)

The three modifier changes ship together. `@ref-id:<parameter>` records a Reference’s identifier, including system-only values under `@system`. `@id-type:<parameter>` pairs a type Coding and value from the same Identifier. `@text:<parameter>` indexes concept text and Coding displays, including Identifier types. All modifier entries follow the complete generation 8 sequence. Ordinary codes, target edges, presence markers and system-only entries keep their ordinals.

Choose one path with the schema owner.

- **Generation 8 maintenance window.** Stop and drain writers and background jobs. Finish or discard any in-progress build. Use `await db.begin(upgradeModifiers)` with [the new code](modifiers.ts) under READ COMMITTED. This takes the write guard, reads live revisions of the active slot in batches of 256, computes the full extraction and appends modifier terms. The current helper also reprojects Group and DocumentReference for generation 12. It updates the fingerprint and rotates the cursor stamp atomically. There is no change to the previous slot. The helper rejects unrecognized starting fingerprints, including experimental generations 9 and 10. A repeat on the current generation does no work.
- **Full rebuild.** For other fingerprints or when concurrent edits are necessary, use [rebuildGeneration(db)](index.ts) and switch workers at publication. Older compatible maintenance helpers also fill the modifier suffix for every slot they upgrade. They refuse mismatched catalogs.

Plan for additional index and WAL space. After commit run `ANALYZE indexed_term`, then [verifyIndex(db)](../archive/index.ts) and check representative searches with authorized and restricted readers. Restart previous cursors. A failed in-place transaction leaves the original generation active. A previous slot with the old fingerprint needs its matching runtime.

## Optional Task narratives

New installations use the existing Task listing to order issue text matches. For workloads dominated by broad issue narrative searches, the [additional projection](../search/task-text.sql) places Task text alongside the modification date. See the [read and write measurements](../../../docs/engine-capacity.md#r46--issue-text-ordered-by-modification-time). It requires the tagged dated text schema above and space for its additional indexed rows. Run once as schema owner in a maintenance window. The transaction holds write locks on the extraction tables through backfill and analysis.

```sh
psql -X -1 -v ON_ERROR_STOP=1 -f src/engine/search/task-text.sql
```

The view, deferred maintenance trigger and backfill of every retained generation become visible together at commit. Readers check for the view and the dated lookup in their own snapshot. Switching to the narrative scan also switches Task lookups back to the reference implementation. The projection stays current during that switch. The role used for scoped reads has no direct access to the projection or its source view.

R53 adds scope tags to the Task projection. The same command upgrades an earlier installation by replacing its Task rows in the transaction, so allow space for the replacement rows and WAL. Readers use the new tags only when the tag function is present. Scoped lookup performance and additional write costs are documented in the [R53 trial](../../../docs/engine-capacity.md#r53--search-within-an-issue-workgroup-or-product).

## Optional reverse lookup for conversations

For trials on a database with indexed heads, stop writes and generation builds. Run the following once as owner.

```sh
psql -X -1 -v ON_ERROR_STOP=1 -f src/engine/search/communication-links.sql
```

The [migration](../search/communication-links.sql) locks the heads and terms, installs the trigger and backfills all slots in one transaction. It works with or without the separate reference edge table. A reader detects the table in its search snapshot. Older readers can keep using their existing lookup during a staged rollout.

Each local Communication.partOf occurrence has one row with the logical parent and an optional logical sender. R4 has a single sender per Communication. The slot and key identify the source head. Its scope follows the resource by foreign key. Head deletion removes its rows. An initially deferred trigger sees the final terms on insert or replacement, including when a restore writes the head and the terms in different statements. Keep the normal writer contract of replacing the head and terms together. Direct edits of individual indexed terms without touching the head will leave derived data stale.

The reader can see only active, authorized source rows. A parent reference does not confer access to the parent. The source view is reserved for the owner. As owner, compare every slot after migration or recovery. This query should return zero.

```sql
select count(*) from (
  (table public.communication_link except all table public.communication_link_terms)
  union all
  (table public.communication_link_terms except all table public.communication_link)
) differences;
```

The [R50 trial](../../../docs/engine-capacity.md#r50--reverse-search-through-comments) describes the trade-off. New databases omit this optional projection.

## R4 search catalog upgrade from generation 13 or 14 to 15

Use a trusted owner connection with the generation 15 code. Keep the source generation serving until publication. Generation 14 added terms for 14 resource types. Generation 15 indexes [Community placement references](../../../docs/community-resources.md) on Task, Group and Basic. Existing term ordinals can change. The migration uses the verified, staged rebuild described above. Allow space for another full slot, deferred cleanup and WAL. Plan for the final writer pause.

```ts
import { upgradeCatalog } from "./src/engine/generations";
import { verifyIndex } from "./src/engine/archive";

const result = await upgradeCatalog(db, {
  onBatch: ({ job, processed }) => {
    if (processed === 64 || processed % 6400 === 0) console.log(job, processed);
  },
});
if (result) await db`analyze index_head, indexed_term`;
console.log(await verifyIndex(db));
```

Pass the owner pool directly. The helper manages multiple transactions. It checks the generation 13 or 14 fingerprint under the publication lock, refuses concurrent builds or an unknown source, and returns `null` when already current. For local rehearsals with a loopback `journey_<32 hex digits>` clone, `STOKE_DEMO=1 bun scripts/engine-catalog.ts` uses `STOKE_ENGINE_REHEARSAL`.

To resume an interrupted build, use `resumeCatalog(db, job)` with the saved job identifier. The active slot must still be generation 13 or 14 and the staged slot must match the generation 15 fingerprint. A build targeting generation 14 requires its matching code. The resumed job takes a fresh identifier and verifies the full slot before publication.

Route traffic to generation 15 as soon as the slot switches. In this release both FHIR metadata endpoints check the active fingerprint with one query and return 503 on a mismatch. Older binaries may still serve their static capabilities, so confirm the active definition in PostgreSQL when draining the old pool. Restart paged searches. Check a new predicate such as `Task?responsible-unit=Organization/oo` against known visible and restricted resources. The previous slot is retained. Use code matching the previous generation for rollback as described above.

## Upgrading to repeated fields (generation 12)

From generation 11, use `await db.begin(upgradeRepetitions)` with the [schema owner helper](repetitions.ts) at READ COMMITTED. Finish or cancel other builds first. The helper scans Group and DocumentReference revisions for relevant arrays before taking the write gate. Under the gate, it skips only the exact key and version pairs known to have no such array. It verifies replacements, switches the active fingerprint and rotates the cursor stamp in one transaction. A competing index publication aborts the transition. A retry after success does no work.

Coordinate worker cutover at publication. Old workers cannot serve the new fingerprint. If many resources have these arrays, budget for reprojecting them under the gate or use the online rebuild. Earlier compatible maintenance helpers reproject both resource types in full. After publication analyze the terms, run [verifyIndex](../archive/index.ts) and check authorized and restricted searches. See the [clone rehearsal](../../../docs/engine-capacity.md#r73--search-within-a-single-repetition).

## Earlier offline upgrades through generation 15

From generation 12, use `await db.begin(upgradeContent)` with the [schema owner helper](content.ts) after draining writes and workers. This installs [the content index and key lookup](../search/content.sql) and completes the catalog upgrade in the same transaction. The older incremental helpers above also finish this step before marking a slot current. Each slot uses its own recorded revisions, including tombstones. The catalog step reprojects and verifies every head for the 17 changed types under the write gate. Earlier rehearsal times exclude this extra work. For larger databases prefer the staged `rebuildGeneration(db)` path with the required schema in place.

Analyze `indexed_term` and run [verifyIndex](../archive/index.ts) after publication. Coordinate the app and engine rollout. Refresh older browser sessions because comment navigation now sends `payload-text`. Test a restricted comment with and without its grant. After using the scan reference, restore `content.sql` alongside `indexed.sql` and `text-hits.sql`.

## Resuming a stopped catalog upgrade

Confirm the worker has stopped, address the interruption, then inspect the pending job as the database owner.

```sql
select s.job, s.active, s.building, a.definition as source, b.definition as target
from index_state s join index_build a on a.slot = s.active
join index_build b on b.slot = s.building;
```

With the same target extractor, use `await resumeCatalog(db, interruptedJob, options)` with the observed job UUID. A successful claim rotates the token under lock. A stale worker can neither publish nor clear the replacement job. An incompatible target, active slot, rollback slot or wrong source is rejected. Never infer permission to take over from elapsed time.

Staging starts after the highest committed key. Progress counts only newly scanned rows. Reconciliation still starts at the beginning, fills gaps and verifies committed terms. The final writer gate, retained previous slot and post-publication verification are unchanged. If a resumed attempt fails, inspect the pending job again before deciding whether to retry or explicitly discard it.

The staged generation 15 also appends an internal `@canonical` term for each ValueSet or CodeSystem with a URL. Its fingerprint differs from the earlier placement-only candidate. The existing lookup index narrows candidates by folded digest, then the resolver checks the exact URL, current revision, resource type, visibility and optional version. A missing, inaccessible or ambiguous reference fails before applying negation. The term does not add a public search parameter.

### Catching up an isolated generation 5 restore

Use this after a successful full readback and **before** any migration edits, interactive traffic or delivery workers. A cut consists of a backup directory and the separately trusted SHA-256 of its root manifest. Use two complete exports from the same source installation, in chronological order. The archive has no installation ID or total ordering of acknowledgements. Keep those facts in the private operator record. The final cut requires a writer fence and drained drafts. A running snapshot is useful for rehearsing and reducing the number of outstanding changes.

```ts
import { catchUpRelease5 } from "./src/engine/generations/release5";

const result = await catchUpRelease5(isolatedDb, new BinaryFiles(newObjects),
  { directory: initialArchive, digest: initialDigest },
  { directory: laterArchive, digest: laterDigest },
  servingFhirBase,
  (stage, rows) => console.log(new Date().toISOString(), stage, rows));
console.log(result.alreadyApplied, result.index, result.objects);
```

The [offline comparison](../archive/advance.ts) scans the entire destination and the later backup, including receipts and delivery state. The destination must match the earlier cut exactly or already match the later cut. The operator must keep the object directory bound to the isolated database. No delivery leases may be active there. A four-stream source needs the two empty delivery tables installed on the target. A change of archive format or an administrative scope transfer requires separate review.

A single transaction appends missing versions and refreshes changed projections. It checks the resulting portable streams against the later digests before commit. No destination edits are merged. Rewritten history, a gap, a changed receipt or an unrelated target aborts the transaction. Pending effects come from the later export, with leases reset. Bytes copied before rollback may remain unreferenced in the isolated object directory. Never reuse the directory for another database.

Retry the same pair after an interrupted response. An already applied cut still gets the history and committed index checks. Keep the destination offline after any failure, including a failure during post-commit checks. Independently back up the result and check object inventory, permissions, references, user journeys and any application state outside the portable streams before promotion. The cost of scanning all history and verifying the full index still needs measurement on a complete pair of production-sized snapshots.
