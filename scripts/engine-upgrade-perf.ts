// Idempotent Gen-20 performance schema/index upgrade for Woodear and stoke.exe.xyz PG16 clusters:
//  - Covering outline_by_space (slot, system, key) INCLUDE (scope, value)
//  - Partial resource_scope_nonpublic on resource (scope, key) WHERE scope <> 'public' AND NOT deleted
//  - Covering task_all_modified & task_all_updated (+ task_listing.updated_at backfill & view/trigger refresh)
//  - Drops dead/unused indexes (resource_owner_task_owner, task_facet_values, task_facet_overflow)
//  - Compacts task_count_delta via fold_task_counts() and runs ANALYZE across core & derived tables
//
// Usage:
//   STOKE_ENGINE_DSN=postgres://... bun scripts/engine-upgrade-perf.ts --check
//   STOKE_ENGINE_DSN=postgres://... bun scripts/engine-upgrade-perf.ts --install
import assert from "node:assert/strict";
import { SQL } from "bun";
import { upgradePerf } from "../src/engine/generations/perf";

const [mode, ...extra] = process.argv.slice(2);
const dsn = process.env.STOKE_ENGINE_DSN || process.env.STOKE_ENGINE_REHEARSAL;
assert(dsn, "Expected STOKE_ENGINE_DSN or STOKE_ENGINE_REHEARSAL");
const url = new URL(dsn);
assert(
  ["postgres:", "postgresql:"].includes(url.protocol) &&
    !extra.length &&
    (mode === "--check" || mode === "--install"),
  "Usage: bun scripts/engine-upgrade-perf.ts --check | --install",
);

const db = new SQL(url.href, { max: 1, idleTimeout: 0 });
try {
  const result =
    mode === "--install"
      ? await db.begin((tx) => upgradePerf(tx, true))
      : await db.begin("isolation level repeatable read read only", (tx) => upgradePerf(tx, false));
  console.log(JSON.stringify(result, null, 2));
} finally {
  await db.close();
}
