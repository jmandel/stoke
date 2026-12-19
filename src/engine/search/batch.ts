import { instanceAddress } from "../wire/address";
import { jsonNestingExceeds } from "../../server/csrf";
import { parseProjection } from "./projection";
import { SearchError } from "./traversal";

export type BatchRead = { path: string; kind: string; search: boolean; params: URLSearchParams };

// The native reader accepts one small, read-only FHIR batch. Validate the
// whole envelope before scheduling. Dispatch directly to the reader. Never
// fetch a caller-supplied URL, recurse into the gateway or invoke a writer.
export async function batchReads(req: Request): Promise<BatchRead[]> {
  if (!/^application\/(?:fhir\+)?json(?:\s*;|$)/i.test(req.headers.get("content-type")?.trim() ?? ""))
    throw new SearchError("Expected a FHIR JSON batch", 415);
  const text = await req.text();
  if (Buffer.byteLength(text) > 65536) throw new SearchError("Batch is too large", 413);
  if (jsonNestingExceeds(text)) throw new SearchError("JSON nesting limit exceeded", 400);
  let bundle;
  try {
    bundle = JSON.parse(text);
  } catch {
    throw new SearchError("Invalid JSON batch");
  }
  if (
    bundle?.resourceType !== "Bundle" ||
    bundle.type !== "batch" ||
    !Array.isArray(bundle.entry) ||
    !bundle.entry.length ||
    bundle.entry.length > 8 ||
    bundle.modifierExtension !== undefined
  )
    throw new SearchError("Expected a read-only batch with 1 to 8 entries");
  let remaining = 256;
  return bundle.entry.map((item: any) => {
    const request = item?.request;
    const path = request?.url;
    if (
      item?.response !== undefined ||
      item?.search !== undefined ||
      item?.resource !== undefined ||
      item?.modifierExtension !== undefined ||
      request?.method !== "GET" ||
      Object.keys(request).some((k) => k !== "method" && k !== "url") ||
      typeof path !== "string" ||
      /[\x00-\x20#\\]/.test(path)
    )
      throw new SearchError("Expected an unconditional relative GET");
    const [route] = path.split("?", 1);
    const first = route.split("/")[0];
    if (first === "Binary") throw new SearchError("Use a separate request for Binary");
    if (first === "Subscription") throw new SearchError("Use a separate request for Subscription");
    const search = /^[A-Z][A-Za-z]+$/.test(route) || route === "Task/$or";
    if (
      !search &&
      (!instanceAddress.test(route) ||
        /\/\.{1,2}(?:\/|$)/.test(route))
    )
      throw new SearchError("Expected a resource read or type search");
    const params = new URLSearchParams(path.slice(route.length + 1));
    if (
      [...params.keys()].some(
        (k) => k === "_cursor" || k.startsWith("_revinclude") || k === "_include:iterate",
      )
    )
      throw new SearchError("Use a separate GET for continuations and graph expansion");
    if (!search) parseProjection(params, route.split("/")[0]);
    const count = search ? (params.get("_count") ?? "50") : "1";
    if (
      params.getAll("_count").length > 1 ||
      !/^\d{1,3}$/.test(count) ||
      Number(count) > 100 ||
      (remaining -= Number(count)) < 0
    )
      throw new SearchError("Use at most 100 matches per entry and 256 per batch", 422);
    return { path, kind: route, params, search };
  });
}
