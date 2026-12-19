import { isImageType, sniffImage } from "../../binary/model";
import { SearchError } from "../query";
import { requestsFhirJson } from "../wire/http";
import type { NativeBinaryStream } from "./index";

function isPdfBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && Buffer.from(bytes.subarray(0, 5)).toString("ascii") === "%PDF-";
}

function isStream(value: unknown): value is NativeBinaryStream {
  return !!value && typeof value === "object" && "file" in value && "head" in value && "size" in value;
}

function cacheControlFor(scope?: string) {
  return scope === "public"
    ? "public, max-age=31536000, immutable"
    : "private, no-store";
}

function varyFor(scope?: string) {
  return scope === "public" ? "Accept" : "Accept, Cookie, Authorization";
}

// RFC 9110 §14.1.2 single byte-range parser ("bytes=start-end", "bytes=start-", "bytes=-suffix").
// Returns:
//   - "ignore": non-bytes unit, multiple ranges, or unparseable syntax -> serve full 200
//   - "unsatisfiable": valid bytes range with no bytes in [0, size) -> 416 Range Not Satisfiable
//   - { start, end }: inclusive byte offsets -> 206 Partial Content
function parseByteRange(
  header: string,
  size: number,
): "ignore" | "unsatisfiable" | { start: number; end: number } {
  const m = /^bytes=(.+)$/i.exec(header.trim());
  if (!m) return "ignore";
  const spec = m[1].trim();
  // Multi-range requests (comma-separated) fall back to 200 per RFC 9110 §14.2.
  if (!spec || spec.includes(",")) return "ignore";
  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (!parts) return "ignore";
  const [, rawStart, rawEnd] = parts;
  if (!rawStart && !rawEnd) return "ignore";
  if (size <= 0) return "unsatisfiable";
  if (!rawStart) {
    // Suffix byte range: last N bytes ("bytes=-500").
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "unsatisfiable";
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0) return "ignore";
  if (start >= size) return "unsatisfiable";
  if (!rawEnd) {
    return { start, end: size - 1 };
  }
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) return "unsatisfiable";
  return { start, end: Math.min(end, size - 1) };
}

// Fast conditional check BEFORE reading disk: returns 304 if If-None-Match
// matches the authorized Binary's version ETag.
export function nativeNotModified(
  request: Request,
  binary: any,
  options?: { scope?: string }
): Response | undefined {
  if (requestsFhirJson(request.headers.get("accept"))) return;
  if (!binary?.meta?.versionId) return;
  const etag = 'W/"' + binary.meta.versionId + '"';
  if (request.headers.get("if-none-match") !== etag) return;
  return new Response(null, {
    status: 304,
    headers: {
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      "cache-control": cacheControlFor(options?.scope),
      vary: varyFor(options?.scope),
      etag,
    },
  });
}

// Only accept an already authorized top-level Binary. Accepts either a
// streaming NativeBinaryStream (from BinaryFiles.openNative via Bun.file())
// or raw bytes (Buffer/Uint8Array) without base64 encode/decode round-trips.
// The HTTP route never takes a file name or digest, including for conditionals.
export function nativeResponse(
  request: Request,
  binary: any,
  content?: Buffer | Uint8Array | NativeBinaryStream,
  options?: { scope?: string }
) {
  if (requestsFhirJson(request.headers.get("accept"))) return;
  let head: Uint8Array;
  let size: number;
  let streamFile: NativeBinaryStream["file"] | undefined;
  let rawBytes: Buffer | undefined;
  if (isStream(content)) {
    head = content.head;
    size = content.size;
    streamFile = content.file;
  } else {
    const bytes =
      content !== undefined
        ? Buffer.isBuffer(content)
          ? content
          : Buffer.from(content)
        : binary.data
        ? Buffer.from(binary.data, "base64")
        : undefined;
    if (!bytes) throw new SearchError("Unavailable", 404);
    head = bytes;
    size = bytes.length;
    rawBytes = bytes;
  }
  const image =
    isImageType(binary.contentType) && sniffImage(head) === binary.contentType;
  const pdf = binary.contentType === "application/pdf" && isPdfBytes(head);
  const etag = 'W/"' + binary.meta.versionId + '"';
  const baseHeaders: Record<string, string> = {
    "content-type": image ? binary.contentType : pdf ? "application/pdf" : "application/octet-stream",
    "content-disposition": image ? "inline" : "attachment",
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; img-src 'self' data:; sandbox",
    "cache-control": cacheControlFor(options?.scope),
    vary: varyFor(options?.scope),
    etag,
  };
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: { ...baseHeaders, "content-length": String(size) } });
  }
  const rangeHeader = request.headers.get("range");
  const ifRange = request.headers.get("if-range")?.trim();
  const rangeAllowed =
    request.method === "GET" &&
    !!rangeHeader &&
    (!ifRange || ifRange === etag);
  if (rangeAllowed) {
    const parsed = parseByteRange(rangeHeader, size);
    if (parsed === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: {
          ...baseHeaders,
          "content-range": `bytes */${size}`,
          "content-length": "0",
        },
      });
    }
    if (parsed !== "ignore") {
      const { start, end } = parsed;
      const sliceLen = end - start + 1;
      const sliceBody: BodyInit = streamFile
        ? streamFile.slice(start, end + 1)
        : (rawBytes!.subarray(start, end + 1) as BodyInit);
      return new Response(sliceBody, {
        status: 206,
        headers: {
          ...baseHeaders,
          "content-range": `bytes ${start}-${end}/${size}`,
          "content-length": String(sliceLen),
        },
      });
    }
  }
  const fullBody: BodyInit = streamFile ?? (rawBytes! as BodyInit);
  return new Response(request.method === "HEAD" ? null : fullBody, {
    headers: { ...baseHeaders, "content-length": String(size) },
  });
}
