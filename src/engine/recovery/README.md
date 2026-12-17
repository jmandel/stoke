# Recover a complete Stoke engine workspace

Use this path for an operator backup. Both database connections must be trusted maintenance connections. The backup contains all scopes, private membership and policy records, every revision, registration identities and historical files. Use private directories under trusted parents. Keep the backup and its authenticated manifest outside the web server.

```ts
import { backupWorkspace, recoverWorkspace } from "./index";
import { initialize } from "../store";
import { installEvents } from "../events";
import { verifyIndex } from "../archive";

const saved = await backupWorkspace(liveDb, newBackupDirectory);

// Retain saved.digest in a trusted release record separate from this backup.
// At recovery time, get expectedDigest from that record.
// In an isolated destination, with workers and clients stopped
await initialize(emptyDb);
await installEvents(emptyDb);
const restored = await recoverWorkspace(emptyDb, newBackupDirectory, expectedDigest);
await verifyIndex(emptyDb);
```

## Completion and integrity

The operator backup captures the [database](../archive/README.md) at a single repeatable-read snapshot. Each retained Binary version carries its bytes in the revision stream, including versions preceding a deletion. No object directory is needed. If the database still references external files, follow the [legacy storage upgrade](../blobs/README.md#upgrade-a-file-backed-installation) first. A new write after the snapshot belongs to a future backup.

The root `manifest.json` is the completion marker. A directory containing only `database/manifest.json` is incomplete. Retry an interrupted backup into a fresh directory. The root manifest is synced and renamed into place after the rest of the backup. It records SHA-256 checks for the following components.

- The database manifest covers the individual NDJSON files.
- `definitions.json` captures the compiled R4 wire schema and code tables, pinned core search definitions, Stoke SearchParameters, FHIRPath version and extraction generation. Workspace forms and policies remain in the versioned database. Keep the matching application build separately. Restore refuses a different definition package.
- The legacy object inventory must have a zero count, zero bytes and the SHA-256 of the empty string. The revision checksum covers uploaded bytes.

Use `recoverWorkspace` for a whole installation. It requires the root digest from the intended recovery point and refuses a selected-scope export, even if that export is internally consistent. The lower-level `restore` also accepts those exports. Reading the expected digest from the copy being restored defeats the check against an older, valid backup.

These checks detect corruption. Authenticate the root manifest independently before transferring trust to a backup. Database import is atomic. Retry with the same intact backup or discard that destination. Provision service credentials, database roles and worker endpoints separately.

## Restart delivery safely

An event-enabled snapshot carries registrations and outstanding deliveries. An empty target registry prevents unplanned fanout. Restoring the outbox before the registrations preserves acknowledgements and suppressions as of the snapshot. Pending leases are released and attempts retained. A recipient may already have seen a notice delivered after the snapshot. Deduplicate by the stable notice ID.

Fence the old writers and workers before activating a restored workspace. Compare restored registrations with current trusted subscriptions and refresh identity and access evidence before starting delivery. Remove obsolete registrations and reauthorize every pending send through [deliverOne](../events/README.md). Reconcile downstream state against the restored snapshot for changes beyond the recovery point.

`bash scripts/engine-check.sh` exercises these paths on synthetic data, including mixed scopes, missing objects, damaged definitions, interrupted delivery records, and changed access at restart.

## Move a workgroup to a fresh installation

Use the lower-level archive API for a narrower export. Authenticate the database manifest digest before restoring it into a fresh, initialized database. A trusted operator supplies the verified principal and exact ownership scopes.

```ts
import { exportScopes, restore } from "../archive";
const manifest = await exportScopes(liveDb, newBackupDirectory, {
  principal,
  scopes: ["panel"],
});
console.log(manifest.selection);
await restore(emptyDb, newBackupDirectory, expectedDatabaseManifestDigest);
```

Access is evaluated at the snapshot. The principal must have full read access to every requested scope. Delegations and the authority scope are excluded. Explicitly selecting `public` includes the entire public collection. A workgroup field on a shared tracker does not confer ownership.

Each selected resource travels with its revisions, deletion markers and stored Binary objects. The selection records policy roots and policy revision digests. Configure fresh access rules before serving restricted data. Authority records, retry receipts and delivery queues stay behind.

The omission counts group unresolved relative references by source element across all versions. They include deleted targets and missing version pins. References already present in authorized content remain verbatim. Review that content before sharing the archive. Counts do not cover canonical URLs, Markdown or external links.
