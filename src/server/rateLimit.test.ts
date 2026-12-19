import { describe, expect, test } from "bun:test";
import { createSearchRateLimiter, isLoopbackIp } from "./rateLimit";

describe("createSearchRateLimiter", () => {
  test("bypasses loopback IPs by default", () => {
    expect(isLoopbackIp("127.0.0.1")).toBe(true);
    expect(isLoopbackIp("::1")).toBe(true);
    expect(isLoopbackIp("::ffff:127.0.0.1")).toBe(true);
    // SEC-4: missing/undefined IP fails closed (bucketed under "unknown"), never bypassed as loopback.
    expect(isLoopbackIp(undefined)).toBe(false);
    expect(isLoopbackIp("")).toBe(false);
    expect(isLoopbackIp("203.0.113.5")).toBe(false);

    const limiter = createSearchRateLimiter({ ratePerSec: 1, burst: 1, bypassLoopback: true });
    for (let i = 0; i < 10; i++) {
      expect(limiter.check("127.0.0.1").allowed).toBe(true);
    }
  });

  test("enforces burst and refills over time for external IPs", () => {
    let now = 10_000;
    const limiter = createSearchRateLimiter({ ratePerSec: 2, burst: 3, now: () => now });
    expect(limiter.check("198.51.100.7").allowed).toBe(true); // 2 left
    expect(limiter.check("198.51.100.7").allowed).toBe(true); // 1 left
    expect(limiter.check("198.51.100.7").allowed).toBe(true); // 0 left
    const denied = limiter.check("198.51.100.7");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSec).toBeGreaterThanOrEqual(1);

    // Advance 500ms -> +1 token (rate 2/s)
    now += 500;
    expect(limiter.check("198.51.100.7").allowed).toBe(true);
    expect(limiter.check("198.51.100.7").allowed).toBe(false);
  });

  test("charges higher cost for expensive queries and bounds bucket map size", () => {
    const limiter = createSearchRateLimiter({ ratePerSec: 1, burst: 3, maxBuckets: 2 });
    expect(limiter.check("198.51.100.1", 2).allowed).toBe(true); // 1 left
    expect(limiter.check("198.51.100.1", 2).allowed).toBe(false); // needs 2
    expect(limiter.check("198.51.100.2", 1).allowed).toBe(true);
    expect(limiter.check("198.51.100.3", 1).allowed).toBe(true);
    expect(limiter.bucketCount()).toBeLessThanOrEqual(2);
  });
});
