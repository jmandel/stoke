import { expect, test } from "bun:test";
import { endpoint, summary, appDuration, filterPage, validPage } from "./load-driver";

import { testEndpoint, readOnceMore } from "./load-live";
test("live operations use fixed loopback targets on the two load VMs", () => {
  expect(() => testEndpoint("development")).toThrow();
  for (const host of ["stoke-load", "stoke-loadgen"]) expect(testEndpoint(host)).toBe(endpoint("mixed-reads", host));
  expect(() => endpoint("quarter", "stoke-load")).toThrow();
});
test("only the read-only rehearsal profile is available away from the test machines", () => {
  expect(endpoint("rehearsal", "development")).toBe("http://127.0.0.1:18879/fhir/");
  for (const mode of ["probe", "smoke", "ramp", "scale", "broad", "quarter", "mixed-reads"]) {
    expect(() => endpoint(mode, "development")).toThrow();
    expect(endpoint(mode, "stoke-loadgen")).toBe("http://127.0.0.1:18799/fhir/");
  }
  expect(() => endpoint("unknown", "stoke-loadgen")).toThrow();
});

test("error codes stay visible while nearest-rank latency uses only successful reads", () => {
  const records = Array.from({ length: 20 }, (_, index) => ({ name: "read", ms: 20 - index, bytes: 3 }));
  const failed = { name: "read", ms: 12000, error: "timeout", bytes: 0 };
  const invalid = { name: "read", ms: 8, error: "validation", bytes: 80 };
  expect(summary([...records, failed, invalid, failed])).toEqual({
    count: 23,
    failed: 3,
    errors: { timeout: 2, validation: 1 },
    bytes: 140,
    p50: 10,
    p95: 19,
    p99: 20,
    max: 20,
  });
  expect(summary([failed])).toMatchObject({ count: 1, failed: 1, p95: null, max: null });
});

test("app timing keeps submillisecond precision and excludes missing or failed reads", () => {
  expect(appDuration("app;dur=0.4, hapi;dur=0.0")).toBe(0.4);
  expect(appDuration("hapi;dur=20, app;dur=24.1, cache;desc=miss")).toBe(24.1);
  expect(appDuration("app;dur=0")).toBe(0);
  for (const value of [null, "hapi;dur=19", "myapp;dur=19", "app;dur=1abc", "app;dur=-42"])
    expect(appDuration(value)).toBeUndefined();
  const r = { name: "read", bytes: 12, ms: 130 };
  const result = summary([{ ...r, appMs: 1.5 }, { ...r, appMs: 2.1 }, { ...r, appMs: 17, error: "validation" }, r]);
  expect(result.appMs).toEqual({ count: 2, p50: 1.5, p95: 2.1, p99: 2.1, max: 2.1 });
});

test("broad profile alternates sort directions and bounds offsets to each state's last page", () => {
  const pages = Array.from({ length: 40 }, (_, i) => filterPage(i, [17, 51, 750]));
  expect(pages[0]).toEqual({ stateIndex: 0, order: "-modified,_id", offset: 0 });
  expect(pages[3]).toEqual({ stateIndex: 0, order: "modified,_id", offset: 0 });
  expect(pages[7].offset).toBe(50);
  expect(pages[13].offset).toBe(0);
  expect(pages.every((x) => x.offset < [17, 51, 750][x.stateIndex] && x.offset <= 350)).toBe(true);
});

test("broad profile rejects wrong counts, states, sort order and repeated rows", () => {
  const entry = [1, 2].map((n) => ({
    resource: {
      resourceType: "Task",
      id: String(n),
      identifier: [{ value: "FHIR-" + n }],
      businessStatus: { coding: [{ code: "triaged" }] },
      lastModified: "2026-01-0" + n,
    },
  }));
  const b = { resourceType: "Bundle", type: "searchset", total: 52, entry };
  expect(validPage(b, "triaged", 50, 52, "modified,_id")).toBe(true);
  expect(validPage(b, "triaged", 50, 51, "modified,_id")).toBe(false);
  expect(validPage(b, "applied", 50, 52, "modified,_id")).toBe(false);
  expect(validPage(b, "triaged", 50, 52, "-modified,_id")).toBe(false);
  expect(validPage({ ...b, entry: [entry[0], entry[0]] }, "triaged", 50, 52, "modified,_id")).toBe(false);
});

test("only retry transient reads once and respect an excessive Retry-After", async () => {
  for (const [status, wait, attempts] of [[200, 0, 1], [409, 0, 1], [503, 90, 1], [503, 0, 2]]) {
    let n = 0;
    const r = await readOnceMore("test", async () => {
      n++;
      return new Response("test", { status, headers: { "retry-after": String(wait) } });
    });
    expect(n).toBe(attempts);
    expect(r.status).toBe(status);
  }
});
