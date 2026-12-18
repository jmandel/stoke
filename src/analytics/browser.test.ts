import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { browserEngine, clearAnalyticsAssetCache, ensureAnalyticsAssets } from "./browser";

const dir = mkdtempSync(join(tmpdir(), "stoke-analytics-test-"));
afterAll(() => {
  delete process.env.STOKE_ANALYTICS_ASSETS_DIR;
  clearAnalyticsAssetCache();
  rmSync(dir, { recursive: true, force: true });
});

test("browserEngine negotiates Accept-Encoding and never performs runtime internet fetch or Bun.build", async () => {
  process.env.STOKE_ANALYTICS_ASSETS_DIR = dir;
  clearAnalyticsAssetCache();
  writeFileSync(join(dir, "engine.js"), "console.log('prebuilt-engine');");

  // Missing vendored DuckDB extension returns 503 locally without touching extensions.duckdb.org
  const extRes = await browserEngine(new Request("https://stoke.example/analytics/engine-v1/parquet.duckdb_extension.wasm"));
  expect(extRes.status).toBe(503);

  // Without Accept-Encoding: gzip -> uncompressed JS + Vary: Accept-Encoding
  const plainRes = await browserEngine(new Request("https://stoke.example/analytics/engine-v1/engine.js"));
  expect(plainRes.status).toBe(200);
  expect(plainRes.headers.get("content-encoding")).toBeNull();
  expect(plainRes.headers.get("vary")).toBe("Accept-Encoding");
  expect(await plainRes.text()).toBe("console.log('prebuilt-engine');");

  // With Accept-Encoding: gzip -> gzipped JS + Vary: Accept-Encoding
  const gzRes = await browserEngine(
    new Request("https://stoke.example/analytics/engine-v1/engine.js", {
      headers: { "accept-encoding": "gzip, deflate" },
    }),
  );
  expect(gzRes.status).toBe(200);
  expect(gzRes.headers.get("content-encoding")).toBe("gzip");
  expect(gzRes.headers.get("vary")).toBe("Accept-Encoding");
  expect(gunzipSync(Buffer.from(await gzRes.arrayBuffer())).toString("utf8")).toBe("console.log('prebuilt-engine');");

  // Unknown asset -> 404
  expect((await browserEngine(new Request("https://stoke.example/analytics/engine-v1/nope.js"))).status).toBe(404);

  // DuckDB versioned extension subpath resolves cleanly (503 when missing, never 404 or internet fetch)
  expect(
    (await browserEngine(new Request("https://stoke.example/analytics/engine-v1/v1.4.3/wasm_mvp/parquet.duckdb_extension.wasm"))).status,
  ).toBe(503);

  // Non-extension files under versioned subpath or arbitrary subdirs stay 404
  expect((await browserEngine(new Request("https://stoke.example/analytics/engine-v1/v1.4.3/wasm_mvp/engine.js"))).status).toBe(404);
  expect((await browserEngine(new Request("https://stoke.example/analytics/engine-v1/sub/engine.js"))).status).toBe(404);
  expect((await browserEngine(new Request("https://stoke.example/analytics/engine-v1/v1.4.3/wasm_mvp/../../etc/passwd"))).status).toBe(404);
});

test("vendored analytics assets and prebuilt bundles serve 200 OK via default assetDirs", async () => {
  delete process.env.STOKE_ANALYTICS_ASSETS_DIR;
  await ensureAnalyticsAssets();
  clearAnalyticsAssetCache();

  for (const path of [
    "/analytics/engine-v1/engine.js?progress=2",
    "/analytics/engine-v1/plot.js?params=2",
    "/analytics/engine-v1/duckdb.wasm",
    "/analytics/engine-v1/worker.js",
    "/analytics/engine-v1/parquet.duckdb_extension.wasm",
    "/analytics/engine-v1/icu.duckdb_extension.wasm",
    "/analytics/engine-v1/v1.4.3/wasm_mvp/parquet.duckdb_extension.wasm",
    "/analytics/engine-v1/v1.4.3/wasm_mvp/icu.duckdb_extension.wasm",
  ]) {
    const res = await browserEngine(new Request(`https://stoke.example${path}`));
    expect(res.status, path).toBe(200);
    expect((await res.arrayBuffer()).byteLength, path).toBeGreaterThan(0);
  }
});
