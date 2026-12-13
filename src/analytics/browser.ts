// Lazy, same-origin assets. A chart is the only consumer of the WASM engine.
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { resolve } from "node:path";
const assets = new Map<string, Promise<Uint8Array>>();
const paths: Record<string, string> = {
  "parquet.duckdb_extension.wasm": "",
  "icu.duckdb_extension.wasm": "",
  "duckdb.wasm": "duckdb-mvp.wasm",
  "worker.js": "duckdb-browser-mvp.worker.js",
  "engine.js": "",
  "plot.js": "",
};
async function compress(name: string) {
  if (name === "parquet.duckdb_extension.wasm" || name==="icu.duckdb_extension.wasm") {
    const r = await fetch("https://extensions.duckdb.org/v1.4.3/wasm_mvp/"+name, {
      signal: AbortSignal.timeout(15000),
    });
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (
      !r.ok ||
      new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !==
        (name.startsWith("icu.")?"584a02fe3d1b008ea1517c49497e84b8b736c6195094da7badee97688e8847fd":"0785c6c95d003eff4faa7b3b4b660f02c9c92f6d68d135ddf330d42e3a650600")
    )
      throw Error("Invalid DuckDB module");
    return promisify(gzip)(bytes, { level: 4 });
  }
  const file = paths[name]
    ? Bun.file(resolve("node_modules/@duckdb/duckdb-wasm/dist", paths[name]))
    : (
        await Bun.build({
          entrypoints: [name === "plot.js" ? "client/vegaFrame.ts" : "client/chartEngine.ts"],
          target: "browser",
          format: name === "plot.js" ? "iife" : "esm",
          minify: true,
        })
      ).outputs[0];
  return promisify(gzip)(new Uint8Array(await file.arrayBuffer()), { level: 4 });
}
export async function browserEngine(req: Request) {
  const name = new URL(req.url).pathname.split("/").pop()!;
  if (name === "plot.html")
    return new Response(
      `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;font:13px system-ui}body{padding:2px}#plot{min-width:0}svg{display:block}#tip{position:fixed;max-width:260px;pointer-events:none;z-index:3;padding:8px 11px;background:#172039;color:white;border-radius:6px;white-space:pre-line;overflow-wrap:anywhere}select{max-width:100%;min-height:36px;font:inherit;color:inherit;background:inherit;border:1px solid #8793ab;border-radius:5px;padding:4px 7px}option{color:CanvasText;background:Canvas}form{display:flex;flex-wrap:wrap;gap:10px;margin:8px}</style></head><body><div id="plot"></div><div id="tip" hidden></div><script src="/analytics/engine-v1/plot.js?params=2"></script></body></html>`,
      {
        headers: {
          "content-type": "text/html",
          "content-security-policy":
            "sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'",
        },
      }
    );
  if (!Object.hasOwn(paths, name)) return new Response(null, { status: 404 });
  if (!assets.has(name))
    assets.set(
      name,
      compress(name).catch((e) => {
        assets.delete(name);
        throw e;
      })
    );
  const bytes = await assets.get(name)!;
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    headers: {
      "content-type": name.endsWith(".wasm") ? "application/wasm" : "text/javascript",
      "content-encoding": "gzip",
      "cache-control": "public, max-age=86400",
      "content-security-policy": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'",
    },
  });
}
