import { isImageType, sniffImage } from "../../binary/model";
import { SearchError } from "../query";
import { requestsFhirJson } from "../wire/http";

// Only accept an already authorized, hydrated top-level Binary. The HTTP
// route never takes a file name or digest, including for conditional reads.
export function nativeResponse(request: Request, binary: any) {
  if (requestsFhirJson(request.headers.get("accept")))
    return;
  if (!binary.data) throw new SearchError("Unavailable", 404);
  const bytes = Buffer.from(binary.data, "base64");
  const image =
    isImageType(binary.contentType) && sniffImage(bytes) === binary.contentType;
  const etag = 'W/"' + binary.meta.versionId + '"';
  const headers = {
    "content-type": image ? binary.contentType : "application/octet-stream",
    "content-disposition": image ? "inline" : "attachment",
    "content-length": String(bytes.length),
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; img-src 'self' data:; sandbox",
    "cache-control": "private, no-store",
    vary: "Accept",
    etag,
  };
  if (request.headers.get("if-none-match") === etag)
    return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : bytes, { headers });
}
