import type { SQL, TransactionSQL } from "bun";
import {
  mkdir,
  opendir,
  readlink,
  readdir,
  symlink,
  lstat,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { pointer } from "./pointer";
import { parseResource } from "../wire";

// One live object directory per database. The UUID belongs to this installation,
// never to a portable archive. An unbound populated directory may be a backup.
async function binding(tx: TransactionSQL, root: string, create: boolean) {
  const [{ id }] = await tx`select id::text from binary_store`;
  const file = join(root, ".database");
  try {
    if ((await readlink(file)) === id) return;
    throw Error("Binary store belongs to another database");
  } catch (e: any) {
    if (!create || e.code !== "ENOENT") throw e;
  }
  if (create) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await readdir(root)).length) {
      try {
        await symlink(id, file); // publish a complete marker atomically
      } catch (e: any) {
        if (e.code !== "EEXIST") throw e;
      }
    }
  }
  if ((await readlink(file)) !== id)
    throw Error("Binary store belongs to another database");
}

// Shared through commit or rollback. Reusing old bytes has exactly the same
// race with collection as publishing new bytes, regardless of file timestamps.
export async function protect(tx: TransactionSQL, root: string) {
  await tx`select pg_advisory_xact_lock_shared(1937010543,1)`;
  await binding(tx, root, true);
}

export async function collect(db: SQL, root: string, graceMs: number) {
  if (!Number.isSafeInteger(graceMs) || graceMs <= 0)
    throw Error("Invalid grace period");
  return db.begin("isolation level read committed", async (tx) => {
    await tx`set local row_security=off`;
    const [{ locked }] =
      await tx`select pg_try_advisory_xact_lock(1937010543,1) as locked`;
    if (!locked) return { busy: true, removed: 0, bytes: 0 };
    await binding(tx, root, false);
    const cutoff = Date.now() - graceMs;
    const live = new Set<string>();
    // Take the statement snapshot AFTER acquiring the lock. RLS must never
    // turn a private file into an apparent orphan.
    await tx`declare binary_scan no scroll cursor for select body from revision where key like 'Binary/%' and body is not null`;
    while (true) {
      const batch = await tx`fetch forward 128 from binary_scan`;
      if (!batch.length) break;
      for (const row of batch) {
        const hash = pointer(parseResource(row.body));
        if (hash) live.add(hash);
      }
    }
    let removed = 0,
      bytes = 0;
    for await (const entry of await opendir(root)) {
      if (
        !entry.isFile() ||
        !/^(?:[0-9a-f]{64}|\.stage-[0-9a-f-]{36})$/.test(entry.name) ||
        live.has(entry.name)
      )
        continue;
      const path = join(root, entry.name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
      await unlink(path);
      removed++;
      bytes += stat.size;
    }
    return { busy: false, removed, bytes };
  });
}
