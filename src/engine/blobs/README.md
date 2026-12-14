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

The host must authorize upload ownership and choose the immutable scope. Trusted fixture loaders can explicitly stage resources with `files.stage`. The store buffers individual objects and returned pages in memory. Use application upload and page limits. Unreferenced objects after failures are retained. Offline garbage collection remains future work.
