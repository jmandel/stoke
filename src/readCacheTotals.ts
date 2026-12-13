import { depsOf, type ReadCache } from "./readCache";

// A cold list asks HAPI for exactly what the caller requested. Remember only an
// explicit, accurate Bundle.total. A later page or a re-sort can then read the
// rows without repeating COUNT(DISTINCT). Only apply this to Task filters whose
// membership the write path can prove. Other queries retain HAPI's behavior.
function plan(path: string) {
  if (!path.startsWith("Task?") || !path.includes("_total=accurate")) return;
  const q = new URLSearchParams(path.slice(5));
  if (q.getAll("_total").length !== 1 || q.get("_total") !== "accurate" || q.has("_summary") || q.has("_format"))
    return;
  if (q.getAll("_count").length !== 1 || !/^[1-9]\d*$/.test(q.get("_count")!)) return;
  if (q.getAll("_offset").length > 1 || !/^\d+$/.test(q.get("_offset") ?? "0")) return;
  const offset = Number(q.get("_offset") ?? 0);
  if (!Number.isSafeInteger(offset)) return;
  q.set("_total", "none");
  const rows = "Task?" + q;
  for (const k of ["_total", "_offset", "_count", "_sort", "_elements", "_pretty"]) q.delete(k);
  q.append("_summary", "count");
  const count = "Task?" + q;
  const deps = depsOf(count);
  if (!deps?.some((d) => d !== "*" && d.membership)) return;
  return { count, deps, rows, offset };
}

function searchSet(text: string) {
  try {
    const b = JSON.parse(text);
    if (b?.resourceType === "Bundle" && b.type === "searchset" && Array.isArray(b.entry ?? [])) return b;
  } catch {
    /* A non-JSON response stays with HAPI. */
  }
}

export async function taskSearchWithTotal(
  cache: ReadCache,
  path: string,
  scope: string,
  bypass: boolean,
  load: (path: string) => Promise<Response>,
  rows: (path: string) => Promise<Response>,
  stats?: { totalsReused: number; totalsRetried: number },
): Promise<Response> {
  const p = !bypass && plan(path);
  if (!p) return load(path);
  const retry = () => {
    if (stats) stats.totalsRetried++;
    return load(path);
  };
  const key = "total\n" + scope + p.count;
  const prev = cache.peek(key);
  const start = cache.revision();
  const response = await (prev ? rows(p.rows) : load(path));
  if (response.status !== 200 || !/application\/(?:fhir\+)?json\b/i.test(response.headers.get("content-type") ?? "")) {
    if (!prev) return response;
    if (response.status >= 500) return response;
    await response.body?.cancel();
    return retry();
  }
  const text = await response.text();
  const b = searchSet(text);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  if (!prev) {
    // A write while HAPI was answering may already have invalidated this total.
    if (Number.isSafeInteger(b?.total) && b.total >= 0 && cache.revision() === start)
      cache.put(key, p.deps, { status: 200, headers: [], body: String(b.total) });
    return new Response(text, { headers });
  }
  const total = Number(prev.body);
  const matches = b?.entry?.filter((e: any) => !e.search?.mode || e.search.mode === "match").length ?? 0;
  const next = b?.link?.some((l: any) => l.relation === "next");
  // On a concurrent change, expiration, or evidence that the total is out of
  // date, ask HAPI again in one request. Never infer a total from a short page.
  if (
    prev !== cache.peek(key) ||
    !b ||
    b.signature ||
    !Number.isSafeInteger(total) ||
    (b.total !== undefined && b.total !== total) ||
    (matches > 0 && p.offset + matches > total) ||
    (next && p.offset + matches >= total) ||
    (!next && p.offset + matches < total)
  ) {
    return retry();
  }
  // Keep entries byte-for-byte (FHIR decimal precision, XHTML, etc.). Replace
  // only the Bundle header and reflect the original total preference in links.
  const head = /^(\s*\{\s*"resourceType"\s*:\s*"Bundle"\s*,)/;
  if (!head.test(text)) return retry();
  const boundary = text.search(/"entry"\s*:/);
  const split = boundary === -1 ? text.length : boundary;
  let prefix = text.slice(0, split).replace(/([?&])_total=none(?=[&"])/g, "$1_total=accurate");
  if (b.total === undefined) prefix = prefix.replace(head, '$1"total":' + total + ",");
  headers.delete("etag");
  if (stats) stats.totalsReused++;
  return new Response(prefix + text.slice(split), { headers });
}
