// Thin FHIR REST client. Every request is recorded so the UI can show
// exactly which FHIR interactions back each screen.

export const FHIR_BASE = "/fhir";

let actingAs = "";
/** Without GitHub sign-in the server attributes writes to the user picked in the UI. */
export const setActingAs = (id: string) => { actingAs = id; };
export const actingAsId = () => actingAs;

/** Honor the proxy's short Retry-After on an active FHIR read, once.
 * Never replay a write or keep a superseded search alive. */
export async function workspaceFetch(url: URL | string, init: RequestInit, send: (url: URL | string, init: RequestInit) => Promise<Response> = fetch) {
  const account = actingAsId();
  const response = await send(url, init);
  if (response.status !== 503 || init.method !== "GET" ||
      !(typeof url === "string" ? url : url.pathname).startsWith(FHIR_BASE + "/")) return response;
  const delay = response.headers.get("Retry-After");
  if (!delay || !/^[0-3]$/.test(delay)) return response;
  const signal = init.signal;
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, Number(delay) * 1000 + Math.random() * 200);
    function cancel() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", cancel, {once:true});
  });
  signal?.throwIfAborted();
  if (account !== actingAsId()) throw new DOMException("Account changed", "AbortError");
  await response.body?.cancel();
  return send(url, init);
}

export interface LogEntry { id: number; method: string; url: string; status?: number; ms?: number; at: number; summary?: string; body?: any; response?: any }

let seq = 0;
const log: LogEntry[] = [];
const listeners = new Set<() => void>();
export const fhirLog = {
  entries: () => log,
  subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); },
};
const emit = () => listeners.forEach((f) => f());

export class FhirError extends Error {
  constructor(public status: number, public outcome: any) {
    super(outcome?.issue?.map((i: any) => i.diagnostics).join("; ") || `HTTP ${status}`);
  }
}

export async function fhir<T = any>(method: string, path: string, body?: any, headers: Record<string, string> = {}, quiet = false): Promise<T> {
  const res = await fhirRequest(method, path, body, headers, quiet);
  if (!res.ok) throw new FhirError(res.status, res.json);
  return res.json as T;
}

export interface FhirResponse { ok: boolean; status: number; statusText: string; ms: number; bytes: number; headers: Record<string, string>; json: any }

/** Like fhir(), but resolves with the status, timing and headers instead of throwing on errors. */
export async function fhirRequest(method: string, path: string, body?: any, headers: Record<string, string> = {}, quiet = false, signal?: AbortSignal): Promise<FhirResponse> {
  const entry: LogEntry = { id: ++seq, method, url: path, at: Date.now(), body };
  if (!quiet) { log.unshift(entry); if (log.length > 200) log.pop(); emit(); }
  const t0 = performance.now();
  // A search posted as a form (POST <Type>/_search): the parameters, not a resource.
  const form = body instanceof URLSearchParams;
  const r = await workspaceFetch(`${FHIR_BASE}/${path}`, {
    method, signal,
    headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": form ? "application/x-www-form-urlencoded" : "application/fhir+json" } : {}), ...(actingAs && method !== "GET" && !form ? { "x-stoke-acting-as": actingAs } : {}), ...headers },
    body: form ? body.toString() : body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  entry.status = r.status;
  entry.ms = Math.round(performance.now() - t0);
  entry.response = json;
  if (json?.resourceType === "Bundle") entry.summary = `Bundle · ${json.total ?? json.entry?.length ?? 0} ${json.total != null ? "total" : "entries"}`;
  else if (json?.resourceType) entry.summary = `${json.resourceType}/${json.id ?? ""}${json.meta?.versionId ? ` v${json.meta.versionId}` : ""}`;
  if (!quiet) emit();
  if (r.ok && method !== "GET" && !form) recordOwnWrites(r.headers.get("location"), json);
  const hs: Record<string, string> = {};
  r.headers.forEach((v, k) => { hs[k] = v; });
  return { ok: r.ok, status: r.status, statusText: r.statusText, ms: entry.ms, bytes: text.length, headers: hs, json };
}

/**
 * The versions this tab wrote ("Task/x/_history/3"), so live updates can skip the tab's own
 * changes (src/live/client.ts). Bounded; the oldest are forgotten first.
 */
export const ownWrites = new Set<string>();
function recordOwnWrites(location: string | null, json: any) {
  const add = (ref?: string) => {
    const m = ref && /([A-Z][A-Za-z]+\/[^/]+\/_history\/[^/?]+)/.exec(ref);
    if (!m) return;
    ownWrites.add(m[1]);
    if (ownWrites.size > 500) ownWrites.delete(ownWrites.values().next().value!);
  };
  add(location ?? undefined);
  if (json?.resourceType && json.id && json.meta?.versionId && json.resourceType !== "Bundle") add(`${json.resourceType}/${json.id}/_history/${json.meta.versionId}`);
  for (const e of json?.resourceType === "Bundle" ? json.entry || [] : []) add(e.response?.location);
}

/**
 * The full result set of a search. With a `_count`, pages by `_offset` in a stable order (`_sort=_id`
 * unless the search sorts): HAPI's `next` links stop after about 3,000 results (seen with 50,000 mirrored
 * Jira issues), offset pages don't. Without one, follows `next` links.
 */
export async function searchAll(path: string, quiet = false): Promise<any[]> {
  const out: any[] = [];
  const count = Number(/[?&]_count=(\d+)/.exec(path)?.[1] ?? 0);
  if (count) {
    const base = /[?&]_sort=/.test(path) ? path : `${path}${path.includes("?") ? "&" : "?"}_sort=_id`;
    for (let offset = 0; ; offset += count) {
      const b = await fhir("GET", offset ? `${base}&_offset=${offset}` : base, undefined, {}, quiet);
      const matches = (b.entry || []).filter((e: any) => e.search?.mode !== "include");
      for (const e of b.entry || []) if (e.search?.mode !== "include") out.push(e.resource);
      if (matches.length < count || !b.link?.some((l: any) => l.relation === "next")) return out;
    }
  }
  let b = await fhir("GET", path, undefined, {}, quiet);
  for (;;) {
    for (const e of b.entry || []) if (e.search?.mode !== "include") out.push(e.resource);
    const next = b.link?.find((l: any) => l.relation === "next")?.url;
    if (!next) break;
    b = await fhir("GET", next.replace(/^.*?\/fhir\/?/, ""), undefined, {}, quiet);
  }
  return out;
}

/** Update with optimistic locking on the version we last saw. */
export function update(resource: any) {
  const v = resource.meta?.versionId;
  return fhir("PUT", `${resource.resourceType}/${resource.id}`, resource, v ? { "if-match": `W/"${v}"` } : {});
}
