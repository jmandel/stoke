// Restore one staged preview into a newly created local PostgreSQL database.
// No serving database name, site archive or application session is accepted.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkSpaceHistory } from "../src/engine/access/space-history";
import { restore } from "../src/engine/archive";
import { backupWorkspace } from "../src/engine/recovery";
import { checkStoredReferences } from "../src/engine/commit";
import { installEvents } from "../src/engine/events";
import { generation } from "../src/engine/metadata";
import { initialize } from "../src/engine/store";
import { digest, records } from "./community-resources";
import { privateParent } from "./engine-preview-stage";

async function audit(db: SQL, scopeKeys: Map<string, string[]>, base: string) {
  // Use the same ownership guard as the full public history audit. Include
  // version-specific owners of old responses, comments and Provenance.
  const loader = readFileSync(join(import.meta.dir, "engine-public-load.sql"), "utf8");
  const views = /\\if :\{\?audit_only\}\n([\s\S]*?)\\else/.exec(loader);
  const guard = /do \$guard\$[\s\S]*?drop view release_batch, release_input;/.exec(loader);
  assert(views && guard, "Expected public history audit");
  await db.begin(async tx => {
    await tx`set local row_security=off`;
    // Avoid parallel hash joins exhausting a stock container's 64 MiB /dev/shm.
    await tx`set local max_parallel_workers_per_gather=0`;
    await tx.unsafe(views[1] + guard[0]).simple();
    for (const [scope, keys] of scopeKeys) await checkStoredReferences(tx, keys, scope, base);
  });
  await checkSpaceHistory(db, base);
}

export async function buildPreview(adminUrl: string, dir: string, pin: string, base: string, backup?: string,
  log: (stage: string, value: string | number) => void = () => {},
  parallel?: { container: string; workers: number }) {
  const url = new URL(adminUrl);
  assert(["postgres:", "postgresql:"].includes(url.protocol) && url.hostname === "127.0.0.1" &&
    url.pathname === "/postgres" && !url.search && !url.hash, "Expected a local isolated admin connection");
  assert(/^https?:\/\/[^/?#]+\/fhir$/.test(base));
  if (backup) privateParent(backup);
  const file = join(dir, "preview.json");
  assert.equal(digest(file), pin, "Changed preview receipt");
  const input = JSON.parse(readFileSync(file, "utf8"));
  assert(input.generation === generation && /^[a-f0-9]{64}$/.test(input.database));
  assert.equal(digest(join(import.meta.dir, "engine-public-load.sql")), input.loader, "Changed public audit");
  const keys = new Map<string, string[]>();
  const refs = join(dir, "references.ndjson");
  for (const { scope, key } of records(refs)) {
    if (!keys.has(scope)) keys.set(scope, []);
    keys.get(scope)!.push(key);
  }
  assert.equal(digest(refs), input.references, "Changed reference checklist");
  const archive = join(dir, "database");
  assert.equal(digest(join(archive, "manifest.json")), input.database, "Changed candidate");
  const name = "journey_" + randomUUID().replaceAll("-", "");
  const admin = new SQL(url.href, { max: 1 });
  try {
    const [role] = await admin`select 1 from pg_roles where rolname='engine_reader' and not rolcanlogin`;
    assert(role, "Provision engine_reader nologin before building");
    await admin`create database ${admin(name)} template template0 encoding 'UTF8'`;
    log("created", name);
  } finally {
    await admin.close();
  }
  url.pathname = "/" + name;
  const db = new SQL({ url: url.href, max: 1, idleTimeout: 0 });
  let complete = false;
  try {
    await initialize(db);
    await installEvents(db);
    const { index, manifest } = parallel
      ? await (await import("./engine-restore-copy")).loadCleanArchive(
        db, url, parallel.container, archive, input.database, parallel.workers, "parallel", log)
      : await restore(db, archive, input.database, undefined, (stage, count) => {
        if (!(count % 32768)) log(stage, count);
      }, "bulk-exact");
    assert.equal(index.heads, input.heads);
    assert.equal(manifest.files.revision.rows, input.versions);
    log("audit", index.heads);
    await audit(db, keys, base);
    let saved: string | undefined;
    if (backup) {
      log("backup", index.heads);
      const result = await backupWorkspace(db, backup);
      assert.equal(result.objects, 0);
      assert.deepEqual(result.manifest, manifest, "Re-export differs from preview");
      saved = result.digest;
    }
    complete = true;
    return { database: name, ...index, versions: input.versions, scopes: keys.size, backup: saved };
  } finally {
    await db.close();
    // Only this invocation's randomly named, freshly created database can
    // contain partial COPY commits. Never leave it as a usable candidate.
    if (parallel && !complete) {
      const cleanup = new SQL(adminUrl, { max: 1 });
      try {
        await cleanup`drop database ${cleanup(name)} with (force)`;
      } finally {
        await cleanup.close();
      }
    }
  }
}

if (import.meta.main) {
  process.umask(0o077);
  let step = "inputs";
  try {
    const args = process.argv.slice(2);
    const parallel = args[0] === "--parallel" ? {
      container: args[1], workers: Number(args[2])
    } : undefined;
    if (parallel) {
      assert(/^[a-f0-9]{64}$/.test(parallel.container) && /^[1-8]$/.test(args[2]));
      args.splice(0, 3);
    }
    const [dir, pin, base, backup, ...extra] = args;
    assert(base && !extra.length);
    console.log(JSON.stringify(await buildPreview(process.env.STOKE_PREVIEW_ADMIN!, dir, pin, base, backup,
      (stage, value) => {
        step = stage;
        console.error(JSON.stringify({ at: new Date(), stage, value }));
      }, parallel)));
  } catch {
    console.error("Fresh preview build failed during " + step + ". Do not use this candidate.");
    process.exitCode = 1;
  }
}
