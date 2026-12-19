// Unified FhirStore abstraction (R1): routes native PG requests directly in-process
// to Engine / workspaceTransaction / transaction with zero loopback HTTP hops, while
// retaining an optional clean HTTP upstream implementation for external HAPI servers.
import type { SQL } from "bun";
import type { Engine } from "../engine/store";
import { workspaceTransaction } from "../engine/publication";
import { transaction } from "../engine/commit";
import { parseResource, serializeResource } from "../engine/wire";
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
const PUBLIC_ACCESS = { actor: "public", epoch: "1", scopes: ["public"] };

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
export function nativeFhirStore(db: SQL, engine: Engine, base: string): FhirStore {
  const normalizedBase = base.replace(/\/$/, "");

  async function executeTransaction(
    input: any,
    opts?: TransactionOpts,
  ): Promise<Response> {
    try {
      const writer = { actor: "synthetic-proxy", scope: "public", base: normalizedBase };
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
        { actor: "synthetic-proxy", scope: "public", base: normalizedBase },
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
        PUBLIC_ACCESS,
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
      return r.ok ? r.json() : undefined;
    },
    transaction: executeTransaction,
    put: (path, resource, opts) => executeSingleWrite("PUT", path, resource, opts),
    post: (path, resource) => executeSingleWrite("POST", path, resource),
    async expunge(path: string, params: any): Promise<Response> {
      const m = /^Composition\/([A-Za-z0-9.-]+-draft)\/\$expunge$/.exec(path.replace(/^\/+/, ""));
      const previousOnly = (params?.parameter || []).some(
        (x: any) => x?.name === "expungePreviousVersions" && x.valueBoolean === true,
      );
      if (!m || !previousOnly) {
        return Response.json(
          { resourceType: "OperationOutcome", issue: [{ severity: "error", code: "not-supported", diagnostics: "Native $expunge only supports expungePreviousVersions on draft Compositions" }] },
          { status: 400, headers: FHIR_JSON_HEADERS },
        );
      }
      const rawLimit = Number((params?.parameter || []).find((x: any) => x?.name === "limit")?.valueInteger ?? 500);
      const limit = Math.max(1, Math.min(5000, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 500));
      const beforeParam = (params?.parameter || []).find((x: any) => x?.name === "beforeVersion");
      let beforeVersion: number | undefined;
      if (beforeParam !== undefined) {
        const n = Number(beforeParam.valueInteger);
        if (!Number.isInteger(n) || n < 1) {
          return Response.json(
            { resourceType: "OperationOutcome", issue: [{ severity: "error", code: "invalid", diagnostics: "Invalid beforeVersion parameter" }] },
            { status: 400, headers: FHIR_JSON_HEADERS },
          );
        }
        if (n === 1) {
          return Response.json(
            { resourceType: "Parameters", parameter: [{ name: "count", valueInteger: 0 }] },
            { status: 200, headers: FHIR_JSON_HEADERS },
          );
        }
        beforeVersion = n;
      }
      const key = `Composition/${m[1]}`;
      try {
        const result = await db.begin(async (tx) => {
          const head = await tx`
            select r.current_version, v.body
            from resource r
            join revision v on v.key = r.key and v.version = r.current_version
            where r.key = ${key} and not r.deleted
            for share of r
          `;
          if (!head.length) return { status: 200, count: 0 };
          let headResource: any;
          try {
            headResource = head[0].body ? JSON.parse(head[0].body) : null;
          } catch {
            headResource = null;
          }
          const isRealDraft = (headResource?.extension || []).some(
            (e: any) => e?.url === "https://stoke.exe.xyz/fhir/StructureDefinition/draft-of" && e?.valueReference?.reference,
          );
          if (!isRealDraft) {
            return { status: 403, count: 0 };
          }
          const cur = Number(head[0].current_version);
          const ceiling = beforeVersion !== undefined ? Math.min(cur, beforeVersion) : cur;
          if (!(ceiling > 1)) return { status: 200, count: 0 };
          const victims = await tx`
            select v.version from revision v
            where v.key = ${key} and v.version < ${ceiling}
              and not exists (
                select 1 from term t
                where t.code = 'entity'
                  and t.key >= 'Provenance/' and t.key < 'Provenance0'
                  and t.value = ${key + "/_history/"} || v.version::text
              )
            order by v.version asc
            limit ${limit}
          `;
          if (!victims.length) return { status: 200, count: 0 };
          const versions = victims.map((r: any) => Number(r.version));
          await tx`delete from outbox where key = ${key} and version = any(${versions})`;
          const res = await tx`delete from revision where key = ${key} and version = any(${versions}) returning version`;
          return { status: 200, count: res.length };
        });
        if (result.status === 403) {
          return Response.json(
            { resourceType: "OperationOutcome", issue: [{ severity: "error", code: "forbidden", diagnostics: "Target Composition is not a draft" }] },
            { status: 403, headers: FHIR_JSON_HEADERS },
          );
        }
        return Response.json(
          { resourceType: "Parameters", parameter: [{ name: "count", valueInteger: result.count }] },
          { status: 200, headers: FHIR_JSON_HEADERS },
        );
      } catch (err) {
        return errorResponse(err);
      }
    },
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
      return r.ok ? r.json() : undefined;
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
        body: JSON.stringify(tx),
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
        body: JSON.stringify(resource),
      });
    },
    post(path: string, resource: any, headers?: Headers) {
      const h = new Headers(headers);
      h.set("content-type", "application/fhir+json");
      h.set("accept", "application/fhir+json");
      return fetch(urlFor(path), { method: "POST", headers: h, body: JSON.stringify(resource) });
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
