import { collectionGeneration } from "./collections";
// Offline migration of the shipped generation-5 release into a new database.
// The package and schema differ from the other generation-5 variant. Never
// relabel its slot, its operator backup, or its old projections as current.
import type { SQL, TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { restore, verifyIndex, type RestoreProgress } from "../archive";
import { advance } from "../archive/advance";
import { BinaryFiles } from "../blobs";
import { generation } from "../metadata";
import { checkSpaceHistory } from "../access/space-history";

export const release5 = "9edfaecec600b5097fac363fb8a4b1b8528628b7ed0caf0f9224391e2dee3dba";
const packageDigest = "1626229807136f0d6397636ce6c18e5b305bd2d9c9e2ed88882998ff1502636e";
const target = collectionGeneration;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Trusted operator only. Keep the shipped schema exporter and definitions,
// but use the corrected NDJSON reader when collecting historical attachments.
export async function backupRelease5(
  db: SQL, source: BinaryFiles, directory: string,
  release: {
    backup: typeof import("../archive").backup;
    finish: (...args: Parameters<typeof import("../recovery/manifest").finish>) => Promise<void | string>;
  }
) {
  await mkdir(directory, { mode: 0o700 });
  const snapshot = join(directory, "database");
  const manifest = await release.backup(db, snapshot);
  if (manifest.generation !== release5 || "selection" in manifest)
    throw Error("Expected a full generation 5 release backup");
  const objects = await source.copyArchiveObjects(snapshot, new BinaryFiles(join(directory, "objects")));
  await release.finish(directory, objects);
  const root = await readFile(join(directory, "manifest.json"));
  if (JSON.parse(root.toString("utf8")).definitions !== packageDigest)
    throw Error("Expected the generation 5 release definition package");
  return { manifest, objects: objects.count, digest: sha(root) };
}

async function openRelease5(directory: string, expectedManifest: string, servingBase: string) {
  if (generation !== target) throw Error("This release migration targets generation 18");
  const base = URL.parse(servingBase);
  if (!base || !["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw Error("Supply the serving FHIR base for history checks");
  const root = await readFile(join(directory, "manifest.json"));
  if (sha(root) !== expectedManifest) throw Error("Workspace manifest checksum mismatch");
  const manifest = JSON.parse(root.toString("utf8"));
  if (manifest.format !== "stoke-workspace-backup-v1" || !manifest.objects ||
      manifest.definitions !== packageDigest || sha(await readFile(join(directory, "definitions.json"))) !== packageDigest)
    throw Error("Expected the generation 5 release definition package");
  const snapshot = join(directory, "database");
  const bytes = await readFile(join(snapshot, "manifest.json"));
  if (sha(bytes) !== manifest.database) throw Error("Database manifest checksum mismatch");
  const source = JSON.parse(bytes.toString("utf8"));
  if (source.generation !== release5 || "selection" in source)
    throw Error("Expected a full generation 5 release backup");
  async function copy(tx: TransactionSQL, destination: BinaryFiles, progress?: RestoreProgress) {
    progress?.("objects", 0);
    await destination.protect(tx);
    const objects = await new BinaryFiles(join(directory, "objects")).copyArchiveObjects(snapshot, destination);
    if (objects.count !== manifest.objects.count || objects.bytes !== manifest.objects.bytes ||
        objects.sha256 !== manifest.objects.sha256) throw Error("Binary inventory checksum mismatch");
  }
  return { snapshot, source, manifest, copy };
}

// Use a separately authenticated manifest digest and an empty isolated
// destination. A failure after import leaves the destination offline.
export async function restoreRelease5(
  db: SQL, destination: BinaryFiles, directory: string, expectedManifest: string, servingBase: string,
  progress?: RestoreProgress
) {
  const { snapshot, manifest, copy } = await openRelease5(directory, expectedManifest, servingBase);
  const restored = await restore(db, snapshot, manifest.database, async tx => {
    const [state] = await tx`select b.definition,s.previous,s.building,exists(select from resource) as populated
      from index_state s join index_build b on b.slot=s.active for update of s`;
    if (!state || state.definition !== target || state.previous || state.building || state.populated)
      throw Error("Use a fresh empty generation 18 destination");
    await copy(tx, destination, progress);
  }, progress, "bulk-exact");
  progress?.("space-history", 0);
  await checkSpaceHistory(db, servingBase);
  const checked = await verifyIndex(db, progress);
  if (checked.heads !== restored.index.heads || checked.terms !== restored.index.terms)
    throw Error("Post-restore verification disagrees with publication");
  return { ...restored, objects: manifest.objects.count };
}

type Cut = { directory: string; digest: string };

// Apply a later authenticated export from the same fenced installation.
// Keep the target offline until the independent readback has succeeded.
export async function catchUpRelease5(
  db: SQL, destination: BinaryFiles, previous: Cut, next: Cut, servingBase: string, progress?: RestoreProgress
) {
  const before = await openRelease5(previous.directory, previous.digest, servingBase);
  const after = await openRelease5(next.directory, next.digest, servingBase);
  const result = await advance(db, before.source, after.snapshot, after.source,
    tx => after.copy(tx, destination, progress), progress);
  progress?.("space-history", 0);
  await checkSpaceHistory(db, servingBase);
  const checked = await verifyIndex(db, progress);
  return { ...result, index: checked, objects: after.manifest.objects.count };
}
