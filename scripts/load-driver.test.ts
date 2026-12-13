import { expect, test } from "bun:test";
import { endpoint, summary, appDuration } from "./load-driver";

test("only the read-only rehearsal profile is available away from stoke-loadgen", () => {
  expect(endpoint("rehearsal", "development")).toBe("http://127.0.0.1:18879/fhir/");
  for (const mode of ["probe", "smoke", "ramp", "scale"]) {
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
