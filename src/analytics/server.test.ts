import { test, expect } from "bun:test";
import { reportLibrary, savedSql } from "./library";
import { AnalyticsError, createWorkerGuard, selectOnly } from "./query";
import { eligible } from "./project";
import { analytics, describeAnalytics } from "./server";

test("The public snapshot fails closed on security labels, anonymous drafts and unrelated resources", () => {
  for (const resourceType of [
    "Task",
    "Composition",
    "Group",
    "Communication",
    "Questionnaire",
    "Provenance",
    "QuestionnaireResponse",
    "Basic",
  ]) {
    expect(eligible({ resourceType, status: "final", meta: { security: [{ code: "R" }] } })).toBe(false);
  }
  for (const resourceType of [
    "Binary",
    "Practitioner",
    "Device",
    "Basic",
    "Library",
    "QuestionnaireResponse",
    "Composition",
  ]) {
    expect(eligible({ resourceType, status: "preliminary" })).toBe(false);
  }
  expect(eligible({ resourceType: "Provenance", target: [{ reference: "Composition/p-draft" }] })).toBe(false);
});
test("Report attachments preserve Unicode and reject conflicting statements", () => {
  const sql = "SELECT 'café 📈' AS label FROM issues";
  const report = reportLibrary("test", sql, [{ name: "issues", canonical: "urn:example:issues" }]);
  expect(savedSql(report)).toBe(sql);
  expect(report.relatedArtifact).toHaveLength(1);
  report.content[0].extension[0].valueString = "SELECT 2";
  expect(savedSql(report)).toBeUndefined();
});
test("Limit previews and reject multiple statements", () => {
  expect(selectOnly("WITH ex AS (SELECT 1) SELECT * FROM ex;", 2)).toEndWith("LIMIT 2");
  for (const sql of ["DROP TABLE issues", "select 1; select 2", "", null]) expect(() => selectOnly(sql, 1)).toThrow();
  for (const n of [0, 1.5, 1001, NaN]) expect(() => selectOnly("SELECT 1", n)).toThrow();
});
test("Analytics capabilities and named exports use one snapshot", async () => {
  const rest: any = {};
  describeAnalytics(rest);
  expect(rest.operation.map((x: any) => x.name)).toEqual(["sql-run", "sql-export"]);
  const base = "http://localhost";
  const off = await analytics(new Request(base + "/analytics/catalog.json"), base, "");
  expect(off.status).toBe(503);
  if (!process.env.STOKE_ANALYTICS_DIR) return;
  const get = (url: string) => analytics(new Request(new URL(url, base)), base);
  const catalog = await (await get("/analytics/catalog.json")).json();
  const [a, b] = catalog.views;
  const parquet = await get(a.parquet);
  expect(parquet.headers.get("cache-control")).toBe("private, no-cache, must-revalidate");
  const etag = parquet.headers.get("etag")!;
  expect(etag).toContain(catalog.generation);
  const check = (url: string) => analytics(new Request(base + url, {headers: {"if-none-match":etag}}), base);
  expect((await check(a.parquet)).status).toBe(304);
  expect((await check(b.parquet)).status).toBe(200);
  expect((await check(a.parquet.replace(catalog.generation, "0000000000000-00000000"))).status).toBe(410);
  expect((await check("/analytics/catalog.json")).headers.get("cache-control")).toBe("no-store");
  const start = await analytics(
    new Request(base + "/fhir/$sql-export", {
      method: "POST",
      headers: { "content-type": "application/fhir+json" },
      body: JSON.stringify({
        resourceType: "Parameters",
        parameter: [a, b].map((v) => ({
          name: "subject",
          part: [{ name: "subjectCanonical", valueCanonical: v.canonical }],
        })),
      }),
    }),
    base
  );
  expect(start.status).toBe(202);
  const poll = await get(start.headers.get("content-location")!);
  expect(poll.status).toBe(303);
  const manifest = await (await get(poll.headers.get("location")!)).json();
  expect(manifest.parameter.filter((x: any) => x.name === "output").map((x: any) => x.part[1].valueUri)).toEqual([
    base + a.parquet,
    base + b.parquet,
  ]);
  expect((await get("/fhir/$sql-export?subject=issues&_since=2022")).status).toBe(400);
  expect((await get("/analytics/files/" + catalog.generation + "/tables.db")).status).toBe(404);
  const res = await get("/fhir/$sql-run?subject=reopens&_limit=1");
  expect(res.ok).toBe(true);
  expect(await res.json()).toHaveLength(1);
});

test("Analytics worker guard emits Retry-After on 429 and reserves slots for authenticated callers", async () => {
  const guard = createWorkerGuard({ maxTotal: 3, maxAnon: 1, ratePerSec: 1, burst: 2 });
  const r1 = guard.acquire({ authenticated: false, clientIp: "198.51.100.10" });
  expect(() => guard.acquire({ authenticated: false, clientIp: "198.51.100.11" })).toThrow(AnalyticsError);
  const r2 = guard.acquire({ authenticated: true, clientIp: "198.51.100.10" });
  const r3 = guard.acquire({ authenticated: true, clientIp: "198.51.100.10" });
  expect(guard.stats()).toEqual({ active: 3, activeAnon: 1 });
  r1();
  r2();
  r3();

  // Verify HTTP analytics() propagates Retry-After header from AnalyticsError(429, retryAfter)
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "stoke-analytics-429-"));
  try {
    const gen = "1700000000000-abcdef12";
    writeFileSync(join(dir, "current"), gen);
    mkdirSync(join(dir, gen));
    writeFileSync(
      join(dir, gen, "catalog.json"),
      JSON.stringify({ snapshot: "2026-01-01T00:00:00Z", generation: gen, views: [], reports: [] }),
    );
    const res = await analytics(
      new Request("https://stoke.example/analytics/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sql: "SELECT 1" }),
      }),
      "https://stoke.example",
      dir,
      undefined,
      {
        authenticated: async () => {
          throw new AnalyticsError("Anonymous analytics worker is busy.", 429, 3);
        },
      },
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3");
    expect(await res.json()).toEqual({ error: "Anonymous analytics worker is busy." });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
