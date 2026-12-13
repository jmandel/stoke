// The app shell in production: index.html bundled once at startup (Bun.build) and every output held
// in memory with its gzip and brotli bytes, so a cold load ships about a third of the JS bundle's size.
// Hashed files (chunk-<hash>.js, .css, the logo) are immutable; index.html is no-cache (revalidated by
// ETag). In development the server keeps Bun's HTML import instead, for hot reloading.
import { brotliCompress, constants } from "node:zlib";
import { promisify } from "node:util";

const brotli = promisify(brotliCompress);

interface File { type: string; raw: Uint8Array; gz: Uint8Array; br?: Uint8Array; etag: string; immutable: boolean }

/** brotli if the client accepts it, else gzip, else the bytes as they are (q=0 means "not this one"). */
export function pickEncoding(acceptEncoding: string | null): "br" | "gzip" | "identity" {
  const ok = new Set<string>();
  for (const part of (acceptEncoding ?? "").toLowerCase().split(",")) {
    const [name, ...params] = part.trim().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    if (name && !(q && Number(q.slice(2)) === 0)) ok.add(name.trim());
  }
  return ok.has("br") ? "br" : ok.has("gzip") || ok.has("*") ? "gzip" : "identity";
}

function serve(req: Request, f: File): Response {
  const headers = new Headers({
    "content-type": f.type,
    "cache-control": f.immutable ? "public, max-age=31536000, immutable" : "no-cache",
    vary: "Accept-Encoding",
    etag: f.etag,
  });
  if (req.headers.get("if-none-match") === f.etag) return new Response(null, { status: 304, headers });
  const enc = pickEncoding(req.headers.get("accept-encoding"));
  const body = enc === "br" ? f.br ?? f.gz : enc === "gzip" ? f.gz : f.raw;
  if (body !== f.raw) headers.set("content-encoding", body === f.br ? "br" : "gzip");
  return new Response(body as Uint8Array<ArrayBuffer>, { headers });
}

/**
 * Bundle `entry` (an HTML file) and return Bun.serve routes: one per hashed output at its path, plus
 * `index` for every other app URL (the SPA's own routes). gzip is ready at once; brotli (about 3 s for
 * the JS at quality 11) is computed off the main thread and used as soon as it is ready.
 */
export async function appBundle(entry: string) {
  const t0 = performance.now();
  const out = await Bun.build({ entrypoints: [entry], minify: true, splitting: true, publicPath: "/", target: "browser", define: { "process.env.NODE_ENV": '"production"' } });
  if (!out.success) throw new AggregateError(out.logs, "Building the app failed");
  const routes: Record<string, (req: Request) => Response> = {};
  let index: File | undefined;
  const files: File[] = [];
  for (const o of out.outputs) {
    const raw = new Uint8Array(await o.arrayBuffer());
    const html = o.path.endsWith(".html");
    const f: File = { type: o.type, raw, gz: Bun.gzipSync(raw, { level: 9 }), etag: `"${Bun.hash(raw).toString(36)}"`, immutable: !html };
    files.push(f);
    if (html) index = f;
    else routes[o.path.replace(/^\.?\/?/, "/")] = (req) => serve(req, f);
  }
  if (!index) throw new Error(`${entry} produced no HTML`);
  const idx = index;
  const ready = Promise.all(files.map(async (f) => {
    f.br = new Uint8Array(await brotli(f.raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: f.raw.length } }));
  }));
  const size = (k: "raw" | "gz" | "br") => files.reduce((n, f) => n + (f[k]?.length ?? 0), 0);
  ready.then(() => console.log(`App bundle: ${files.length} files, ${size("raw")} bytes, gzip ${size("gz")}, brotli ${size("br")} (built in ${Math.round(performance.now() - t0)} ms)`));
  return { routes, index: (req: Request) => serve(req, idx), ready };
}
