// Lazy, same-origin assets for browser-side DuckDB/Vega charts.
//  - Zero runtime internet fetches (extensions must be vendored locally under asset directories).
//  - Zero request-path `Bun.build()` (serve prebuilt `engine.js`/`plot.js`; use `buildAnalyticsAssets()` at build time).
//  - Proper `Accept-Encoding` negotiation (`Vary: Accept-Encoding`, gzip only when client advertises gzip).
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { resolve, join } from "node:path";
import { stat } from "node:fs/promises";

const gzipAsync = promisify(gzip);
const REPO_ROOT = resolve(import.meta.dir, "../..");

export const DUCKDB_EXTENSION_VERSION = "v1.4.3";
export const DUCKDB_EXTENSION_BASE_URL = `https://extensions.duckdb.org/${DUCKDB_EXTENSION_VERSION}/wasm_mvp`;
const DUCKDB_EXTENSION_SUBPATH_PREFIX = `${DUCKDB_EXTENSION_VERSION}/wasm_mvp/`;

interface CachedAsset {
  raw: Uint8Array;
  gzip?: Promise<Uint8Array>;
}

const assets = new Map<string, Promise<CachedAsset | null>>();

export const EXTENSION_SHA256: Record<string, string> = {
  "parquet.duckdb_extension.wasm": "0785c6c95d003eff4faa7b3b4b660f02c9c92f6d68d135ddf330d42e3a650600",
  "icu.duckdb_extension.wasm": "584a02fe3d1b008ea1517c49497e84b8b736c6195094da7badee97688e8847fd",
};

const DUCKDB_DIST_FILES: Record<string, string> = {
  "duckdb.wasm": "duckdb-mvp.wasm",
  "worker.js": "duckdb-browser-mvp.worker.js",
};

const PREBUILT_BUNDLES: Record<string, { entrypoint: string; format: "esm" | "iife" }> = {
  "engine.js": { entrypoint: "client/chartEngine.ts", format: "esm" },
  "plot.js": { entrypoint: "client/vegaFrame.ts", format: "iife" },
};

const ALLOWED_NAMES = new Set([
  ...Object.keys(EXTENSION_SHA256),
  ...Object.keys(DUCKDB_DIST_FILES),
  ...Object.keys(PREBUILT_BUNDLES),
]);

function assetDirs(): string[] {
  if (process.env.STOKE_ANALYTICS_ASSETS_DIR) {
    return [resolve(process.env.STOKE_ANALYTICS_ASSETS_DIR)];
  }
  return [
    ...new Set([
      resolve("dist/analytics"),
      resolve("public/analytics"),
      resolve(REPO_ROOT, "dist/analytics"),
      resolve(REPO_ROOT, "public/analytics"),
    ]),
  ];
}

/** Build-time helper to prebuild `engine.js` and `plot.js` into `outDir` (never called on HTTP request paths). */
export async function buildAnalyticsAssets(outDir = resolve(REPO_ROOT, "dist/analytics")): Promise<void> {
  for (const [name, spec] of Object.entries(PREBUILT_BUNDLES)) {
    const built = await Bun.build({
      entrypoints: [resolve(REPO_ROOT, spec.entrypoint)],
      target: "browser",
      format: spec.format,
      minify: true,
    });
    if (!built.success || !built.outputs[0]) {
      throw new Error(`Failed to build analytics asset ${name}`);
    }
    await Bun.write(join(outDir, name), await built.outputs[0].arrayBuffer());
  }
  clearAnalyticsAssetCache();
}

/** Ensure prebuilt `engine.js` and `plot.js` exist and are up-to-date at server startup (never called on HTTP request paths). */
export async function ensureAnalyticsAssets(outDir = resolve(REPO_ROOT, "dist/analytics")): Promise<boolean> {
  let stale = false;
  for (const [name, spec] of Object.entries(PREBUILT_BUNDLES)) {
    const outStat = await stat(join(outDir, name)).catch(() => null);
    if (!outStat || outStat.size === 0) {
      stale = true;
      break;
    }
    const srcStat = await stat(resolve(REPO_ROOT, spec.entrypoint)).catch(() => null);
    if (srcStat && srcStat.mtimeMs > outStat.mtimeMs) {
      stale = true;
      break;
    }
  }
  if (!stale) return false;
  await buildAnalyticsAssets(outDir);
  return true;
}

async function readLocalAsset(name: string): Promise<CachedAsset | null> {
  if (Object.hasOwn(DUCKDB_DIST_FILES, name)) {
    const candidates = [
      ...new Set([
        resolve("node_modules/@duckdb/duckdb-wasm/dist", DUCKDB_DIST_FILES[name]),
        resolve(REPO_ROOT, "node_modules/@duckdb/duckdb-wasm/dist", DUCKDB_DIST_FILES[name]),
      ]),
    ];
    for (const candidate of candidates) {
      const file = Bun.file(candidate);
      if (await file.exists()) return { raw: new Uint8Array(await file.arrayBuffer()) };
    }
    return null;
  }
  for (const dir of assetDirs()) {
    const file = Bun.file(join(dir, name));
    if (!(await file.exists())) continue;
    const raw = new Uint8Array(await file.arrayBuffer());
    if (Object.hasOwn(EXTENSION_SHA256, name)) {
      const digest = new Bun.CryptoHasher("sha256").update(raw).digest("hex");
      if (digest !== EXTENSION_SHA256[name]) {
        throw new Error(`Invalid vendored DuckDB extension checksum for ${name}`);
      }
    }
    return { raw };
  }
  return null;
}

function acceptsGzip(req: Request): boolean {
  const enc = req.headers.get("accept-encoding") ?? "";
  return /(?:^|[\s,])gzip(?:\s*;\s*q=(?!0(?:\.0+)?(?:\s|,|$))[\d.]+)?(?:\s*,|$)/i.test(enc);
}

/** Clear in-memory asset cache (primarily for tests). */
export function clearAnalyticsAssetCache(): void {
  assets.clear();
}

export async function browserEngine(req: Request) {
  const pathname = new URL(req.url).pathname;
  const prefix = "/analytics/engine-v1/";
  if (!pathname.startsWith(prefix)) return new Response(null, { status: 404 });
  const rawPath = pathname.slice(prefix.length);
  if (!rawPath || rawPath.includes("\\") || rawPath.includes("..") || rawPath.includes("\0") || rawPath.includes("%")) {
    return new Response(null, { status: 404 });
  }
  let name = rawPath;
  if (rawPath.startsWith(DUCKDB_EXTENSION_SUBPATH_PREFIX)) {
    const candidate = rawPath.slice(DUCKDB_EXTENSION_SUBPATH_PREFIX.length);
    if (!Object.hasOwn(EXTENSION_SHA256, candidate)) return new Response(null, { status: 404 });
    name = candidate;
  } else if (rawPath.includes("/")) {
    return new Response(null, { status: 404 });
  }
  if (name === "plot.html") {
    return new Response(
      `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;font:13px system-ui}body{padding:2px}#plot{min-width:0}svg{display:block}#tip{position:fixed;max-width:260px;pointer-events:none;z-index:3;padding:8px 11px;background:#172039;color:white;border-radius:6px;white-space:pre-line;overflow-wrap:anywhere}select{max-width:100%;min-height:36px;font:inherit;color:inherit;background:inherit;border:1px solid #8793ab;border-radius:5px;padding:4px 7px}option{color:CanvasText;background:Canvas}form{display:flex;flex-wrap:wrap;gap:10px;margin:8px}</style></head><body><div id="plot"></div><div id="tip" hidden></div><script src="/analytics/engine-v1/plot.js?params=2"></script></body></html>`,
      {
        headers: {
          "content-type": "text/html",
          "content-security-policy":
            "sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'",
        },
      },
    );
  }
  if (!ALLOWED_NAMES.has(name)) return new Response(null, { status: 404 });
  if (!assets.has(name)) {
    assets.set(
      name,
      readLocalAsset(name).catch((e) => {
        assets.delete(name);
        throw e;
      }),
    );
  }
  const entry = await assets.get(name)!;
  if (!entry) {
    assets.delete(name);
    return Response.json(
      { error: `Analytics asset "${name}" is not prebuilt/vendored on this server.` },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }

  const useGzip = acceptsGzip(req);
  const body = useGzip
    ? await (entry.gzip ??= gzipAsync(entry.raw, { level: 4 }).then((b) => new Uint8Array(b)))
    : entry.raw;

  return new Response(body as Uint8Array<ArrayBuffer>, {
    headers: {
      "content-type": name.endsWith(".wasm") ? "application/wasm" : "text/javascript",
      ...(useGzip ? { "content-encoding": "gzip" } : {}),
      vary: "Accept-Encoding",
      "cache-control": "public, max-age=86400",
      "content-security-policy": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'",
    },
  });
}
