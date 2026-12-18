#!/usr/bin/env bun
/**
 * Idempotent, resumable, batched PostgreSQL 16 slimming CLI for Stoke.
 *
 * Losslessly shrinks Stoke databases (~22 GB -> ~10-12 GB on the Woodear corpus) by:
 *   1. Deduplicating & raw-deflate compressing canonical DocumentReference attachment.data
 *      payloads into content-addressed public.attachment_blob (100% bit-for-bit lossless)
 *   2. Removing redundant _id and _lastUpdated rows from indexed_term (resolved directly
 *      against resource.key and revision.recorded + meta.lastUpdated)
 *   3. Merging redundant owner_terms (1.87 GB) into indexed_term_pkey (slot, key, code, ordinal)
 *   4. Conditional folded_digest + partial B-tree deduplicated exact_term (drops `key` column
 *      and skips date / @text:* / FTS / @outline rows that never query folded_digest)
 *   5. Replacing current_reference_pkey (target, source_key) with deduplicated current_reference_target (target)
 *   6. Setting revision toast_tuple_target=128 (compresses ~1 KB Provenance/QR JSON inline)
 *   7. Compacting dead tuples & TOAST bloat + fold_task_counts() + ANALYZE
 *
 * Usage:
 *   STOKE_ENGINE_DSN=postgres://... bun scripts/engine-slim-db.ts --check
 *   STOKE_ENGINE_DSN=postgres://... bun scripts/engine-slim-db.ts --dry-run
 *   STOKE_ENGINE_DSN=postgres://... bun scripts/engine-slim-db.ts --apply [--no-compact] [--batch-size 400] [--json]
 */
import assert from "node:assert/strict";
import { SQL } from "bun";
import { applySlimming, inspectSlimming, type SlimInspection } from "../src/engine/generations/slim";

function fmtBytes(n: number): string {
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= 1024 ** 3) return `${sign}${(abs / 1024 ** 3).toFixed(2)} GiB (${(abs / 1e9).toFixed(2)} GB)`;
  if (abs >= 1024 ** 2) return `${sign}${(abs / 1024 ** 2).toFixed(1)} MiB`;
  if (abs >= 1024) return `${sign}${(abs / 1024).toFixed(1)} KiB`;
  return `${sign}${abs} B`;
}

function printSummary(label: string, s: SlimInspection) {
  console.error(`\n=== ${label} (${s.database}): ${fmtBytes(s.databaseBytes)} ===`);
  console.error(`  owner_terms redundant index:      ${s.hasOwnerTermsIndex ? "YES (drop)" : "no"}`);
  console.error(`  indexed_term_pkey needs upgrade:  ${s.needsSlimIndexedTermPkey ? "YES -> (slot,key,code,ordinal)" : "no"}`);
  console.error(`  folded_digest needs conditional:  ${s.needsConditionalFoldedDigest ? "YES" : "no"}`);
  console.error(`  exact_term needs slim/partial:    ${s.needsSlimExactTerm ? "YES" : "no"}`);
  console.error(`  redundant _id/_lastUpdated rows:  ${s.redundantIdLastUpdatedRows.toLocaleString()}`);
  console.error(`  task_terms view needs update:     ${s.needsTaskTermsViewUpdate ? "YES" : "no"}`);
  console.error(`  current_reference needs slim:     ${s.needsCurrentReferenceSlim ? "YES" : "no"}`);
  console.error(`  attachment_blob needs install:    ${s.needsAttachmentBlobTable ? "YES" : "no"}`);
  console.error(`  inline DocRef revisions:          ${s.inlineDocRefRevisions.toLocaleString()} (${fmtBytes(s.inlineDocRefBytes)})`);
  console.error(`  revision toast_tuple_target=128:  ${s.needsRevisionToastTarget ? "MISSING" : "ok"}`);
  console.error(`  dead-tuple compaction candidates: ${s.deadTupleTables.length ? s.deadTupleTables.join(", ") : "none"}`);
  console.error("  Top tables:");
  for (const t of s.tables.slice(0, 12)) {
    console.error(
      `    ${t.table.padEnd(24)} total=${fmtBytes(t.totalBytes).padEnd(22)} heap=${fmtBytes(t.heapBytes).padEnd(11)} toast=${fmtBytes(t.toastBytes).padEnd(11)} idx=${fmtBytes(t.indexBytes)}`
    );
  }
}

const args = process.argv.slice(2);
let mode: "--check" | "--dry-run" | "--apply" | undefined;
let compact = true;
let batchSize = 400;
let jsonOut = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--check" || arg === "--dry-run" || arg === "--apply") {
    assert(!mode, `Conflicting mode flags: ${mode} and ${arg}`);
    mode = arg;
  } else if (arg === "--no-compact") {
    compact = false;
  } else if (arg === "--compact") {
    compact = true;
  } else if (arg === "--json") {
    jsonOut = true;
  } else if (arg === "--batch-size") {
    batchSize = Number(args[++i]);
    assert(Number.isInteger(batchSize) && batchSize >= 10 && batchSize <= 5000, "Invalid --batch-size");
  } else if (arg === "-h" || arg === "--help") {
    console.log("Usage: STOKE_ENGINE_DSN=postgres://... bun scripts/engine-slim-db.ts --check | --dry-run | --apply [--no-compact] [--batch-size 400] [--json]");
    process.exit(0);
  } else {
    throw Error(`Unknown argument: ${arg}`);
  }
}

assert(mode, "Expected one of --check, --dry-run, or --apply");
const dsn = process.env.STOKE_ENGINE_DSN || process.env.STOKE_ENGINE_REHEARSAL;
assert(dsn, "Expected STOKE_ENGINE_DSN or STOKE_ENGINE_REHEARSAL");
const url = new URL(dsn);
assert(["postgres:", "postgresql:"].includes(url.protocol), "Expected postgres:// DSN");

// Safety guard: refuse to write to live Woodear port 55432 unless explicitly overridden.
if (mode === "--apply" && url.port === "55432" && process.env.STOKE_ALLOW_LIVE_SLIM !== "1") {
  throw Error("Refusing to run --apply against port 55432 (live Woodear). Clone to an ephemeral port or set STOKE_ALLOW_LIVE_SLIM=1.");
}

const db = new SQL(url.href, { max: 2, idleTimeout: 0 });
try {
  if (mode === "--check" || mode === "--dry-run") {
    const report = await inspectSlimming(db);
    if (jsonOut) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printSummary(mode === "--dry-run" ? "DRY-RUN PLAN" : "CHECK", report);
      console.log(JSON.stringify({ needsWork: report.needsWork, databaseBytes: report.databaseBytes }, null, 2));
    }
  } else {
    const result = await applySlimming(db, {
      compact,
      docRefBatchSize: batchSize,
      log: (msg) => console.error(msg),
    });
    if (!jsonOut) {
      printSummary("BEFORE", result.before);
      printSummary("AFTER", result.after);
      console.error(
        `\n=== RESULT: ${fmtBytes(result.beforeBytes)} -> ${fmtBytes(result.afterBytes)} (saved ${fmtBytes(result.savedBytes)}, ${((100 * result.savedBytes) / Math.max(1, result.beforeBytes)).toFixed(1)}%) ===`
      );
      if (result.guidance.length) {
        console.error("\nGuidance:");
        for (const g of result.guidance) console.error(`  - ${g}`);
      }
    }
    console.log(JSON.stringify(result, null, 2));
  }
} finally {
  await db.close();
}
