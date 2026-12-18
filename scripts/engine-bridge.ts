// Loopback FHIR adapter for an isolated public-only workspace. The Bun
// application owns authentication and business rules for every external call.
import type { SQL } from "bun";
import type { BinaryFiles } from "../src/engine/blobs";
import { Engine } from "../src/engine/store";
import { workspaceTransaction } from "../src/engine/publication";
import { transaction } from "../src/engine/commit";
import { parseResource, serializeResource } from "../src/engine/wire";
import { SearchError } from "../src/engine/query";

export function startBridge(db: SQL, base?: string, files?: BinaryFiles) {
  const access = { actor: "public", epoch: "1", scopes: ["public"] };
  const headers = { "content-type": "application/fhir+json" };
  let engine: Engine;
  const backend = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/fhir\/?/, "");
      try {
        if (req.method === "POST" && !path) {
          const raw = await req.text();
          const input = parseResource(raw);
          const writer = { actor: "synthetic-proxy", scope: "public", base: base ?? engine.base };
          // The proxy rechecks the principal, token scope and thread on each
          // attempt. Only it constructs these two hashes on the loopback hop.
          const key = req.headers.get("x-stoke-comment-operation");
          const digest = req.headers.get("x-stoke-comment-digest");
          let replayed = false;
          const comment = key && digest && input.entry?.[0]?.request?.url === "Communication"
            ? { key, digest, onReplay: () => { replayed = true; } }
            : undefined;
          const ballotOwner = req.headers.get("x-stoke-ballot-owner");
          const result = await workspaceTransaction(db, writer, input, comment, ballotOwner);
          return new Response(serializeResource(result), {
            headers: replayed ? { ...headers, "x-stoke-replayed":"1" } : headers,
          });
        }
        if (req.method === "PUT") {
          const input = parseResource(await req.text());
          const result = await transaction(
            db,
            { actor: "synthetic-proxy", scope: "public", base: base ?? engine.base },
            {
              resourceType: "Bundle",
              type: "transaction",
              entry: [
                {
                  resource: input,
                  request: {
                    method: "PUT",
                    url: path,
                    ifMatch: req.headers.get("if-match") ?? undefined,
                    ifNoneMatch: req.headers.get("if-none-match") ?? undefined,
                  },
                },
              ],
            },
          );
          const e = result.entry[0];
          return new Response(serializeResource(e.resource), {
            status: parseInt(e.response.status),
            headers: { ...headers, etag: e.response.etag },
          });
        }
        if (req.method === "GET" && path.includes("/")) url.searchParams.delete("_elements");
        const r = await engine.handle(new Request(url, req), access);
        if (!r.ok && r.status !== 404)
          console.error(path.split("/")[0], [...url.searchParams.keys()], r.status);
        return r;
      } catch (err) {
        console.error(path.split("/")[0], err instanceof SearchError ? err.message : "write failed");
        return Response.json(
          {
            resourceType: "OperationOutcome",
            issue: [
              {
                severity: "error",
                code: "processing",
                diagnostics: "Rehearsal request failed",
              },
            ],
          },
          { headers, status: err instanceof SearchError ? err.status : 500 },
        );
      }
    },
  });
  engine = new Engine(db, backend.url.origin + "/fhir", files);
  return { backend, engine };
}
