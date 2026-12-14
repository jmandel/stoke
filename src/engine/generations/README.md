# Search index generations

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

The build fills an isolated slot in key order. A second pass compares every stored term and source version against fresh extraction and repairs changed heads. The final transaction excludes writers, catches late changes by comparing current version numbers, checks counts and publishes atomically. Existing snapshots keep their original slot. The writer pause includes a head scan, outstanding updates and exact counts. Its duration depends on corpus size and concurrent traffic. Batch size limits resource count, not bytes.

- To switch back, run `rollbackGeneration(db)` with the previous runtime. It reconciles intervening writes and verifies the retained slot before publication. FHIR versions stay intact. If the previous runtime cannot read the newer bodies, the switch fails.
- A failed job leaves the active slot intact. After a process crash, inspect `select job, building from index_state`. After confirming the worker stopped, call `discardBuild(db, job)` and retry. A stale job ID cannot cancel a replacement job.
- Call `pruneGenerations(db)` off the request path to delete retired slots. It preserves active, previous and pending builds. PostgreSQL keeps old row versions visible to existing readers. Budget disk for retained builds, the in-progress copy and delayed vacuum.
- Use [archive verification](../archive/README.md) to audit the active slot or restore from authoritative versions. Run `bash scripts/engine-check.sh` for synthetic PostgreSQL tests.

## Check or disable the narrative index

As the migration owner, apply [scan.sql](../search/scan.sql) in a single transaction to switch to the reference implementation. It reads visible terms with caller privileges and parses the rendered text at query time. Apply [indexed.sql](../search/indexed.sql) in one transaction to restore the default key lookup. Both preserve query syntax, access checks and paging. No data rewrite is needed. Keep the GIN index in place while comparing.

The physical-subset test in [store.test.ts](../store.test.ts) compares both implementations, including phrase searches, grants to one issue, 100 extra invisible matches, facet counts, owner includes, pages and empty results.
