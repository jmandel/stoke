// Per-IP token-bucket rate limiter for unauthenticated /fhir/* search bursts.
// Generous defaults (60 req/s, burst 120) never affect real browsers, Playwright, or bench:routes,
// while shielding the PG search pool from aggressive AI crawlers / _content storms.

export interface RateLimitOptions {
  /** Sustained tokens refilled per second (default: 60). */
  ratePerSec?: number;
  /** Maximum burst tokens per IP (default: 120). */
  burst?: number;
  /** Maximum tracked IP buckets in memory (default: 10_000). */
  maxBuckets?: number;
  /** Bypass rate limiting for loopback / local test clients (default: true). */
  bypassLoopback?: boolean;
  /** Clock source for deterministic unit testing. */
  now?: () => number;
}

export interface RateLimitVerdict {
  allowed: boolean;
  retryAfterSec?: number;
  /** True when `cost > burst`, meaning retrying the same request later cannot succeed. */
  exceedsBurst?: boolean;
}

interface Bucket {
  tokens: number;
  at: number;
}

const LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]);

export function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  const trimmed = ip.trim().toLowerCase();
  return Boolean(trimmed) && LOOPBACK_IPS.has(trimmed);
}

export function createSearchRateLimiter(opts: RateLimitOptions = {}) {
  const ratePerSec = opts.ratePerSec ?? Number(process.env.STOKE_SEARCH_RATE_PER_SEC ?? 60);
  const burst = opts.burst ?? Number(process.env.STOKE_SEARCH_BURST ?? 120);
  const maxBuckets = opts.maxBuckets ?? 10_000;
  const bypassLoopback = opts.bypassLoopback ?? true;
  const now = opts.now ?? Date.now;
  const buckets = new Map<string, Bucket>();

  function check(
    ip: string | undefined,
    cost = 1,
    checkOpts?: { hasForwardingHeaders?: boolean },
  ): RateLimitVerdict {
    if (ratePerSec <= 0 || burst <= 0) return { allowed: true };
    if (bypassLoopback && !checkOpts?.hasForwardingHeaders && isLoopbackIp(ip)) return { allowed: true };
    if (cost > burst) return { allowed: false, exceedsBurst: true };
    const key = (ip ?? "unknown").trim() || "unknown";
    const t = now();
    let b = buckets.get(key);
    if (!b) {
      b = { tokens: burst, at: t };
    } else {
      const elapsedSec = Math.max(0, (t - b.at) / 1000);
      b.tokens = Math.min(burst, b.tokens + elapsedSec * ratePerSec);
      b.at = t;
      // Refresh LRU position.
      buckets.delete(key);
    }
    buckets.set(key, b);

    if (buckets.size > maxBuckets) {
      const staleMs = Math.ceil((burst / ratePerSec) * 1000) * 2;
      for (const [k, v] of buckets) {
        if (k === key) continue;
        if (t - v.at >= staleMs || buckets.size > maxBuckets) buckets.delete(k);
        if (buckets.size <= maxBuckets) break;
      }
    }

    if (b.tokens < cost) {
      const deficit = cost - b.tokens;
      const retryAfterSec = Math.max(1, Math.ceil(deficit / ratePerSec));
      return { allowed: false, retryAfterSec };
    }
    b.tokens -= cost;
    return { allowed: true };
  }

  return {
    check,
    bucketCount: () => buckets.size,
    clear: () => buckets.clear(),
  };
}
