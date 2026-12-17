import { isSearchMatch } from "./scan";

export const FHIR_BASE = "/fhir";

let actingAs = "";
/** Without GitHub sign-in the server attributes writes to the user picked in the UI. */
export const setActingAs = (id: string) => { actingAs = id; };
export const actingAsId = () => actingAs;

/** Honor the proxy's short Retry-After on an active FHIR read, once.
 * Never replay a write or keep a superseded search alive. */
export async function workspaceFetch(
  url: URL | string,
  init: RequestInit,
  send: (url: URL | string, init: RequestInit) => Promise<Response> = fetch,
  onRetry?: () => void,
) {
  const account = actingAsId();
  const response = await send(url, init);
  if (response.status !== 503 || init.method !== "GET" ||
      !(typeof url === "string" ? url : url.pathname).startsWith(FHIR_BASE + "/")) return response;
  const delay = response.headers.get("Retry-After");
  if (!delay || !/^[0-3]$/.test(delay)) return response;
  const signal = init.signal;
  signal?.throwIfAborted();
  onRetry?.();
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

export class FhirError extends Error {
  constructor(public status: number, public outcome: any) {
    super(outcome?.issue?.map((i: any) => i.diagnostics).join("; ") || `HTTP ${status}`);
  }
}

export async function fhir<T = any>(method: string, path: string, body?: any, headers: Record<string, string> = {}): Promise<T> {
  const res = await fhirRequest(method, path, body, headers);
  if (!res.ok) throw new FhirError(res.status, res.json);
  return res.json as T;
}

/** Return the status and parsed body so coediting can handle conflicts. */
export async function fhirRequest(method: string, path: string, body?: any, headers: Record<string, string> = {}, signal?: AbortSignal) {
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
  if (r.ok && method !== "GET" && !form) recordOwnWrites(r.headers.get("location"), json);
  return { ok: r.ok, status: r.status, json };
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

/** Draft lookup and publication evidence follow the server's continuation links. */
export async function searchAll(path: string): Promise<any[]> {
  const out: any[] = [];
  let b = await fhir("GET", path);
  for (;;) {
    for (const e of b.entry || []) if (isSearchMatch(e)) out.push(e.resource);
    const next = b.link?.find((l: any) => l.relation === "next")?.url;
    if (!next) break;
    b = await fhir("GET", next.replace(/^.*?\/fhir\/?/, ""));
  }
  return out;
}
