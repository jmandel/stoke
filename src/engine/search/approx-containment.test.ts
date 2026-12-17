import { searchFixture, base, filterQuery as fq } from "./search-fixture";
import { beforeAll, describe, expect, test } from "bun:test";
import { EXT } from "../../model";
import { Engine, seed, type Access } from "../store";

const dsn = process.env.ENGINE_TEST_DB;
const rankExt = EXT.rank;

describe.skipIf(!dsn)("R4-208 + R4-301 Approximate (ap) and _filter containment (co) on dates & numbers", () => {
  const fixedNow = new Date("2026-01-25T12:00:00.000Z");
  const reader = searchFixture(() => fixedNow);
  const { req, matchIds } = reader;
  const publicGrant: Access = { actor: "ap-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "ap-admin", epoch: "1", scopes: ["public", "private"] };

  beforeAll(async () => {
    // Use parseResource for exact lexical preservation of 2 vs 2.0 vs 2e2!
    const { parseResource } = await import("../wire");
    const exactNumTask = (id: string, rawNumber: string) =>
      parseResource(
        `{"resourceType":"Task","id":${JSON.stringify(id)},"status":"requested","intent":"order","extension":[{"url":${JSON.stringify(rankExt)},"valueDecimal":${rawNumber}}]}`
      );

    const dateTask = (id: string, authoredOn: string) => ({
      resourceType: "Task",
      id,
      status: "requested",
      intent: "order",
      authoredOn,
    });

    const role = (id: string, period: { start?: string; end?: string }) => ({
      resourceType: "PractitionerRole",
      id,
      active: true,
      period,
    });

    await seed(reader.db, [
      // Number fixtures (exact lexical tokens for precision/containment + ±10% ap boundaries)
      { scope: "public", resource: exactNumTask("n-8999", "89.99") },
      { scope: "public", resource: exactNumTask("n-90", "90") },
      { scope: "public", resource: exactNumTask("n-100", "100") },
      { scope: "public", resource: exactNumTask("n-110", "110") },
      { scope: "public", resource: exactNumTask("n-11001", "110.01") },
      { scope: "public", resource: exactNumTask("n-neg11001", "-110.01") },
      { scope: "public", resource: exactNumTask("n-neg110", "-110") },
      { scope: "public", resource: exactNumTask("n-neg90", "-90") },
      { scope: "public", resource: exactNumTask("n-neg8999", "-89.99") },
      { scope: "public", resource: exactNumTask("n-0", "0") },
      { scope: "public", resource: exactNumTask("n-005", "0.05") },
      { scope: "public", resource: exactNumTask("n-05", "0.5") },
      { scope: "public", resource: exactNumTask("n-051", "0.51") },
      { scope: "public", resource: exactNumTask("n-2", "2") },
      { scope: "public", resource: exactNumTask("n-20", "2.0") },
      { scope: "public", resource: exactNumTask("n-204", "2.04") },
      { scope: "public", resource: exactNumTask("n-18", "1.8") },
      { scope: "public", resource: exactNumTask("n-22", "2.2") },
      { scope: "public", resource: exactNumTask("n-221", "2.21") },
      { scope: "public", resource: exactNumTask("n-2e2", "2e2") },
      { scope: "public", resource: exactNumTask("n-200", "200") },
      { scope: "private", resource: exactNumTask("n-secret-100", "100") },

      { scope: "public", resource: dateTask("d-first", "0001-01-01T00:00:00+14:00") },
      { scope: "public", resource: dateTask("d-last", "9999-12-31T23:59:59.999999Z") },
      // Date fixtures (for now = 2026-01-25T12:00:00Z)
      { scope: "public", resource: dateTask("d-jan13", "2026-01-13") },
      { scope: "public", resource: dateTask("d-jan13-end", "2026-01-13T23:59:59.999999Z") },
      { scope: "public", resource: dateTask("d-jan14", "2026-01-14") },
      { scope: "public", resource: dateTask("d-jan14-mid", "2026-01-14T12:00:00Z") },
      { scope: "public", resource: dateTask("d-jan15", "2026-01-15") },
      { scope: "public", resource: dateTask("d-jan15-offset", "2026-01-15T10:00:00+02:00") },
      { scope: "public", resource: dateTask("d-jan16", "2026-01-16") },
      { scope: "public", resource: dateTask("d-jan16-mid", "2026-01-16T12:00:00Z") },
      { scope: "public", resource: dateTask("d-jan17", "2026-01-17") },
      { scope: "public", resource: dateTask("d-jan25", "2026-01-25") },
      { scope: "public", resource: dateTask("d-jan26", "2026-01-26") },
      { scope: "public", resource: dateTask("d-feb03", "2026-02-03") },
      { scope: "public", resource: dateTask("d-feb05", "2026-02-05") },
      { scope: "public", resource: dateTask("d-feb06", "2026-02-06") },
      { scope: "public", resource: dateTask("d-month-jan", "2026-01") },
      { scope: "public", resource: dateTask("d-year-2026", "2026") },
      { scope: "private", resource: dateTask("d-secret-jan15", "2026-01-15") },

      // Period fixtures on PractitionerRole.date (closed, open-start, open-end)
      { scope: "public", resource: role("pr-closed-jan", { start: "2026-01-01", end: "2026-01-31" }) },
      { scope: "public", resource: role("pr-closed-old", { start: "2025-12-01", end: "2026-01-13" }) },
      { scope: "public", resource: role("pr-open-start-in", { end: "2026-01-14" }) },
      { scope: "public", resource: role("pr-open-start-out", { end: "2026-01-13" }) },
      { scope: "public", resource: role("pr-open-end-in", { start: "2026-01-16" }) },
      { scope: "public", resource: role("pr-open-end-out", { start: "2026-01-17" }) },
      { scope: "private", resource: role("pr-secret", { start: "2026-01-10", end: "2026-01-20" }) },

      // Appointment instant fixture (tests Appointment.date instant shortcut with ap)
      {
        scope: "public",
        resource: {
          resourceType: "Appointment",
          id: "appt-in",
          status: "booked",
          start: "2026-01-14T12:00:00Z",
          end: "2026-01-14T13:00:00Z",
          participant: [{ status: "accepted" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Appointment",
          id: "appt-out",
          status: "booked",
          start: "2026-01-14T11:59:59Z",
          end: "2026-01-14T12:59:59Z",
          participant: [{ status: "accepted" }],
        },
      },
    ]);
  });

  test("R4-208 number ap enforces ±10% tolerance (and precision half-step at 0) identically on ordinary and _filter search", async () => {
    // Positive: ap100 -> [90, 110] inclusive
    expect(await matchIds(publicGrant, "Task", "rank=ap100&_sort=_id")).toEqual(["n-100", "n-110", "n-90"]);
    expect(await matchIds(publicGrant, "Task", fq("rank ap 100"))).toEqual(["n-100", "n-110", "n-90"]);
    expect(await matchIds(publicGrant, "Task", "rank=ap100&_sort=_id", "POST")).toEqual(["n-100", "n-110", "n-90"]);

    // Negative: ap-100 -> [-110, -90] inclusive
    expect(await matchIds(publicGrant, "Task", "rank=ap-100&_sort=_id")).toEqual(["n-neg110", "n-neg90"]);
    expect(await matchIds(publicGrant, "Task", fq("rank ap -100"))).toEqual(["n-neg110", "n-neg90"]);

    // Fractional: ap2.0 -> [1.8, 2.2] inclusive
    expect(await matchIds(publicGrant, "Task", "rank=ap2.0&_sort=_id")).toEqual([
      "n-18",
      "n-2",
      "n-20",
      "n-204",
      "n-22",
    ]);
    expect(await matchIds(publicGrant, "Task", fq("rank ap 2.0"))).toEqual([
      "n-18",
      "n-2",
      "n-20",
      "n-204",
      "n-22",
    ]);

    // Zero fallback to literal precision half-step: ap0 -> [-0.5, 0.5]; ap0.0 -> [-0.05, 0.05]
    expect(await matchIds(publicGrant, "Task", "rank=ap0&_sort=_id")).toEqual(["n-0", "n-005", "n-05"]);
    expect(await matchIds(publicGrant, "Task", "rank=ap0.0&_sort=_id")).toEqual(["n-0", "n-005"]);

    // Coarse precision dominates for ap2 -> [1.5, 2.5] and ap2e2 -> [150, 250].
    expect(await matchIds(publicGrant, "Task", "rank=ap2&_sort=_id")).toContain("n-221");
    expect(await matchIds(publicGrant, "Task", "rank=ap2e2&_sort=_id")).toEqual(["n-200", "n-2e2"]);

    // RLS: private n-secret-100 never leaks to publicGrant
    expect(await matchIds(allGrant, "Task", "rank=ap100&_sort=_id")).toEqual([
      "n-100",
      "n-110",
      "n-90",
      "n-secret-100",
    ]);
  });

  test("R4-208 date ap enforces ±10% distance-from-clock tolerance across primitives, offsets, open/closed Periods, and Appointments", async () => {
    expect(await matchIds(publicGrant, "Task", "authored-on=ap0001")).toEqual(["d-first"]);
    expect(await matchIds(publicGrant, "Task", "authored-on=ap9999")).toEqual(["d-last"]);
    // now = 2026-01-25T12:00:00Z; ap2026-01-15 has midpoint 2026-01-15T12:00:00Z (gap = 10d -> delta = 1d)
    // Window: [2026-01-14T00:00:00Z, 2026-01-17T00:00:00Z)
    const expectedJan15 = [
      "d-jan14",
      "d-jan14-mid",
      "d-jan15",
      "d-jan15-offset",
      "d-jan16",
      "d-jan16-mid",
      "d-month-jan",
      "d-year-2026",
    ];
    expect(await matchIds(publicGrant, "Task", "authored-on=ap2026-01-15&_sort=_id")).toEqual(expectedJan15);
    expect(await matchIds(publicGrant, "Task", fq("authored-on ap 2026-01-15"))).toEqual(expectedJan15);
    expect(await matchIds(publicGrant, "Task", "authored-on=ap2026-01-15&_sort=_id", "POST")).toEqual(expectedJan15);

    // Timezone offset: ap2026-01-15T14:00:00+02:00 (= 12:00:00Z, gap = 10d -> delta = 1d)
    // Window: [2026-01-14T12:00:00Z, 2026-01-16T12:00:01Z)
    expect(
      await matchIds(publicGrant, "Task", "authored-on=ap" + encodeURIComponent("2026-01-15T14:00:00+02:00") + "&_sort=_id")
    ).toEqual([
      "d-jan14",
      "d-jan14-mid",
      "d-jan15",
      "d-jan15-offset",
      "d-jan16",
      "d-jan16-mid",
      "d-month-jan",
      "d-year-2026",
    ]);

    // Query at now (gap = 0 -> delta = 0 -> exact query day [2026-01-25, 2026-01-26))
    expect(await matchIds(publicGrant, "Task", "authored-on=ap2026-01-25&_sort=_id")).toEqual([
      "d-jan25",
      "d-month-jan",
      "d-year-2026",
    ]);

    // Future query (2026-02-04 midpoint is 10d after now -> delta = 1d -> [2026-02-03, 2026-02-06))
    expect(await matchIds(publicGrant, "Task", "authored-on=ap2026-02-04&_sort=_id")).toEqual([
      "d-feb03",
      "d-feb05",
      "d-year-2026",
    ]);

    // Closed & open-ended Periods on PractitionerRole.date for ap2026-01-15 ([2026-01-14, 2026-01-17))
    expect(await matchIds(publicGrant, "PractitionerRole", "date=ap2026-01-15&_sort=_id")).toEqual([
      "pr-closed-jan",
      "pr-open-end-in",
      "pr-open-start-in",
    ]);
    expect(await matchIds(publicGrant, "PractitionerRole", fq("date ap 2026-01-15"))).toEqual([
      "pr-closed-jan",
      "pr-open-end-in",
      "pr-open-start-in",
    ]);
    expect(await matchIds(allGrant, "PractitionerRole", "date=ap2026-01-15&_sort=_id")).toEqual([
      "pr-closed-jan",
      "pr-open-end-in",
      "pr-open-start-in",
      "pr-secret",
    ]);

    // Appointment.date instant shortcut with ap (12:00:00Z ± 1d = [2026-01-14T12:00:00Z, 2026-01-16T12:00:01Z))
    expect(await matchIds(publicGrant, "Appointment", "date=ap2026-01-15T12:00:00Z&_sort=_id")).toEqual(["appt-in"]);

    // RLS on private Task date
    expect(await matchIds(allGrant, "Task", "authored-on=ap2026-01-15&_sort=_id")).toContain("d-secret-jan15");
    expect(await matchIds(publicGrant, "Task", "authored-on=ap2026-01-15&_sort=_id")).not.toContain("d-secret-jan15");
  });

  test("a batch freezes approximation time and a cursor keeps the original result set", async () => {
    let reads = 0;
    const timed = new Engine(reader.db, base, undefined, "indexed", "packed", () =>
      ++reads === 1 ? fixedNow : new Date("2050-01-01T00:00:00Z"));
    const paths = [
      "Task?authored-on=ap2026-01-15&_sort=_id&_count=2",
      "Task?" + fq("authored-on ap 2026-01-15"),
      "Task/$or?branch=Task%3Fauthored-on%3Dap2026-01-15&_sort=_id",
    ];
    const response = await timed.handle(new Request(base, {
      method: "POST",
      headers: { "content-type": "application/fhir+json" },
      body: JSON.stringify({
        resourceType: "Bundle", type: "batch",
        entry: paths.map(url => ({ request: { method: "GET", url } })),
      }),
    }), publicGrant);
    expect(response.status).toBe(200);
    const batch: any = await response.json();
    expect(reads).toBe(1);
    expect(batch.entry.map((e: any) => e.resource?.total)).toEqual([8, 8, 8]);
    const [first, filtered, union] = batch.entry.map((e: any) => e.resource);
    const ids = (b: any) => b.entry.map((e: any) => e.resource.id);
    expect(ids(filtered)).toEqual(ids(union));
    const next = first.link.find((l: any) => l.relation === "next").url;
    const second = await timed.handle(new Request(next), publicGrant);
    expect(second.status).toBe(200);
    expect(ids(await second.json())).toEqual(ids(filtered).slice(2, 4));
  });

  test("R4-301 _filter co distinguishes stored-interval containment from eq and within on numbers, dates, and Periods", async () => {
    // --- Numbers: co vs within vs eq ---
    // Query 2.04 ([2.035, 2.045)): contained in stored 2 ([1.5,2.5)), 2.0 ([1.95,2.05)), and 2.04 itself!
    expect(await matchIds(publicGrant, "Task", fq("rank co 2.04"))).toEqual(["n-2", "n-20", "n-204"]);
    expect(await matchIds(publicGrant, "Task", fq("rank within 2.04"))).toEqual(["n-204"]);
    expect(await matchIds(publicGrant, "Task", fq("rank eq 2.04"))).toEqual(["n-204"]);

    // Query 2.0 ([1.95, 2.05)): contained in stored 2 ([1.5,2.5)) and 2.0, NOT in narrower 2.04!
    expect(await matchIds(publicGrant, "Task", fq("rank co 2.0"))).toEqual(["n-2", "n-20"]);
    // Conversely, within 2.0 matches stored 2, 2.0, and 2.04? Wait: 2 has value 2 in [1.95, 2.05) -> ordinary eq checks point value!
    expect(await matchIds(publicGrant, "Task", fq("rank within 2.0"))).toEqual(["n-2", "n-20", "n-204"]);
    expect(await matchIds(publicGrant, "Task", fq("rank eq 2.0"))).toEqual(["n-20"]);

    // Query 2 ([1.5, 2.5)): ONLY stored 2 contains [1.5, 2.5) (2.0 is narrower [1.95, 2.05))!
    expect(await matchIds(publicGrant, "Task", fq("rank co 2"))).toEqual(["n-2"]);

    // Scientific notation: stored 2e2 ([150, 250)) contains 200 ([199.5, 200.5)), while stored 200 does NOT contain 2e2!
    expect(await matchIds(publicGrant, "Task", fq("rank co 200"))).toEqual(["n-200", "n-2e2"]);
    expect(await matchIds(publicGrant, "Task", fq("rank co 2e2"))).toEqual(["n-2e2"]);
    expect(await matchIds(publicGrant, "Task", fq("rank eq 200"))).toEqual(["n-200"]);

    // --- Dates: co vs within vs eq ---
    // Query 2026-01-15 (day): contained in stored day d-jan15, month d-month-jan, and year d-year-2026!
    expect(await matchIds(publicGrant, "Task", fq("authored-on co 2026-01-15"))).toEqual([
      "d-jan15",
      "d-month-jan",
      "d-year-2026",
    ]);
    // within 2026-01-15 matches day & instants INSIDE that day, NOT month or year!
    expect(await matchIds(publicGrant, "Task", fq("authored-on within 2026-01-15"))).toEqual([
      "d-jan15",
      "d-jan15-offset",
    ]);
    // eq 2026-01-15 matches ONLY exact precision day d-jan15!
    expect(await matchIds(publicGrant, "Task", fq("authored-on eq 2026-01-15"))).toEqual(["d-jan15"]);

    // Query 2026-01 (month): contained ONLY in d-month-jan and d-year-2026 (NOT any single day)!
    expect(await matchIds(publicGrant, "Task", fq("authored-on co 2026-01"))).toEqual([
      "d-month-jan",
      "d-year-2026",
    ]);

    // Offset instant containment: stored 2026-01-15T10:00:00+02:00 (= [08:00:00Z, 08:00:01Z)) contains 08:00:00.5Z!
    expect(await matchIds(publicGrant, "Task", fq("authored-on co 2026-01-15T08:00:00.5Z"))).toEqual([
      "d-jan15",
      "d-jan15-offset",
      "d-month-jan",
      "d-year-2026",
    ]);

    // --- Periods (closed, open-start, open-end) ---
    expect(await matchIds(publicGrant, "PractitionerRole", fq("date co 2026-01-15"))).toEqual(["pr-closed-jan"]);
    expect(await matchIds(publicGrant, "PractitionerRole", fq("date co 2026-01-14"))).toEqual([
      "pr-closed-jan",
      "pr-open-start-in",
    ]);
    expect(await matchIds(publicGrant, "PractitionerRole", fq("date co 2026-06-01"))).toEqual([
      "pr-open-end-in",
      "pr-open-end-out",
    ]);
    expect(await matchIds(publicGrant, "PractitionerRole", fq("date co 2020-01-01"))).toEqual([
      "pr-open-start-in",
      "pr-open-start-out",
    ]);
    expect(await matchIds(publicGrant, "PractitionerRole", fq("date co 2026-01"))).toEqual(["pr-closed-jan"]);
    expect(await matchIds(publicGrant, "PractitionerRole", fq("date co 2026"))).toEqual([]);
    expect(await matchIds(publicGrant, "PractitionerRole", fq("date within 2026-01-15"))).toEqual([]);

    // Ordinary search MUST still reject co prefix with 400!
    expect((await req(publicGrant, "GET", "Task", "rank=co2")).status).toBe(400);
    expect((await req(publicGrant, "GET", "Task", "authored-on=co2026-01")).status).toBe(400);

    // Pagination + POST parity on _filter co
    const p1 = await req(publicGrant, "POST", "Task", fq("authored-on co 2026-01-15", "_sort=_id&_count=2"));
    expect(p1.status).toBe(200);
    expect(p1.body.total).toBe(3);
    const nextUrl = p1.body.link.find((l: any) => l.relation === "next")?.url;
    expect(nextUrl).toBeDefined();
    const p2Res = await reader.engine.handle(new Request(nextUrl), publicGrant);
    expect(p2Res.status).toBe(200);
    const p2 = await p2Res.json();
    expect([...p1.body.entry, ...p2.entry].map((e: any) => e.resource.id)).toEqual([
      "d-jan15",
      "d-month-jan",
      "d-year-2026",
    ]);
  });
});
