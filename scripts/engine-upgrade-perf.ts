// Idempotent Zero-Downtime Gen-20 performance schema/index upgrade for Woodear and stoke.exe.xyz PG16 clusters:
//  - Zero-downtime covering outline_by_space (slot, system, key) INCLUDE (scope, value) via CONCURRENTLY build-swap-drop
//  - Partial resource_scope_nonpublic on resource (scope, key) WHERE scope <> 'public' AND NOT deleted (CONCURRENTLY)
//  - Covering task_all_modified & task_all_updated (CONCURRENTLY) + batched task_listing.updated_at backfill & view/trigger refresh
//  - Drops dead/unused indexes concurrently (resource_owner_task_owner, task_facet_values, task_facet_overflow)
//  - Guards all metadata DDL with SET LOCAL lock_timeout + bounded retries (never queues ACCESS EXCLUSIVE behind live traffic)
//  - Compacts task_count_delta via fold_task_counts() and runs ANALYZE across core & derived tables
//
// Usage:
//   STOKE_ENGINE_DSN=postgres://... bun scripts/engine-upgrade-perf.ts --check
//   STOKE_ENGINE_DSN=postgres://... bun scripts/engine-upgrade-perf.ts --install [--batch-size 5000] [--lock-timeout-ms 2000] [--yield-ms 10]
import assert from "node:assert/strict";
import { SQL } from "bun";
import { checkPerfUpgrade, upgradePerfOnline } from "../src/engine/generations/perf";
import { DEFAULT_BATCH_SIZE, DEFAULT_LOCK_TIMEOUT_MS, DEFAULT_YIELD_MS } from "../src/engine/generations/online";

const args = process.argv.slice(2);
let mode: "--check" | "--install" | undefined;
let batchSize = DEFAULT_BATCH_SIZE;
let lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS;
let yieldMs = DEFAULT_YIELD_MS;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--check" || a === "--install") {
    assert(!mode, "Specify only one of --check or --install");
    mode = a;
  } else if (a === "--batch-size") {
    batchSize = Number(args[++i]);
    assert(Number.isInteger(batchSize) && batchSize >= 1, "--batch-size must be a positive integer");
  } else if (a === "--lock-timeout-ms") {
    lockTimeoutMs = Number(args[++i]);
    assert(Number.isInteger(lockTimeoutMs) && lockTimeoutMs >= 10, "--lock-timeout-ms must be >= 10");
  } else if (a === "--yield-ms") {
    yieldMs = Number(args[++i]);
    assert(Number.isInteger(yieldMs) && yieldMs >= 0, "--yield-ms must be >= 0");
  } else {
    assert.fail("Usage: bun scripts/engine-upgrade-perf.ts --check | --install [--batch-size N] [--lock-timeout-ms N] [--yield-ms N]");
  }
}

const dsn = process.env.STOKE_ENGINE_DSN || process.env.STOKE_ENGINE_REHEARSAL;
assert(dsn, "Expected STOKE_ENGINE_DSN or STOKE_ENGINE_REHEARSAL");
const url = new URL(dsn);
assert(
  ["postgres:", "postgresql:"].includes(url.protocol) && Boolean(mode),
  "Usage: bun scripts/engine-upgrade-perf.ts --check | --install [--batch-size N] [--lock-timeout-ms N] [--yield-ms N]",
);

const db = new SQL(url.href, { max: 2, idleTimeout: 0 });
try {
  const result =
    mode === "--install"
      ? await upgradePerfOnline(db, { batchSize, lockTimeoutMs, yieldMs })
      : await checkPerfUpgrade(db);
  console.log(JSON.stringify(result, null, 2));
} finally {
  await db.close();
}
