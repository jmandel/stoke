// The app shell in production: index.html bundled once at startup (Bun.build) and every output held
// in memory with its gzip and brotli bytes, so a cold load ships about a third of the JS bundle's size.
// Hashed files (chunk-<hash>.js, .css, fonts, logo) are immutable; HTML is no-cache (revalidated by
// ETag). In development the server keeps Bun's HTML import instead, for hot reloading.
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { pageRoute } from "./wiki/urls";
import { browserFhirpathPlugin } from "./forms/browserFhirpathPlugin";
import { brotliCompress, constants } from "node:zlib";
import { promisify } from "node:util";

const brotli = promisify(brotliCompress);
const require = createRequire(import.meta.url);

export interface File { type: string; raw: Uint8Array; gz: Uint8Array; br?: Uint8Array; etag: string; immutable: boolean }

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

export function serveFile(req: Request, f: File, headers = new Headers()): Response {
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
    return serveFile(req, current.file, new Headers({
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

export function fontAssets(): { path: string; filePath: string }[] {
  return [
    {
      path: "/fonts/inter-latin-wght-normal.woff2",
      filePath: require.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"),
    },
    {
      path: "/fonts/ibm-plex-mono-latin-500-normal.woff2",
      filePath: require.resolve("@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2"),
    },
  ];
}

// Route-specific CSS groups so initial mobile loads never block on unrelated screen stylesheets.
const ROUTE_CSS_GROUPS: Record<string, string[]> = {
  core: ["client/design.css", "client/shell.css"],
  meetings: ["client/meetings/meetings.css"],
  calendar: ["client/calendar/calendar.css"],
  directory: ["client/directory.css"],
  space: ["client/wiki/wiki.css"],
  issues: ["client/issues/issues.css"],
  forms: ["client/forms/forms.css", "client/forms/week.css"],
  guide: ["client/guide.css"],
};

async function buildCssGroup(rootDir: string, relPaths: string[], rewriteFonts: (css: string) => string): Promise<Uint8Array> {
  const parts: string[] = [];
  for (const rel of relPaths) {
    const built = await Bun.build({
      entrypoints: [resolve(rootDir, rel)],
      minify: true,
      target: "browser",
    });
    if (!built.success) throw new AggregateError(built.logs, `Building CSS ${rel} failed`);
    for (const o of built.outputs) {
      if (o.path.endsWith(".css")) parts.push(rewriteFonts(await o.text()));
    }
  }
  return new TextEncoder().encode(parts.join("\n"));
}

// Inline boot prefetcher (~700 bytes): starts workspaceCatalog + route primary data fetches
// as soon as HTML arrives (t=155ms), in parallel with JS/CSS download, eliminating post-JS waterfalls.
const BOOT_PREFETCH_SCRIPT = `<script>(function(){try{var p=location.pathname,s=location.search,u=localStorage.getItem("stoke.person")||"";if(u&&!/^[a-zA-Z0-9.-]{1,64}$/.test(u))u="";var m=window.__stokePrefetch=new Map();var h={"accept":"application/fhir+json"};if(u)h["x-stoke-acting-as"]=u;var go=function(url){var k=u+"\\0"+url;if(!m.has(k))m.set(k,fetch(url,{headers:h,credentials:"same-origin"}).catch(function(){return null}));};var pm=document.querySelector('meta[name="stoke-prefetch"]');if(pm&&pm.content)go(pm.content);go("/fhir/Group?identifier="+encodeURIComponent("https://stoke.exe.xyz/fhir/sid/project-key|,https://stoke.exe.xyz/fhir/identifier/roster-for|,https://stoke.exe.xyz/fhir/identifier/issue-access|")+"&_count=200");go("/fhir/Basic?code="+encodeURIComponent("https://stoke.exe.xyz/fhir/CodeSystem/kind|tracker,https://stoke.exe.xyz/fhir/CodeSystem/kind|workflow,https://stoke.exe.xyz/fhir/CodeSystem/kind|field-set")+"&_count=500");go("/fhir/Practitioner/$directory");if(p==="/meetings"||p==="/meetings/"){go("/fhir/Basic?code="+encodeURIComponent("https://stoke.exe.xyz/fhir/CodeSystem/kind|meeting")+"&_sort=-meeting-date&_include=Basic:subject&_count=100");go("/fhir/Basic/$meeting-counts");}else if(/^\\/meetings\\/([^/]+)/.test(p)){var id=decodeURIComponent(p.match(/^\\/meetings\\/([^/]+)/)[1]);var slug=id.trim().toLowerCase().replace(/[^a-z0-9.-]+/g,"-").replace(/^-+|-+$/g,"");var rid=id.indexOf("whova-ev-")===0?id:"whova-ev-"+slug;if(/^[A-Za-z0-9.-]{1,64}$/.test(rid))go("/fhir/Basic?_id="+encodeURIComponent(rid)+"&_include=Basic:subject&_count=1");go("/fhir/Basic?code="+encodeURIComponent("https://stoke.exe.xyz/fhir/CodeSystem/kind|meeting")+"&identifier="+encodeURIComponent("https://whova.com/event|"+id)+"&_include=Basic:subject&_count=10");}else if((p==="/calendar"||p==="/calendar/")&&!s){var d=new Date(),y=d.getFullYear(),mo=d.getMonth(),da=d.getDate();var f=new Date(y,mo,da),t=new Date(y,mo,da+14);go("/api/calendar?from="+encodeURIComponent(f.toISOString())+"&to="+encodeURIComponent(t.toISOString()));}else if(u&&(p==="/people"||p==="/community"||p==="/directory")){go("/fhir/Practitioner/$community");}else if(p==="/forms"||p==="/forms/"){var qp=new URLSearchParams(s),tb=qp.get("tab"),hm=qp.get("home")||"",sp=qp.get("space")||"";if(tb==="templates"||qp.get("mine")==="1"){go("/fhir/Basic/$form-collections?"+(sp||hm?(hm?"home="+encodeURIComponent(hm)+"&":"")+"templates=all":"templates=only"));}else if(tb==="collections"||(!tb&&(qp.has("status")||qp.has("sort")||qp.has("q")))){go("/fhir/Basic/$form-collections?"+(hm?"home="+encodeURIComponent(hm)+"&":"")+"templates=collections");}else if(tb==="pages"||(!tb&&!hm)){go("/fhir/Composition/$structured-pages");}}}catch(e){}})();</script>`;

export type RouteStyleKey = "meetings" | "calendar" | "directory" | "space" | "issues" | "forms" | "guide" | "full";

export function routeStyleKey(path: string): RouteStyleKey {
  if (/^\/meetings(?:\/|$)/.test(path)) return "meetings";
  if (/^\/(?:s\/[^/]+\/)?calendar\/?$/.test(path)) return "calendar";
  if (/^\/(?:community|directory|people)\/?$/.test(path)) return "directory";
  if (/^\/(?:s|pages)\//.test(path)) return "space";
  if (/^\/(?:issues|t|browse)(?:\/|$)/.test(path) || /^\/s\/[^/]+\/issues\/?$/.test(path)) return "issues";
  if (/^\/(?:forms|responses)(?:\/|$)/.test(path)) return "forms";
  if (/^\/(?:guide|help)\/?$/.test(path)) return "guide";
  return "full";
}

function makeFile(raw: Uint8Array, type: string, immutable: boolean): File {
  const bytes = raw as Uint8Array<ArrayBuffer>;
  return {
    type,
    raw: bytes,
    gz: Bun.gzipSync(bytes, { level: 9 }),
    etag: `"${Bun.hash(bytes).toString(36)}"`,
    immutable,
  };
}

export interface HtmlShellInfo {
  html: string;
  linkHeader?: string;
}

/**
 * Bundle `entry` (an HTML file) and return Bun.serve routes: one per hashed output at its path, plus
 * `index` for every other app URL (the SPA's own routes). gzip is ready at once; Brotli
 * is computed off the main thread and used as soon as it is ready.
 */
export async function appBundle(entry: string) {
  const t0 = performance.now();
  const rootDir = dirname(resolve(entry));
  const out = await Bun.build({
    metafile: true,
    entrypoints: [entry],
    minify: true,
    splitting: true,
    publicPath: "/",
    target: "browser",
    plugins: [browserFhirpathPlugin()],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!out.success) throw new AggregateError(out.logs, "Building the app failed");

  const routes: Record<string, (req: Request) => Response> = {};
  const files: File[] = [];

  // Serve WOFF2 fonts as separate immutable hashed files (never base64-inlined into render-blocking CSS).
  const fontRewrites: [string, string][] = [];
  for (const font of fontAssets()) {
    const raw = new Uint8Array(readFileSync(font.filePath));
    const f = makeFile(raw, "font/woff2", true);
    const hash = Bun.hash(raw).toString(36);
    const hashedPath = font.path.replace(/\.woff2$/, `-${hash}.woff2`);
    files.push(f);
    routes[hashedPath] = (req) => serveFile(req, f);
    fontRewrites.push([font.path, hashedPath]);
  }
  const rewriteFonts = (css: string) => {
    let result = css;
    for (const [from, to] of fontRewrites) result = result.replaceAll(from, to);
    return result;
  };

  let rawIndexHtml = "";
  let fullCssPath = "";
  let logoPath = "";
  for (const o of out.outputs) {
    const html = o.path.endsWith(".html");
    const css = o.path.endsWith(".css");
    if (html) {
      rawIndexHtml = rewriteFonts(await o.text());
      continue;
    }
    const raw = css
      ? new TextEncoder().encode(rewriteFonts(await o.text()))
      : new Uint8Array(await o.arrayBuffer());
    const f = makeFile(raw, o.type, true);
    files.push(f);
    const routePath = o.path.replace(/^\.?\/?/, "/");
    if (css) fullCssPath = routePath;
    if (o.path.endsWith(".svg") && o.path.includes("logo")) logoPath = routePath;
    routes[routePath] = (req) => serveFile(req, f);
  }
  if (!rawIndexHtml) throw new Error(`${entry} produced no HTML`);

  // Build core + per-route split CSS bundles so cold loads only download CSS for the active screen.
  const cssMap: Record<string, string> = { full: fullCssPath };
  let coreCssPath = "";
  for (const [group, relPaths] of Object.entries(ROUTE_CSS_GROUPS)) {
    const raw = await buildCssGroup(rootDir, relPaths, rewriteFonts);
    const f = makeFile(raw, "text/css;charset=utf-8", true);
    const hash = Bun.hash(raw).toString(36);
    const p = `/css-${group}-${hash}.css`;
    files.push(f);
    routes[p] = (req) => serveFile(req, f);
    if (group === "core") coreCssPath = p;
    else cssMap[group] = p;
  }

  const cssMapScript = `<script>window.__stokeCss=${JSON.stringify(cssMap)};</script>`;

  // Pre-build HTML variants per route CSS group (pre-compressed once at startup).
  const fullCssTagRe = fullCssPath
    ? new RegExp(`<link rel="stylesheet"[^>]*href="${fullCssPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>`)
    : null;
  const htmlVariants = new Map<RouteStyleKey, { html: string; file: File }>();
  for (const key of ["meetings", "calendar", "directory", "space", "issues", "forms", "guide", "full"] as RouteStyleKey[]) {
    let html = rawIndexHtml;
    if (fullCssTagRe && coreCssPath) {
      const replacement =
        key === "full"
          ? `${cssMapScript}${BOOT_PREFETCH_SCRIPT}<link rel="stylesheet" crossorigin href="${fullCssPath}">`
          : `${cssMapScript}${BOOT_PREFETCH_SCRIPT}<link rel="stylesheet" crossorigin href="${coreCssPath}"><link rel="stylesheet" crossorigin href="${cssMap[key]}">`;
      html = html.replace(fullCssTagRe, replacement);
    } else {
      html = html.replace("</head>", `${cssMapScript}${BOOT_PREFETCH_SCRIPT}</head>`);
    }
    const f = makeFile(new TextEncoder().encode(html), "text/html;charset=utf-8", false);
    files.push(f);
    htmlVariants.set(key, { html, file: f });
  }

  const ready = Promise.all(files.map(compress));
  const size = (k: "raw" | "gz" | "br") => files.reduce((n, f) => n + (f[k]?.length ?? 0), 0);
  ready.then(() =>
    console.log(
      `App bundle: ${files.length} files, ${size("raw")} bytes, gzip ${size("gz")}, brotli ${size("br")} (built in ${Math.round(performance.now() - t0)} ms)`,
    ),
  );
  const links = moduleLinks(out.metafile!.outputs);

  const linkForPath = (path: string): string => {
    const modules: string[] = [];
    if (path.startsWith("/pages/")) modules.push("wiki/Wiki");
    else if (path.startsWith("/browse/") || path === "/issues/new") modules.push("issues/work");
    else if (/^\/(?:issues|t)(?:\/|$)/.test(path) || /^\/s\/[^/]+\/issues\/?$/.test(path)) modules.push("issues/Issues");
    else if (/^\/(?:forms|responses)(?:\/|$)/.test(path)) modules.push("forms/Forms");
    else if (/^\/(?:s\/[^/]+\/)?calendar\/?$/.test(path)) modules.push("calendar/Calendar");
    else if (path === "/meetings" || path === "/meetings/") modules.push("meetings/Meetings", "meetings/DirectoryView");
    else if (/^\/meetings\//.test(path)) modules.push("meetings/Meetings", "meetings/EventShell");
    else if (/^\/(?:community|directory|people)\/?$/.test(path)) modules.push("Directory");
    else if (/^\/(?:guide|help)\/?$/.test(path)) modules.push("Guide");
    else if (/^\/s\/[^/]+/.test(path)) modules.push("Spaces");
    else if (path === "/") modules.push("Home");
    const urls = new Set<string>();
    for (const mod of modules) {
      for (const u of links.get("client/" + mod + ".tsx") ?? []) urls.add(u);
    }
    return [...urls]
      .slice(0, 6)
      .map((u) => `<${u}>; rel=modulepreload`)
      .join(", ");
  };

  return {
    routes,
    logoPath,
    htmlFor(pathname: string): HtmlShellInfo {
      const path = pageRoute(pathname);
      const key = routeStyleKey(path);
      const variant = htmlVariants.get(key) ?? htmlVariants.get("full")!;
      const linkHeader = linkForPath(path) || undefined;
      return { html: variant.html, linkHeader };
    },
    index: (req: Request) => {
      const path = pageRoute(new URL(req.url).pathname);
      const key = routeStyleKey(path);
      const variant = htmlVariants.get(key) ?? htmlVariants.get("full")!;
      const link = linkForPath(path);
      return serveFile(req, variant.file, link ? new Headers({ link }) : undefined);
    },
    ready,
  };
}

// Direct links should fetch the destination's static dependencies alongside
// the shell. Never follow dynamic edges into other screens or the wiki editor.
function moduleLinks(outputs: Bun.BuildMetafile["outputs"]) {
  const links = new Map<string, string[]>();
  for (const [file, output] of Object.entries(outputs)) {
    if (!output.entryPoint?.endsWith(".tsx")) continue;
    const files = new Set([file]);
    for (const path of files) {
      for (const dependency of outputs[path]?.imports ?? []) {
        if (dependency.kind === "import-statement" && !outputs[dependency.path]?.entryPoint?.endsWith(".html"))
          files.add(dependency.path);
      }
    }
    // Sort largest chunks first and skip tiny <2 KB icon micro-chunks so modulepreload
    // never starves the main entry JS on HTTP/1.1's 6-connection limit.
    const ordered = [...files]
      .filter((p) => p === file || (outputs[p]?.bytes ?? 0) >= 2048)
      .sort((a, b) => (outputs[b]?.bytes ?? 0) - (outputs[a]?.bytes ?? 0));
    links.set(
      output.entryPoint,
      ordered.map((path) => path.replace(/^\.?\/?/, "/")),
    );
  }
  return links;
}
