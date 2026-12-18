// Direct build-host Whova SQLite -> native PostgreSQL FHIR R4 importer.
// Reads whova.db read-only and applies config-driven site redaction from
// deploy/ingestion.json (src/port/sitePolicy.ts) directly in memory — zero .zst bundles.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";
import { assertSiteName, resolveIngestionPaths } from "../src/port/sitePolicy";
import { planWhovaImport } from "./whova/plan";
import { importWhova } from "./whova/loader";

export { cleanText, htmlToMarkdown } from "./whova/helpers";
export {
  WHOVA_PRIVATE_PRACTITIONER_PREFIX,
  WHOVA_PRIVATE_SCOPE,
  assertNoWhovaPublicLeak,
  loadWhovaBindings,
  planWhovaImport,
  whovaPrivatePractitionerId,
  type PlanWhovaOptions,
  type PlannedBlob,
  type PlannedResource,
  type WhovaImportPlan,
  type WhovaImportStats,
} from "./whova/plan";
export { importWhova, type ImportWhovaResult } from "./whova/loader";

// ---------- CLI Entrypoint ----------

if (import.meta.main) {
  const args = process.argv.slice(2);
  let siteArg: string | undefined;
  let mode: "--check" | "--install" = "--check";
  let dbPath: string | undefined;
  let objectsDir: string | undefined = process.env.STOKE_ENGINE_OBJECTS;
  let eventId: string | undefined;
  let allBlobs = false;
  let bindingsPath: string | undefined;
  let noBindings = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--site") siteArg = args[++i];
    else if (a === "--check" || a === "--install") mode = a;
    else if (a === "--db") dbPath = args[++i];
    else if (a === "--objects") objectsDir = args[++i];
    else if (a === "--event") eventId = args[++i];
    else if (a === "--all-blobs") allBlobs = true;
    else if (a === "--bindings") bindingsPath = args[++i];
    else if (a === "--no-bindings") noBindings = true;
    else
      throw Error(
        "Usage: import-whova.ts --site stoke|woodear [--check|--install] [--db PATH] [--objects DIR] [--event ID] [--all-blobs] [--bindings PATH|--no-bindings]",
      );
  }

  const site = assertSiteName(siteArg ?? "");
  const paths = resolveIngestionPaths();
  const sourceDb = dbPath ?? paths.exports.whova;
  const defaultBindings = join(paths.overlays.whova, "bindings.json");
  const resolvedBindings = noBindings
    ? undefined
    : bindingsPath ?? (existsSync(defaultBindings) ? defaultBindings : undefined);
  const plan = planWhovaImport(sourceDb, site, { eventId, allBlobs, bindingsPath: resolvedBindings });

  const dsn = process.env.STOKE_ENGINE_REHEARSAL;
  if (!dsn) {
    assert(mode === "--check", "Set STOKE_ENGINE_REHEARSAL to a loopback journey_* PG database for --install");
    console.log(
      JSON.stringify(
        {
          site: plan.site,
          mode: "plan-only",
          events: plan.eventIds.length,
          blobEvents: plan.blobEventIds,
          resources: plan.resources.length,
          blobs: { count: plan.blobs.length, bytes: plan.stats.blobBytes },
          stats: plan.stats,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  const url = new URL(dsn);
  assert(
    url.hostname === "127.0.0.1" &&
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      /^\/journey_[a-f0-9]{32}$/.test(url.pathname) &&
      !url.search &&
      !url.hash,
    "Expected loopback journey_* database URL in STOKE_ENGINE_REHEARSAL",
  );

  const db = new SQL(url.href, { max: 1, idleTimeout: 0 });
  try {
    const result = await importWhova(db, plan, { install: mode === "--install", objectsDir });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await db.close();
  }
}
