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

The archive uses `stoke-engine-v1` without the event schema and `stoke-engine-v2` when events are installed. For v2 run `installEvents(freshDatabase)` from [events](../events/README.md) before restore. Keep the registry empty. The restored queue preserves only unacknowledged deliveries and discards old leases.

Read the inner FHIR JSON with the [wire codec](../wire/README.md). This is a native history archive. Generic FHIR bulk import would assign new versions. Inline Binary data travels in the resource. External object storage, application secrets, database roles, schema installation and transient cursors are outside this format. Keep consumers offline until the restored outbox is safe to resume.

## Verification and recovery

Restore accepts an empty initialized database only. It validates record shape, FHIR revision identity and structure, current pointers, deletion state, checksums and foreign keys. A failed restore rolls back the transaction. It rebuilds terms from the current nondeleted resources using the installed extraction generation. Compare the returned source manifest generation to the resulting index generation when migrating definitions.

`verifyIndex(db)` compares every term including owner key, ordinal, code, value and system against a fresh extraction under one snapshot. `reindex(db)` builds and verifies a [new generation](../generations/README.md) beside the active one. The final switch holds writers while it reconciles late changes and checks counts. Both report the number of resource heads including tombstones, term count and extraction generation. This checks database drift. Use independent search fixtures to catch extractor mistakes.

Run `bash scripts/engine-check.sh` to exercise the restore drill in disposable PostgreSQL. It compares a second export byte for byte via digests, checks protected searches, retries a decision, detects a changed term and demonstrates rollback after corruption.

For selected ownership scopes, use [workgroup export](../recovery/README.md#move-a-workgroup-to-a-fresh-installation). Its database step requires active row security and checks references in batches of 64 revisions.
