// The app shell in production: index.html bundled once at startup (Bun.build) and every output held
// in memory with its gzip and brotli bytes, so a cold load ships about a third of the JS bundle's size.
// Hashed files (chunk-<hash>.js, .css, the logo) are immutable; index.html is no-cache (revalidated by
// ETag). In development the server keeps Bun's HTML import instead, for hot reloading.
import { pageRoute } from "./wiki/urls";
import { brotliCompress, constants } from "node:zlib";
import { promisify } from "node:util";

const brotli = promisify(brotliCompress);

interface File { type: string; raw: Uint8Array; gz: Uint8Array; br?: Uint8Array; etag: string; immutable: boolean }

/** brotli if the client accepts it, else gzip, else the bytes as they are (q=0 means "not this one"). */
export function pickEncoding(acceptEncoding: string | null, brotliReady = true): "br" | "gzip" | "identity" {
  const ok = new Map<string, boolean>();
  for (const part of (acceptEncoding ?? "").toLowerCase().split(",")) {
    const [name, ...params] = part.trim().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    if (name) ok.set(name.trim(), !q || Number(q.slice(2)) > 0);
  }
  return brotliReady && ok.get("br") ? "br" : (ok.get("gzip") ?? ok.get("*")) ? "gzip" : "identity";
}

function serve(req: Request, f: File, headers = new Headers()): Response {
  headers.set("content-type", f.type);
  if (!headers.has("cache-control")) headers.set("cache-control", f.immutable ? "public, max-age=31536000, immutable" : "no-cache");
  headers.append("vary", "Accept-Encoding");
  headers.set("etag", f.etag);
  if (req.headers.get("if-none-match") === f.etag) return new Response(null, { status: 304, headers });
  const enc = pickEncoding(req.headers.get("accept-encoding"), !!f.br);
  const body = enc === "br" ? f.br! : enc === "gzip" ? f.gz : f.raw;
  if (body !== f.raw) headers.set("content-encoding", body === f.br ? "br" : "gzip");
  return new Response(body as Uint8Array<ArrayBuffer>, { headers });
}

// The public account list is shared by the shell. Only compress a changed
// representation once. The caller still authenticates every request and
// supplies the current JSON, including after imports or account changes.
export function accountResponses(features: Record<string,string>) {
  let current: { json: string; file: File } | undefined;
  return (req: Request, json: string) => {
    if (!current || current.json !== json) {
      const raw = new TextEncoder().encode(json);
      const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify(features)).update(raw).digest("hex");
      const file: File = { raw, type:"application/json", immutable:false, gz:Bun.gzipSync(raw), etag:'W/"'+hash+'"' };
      current = {json, file};
      // A cold request can use gzip immediately. Brotli is an optional upgrade.
      void compress(file).catch(() => {});
    }
    return serve(req, current.file, new Headers({
      ...features,
      "cache-control":"private, no-cache",
      vary:"Cookie, Authorization, X-Stoke-Acting-As",
      "access-control-allow-origin":"*",
      "access-control-expose-headers":"etag, location, content-location, last-modified",
      "x-content-type-options":"nosniff",
    }));
  };
}

// Every worker compresses these bytes during startup or on a fresh account
// listing. Leave CPU for interactive requests. See R38 in engine-capacity.md.
async function compress(f: File) {
  f.br = new Uint8Array(await brotli(f.raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 8, [constants.BROTLI_PARAM_SIZE_HINT]: f.raw.length } }));
}

/**
 * Bundle `entry` (an HTML file) and return Bun.serve routes: one per hashed output at its path, plus
 * `index` for every other app URL (the SPA's own routes). gzip is ready at once; Brotli
 * is computed off the main thread and used as soon as it is ready.
 */
export async function appBundle(entry: string) {
  const t0 = performance.now();
  const out = await Bun.build({ metafile:true, entrypoints: [entry], minify: true, splitting: true, publicPath: "/", target: "browser", define: { "process.env.NODE_ENV": '"production"' } });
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
  const ready = Promise.all(files.map(compress));
  const size = (k: "raw" | "gz" | "br") => files.reduce((n, f) => n + (f[k]?.length ?? 0), 0);
  ready.then(() => console.log(`App bundle: ${files.length} files, ${size("raw")} bytes, gzip ${size("gz")}, brotli ${size("br")} (built in ${Math.round(performance.now() - t0)} ms)`));
  const links = moduleLinks(out.metafile!.outputs);
  return { routes, index: (req: Request) => {
    const path = pageRoute(new URL(req.url).pathname);
    const module = path.startsWith("/pages/") ? "wiki/Wiki"
      : path.startsWith("/browse/") || path === "/issues/new" ? "issues/work"
      : /^\/(?:issues|t)(?:\/|$)/.test(path) || /^\/s\/[^/]+\/issues\/?$/.test(path) ? "issues/Issues"
      : /^\/(?:forms|responses)(?:\/|$)/.test(path) ? "forms/Forms"
      : /^\/(?:s\/[^/]+\/)?calendar\/?$/.test(path) ? "calendar/Calendar"
      : /^\/meetings(?:\/|$)/.test(path) ? "meetings/Meetings"
      : /^\/(?:community|directory|people)\/?$/.test(path) ? "Directory"
      : path === "/" ? "Home" : "";
    const link = module && links.get("client/"+module+".tsx");
    return serve(req, idx, link ? new Headers({link}) : undefined);
  }, ready };
}

// Direct links should fetch the destination's static dependencies alongside
// the shell. Never follow dynamic edges into other screens or the wiki editor.
function moduleLinks(outputs: Bun.BuildMetafile["outputs"]) {
  const links = new Map<string,string>();
  for (const [file, output] of Object.entries(outputs)) {
    if (!output.entryPoint?.endsWith(".tsx")) continue;
    const files = new Set([file]);
    for (const path of files) {
      for (const dependency of outputs[path]?.imports ?? []) {
        if (dependency.kind === "import-statement" && !outputs[dependency.path]?.entryPoint?.endsWith(".html"))
          files.add(dependency.path);
      }
    }
    links.set(output.entryPoint, [...files].map(path=>"<"+path.replace(/^\.?\/?/, "/")+">; rel=modulepreload").join(", "));
  }
  return links;
}
