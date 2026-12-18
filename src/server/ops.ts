// /ops/stats handler (Security #9): restricted to direct loopback callers or authenticated
// workspace administrators, and disables ?heap profiling in production.
import { opsMetrics } from "../opsMetrics";
import type { ReadCache } from "../readCache";
import type { Auth } from "./auth";
import { isLoopbackAddress } from "./csrf";

export interface OpsDeps {
  cacheOn: boolean;
  cache: ReadCache;
  liveStats: () => unknown;
  searchStats: Record<string, number>;
  auth: Auth;
  isOperator: (practitionerId: string) => Promise<boolean>;
  socketAddress: (req: Request) => string | undefined;
  isProduction?: () => boolean;
}

export function createOpsHandler(d: OpsDeps) {
  const isProd = d.isProduction ?? (() => process.env.NODE_ENV === "production");

  return async function opsStats(req: Request): Promise<Response> {
    // Direct socket loopback check (intentionally ignores X-Forwarded-For).
    const directAddr = d.socketAddress(req);
    let authorized = isLoopbackAddress(directAddr);

    if (!authorized) {
      try {
        const p = await d.auth.principal(req);
        if (d.auth.canUseAdminRoute(p) && p.practitioner) {
          authorized = await d.isOperator(p.practitioner);
        }
      } catch {
        authorized = false;
      }
    }

    if (!authorized) {
      return Response.json(
        { error: "Operational stats require loopback or workspace administrator access." },
        { status: 403, headers: { "cache-control": "no-store" } },
      );
    }

    const url = new URL(req.url);
    const includeHeap = !isProd() && url.searchParams.has("heap");
    const memoryMB = Object.fromEntries(
      Object.entries(process.memoryUsage()).map(([k, v]) => [k, Math.round(v / 2 ** 20)]),
    );

    const payload: Record<string, unknown> = {
      readCache: d.cacheOn ? d.cache.stats() : "off",
      live: d.liveStats(),
      ...opsMetrics(url.searchParams.has("routes")),
      searches: d.searchStats,
      memoryMB,
    };

    if (includeHeap) {
      const h = require("bun:jsc").heapStats();
      payload.heap = {
        objects: h.objectCount,
        top: Object.entries(h.objectTypeCounts)
          .sort((a: any, b: any) => b[1] - a[1])
          .slice(0, 15),
      };
    }

    return Response.json(payload, { headers: { "cache-control": "no-store" } });
  };
}
