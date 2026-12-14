# Immutable Binary storage

Configure the same private object directory in trusted readers and writers.

```ts
const files = new BinaryFiles(directory)
const engine = new Engine(db, base, files)
await transaction(db, { ...writer, files }, authorizedBundle)
const resource = await engine.read(source, "Binary/file/_history/1")
await files.backup(db, archive)
await new BinaryFiles(newDirectory).restore(emptyDb, archive)
```

Before committing a transaction, the engine stages decoded bytes under their SHA-256 digest. It writes and syncs a temporary file, then publishes with a non-replacing hard link. Existing objects must pass digest verification. A staged revision retains FHIR metadata and an internal data extension. Binary receipts omit the bytes and storage reference. Authenticated reads check the requested version under row security before loading and verifying bytes. Use `Accept: application/fhir+json` for the reconstructed resource. Native downloads show only recognized raster image formats inline.

Follow the [operator recovery procedure](../recovery/README.md) for backup completion, definition verification and restarting consumers. The database subdirectory alone omits external objects. The archive contains every digest referenced by a retained Binary revision at the database snapshot, including versions preceding a deletion. A restore checks and stages the objects before importing rows. Archives and object directories are trusted service data and must never be served as static files.

The host must authorize upload ownership and choose the immutable scope. Trusted fixture loaders can explicitly stage resources with `files.stage`. The store buffers individual objects and returned pages in memory. Use application upload and page limits.

## Collect abandoned uploads

Give each database its own initially empty object directory. The first transaction with an external Binary or a restore binds it to the installation UUID using a private `.database` symlink. Only the link text is read. Keep this marker in place. Portable backups use separate directories and a restore creates a new binding.

Call `await files.collect(ownerDb, graceMs)` from trusted maintenance with a positive retention interval in milliseconds. The collector returns `{busy, removed, bytes}`. It skips a run if a protected transaction holds the shared advisory lock. Otherwise it takes the exclusive lock, requires full visibility of revision history and keeps every referenced digest, including superseded and deleted versions. It deletes only old unreferenced digest files and abandoned staging files. The lock delays new Binary uploads for the scan. Allow memory for one digest per distinct retained object.

Use a maintenance window. Keep raw fixture loading, filesystem copies and database replacement offline during collection. Calling `stage` directly bypasses transaction protection. Never share the live directory between database clones.
