import { describe, expect, test } from "bun:test";
import { asInternal, atIngress, currentClient } from "./ingress";
import { createSearchRateLimiter } from "./rateLimit";

describe("ingress boundary (AsyncLocalStorage)", () => {
  test("nested atIngress inherits outer client ip and forwarded flag without overwriting", async () => {
    expect(currentClient()).toBeUndefined();
    const outer = new Request("https://stoke.example/api/space/S1/home", {
      headers: { forwarded: "for=198.51.100.10" },
    });
    const inner = new Request("https://stoke.example/fhir/Group?identifier=x");
    const observed = await atIngress(outer, () => "198.51.100.10", async () => {
      await Promise.resolve();
      return atIngress(inner, () => "127.0.0.1", () => currentClient());
    });
    expect(observed).toEqual({ ip: "198.51.100.10", forwarded: true });
    expect(currentClient()).toBeUndefined();
  });

  test("asInternal sets unforwarded loopback client that bypasses rate limit", () => {
    const limiter = createSearchRateLimiter({ ratePerSec: 0.001, burst: 1 });
    const outer = new Request("https://stoke.example/api/shell", {
      headers: { "x-real-ip": "198.51.100.20" },
    });
    atIngress(outer, () => "198.51.100.20", () => {
      asInternal(() => {
        const c = currentClient();
        expect(c).toEqual({ ip: "127.0.0.1", forwarded: false });
        for (let i = 0; i < 5; i++) {
          expect(limiter.check(c?.ip, 1, { hasForwardingHeaders: c?.forwarded }).allowed).toBe(true);
        }
      });
    });
  });

  test("proxied loopback request retains forwarded=true and is rate-limited", () => {
    const limiter = createSearchRateLimiter({ ratePerSec: 0.001, burst: 1 });
    const proxied = new Request("https://stoke.example/fhir/Task/_search", {
      method: "POST",
      headers: { "x-real-ip": "198.51.100.30" },
    });
    atIngress(proxied, () => "127.0.0.1", () => {
      // Sub-request strips forwarding headers, yet currentClient() keeps forwarded: true
      const sub = new Request("https://stoke.example/fhir/Task?status=requested");
      atIngress(sub, () => "127.0.0.1", () => {
        const c = currentClient();
        expect(c).toEqual({ ip: "127.0.0.1", forwarded: true });
        expect(limiter.check(c?.ip, 1, { hasForwardingHeaders: c?.forwarded }).allowed).toBe(true);
        expect(limiter.check(c?.ip, 1, { hasForwardingHeaders: c?.forwarded }).allowed).toBe(false);
      });
    });
  });

  test("unwrapped call with undefined IP falls into shared unknown rate-limit bucket", () => {
    const limiter = createSearchRateLimiter({ ratePerSec: 0.001, burst: 1 });
    const c = currentClient();
    expect(c).toBeUndefined();
    expect(limiter.check(c?.ip, 1, { hasForwardingHeaders: c?.forwarded ?? false }).allowed).toBe(true);
    expect(limiter.check(c?.ip, 1, { hasForwardingHeaders: c?.forwarded ?? false }).allowed).toBe(false);
  });
});
