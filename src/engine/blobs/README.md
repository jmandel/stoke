# Immutable Binary storage

The native application stores each uploaded file as base64 in the corresponding FHIR `Binary.data` in PostgreSQL `revision.body`. Bytes, security context, access scope and version commit together. The app needs no object directory. A current database dump contains older versions and uploads that were later deleted. [Workspace recovery](../recovery/README.md) also preserves these bytes. Treat dumps and historical backups as sensitive.

Uploads still have the application's size and rate limits. Receipts omit the bytes. Native downloads and FHIR reads authorize the requested version before sending it. Historical versions consume database and backup space even when the file is no longer current. Base64 adds about one third to the uncompressed size and repeated uploads are stored separately.

## Upgrade a file-backed installation

1. Stop old application workers, writers and object collection. Retain a complete verified backup of the old database and its objects. Finish any old-release restore and catch-up before changing the storage representation.
2. Point `STOKE_ENGINE_REHEARSAL` at the offline target using a trusted maintenance connection and `STOKE_ENGINE_OBJECTS` at its absolute private legacy object directory. Run from the matching package.

   ```sh
   bun --no-env-file scripts/engine-inline-binaries.ts --apply
   ```

3. The conversion reads every retained Binary revision, verifies the SHA-256 digest of each referenced file and replaces only the internal pointer with the original bytes in one transaction. It reports revisions converted and decoded bytes. A missing or damaged file aborts the whole transaction. Repair the input and rerun. Already-inline entries and tombstones stay intact. Versions, record times, scopes and delivery state are unchanged. Budget database space and WAL for the conversion.
4. Take a new workspace backup and restore it separately without objects. Compare authorized current and historical downloads and test a denied request. The native launcher refuses to start with unresolved external history. Remove `STOKE_ENGINE_OBJECTS` from the service after migration. Retain the old backup with all its original objects under the site's retention policy.

## Legacy file-backed tools

For a backup taken before migration, use the matching release and configure the same private object directory in trusted legacy readers and writers.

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
