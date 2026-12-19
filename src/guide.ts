// Renders docs/USER_GUIDE.md cleanly into Stoke's typography/chrome and serves
// docs/guide-shots/*.png with strict path-traversal rejection.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { Marked, type Tokens } from "marked";
import { brotliCompressSync, constants } from "node:zlib";
import { serveFile, type File, type HtmlShellInfo } from "./appBundle";

export const GUIDE_GITHUB_URL = "https://github.com/jmandel/stoke/blob/main/docs/USER_GUIDE.md";

export interface GuideTocEntry {
  level: 2 | 3;
  id: string;
  text: string;
}

export interface RenderedGuide {
  title: string;
  html: string;
  toc: GuideTocEntry[];
  githubUrl: string;
}

function esc(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** GitHub-compatible heading slug matching scripts/documentation.test.ts. */
export function slugifyHeading(rawText: string, seen: Set<string>): string {
  const base = rawText
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, "")
    .replaceAll(" ", "-");
  let id = base;
  for (let n = 1; seen.has(id); n++) id = `${base}-${n}`;
  seen.add(id);
  return id;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!<>])/g, "$1")
    .trim();
}

interface FlowEdge {
  fromId: string;
  fromLabel: string;
  toId: string;
  toLabel: string;
  label?: string;
}

function parseMermaidFlowchart(source: string): { nodes: Map<string, string>; edges: FlowEdge[] } | undefined {
  const lines = source
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("%%"));
  if (!lines.length || !/^flowchart\s+(LR|RL|TD|TB)\b/i.test(lines[0])) return undefined;

  const nodes = new Map<string, string>();
  const edges: FlowEdge[] = [];
  const nodeRe = /^([A-Za-z0-9_-]+)(?:\["([^"]+)"\]|\[([^\]]+)\]|\("([^"]+)"\)|\(([^)]+)\))?$/;

  const parseNode = (raw: string): { id: string; label: string } | undefined => {
    const m = raw.trim().match(nodeRe);
    if (!m) return undefined;
    const id = m[1];
    const explicit = m[2] ?? m[3] ?? m[4] ?? m[5];
    if (explicit) nodes.set(id, explicit);
    else if (!nodes.has(id)) nodes.set(id, id);
    return { id, label: nodes.get(id)! };
  };

  for (const line of lines.slice(1)) {
    const edgeMatch = line.match(/^(.+?)\s*-->(?:\|\s*"?([^"|]+?)"?\s*\|)?\s*(.+)$/);
    if (!edgeMatch) continue;
    const from = parseNode(edgeMatch[1]);
    const to = parseNode(edgeMatch[3]);
    if (!from || !to) continue;
    edges.push({
      fromId: from.id,
      fromLabel: from.label,
      toId: to.id,
      toLabel: to.label,
      label: edgeMatch[2]?.trim() || undefined,
    });
  }
  if (!edges.length) return undefined;
  // Refresh labels in case a node got its explicit label on a later line.
  for (const e of edges) {
    e.fromLabel = nodes.get(e.fromId) ?? e.fromLabel;
    e.toLabel = nodes.get(e.toId) ?? e.toLabel;
  }
  return { nodes, edges };
}

function renderMermaidBlock(source: string): string {
  const parsed = parseMermaidFlowchart(source);
  if (!parsed) {
    return `<pre class="guide-code"><code>${esc(source)}</code></pre>`;
  }
  const { nodes, edges } = parsed;
  const outCount = new Map<string, number>();
  const inCount = new Map<string, number>();
  for (const e of edges) {
    outCount.set(e.fromId, (outCount.get(e.fromId) ?? 0) + 1);
    inCount.set(e.toId, (inCount.get(e.toId) ?? 0) + 1);
  }
  const isLinearChain =
    [...nodes.keys()].every((id) => (outCount.get(id) ?? 0) <= 1 && (inCount.get(id) ?? 0) <= 1) &&
    edges.length === nodes.size - 1;

  if (isLinearChain) {
    const startId = [...nodes.keys()].find((id) => (inCount.get(id) ?? 0) === 0) ?? edges[0].fromId;
    const ordered: { id: string; label: string; edgeLabel?: string }[] = [{ id: startId, label: nodes.get(startId)! }];
    let cur = startId;
    while (ordered.length < nodes.size) {
      const nextEdge = edges.find((e) => e.fromId === cur);
      if (!nextEdge) break;
      ordered.push({ id: nextEdge.toId, label: nextEdge.toLabel, edgeLabel: nextEdge.label });
      cur = nextEdge.toId;
    }
    const items = ordered
      .map((step, i) => {
        const arrow =
          i === 0
            ? ""
            : `<span class="guide-flow-link" aria-hidden="true">${
                step.edgeLabel ? `<span class="guide-flow-edge">${esc(step.edgeLabel)}</span>` : ""
              }<span class="guide-flow-arrow">→</span></span>`;
        return `${arrow}<span class="guide-flow-node">${esc(step.label)}</span>`;
      })
      .join("");
    const aria = ordered.map((s) => s.label).join(" to ");
    return `<figure class="guide-flow guide-flow-linear" role="img" aria-label="${esc(`Workflow: ${aria}`)}"><div class="guide-flow-track">${items}</div></figure>`;
  }

  // Branching / cyclic workflow: show primary state stages + clear labeled transition table.
  const stages = [...nodes.values()]
    .map((label) => `<span class="guide-flow-node">${esc(label)}</span>`)
    .join('<span class="guide-flow-sep" aria-hidden="true">·</span>');
  const transitions = edges
    .map(
      (e) =>
        `<li class="guide-flow-step">` +
        `<span class="guide-flow-node is-compact">${esc(e.fromLabel)}</span>` +
        `<span class="guide-flow-link"><span class="guide-flow-edge">${esc(e.label ?? "")}</span><span class="guide-flow-arrow" aria-hidden="true">→</span></span>` +
        `<span class="guide-flow-node is-compact">${esc(e.toLabel)}</span>` +
        `</li>`,
    )
    .join("");
  const aria = `Workflow transitions between ${[...nodes.values()].join(", ")}`;
  return (
    `<figure class="guide-flow guide-flow-graph" role="img" aria-label="${esc(aria)}">` +
    `<div class="guide-flow-stages" aria-hidden="true">${stages}</div>` +
    `<ol class="guide-flow-steps">${transitions}</ol>` +
    `</figure>`
  );
}

function rewriteShotSrc(src: string): string {
  const m = src.trim().match(/^(?:\.\/)?guide-shots\/([a-zA-Z0-9][a-zA-Z0-9._-]*\.png)$/);
  return m ? `/guide-shots/${m[1]}` : src;
}

/** Pure Markdown renderer for docs/USER_GUIDE.md. */
export function renderGuideMarkdown(markdown: string, githubUrl = GUIDE_GITHUB_URL): RenderedGuide {
  const seenIds = new Set<string>();
  const toc: GuideTocEntry[] = [];
  let title = "Stoke User Guide";
  let skippedFirstH1 = false;
  let imageIndex = 0;

  const instance = new Marked({ gfm: true, breaks: false });
  instance.use({
    renderer: {
      heading(token: Tokens.Heading): string {
        const id = slugifyHeading(token.text, seenIds);
        const inner = this.parser.parseInline(token.tokens);
        const plain = stripInlineMarkdown(token.text);
        if (token.depth === 1 && !skippedFirstH1) {
          title = plain;
          skippedFirstH1 = true;
          return "";
        }
        if ((token.depth === 2 || token.depth === 3) && id !== "contents") {
          toc.push({ level: token.depth, id, text: plain });
        }
        return `<h${token.depth} id="${esc(id)}"><a class="guide-anchor" href="#${esc(id)}" aria-label="Link to ${esc(plain)}">#</a>${inner}</h${token.depth}>\n`;
      },
      image(token: Tokens.Image): string {
        const src = rewriteShotSrc(token.href);
        const loading = imageIndex++ === 0 ? "eager" : "lazy";
        const alt = token.text ?? "";
        const titleAttr = token.title ? ` title="${esc(token.title)}"` : "";
        return (
          `<figure class="guide-shot">` +
          `<img src="${esc(src)}" alt="${esc(alt)}"${titleAttr} loading="${loading}" decoding="async" />` +
          (alt ? `<figcaption>${esc(alt)}</figcaption>` : "") +
          `</figure>`
        );
      },
      html(token: Tokens.HTML | Tokens.Tag): string {
        // Safely rewrite the centered mobile screenshot block in USER_GUIDE.md without allowing arbitrary raw HTML.
        const imgMatch = token.text.match(/<img\s+([^>]*?)\s*\/?>/i);
        if (imgMatch) {
          const attrs = imgMatch[1];
          const srcM = attrs.match(/\bsrc="([^"]+)"/i);
          const altM = attrs.match(/\balt="([^"]*)"/i);
          const widthM = attrs.match(/\bwidth="(\d+)"/i);
          if (srcM) {
            const src = rewriteShotSrc(srcM[1]);
            const alt = altM?.[1] ?? "";
            const width = widthM ? Number(widthM[1]) : undefined;
            const style = width && width >= 180 && width <= 600 ? ` style="max-width:${width}px"` : "";
            return (
              `<figure class="guide-shot is-mobile"${style}>` +
              `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy" decoding="async" />` +
              (alt ? `<figcaption>${esc(alt)}</figcaption>` : "") +
              `</figure>\n`
            );
          }
        }
        return "";
      },
      code(token: Tokens.Code): string {
        if (token.lang?.trim().toLowerCase() === "mermaid") {
          return renderMermaidBlock(token.text) + "\n";
        }
        const lang = token.lang?.trim().replace(/[^a-zA-Z0-9_-]/g, "");
        return `<pre class="guide-code"${lang ? ` data-lang="${esc(lang)}"` : ""}><code>${esc(token.text)}</code></pre>\n`;
      },
      table(token: Tokens.Table): string {
        const headCells = token.header
          .map((cell, i) => {
            const align = token.align[i];
            const style = align ? ` style="text-align:${align}"` : "";
            return `<th${style}>${this.parser.parseInline(cell.tokens)}</th>`;
          })
          .join("");
        const bodyRows = token.rows
          .map((row) => {
            const cells = row
              .map((cell, i) => {
                const align = token.align[i];
                const style = align ? ` style="text-align:${align}"` : "";
                return `<td${style}>${this.parser.parseInline(cell.tokens)}</td>`;
              })
              .join("");
            return `<tr>${cells}</tr>`;
          })
          .join("");
        return `<div class="md-grid-scroll"><table><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>\n`;
      },
      link(token: Tokens.Link): string {
        const href = token.href ?? "";
        const inner = this.parser.parseInline(token.tokens);
        const titleAttr = token.title ? ` title="${esc(token.title)}"` : "";
        const external = /^https?:\/\//i.test(href);
        if (!external && !href.startsWith("#") && !href.startsWith("/") && !/^mailto:/i.test(href)) {
          return inner;
        }
        const extra = external ? ' target="_blank" rel="noopener noreferrer"' : "";
        return `<a href="${esc(href)}"${titleAttr}${extra}>${inner}</a>`;
      },
    },
  });

  const html = instance.parse(markdown, { async: false }) as string;
  return { title, html, toc, githubUrl };
}

/** Render the static HTML shell inside <main> for SSR first paint & non-JS GET /guide. */
export function renderGuideArticleHtml(guide: RenderedGuide): string {
  const tocItems = guide.toc
    .map(
      (item) =>
        `<li class="guide-toc-l${item.level}"><a href="#${esc(item.id)}">${esc(item.text)}</a></li>`,
    )
    .join("");
  return (
    `<article class="guide-page">` +
    `<header class="guide-head">` +
    `<div class="eyebrow">Documentation &amp; Help</div>` +
    `<div class="guide-head-row">` +
    `<h1>${esc(guide.title)}</h1>` +
    `<a class="button small guide-github-link" href="${esc(guide.githubUrl)}" target="_blank" rel="noopener noreferrer">View on GitHub</a>` +
    `</div>` +
    `</header>` +
    `<div class="guide-layout">` +
    `<aside class="guide-toc" aria-label="On this page">` +
    `<div class="eyebrow">On this page</div>` +
    `<nav><ul>${tocItems}</ul></nav>` +
    `</aside>` +
    `<div class="guide-content markdown">${guide.html}</div>` +
    `</div>` +
    `</article>`
  );
}

const VALID_SHOT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.png$/;

/**
 * Validate and serve a screenshot from docs/guide-shots/.
 * Strictly rejects traversal sequences (.., %2e, %2f, %5c, slashes, symlinks outside root).
 */
export function serveGuideShot(req: Request, shotsDir: string): Response {
  const securityHeaders = { "x-content-type-options": "nosniff" };
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: securityHeaders });
  }

  // Inspect raw URL before WHATWG URL normalization can collapse ".." segments.
  const rawAfterPrefix = req.url.split("/guide-shots/", 2)[1];
  if (rawAfterPrefix === undefined) {
    return new Response("Not Found", { status: 404, headers: securityHeaders });
  }
  const rawSegment = rawAfterPrefix.split(/[?#]/, 1)[0];
  if (
    !rawSegment ||
    rawSegment.includes("..") ||
    rawSegment.includes("/") ||
    rawSegment.includes("\\") ||
    /%2e|%2f|%5c|%00/i.test(rawSegment)
  ) {
    return new Response("Invalid screenshot path", { status: 400, headers: securityHeaders });
  }

  let filename: string;
  try {
    filename = decodeURIComponent(rawSegment);
  } catch {
    return new Response("Invalid screenshot path", { status: 400, headers: securityHeaders });
  }
  if (!VALID_SHOT_NAME.test(filename) || filename.includes("..")) {
    return new Response("Invalid screenshot filename", { status: 400, headers: securityHeaders });
  }

  if (!existsSync(shotsDir)) {
    return new Response("Not Found", { status: 404, headers: securityHeaders });
  }
  const rootReal = realpathSync(shotsDir);
  const candidate = resolve(rootReal, filename);
  if (!candidate.startsWith(rootReal + sep) || !existsSync(candidate)) {
    return new Response("Not Found", { status: 404, headers: securityHeaders });
  }
  const fileReal = realpathSync(candidate);
  if (!fileReal.startsWith(rootReal + sep)) {
    return new Response("Invalid screenshot path", { status: 400, headers: securityHeaders });
  }

  const stat = statSync(fileReal);
  if (!stat.isFile()) {
    return new Response("Not Found", { status: 404, headers: securityHeaders });
  }

  const bytes = new Uint8Array(readFileSync(fileReal));
  const etag = `"${Bun.hash(bytes).toString(36)}"`;
  const headers = new Headers({
    "content-type": "image/png",
    "x-content-type-options": "nosniff",
    "cache-control": "public, max-age=3600",
    etag,
  });
  if (req.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(req.method === "HEAD" ? null : bytes, { status: 200, headers });
}

export function serveHelpRedirect(req: Request): Response {
  const url = new URL(req.url);
  const target = "/guide" + (url.search || "");
  return new Response(null, {
    status: 302,
    headers: {
      location: target,
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    },
  });
}

export interface GuideServiceDeps {
  rootDir: string;
  githubUrl?: string;
}

export function createGuideService(deps: GuideServiceDeps) {
  const guidePath = resolve(deps.rootDir, "docs/USER_GUIDE.md");
  const shotsDir = resolve(deps.rootDir, "docs/guide-shots");
  const githubUrl = deps.githubUrl ?? GUIDE_GITHUB_URL;

  let cached: { mtimeMs: number; guide: RenderedGuide; jsonFile: File; pageFile?: { key: string; file: File; linkHeader?: string } } | undefined;

  function loadGuide(): { guide: RenderedGuide; jsonFile: File; mtimeMs: number } {
    const stat = statSync(guidePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return { guide: cached.guide, jsonFile: cached.jsonFile, mtimeMs: cached.mtimeMs };
    }
    const markdown = readFileSync(guidePath, "utf8");
    const guide = renderGuideMarkdown(markdown, githubUrl);
    const raw = new TextEncoder().encode(JSON.stringify(guide)) as Uint8Array<ArrayBuffer>;
    const jsonFile: File = {
      type: "application/json; charset=utf-8",
      raw,
      gz: Bun.gzipSync(raw, { level: 9 }),
      br: new Uint8Array(
        brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
      ),
      etag: `"${Bun.hash(raw).toString(36)}"`,
      immutable: false,
    };
    cached = { mtimeMs: stat.mtimeMs, guide, jsonFile };
    return { guide, jsonFile, mtimeMs: stat.mtimeMs };
  }

  function serveApi(req: Request): Response {
    const { jsonFile } = loadGuide();
    return serveFile(req, jsonFile, new Headers({ "x-content-type-options": "nosniff" }));
  }

  function serveShot(req: Request): Response {
    return serveGuideShot(req, shotsDir);
  }

  function serveHtml(
    req: Request,
    htmlFor: (pathname: string) => HtmlShellInfo,
    wrapBody: (mainHtml: string) => string,
  ): Response {
    const { guide, mtimeMs } = loadGuide();
    const info = htmlFor("/guide");
    const cacheKey = `${mtimeMs}:${info.html.length}`;
    if (!cached?.pageFile || cached.pageFile.key !== cacheKey) {
      const embeddedJson = JSON.stringify(guide).replaceAll("<", "\\u003c");
      const dataScript = `<script id="stoke-guide-data" type="application/json">${embeddedJson}</script>`;
      const bodyHtml = wrapBody(renderGuideArticleHtml(guide));
      let html = info.html;
      html = html.replace("<title>Stoke</title>", () => `<title>${esc(guide.title)} · Stoke</title>`);
      html = html.replace('<div id="root"></div>', () => `<div id="root" data-ssr="1">${bodyHtml}</div>${dataScript}`);
      const raw = new TextEncoder().encode(html) as Uint8Array<ArrayBuffer>;
      const file: File = {
        type: "text/html; charset=utf-8",
        raw,
        gz: Bun.gzipSync(raw, { level: 9 }),
        br: new Uint8Array(
          brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
        ),
        etag: `"${Bun.hash(raw).toString(36)}"`,
        immutable: false,
      };
      cached!.pageFile = { key: cacheKey, file, linkHeader: info.linkHeader };
    }
    const headers = new Headers({ "x-content-type-options": "nosniff" });
    if (cached!.pageFile.linkHeader) headers.set("link", cached!.pageFile.linkHeader);
    return serveFile(req, cached!.pageFile.file, headers);
  }

  return {
    loadGuide,
    serveApi,
    serveShot,
    serveHelpRedirect,
    serveHtml,
  };
}
