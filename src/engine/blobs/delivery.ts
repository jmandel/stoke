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
    : "private, max-age=86400";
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
      "x-content-type-options": "nosniff",
      "cache-control": cacheControlFor(options?.scope),
      vary: "Accept",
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
  let body: BodyInit;
  if (isStream(content)) {
    head = content.head;
    size = content.size;
    body = content.file;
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
    body = bytes as BodyInit;
  }
  const image =
    isImageType(binary.contentType) && sniffImage(head) === binary.contentType;
  const pdf = binary.contentType === "application/pdf" && isPdfBytes(head);
  const etag = 'W/"' + binary.meta.versionId + '"';
  const headers = {
    "content-type": image ? binary.contentType : pdf ? "application/pdf" : "application/octet-stream",
    "content-disposition": image ? "inline" : "attachment",
    "content-length": String(size),
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; img-src 'self' data:; sandbox",
    "cache-control": cacheControlFor(options?.scope),
    vary: "Accept",
    etag,
  };
  if (request.headers.get("if-none-match") === etag)
    return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : body, { headers });
}
