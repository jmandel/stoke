// Shared pure text, JSON, HTML-to-Markdown, MIME, and redaction helpers for Whova scripts.
import { Parser } from "htmlparser2";
import { decodeHTML } from "entities";
import { PRIVATE_LINK_RE, scrub, stripVirtualMeetingLinks } from "../../src/port/sitePolicy";

/** Strip NUL bytes, normalize CRLF to LF, and trim (preserves newlines). */
export function cleanText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replaceAll("\u0000", "").replace(/\r\n?/g, "\n").trim();
}

/** Strip NUL bytes and collapse all whitespace runs into single spaces. */
export function cleanInlineText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replaceAll("\u0000", "").replace(/\s+/g, " ").trim();
}

export function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const SKIP_TAGS = new Set(["script", "style", "noscript", "template"]);
const BLOCK_OPEN_TAGS = new Set(["p", "div", "section", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "blockquote"]);
const BLOCK_CLOSE_TAGS = new Set(["p", "div", "section", "ul", "ol", "table"]);

export function htmlToMarkdown(raw: string | null | undefined): string {
  const input = cleanText(raw);
  if (!input) return "";
  if (!/[<&]/.test(input)) return input;
  const parts: string[] = [];
  const linkStack: (string | undefined)[] = [];
  let skipDepth = 0;
  let cellOpen = false;
  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const tag = name.toLowerCase();
        if (SKIP_TAGS.has(tag)) {
          skipDepth++;
          return;
        }
        if (skipDepth > 0) return;
        if (tag === "br") {
          parts.push("\n");
        } else if (BLOCK_OPEN_TAGS.has(tag)) {
          parts.push("\n\n");
          cellOpen = false;
        } else if (tag === "td" || tag === "th") {
          if (cellOpen) {
            while (parts.length && /^[ \t\n]+$/.test(parts[parts.length - 1]!)) parts.pop();
            parts.push(" | ");
          }
          cellOpen = true;
        } else if (tag === "li") {
          parts.push("\n- ");
        } else if (tag === "a") {
          const href = cleanText(attribs.href);
          linkStack.push(/^https?:\/\//i.test(href) ? href : undefined);
          if (linkStack.at(-1)) parts.push("[");
        }
      },
      ontext(text) {
        if (skipDepth > 0) return;
        let decoded = decodeHTML(text);
        if (linkStack.at(-1)) {
          decoded = decoded.replace(/([[\]])/g, "\\$1");
        }
        parts.push(decoded);
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (SKIP_TAGS.has(tag)) {
          if (skipDepth > 0) skipDepth--;
          return;
        }
        if (skipDepth > 0) return;
        if (tag === "a") {
          const href = linkStack.pop();
          if (href) parts.push(`](${href})`);
        } else if (BLOCK_CLOSE_TAGS.has(tag)) {
          parts.push("\n\n");
          cellOpen = false;
        } else if (tag === "tr") {
          cellOpen = false;
        }
      },
    },
    { decodeEntities: false },
  );
  parser.write(input);
  parser.end();
  return parts
    .join("")
    .replaceAll("\u0000", "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function redactForSite(text: string, stripSecrets: boolean, stripVirtual: boolean): string {
  let out = cleanText(text);
  if (!out) return "";
  if (stripVirtual) out = stripVirtualMeetingLinks(out);
  if (stripSecrets) out = scrub(out);
  return out.trim();
}

export function unixToIso(ts: number | null | undefined): string | undefined {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return undefined;
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function safeDate(raw: string | null | undefined): string | undefined {
  const s = cleanText(raw);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined;
}

export function inferMime(docType?: string | null, filename?: string | null, fallback?: string | null): string {
  const f = cleanText(fallback);
  if (f && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(f)) return f.toLowerCase();
  const ext = (cleanText(docType) || cleanText(filename).split(".").pop() || "").toLowerCase();
  switch (ext) {
    case "pdf":
      return "application/pdf";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case "ppt":
      return "application/vnd.ms-powerpoint";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "doc":
      return "application/msword";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "xls":
      return "application/vnd.ms-excel";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "csv":
      return "text/csv";
    case "txt":
      return "text/plain";
    default:
      return "application/octet-stream";
  }
}

export function isSafeRasterMime(mime?: string | null): boolean {
  const m = (mime ?? "").toLowerCase().split(";")[0].trim();
  return m.startsWith("image/") && !m.includes("svg") && !m.includes("html");
}

export function resolveVideoUrl(row: {
  service: string | null;
  url: string | null;
  embed_url: string | null;
  details_json: string | null;
}): string | undefined {
  const svc = cleanText(row.service).toLowerCase();
  if (svc === "zoom") return undefined;
  const det = safeJson<Record<string, any>>(row.details_json, {});
  const direct = cleanText(row.url) || cleanText(row.embed_url) || cleanText(det.url);
  if (direct && /^https?:\/\//i.test(direct) && !PRIVATE_LINK_RE.test(direct)) return direct;
  const id = cleanText(det.id != null ? String(det.id) : "");
  if (!id) return undefined;
  if (svc === "vimeo" && /^\d+$/.test(id)) return `https://vimeo.com/${id}`;
  if (svc === "youtube" && /^[A-Za-z0-9_-]{6,32}$/.test(id)) return `https://www.youtube.com/watch?v=${id}`;
  if (svc === "wistia" && /^[A-Za-z0-9_-]{4,64}$/.test(id)) return `https://fast.wistia.net/embed/iframe/${id}`;
  return undefined;
}
