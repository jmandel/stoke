// Unified FhirStore abstraction (R1): routes native PG requests directly in-process
// to Engine / workspaceTransaction / transaction with zero loopback HTTP hops, while
// retaining an optional clean HTTP upstream implementation for external HAPI servers.
import type { SQL } from "bun";
import type { Engine } from "../engine/store";
import { workspaceTransaction } from "../engine/publication";
import { transaction } from "../engine/commit";
import { parseJson, parseResource, serializeResource } from "../engine/wire";
import { SearchError } from "../engine/query";

export interface TransactionOpts {
  prefer?: string;
  commentReceipt?: { operation: string; digest: string };
  ballotOwner?: string;
}

export interface FhirStore {
  readonly native: boolean;
  /** Logical FHIR base URL (used for rewriting URLs when external upstream is configured). */
  readonly base: string;
  /** Execute a FHIR HTTP-like request (in-process on native PG, fetch() on external upstream). */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** Read a JSON FHIR resource or Bundle, returning undefined on non-OK responses. */
  read(path: string): Promise<any>;
  /** Execute a FHIR transaction Bundle. */
  transaction(tx: any, opts?: TransactionOpts): Promise<Response>;
  /** Write a single resource by PUT (e.g. GitHub auto-provisioned Practitioner). */
  put(path: string, resource: any, opts?: { ifMatch?: string; ifNoneMatch?: string }): Promise<Response>;
  /** Create a single resource by POST (e.g. POST Practitioner). */
  post(path: string, resource: any, headers?: Headers): Promise<Response>;
  /** Optional $expunge for external HAPI upstreams (undefined on native PG). */
  expunge?: (path: string, params: any) => Promise<Response>;
}

const FHIR_JSON_HEADERS = { "content-type": "application/fhir+json" };

function errorResponse(err: unknown): Response {
  const status = err instanceof SearchError ? err.status : 500;
  return Response.json(
    {
      resourceType: "OperationOutcome",
      issue: [
        {
          severity: "error",
          code: status === 409 || status === 412 ? "conflict" : "processing",
          diagnostics: err instanceof SearchError ? err.message : "FHIR request failed",
        },
      ],
    },
    { status, headers: FHIR_JSON_HEADERS },
  );
}

/**
 * In-process native PostgreSQL FhirStore.
 * Eliminates the loopback HTTP hop (`engine-bridge.ts`) completely.
 */
export function nativeFhirStore(db: SQL, engine: Engine, base: string, scope = "public"): FhirStore {
  const normalizedBase = base.replace(/\/$/, "");
  const access = { actor: scope, epoch: "1", scopes: [scope] };

  async function executeTransaction(
    input: any,
    opts?: TransactionOpts,
  ): Promise<Response> {
    try {
      const writer = { actor: "synthetic-proxy", scope, base: normalizedBase };
      let replayed = false;
      const comment =
        opts?.commentReceipt && input?.entry?.[0]?.request?.url === "Communication"
          ? {
              key: opts.commentReceipt.operation,
              digest: opts.commentReceipt.digest,
              onReplay: () => { replayed = true; },
            }
          : undefined;
      const result = await workspaceTransaction(db, writer, input, comment, opts?.ballotOwner);
      return new Response(serializeResource(result), {
        headers: replayed
          ? { ...FHIR_JSON_HEADERS, "x-stoke-replayed": "1" }
          : FHIR_JSON_HEADERS,
      });
    } catch (err) {
      return errorResponse(err);
    }
  }

  async function executeSingleWrite(
    method: "POST" | "PUT" | "DELETE",
    path: string,
    resource?: any,
    opts?: { ifMatch?: string; ifNoneMatch?: string },
  ): Promise<Response> {
    try {
      const result = await transaction(
        db,
        { actor: "synthetic-proxy", scope, base: normalizedBase },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              ...(resource !== undefined ? { resource } : {}),
              request: {
                method,
                url: path,
                ...(opts?.ifMatch ? { ifMatch: opts.ifMatch } : {}),
                ...(opts?.ifNoneMatch ? { ifNoneMatch: opts.ifNoneMatch } : {}),
              },
            },
          ],
        },
      );
      const e = result.entry[0];
      const status = parseInt(e.response.status) || 200;
      const headers: Record<string, string> = { ...FHIR_JSON_HEADERS };
      if (e.response.etag) headers.etag = e.response.etag;
      if (e.response.location) headers.location = `${normalizedBase}/${e.response.location}`;
      if (e.response.lastModified) headers["last-modified"] = new Date(e.response.lastModified).toUTCString();
      return new Response(e.resource ? serializeResource(e.resource) : null, { status, headers });
    } catch (err) {
      return errorResponse(err);
    }
  }

  async function dispatch(rawPath: string, init?: RequestInit): Promise<Response> {
    const cleanPath = rawPath.replace(/^\/+/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    const hdrs = new Headers(init?.headers);
    if (!hdrs.has("accept")) hdrs.set("accept", "application/fhir+json");

    try {
      if (method === "POST" && !cleanPath) {
        const text = typeof init?.body === "string" ? init.body : await new Response(init?.body).text();
        let input: any;
        try {
          input = parseResource(text);
        } catch (e) {
          throw new SearchError((e as Error).message, 400);
        }
        const key = hdrs.get("x-stoke-comment-operation");
        const digest = hdrs.get("x-stoke-comment-digest");
        return executeTransaction(input, {
          commentReceipt: key && digest ? { operation: key, digest } : undefined,
          ballotOwner: hdrs.get("x-stoke-ballot-owner") ?? undefined,
        });
      }
      if (method === "PUT" || method === "DELETE" || (method === "POST" && !cleanPath.endsWith("/_search") && !cleanPath.includes("/$"))) {
        const text = init?.body ? (typeof init.body === "string" ? init.body : await new Response(init.body).text()) : "";
        let input: any;
        try {
          input = text ? parseResource(text) : undefined;
        } catch (e) {
          throw new SearchError((e as Error).message, 400);
        }
        return executeSingleWrite(method as "POST" | "PUT" | "DELETE", cleanPath, input, {
          ifMatch: hdrs.get("if-match") ?? undefined,
          ifNoneMatch: hdrs.get("if-none-match") ?? undefined,
        });
      }
      const targetUrl = new URL(cleanPath ? `${normalizedBase}/${cleanPath}` : normalizedBase);
      if (method === "GET" && targetUrl.pathname.slice(new URL(normalizedBase).pathname.length + 1).includes("/")) {
        targetUrl.searchParams.delete("_elements");
      }
      return await engine.handle(
        new Request(targetUrl.href, { method, headers: hdrs, body: init?.body, signal: init?.signal }),
        access,
      );
    } catch (err) {
      return errorResponse(err);
    }
  }

  return {
    native: true,
    base: normalizedBase,
    fetch: dispatch,
    async read(path: string) {
      const r = await dispatch(path, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
      if (!r.ok) return undefined;
      const body = await r.text();
      return body ? parseJson(body) : undefined;
    },
    transaction: executeTransaction,
    put: (path, resource, opts) => executeSingleWrite("PUT", path, resource, opts),
    post: (path, resource) => executeSingleWrite("POST", path, resource),
  };
}

/**
 * Optional external HTTP upstream FhirStore (for legacy external HAPI deployments).
 */
export function httpFhirStore(upstream: string): FhirStore {
  const normalizedBase = upstream.replace(/\/$/, "");
  const urlFor = (path: string) => {
    const clean = path.replace(/^\/+/, "");
    return clean ? `${normalizedBase}/${clean}` : normalizedBase;
  };
  return {
    native: false,
    base: normalizedBase,
    fetch(path: string, init?: RequestInit) {
      return fetch(urlFor(path), init);
    },
    async read(path: string) {
      const r = await fetch(urlFor(path), {
        headers: { accept: "application/fhir+json", "cache-control": "no-cache" },
      });
      if (!r.ok) return undefined;
      const body = await r.text();
      return body ? parseJson(body) : undefined;
    },
    transaction(tx: any, opts?: TransactionOpts) {
      return fetch(normalizedBase, {
        method: "POST",
        headers: {
          "content-type": "application/fhir+json",
          accept: "application/fhir+json",
          ...(opts?.prefer ? { prefer: opts.prefer } : {}),
          ...(opts?.ballotOwner ? { "x-stoke-ballot-owner": opts.ballotOwner } : {}),
          ...(opts?.commentReceipt
            ? {
                "x-stoke-comment-operation": opts.commentReceipt.operation,
                "x-stoke-comment-digest": opts.commentReceipt.digest,
              }
            : {}),
        },
        body: serializeResource(tx),
      });
    },
    put(path: string, resource: any, opts?: { ifMatch?: string; ifNoneMatch?: string }) {
      return fetch(urlFor(path), {
        method: "PUT",
        headers: {
          "content-type": "application/fhir+json",
          accept: "application/fhir+json",
          ...(opts?.ifMatch ? { "if-match": opts.ifMatch } : {}),
          ...(opts?.ifNoneMatch ? { "if-none-match": opts.ifNoneMatch } : {}),
        },
        body: serializeResource(resource),
      });
    },
    post(path: string, resource: any, headers?: Headers) {
      const h = new Headers(headers);
      h.set("content-type", "application/fhir+json");
      h.set("accept", "application/fhir+json");
      return fetch(urlFor(path), { method: "POST", headers: h, body: serializeResource(resource) });
    },
    expunge(path: string, params: any) {
      return fetch(urlFor(path), {
        method: "POST",
        headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" },
        body: JSON.stringify(params),
      });
    },
  };
}
