// Async gzip compression helpers (avoiding main-thread blocking Bun.gzipSync).
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { pickEncoding } from "../appBundle";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** Responses at least this long are gzipped for clients that accept it. */
export const GZIP_MIN = 1024;

export const acceptsGzip = (req: Request) =>
  pickEncoding(req.headers.get("accept-encoding"), false) === "gzip";

export async function compressGzip(data: string | Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const buf = await gzipAsync(typeof data === "string" ? Buffer.from(data, "utf8") : data);
  // Copy into a fresh ArrayBuffer-backed Uint8Array for Web Response compatibility.
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy;
}

export async function decompressGzip(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const buf = await gunzipAsync(data);
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy;
}

/** Async gzip a /fhir (or JSON/XML/text) response for clients that accept it. */
export async function gzipped(req: Request, res: Response): Promise<Response> {
  if (
    !acceptsGzip(req) ||
    res.headers.has("content-encoding") ||
    res.headers.has("content-range") ||
    !res.body ||
    res.status === 204 ||
    res.status === 206 ||
    res.status === 304
  ) {
    return res;
  }
  const type = res.headers.get("content-type") ?? "";
  if (!/json|xml|text\//.test(type) || /event-stream/.test(type)) return res;
  const text = await res.text();
  const headers = new Headers(res.headers);
  headers.append("vary", "accept-encoding");
  if (text.length < GZIP_MIN) return new Response(text, { status: res.status, headers });
  const gz = await compressGzip(text);
  headers.set("content-encoding", "gzip");
  headers.delete("content-length");
  return new Response(gz, { status: res.status, headers });
}
