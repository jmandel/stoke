#!/usr/bin/env bun
// Build-time / vendor script for browser-side analytics assets:
//  1. Vendors SHA-256-verified DuckDB-WASM extensions (`parquet`, `icu`) into `public/analytics/`.
//  2. Prebuilds `engine.js` and `plot.js` into `dist/analytics/` via `buildAnalyticsAssets()`.
import { mkdir, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  buildAnalyticsAssets,
  DUCKDB_EXTENSION_BASE_URL,
  EXTENSION_SHA256,
} from "../src/analytics/browser";

const ROOT = resolve(import.meta.dir, "..");
const PUBLIC_ANALYTICS = resolve(ROOT, "public/analytics");
const DIST_ANALYTICS = resolve(ROOT, "dist/analytics");

async function sha256File(path: string): Promise<string | null> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

async function vendorExtensions(): Promise<void> {
  await mkdir(PUBLIC_ANALYTICS, { recursive: true });
  for (const [name, expectedSha] of Object.entries(EXTENSION_SHA256)) {
    const dest = join(PUBLIC_ANALYTICS, name);
    const existing = await sha256File(dest);
    if (existing === expectedSha) {
      console.log(`[analytics] verified ${name} (${expectedSha.slice(0, 12)}…)`);
      continue;
    }
    const url = `${DUCKDB_EXTENSION_BASE_URL}/${name}`;
    console.log(`[analytics] downloading ${url}`);
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    if (digest !== expectedSha) {
      throw new Error(`Checksum mismatch for ${name}: expected ${expectedSha}, got ${digest}`);
    }
    const tmp = `${dest}.tmp.${process.pid}`;
    await Bun.write(tmp, bytes);
    await rename(tmp, dest);
    console.log(`[analytics] vendored ${name} (${bytes.byteLength} bytes, sha256 ${digest.slice(0, 12)}…)`);
  }
}

await vendorExtensions();
await buildAnalyticsAssets(DIST_ANALYTICS);
console.log(`[analytics] prebuilt engine.js & plot.js in ${DIST_ANALYTICS}`);
