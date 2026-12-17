// Top-level backups retain the authenticated definition package and database
// manifest. Binary bytes travel with their version. The v1 object inventory
// stays empty, so recovery needs no source or destination object directory.
import type { SQL } from "bun";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { backup, restore } from "../archive";
import { finish, verify } from "./manifest";

const empty = { count: 0, bytes: 0, sha256: createHash("sha256").digest("hex") };

export async function backupWorkspace(db: SQL, directory: string) {
  await mkdir(directory, { mode: 0o700 });
  const manifest = await backup(db, join(directory, "database"));
  const digest = await finish(directory, empty);
  return { manifest, digest, objects: 0 };
}

export async function recoverWorkspace(db: SQL, directory: string, digest: string) {
  const { database, objects } = await verify(directory, { digest });
  if (objects.count !== 0 || objects.bytes !== 0 || objects.sha256 !== empty.sha256)
    throw Error("Expected a workspace without external Binary objects");
  const restored = await restore(db, join(directory, "database"), database, undefined, undefined, "bulk-exact");
  return { ...restored, objects: 0 };
}
