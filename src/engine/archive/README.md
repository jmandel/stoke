# Portable native engine archives

For a complete workspace use the [operator backup](../recovery/README.md). This lower-level API handles database rows alone.

Use these functions only in a trusted offline process with the schema owner connection. The `backup` archive includes every scope, all FHIR versions, and internal retry and delivery information. Treat it as confidential. The snapshot fails if row security would silently filter results.

```ts
import { backup, restore, verifyIndex, reindex } from "./src/engine/archive";
import { initialize } from "./src/engine/store";

const manifest = await backup(source, newDirectory);
await initialize(freshDatabase);
const result = await restore(freshDatabase, newDirectory);
console.log(manifest.files.revision.rows, result.index);
await verifyIndex(freshDatabase);
```

The caller supplies Bun SQL connections. The destination database needs the same schema and the existing engine_reader role. Backup creates an exclusive private directory under an existing trusted parent. It streams one read-only, repeatable-read snapshot in batches of 64 rows. A missing manifest means the backup did not finish. Retry into a new directory.

## Database formats

Each UTF-8 file has one JSON record per line including a final newline for nonempty files. The manifest records the extraction generation, byte counts, row counts and SHA-256 digests of each file. Authenticate the manifest separately before trusting a transferred archive. The checksums detect accidental damage. They do not authenticate the source.

| File | Contents |
| --- | --- |
| resource.ndjson | Logical key, type, access scope, current version and deletion flag |
| revision.ndjson | Key, version, UTC timestamp with six fractional digits, and the exact stored FHIR JSON text as a string. A null body records deletion |
| receipt.ndjson | Idempotency keys, request digests and exact response text |
| outbox.ndjson | Retained event keys and versions |
| event_consumer.ndjson | Registered consumer identities, actors and kinds in v2 |
| event_delivery.ndjson | Outstanding consumer, key, version and attempt count in v2 |

The writer orders both resource and revision files by ASCII key using PostgreSQL C collation. Revisions for the same key are in version order. Retain that order when transferring the archive. Restore reads matching ranges of both files, resolves each revision's owner from the resource page and projects the current version. It checks each file's hash and count, including the final partial page. Out-of-order resource keys and revisions outside the current owner range abort the restore.

The archive uses `stoke-engine-v1` without the event schema and `stoke-engine-v2` when events are installed. For v2 run `installEvents(freshDatabase)` from [events](../events/README.md) before restore. Keep the registry empty. The restored queue preserves only unacknowledged deliveries and discards old leases.

Read the inner FHIR JSON with the [wire codec](../wire/README.md). This is a native history archive. Generic FHIR bulk import would assign new versions. The native app stores each Binary version inline. Its bytes travel in the resource. Database-only backup and restore refuse unresolved [legacy external objects](../blobs/README.md#upgrade-a-file-backed-installation). Application secrets, database roles, schema installation and transient cursors are outside this format. Keep consumers offline until the restored outbox is safe to resume.

## Verification and recovery

Restore accepts an empty initialized database only. It validates record shape, FHIR revision identity and structure, current pointers, deletion state, checksums and foreign keys. A failed restore rolls back the transaction. It rebuilds terms from the current nondeleted resources using the installed extraction generation. Compare the returned source manifest generation to the resulting index generation when migrating definitions.

`verifyIndex(db)` compares every term including owner key, ordinal, code, value and system against a fresh extraction under one snapshot. `reindex(db)` builds and verifies a [new generation](../generations/README.md) beside the active one. The final switch holds writers while it reconciles late changes and checks counts. Both report the number of resource heads including tombstones, term count and extraction generation. This checks database drift. Use independent search fixtures to catch extractor mistakes.

Run `bash scripts/engine-check.sh` to exercise the restore drill in disposable PostgreSQL. It compares a second export byte for byte via digests, checks protected searches, retries a decision, detects a changed term and demonstrates rollback after corruption.

For selected ownership scopes, use [workgroup export](../recovery/README.md#move-a-workgroup-to-a-fresh-installation). Its database step requires active row security and checks references in batches of 64 revisions.

### Large offline restores

The restore holds exclusive destination table locks through data import, extraction and the first verification. It keeps the original transaction open while flushing deferred foreign keys and derived listings every 1,024 heads, once each range's revisions and terms are complete. A later checksum failure rolls back the entire database import. These flushes provide no restart point.

File reads use up to 64 records per page and flush a partially filled page after crossing 2 MiB of encoded records. One large record may exceed that size. The extractor still holds the current bodies and terms of up to 64 resources, and object backup retains a digest per distinct external Binary. Budget for the largest records, index build work, WAL and temporary space. The optional final progress argument to `restore` is a synchronous function of stage and cumulative rows. Progress inside the transaction does not indicate commitment.

PostgreSQL can retain an empty table's sequential scan plan throughout the restore transaction. This is particularly expensive for a per-key trigger that deletes a previous listing before inserting the current one. After a flush, the importer checks transaction-local insert counts and runs `ANALYZE` once per known table when it reaches 512 inserts. This lets each listing acquire statistics as its resource types arrive. Use the default PostgreSQL statistics collection for bulk restores. Neither the transaction boundary nor the final verification depends on those statistics. See [the Woodear rehearsal](../../../docs/engine-capacity.md#r105--woodear-generation-5-backup).

### Building the exact-match index after the load

The [generation 5 upgrade](../generations/release5.ts) requests `bulk-exact` on its fresh, offline target. The regular restore, online generation switch and later catch-up keep their existing behavior. Resource keys arrive in order, but their folded value digests scatter inserts across the `exact_term` B-tree. The upgrade builds that secondary index once after the deferred triggers finish and before analysis and verification. The primary key, constraints, per-key lookup, partial indexes, listing triggers and access policies remain in place.

The transaction only drops the standard, valid index on `public.indexed_term`. A different definition, comment, explicit tablespace, storage options, replication identity or clustering designation keeps the existing index in use. The upgrade checks the rebuilt definition before proceeding. A later failure rolls back both the catalog change and the data. Budget for a sequential scan and temporary sort files. The final import count still precedes the index build and verification. Wait for a successful restore and independent readback.

For a controlled comparison use a self-contained database archive with no external objects and the independently recorded SHA-256 of its database manifest. These commands start separate PostgreSQL 16 instances with 32 MiB shared buffers and memory-backed storage. Each run checks the expected index replacement, catalog equality and the usual complete projection comparison. The timing covers restore through commit. The block counters cover indexes on `indexed_term`. Reads into PostgreSQL buffers can be served by the operating system cache. WAL is measured across the disposable instance. Keep the archive small enough for the database, WAL and scratch files to fit in memory.

```sh
bash scripts/engine-check.sh --restore-bench "$ARCHIVE" "$SHA" bulk-exact
bash scripts/engine-check.sh --restore-bench "$ARCHIVE" "$SHA" incremental
```

See [the measured comparison](../../../docs/engine-capacity.md#r116--building-the-exact-match-index-after-the-load).
