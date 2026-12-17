import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { filterQuery, searchFixture } from "./search-fixture";
import { compareDate, dateBoundsMicros, start, end, rangeStart, rangeEnd } from "./date";
import { temporalDDL } from "./temporal";
import { Engine, initialize, seed, type Access } from "../store";
import { extractForParameters, generation, preDateIntervalGeneration } from "../metadata";
import { rebuildGeneration } from "../generations";
import { verifyIndex } from "../archive";
import { upgradePresence } from "../../../scripts/engine-presence";

const dsn = process.env.ENGINE_TEST_DB;

async function freshDb(url: string) {
  const target = new URL(url);
  const name = "date_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url);
  try {
    await admin.unsafe("create database " + name);
  } finally {
    await admin.close();
  }
  target.pathname = "/" + name;
  return {
    db: new SQL(target.href),
    drop: async () => {
      const cleanup = new SQL(url);
      try {
        await cleanup.unsafe("drop database if exists " + name + " with (force)");
      } finally {
        await cleanup.close();
      }
    },
  };
}

test.skipIf(!dsn)(
  "indexed date intervals agree with lexical evaluation across precision and UTC year boundaries",
  async () => {
    const db = new SQL(dsn!);
    const values = [
      "2023",
      "2023-12",
      "2023-12-31",
      "2023-12-31T23:59:59Z",
      "2023-12-31T23:59:59.999999Z",
      "2024-01-01T00:00:00+01:00",
      "2023-12-31T23:00:00-01:00",
      "2024",
      "2024-01",
      "2024-01-01",
      "2024-02",
      "2024-02-29",
      "2024-02-29T12:00:00.1Z",
      "2024-02-29T12:00:00.10Z",
      "2024-02-29T12:00Z",
      "2024-02-29T12:00",
      "2024-02-29T12:00:00",
      "2024-02-29T12:00:00.1234567Z",
      "2024-12-31T23:59:59.99-14:00",
      "2025-01-01T00:00:00+14:00",
      "2025",
    ];
    try {
      await db.begin(async (tx) => {
        await tx`set local timezone='UTC'`;
        for (const op of [
          "ge",
          "gt",
          "lt",
          "le",
          "sa",
          "eb",
          "eq",
          "ne",
          "po",
        ]) {
          const condition = (indexed: boolean) =>
            compareDate(
              op + "2024",
              "'sent'",
              () => "q.boundary",
              indexed,
              op === "po"
            )!;
          const rows = await tx.unsafe(
            `
          with samples as (select value from jsonb_array_elements_text($1::text::jsonb)),
          t as (select value,'sent' as code,${start("value")} date_low,${end(
              "value"
            )} date_high from samples)
          select t.value,q.boundary from t cross join samples q(boundary)
          where (${condition(true)}) is distinct from (${condition(false)})`,
            [JSON.stringify(values)]
          );
          expect([...rows], op).toEqual([]);
        }
      });
    } finally {
      await db.close();
    }
  }
);

test.skipIf(!dsn)(
  "R4-210 Period and Timing interval bounds, all prefixes, _filter operators, offsets, precision and sorting agree across indexed and lexical modes",
  async () => {
    const db = new SQL(dsn!);
    // Mix primitive dates (including Timing.event), closed Periods (same-day, partial,
    // multi-year, timezone offsets, subsecond), open-ended Periods and open-started Periods.
    const stored = [
      "2024-02-15",
      "2024-02-15/2024-02-15",
      "2024-02-01/2024-02-29",
      "2024-01-15/2024-02-15",
      "2024-02-15/2024-03-15",
      "2020-01-01/2026-12-31",
      "2024/2025",
      "2024-01/2024-03",
      "2024-01-01T00:00:00+02:00/2024-01-01T00:00:00-02:00",
      "2024-02-29T12:00:00.1Z/2024-02-29T12:00:00.50Z",
      "2024-02-01T00:00:00+00:00/2024-02-01T00:00:00Z",
      "2024-02-01/",
      "2020-01-01/",
      "2025-01-01/",
      "/2024-02-15",
      "/2024-02-29",
      "/2023-12-31",
    ];
    const queries = [
      "2023-12-31",
      "2024",
      "2024-01",
      "2024-01-01",
      "2024-01-01T00:00:00Z",
      "2024-01-01T01:00:00+02:00",
      "2024-02",
      "2024-02-01",
      "2024-02-01T00:00:00Z",
      "2024-02-15",
      "2024-02-29",
      "2024-02-29T12:00:00.2Z",
      "2024-03",
      "2025",
      "2027",
    ];
    try {
      await db.begin(async (tx) => {
        await tx`set local timezone='UTC'`;
        // 1. Verify indexed ("interval") and lexical (false) agree on every prefix and _filter op.
        for (const [op, expr] of [
          ["eq", false],
          ["ne", false],
          ["lt", false],
          ["le", false],
          ["gt", false],
          ["ge", false],
          ["sa", false],
          ["eb", false],
          ["po", true],
          ["eq", true],
          ["ne", true],
        ] as const) {
          const cond = (indexed: false | "interval") =>
            compareDate(op + "2024", "'date'", () => "q.boundary", indexed, expr)!;
          const diffs = await tx.unsafe(
            `
          with stored as (select value from jsonb_array_elements_text($1::text::jsonb)),
          queries as (select value as boundary from jsonb_array_elements_text($2::text::jsonb)),
          t as (select value,'date' as code,${rangeStart("value")} date_low,${rangeEnd(
              "value"
            )} date_high from stored)
          select t.value,q.boundary from t cross join queries q
          where (${cond("interval")}) is distinct from (${cond(false)})`,
            [JSON.stringify(stored), JSON.stringify(queries)]
          );
          expect([...diffs], `${op} expr=${expr}`).toEqual([]);
        }

        // 2. Verify concrete expected prefix results against open-start, open-end, closed,
        // multi-year, timezone-offset and subsecond Periods.
        const evalPrefix = async (prefix: string, qVal: string, expression = false) => {
          const cond = compareDate(prefix + qVal, "'date'", () => "$2", "interval", expression)!;
          const rows = await tx.unsafe(
            `
          with stored as (select value from jsonb_array_elements_text($1::text::jsonb)),
          t as (select value,'date' as code,${rangeStart("value")} date_low,${rangeEnd(
              "value"
            )} date_high from stored)
          select t.value from t where ${cond} order by t.value`,
            [JSON.stringify(stored), qVal]
          );
          return rows.map((r: any) => r.value as string);
        };

        // eq2024-02: fully contained in [2024-02-01, 2024-03-01) — never open-start or open-end.
        expect(await evalPrefix("eq", "2024-02")).toEqual([
          "2024-02-01/2024-02-29",
          "2024-02-01T00:00:00+00:00/2024-02-01T00:00:00Z",
          "2024-02-15",
          "2024-02-15/2024-02-15",
          "2024-02-29T12:00:00.1Z/2024-02-29T12:00:00.50Z",
        ]);
        // ne2024-02: exact complement of eq2024-02.
        const eqFeb = new Set(await evalPrefix("eq", "2024-02"));
        expect(await evalPrefix("ne", "2024-02")).toEqual(
          stored.filter((v) => !eqFeb.has(v)).sort()
        );
        // ge2024-02: date_high > 2024-02-01 — includes multi-year 2020..2026, open-ended 2020-01-01/,
        // open-started /2024-02-15, and excludes /2023-12-31 and Jan 1 offset interval.
        const geFeb = await evalPrefix("ge", "2024-02");
        expect(geFeb).toContain("2020-01-01/2026-12-31");
        expect(geFeb).toContain("2020-01-01/");
        expect(geFeb).toContain("/2024-02-15");
        expect(geFeb).toContain("2024-01-15/2024-02-15");
        expect(geFeb).not.toContain("/2023-12-31");
        expect(geFeb).not.toContain("2024-01-01T00:00:00+02:00/2024-01-01T00:00:00-02:00");
        // eb2024-02: exact complement of ge2024-02.
        expect(await evalPrefix("eb", "2024-02")).toEqual([
          "/2023-12-31",
          "2024-01-01T00:00:00+02:00/2024-01-01T00:00:00-02:00",
        ]);
        // gt2024-02: date_high > 2024-03-01 — excludes /2024-02-29 and 2024-02-01/2024-02-29,
        // includes 2024-02-15/2024-03-15, 2020-01-01/2026-12-31 and all open-ended Periods.
        const gtFeb = await evalPrefix("gt", "2024-02");
        expect(gtFeb).toContain("2024-02-15/2024-03-15");
        expect(gtFeb).toContain("2020-01-01/");
        expect(gtFeb).toContain("2024-02-01/");
        expect(gtFeb).toContain("2025-01-01/");
        expect(gtFeb).not.toContain("/2024-02-29");
        expect(gtFeb).not.toContain("2024-02-01/2024-02-29");
        // le2024-02: date_low < 2024-03-01 — excludes only 2025-01-01/.
        expect(await evalPrefix("le", "2024-02")).toEqual(
          stored.filter((v) => v !== "2025-01-01/").sort()
        );
        // sa2024-02: exact complement of le2024-02 — only 2025-01-01/.
        expect(await evalPrefix("sa", "2024-02")).toEqual(["2025-01-01/"]);
        // lt2024-02: date_low < 2024-02-01 — includes all open-started, 2020..2026, 2024/2025, Jan 15..Feb 15.
        const ltFeb = await evalPrefix("lt", "2024-02");
        expect(ltFeb).toContain("/2024-02-15");
        expect(ltFeb).toContain("/2023-12-31");
        expect(ltFeb).toContain("2024-01-15/2024-02-15");
        expect(ltFeb).not.toContain("2024-02-01/");
        expect(ltFeb).not.toContain("2024-02-01/2024-02-29");
        // po 2024-02: overlaps Feb 2024 — excludes /2023-12-31, Jan 1 offset interval, and 2025-01-01/.
        expect(await evalPrefix("po", "2024-02", true)).toEqual(
          stored
            .filter(
              (v) =>
                v !== "/2023-12-31" &&
                v !== "2024-01-01T00:00:00+02:00/2024-01-01T00:00:00-02:00" &&
                v !== "2025-01-01/"
            )
            .sort()
        );
        // Timezone offset boundary: 2024-01-01T00:00:00+02:00 = 2023-12-31T22:00:00Z -> overlaps 2023-12-31!
        expect(await evalPrefix("po", "2023-12-31", true)).toContain(
          "2024-01-01T00:00:00+02:00/2024-01-01T00:00:00-02:00"
        );
        expect(await evalPrefix("lt", "2024-01-01")).toContain(
          "2024-01-01T00:00:00+02:00/2024-01-01T00:00:00-02:00"
        );
        // Subsecond precision overlap on 2024-02-29T12:00:00.2Z.
        expect(await evalPrefix("po", "2024-02-29T12:00:00.2Z", true)).toContain(
          "2024-02-29T12:00:00.1Z/2024-02-29T12:00:00.50Z"
        );
        // _filter eq: matches primitive and single-point Period with normalized UTC offset, not multi-day/open Periods.
        expect(await evalPrefix("eq", "2024-02-15", true)).toEqual([
          "2024-02-15",
          "2024-02-15/2024-02-15",
        ]);
        expect(await evalPrefix("eq", "2024-02-01T00:00:00Z", true)).toEqual([
          "2024-02-01T00:00:00+00:00/2024-02-01T00:00:00Z",
        ]);
      });
    } finally {
      await db.close();
    }
  }
);

test.skipIf(!dsn)(
  "R4-210 term_dates trigger materializes Period bounds under RLS and gen-7 upgrade refreshes term_dates",
  async () => {
    const { db, drop } = await freshDb(dsn!);
    try {
      await initialize(db);
      await seed(db, [
        {
          scope: "public",
          resource: {
            resourceType: "Composition",
            id: "c1",
            status: "final",
            type: { coding: [{ code: "note" }] },
            date: "2024-02-15T12:00:00Z",
            author: [{ display: "Author" }],
            title: "Public note",
          },
        },
        {
          scope: "private",
          resource: {
            resourceType: "Composition",
            id: "c2",
            status: "final",
            type: { coding: [{ code: "note" }] },
            date: "2024-02-15T12:00:00Z",
            author: [{ display: "Author" }],
            title: "Private note",
          },
        },
        {
          scope: "public",
          resource: { resourceType: "PractitionerRole", id: "r-closed" },
        },
        {
          scope: "public",
          resource: { resourceType: "PractitionerRole", id: "r-open-end" },
        },
        {
          scope: "public",
          resource: { resourceType: "PractitionerRole", id: "r-open-start" },
        },
        {
          scope: "private",
          resource: { resourceType: "PractitionerRole", id: "r-secret" },
        },
      ]);

      // Verify term_dates() trigger directly on indexed_term for closed, open-ended, open-started Periods
      // and confirm RLS hides private rows on the term view.
      await db.begin(async (tx) => {
        const [{ active }] = await tx`select active from index_state`;
        await tx`insert into indexed_term(slot,key,scope,ordinal,code,value) values
          (${active},'PractitionerRole/r-closed','public',100,'date','2024-01-01/2024-06-30'),
          (${active},'PractitionerRole/r-open-end','public',100,'date','2024-03-01/'),
          (${active},'PractitionerRole/r-open-start','public',100,'date','/2024-04-30'),
          (${active},'PractitionerRole/r-secret','private',100,'date','2024-02-01/2024-05-01')`;
        const bounds = await tx`select key, date_low::text as low, date_high::text as high
          from indexed_term where slot=${active} and code='date' and key like 'PractitionerRole/%'
          order by key`;
        expect([...bounds]).toEqual([
          {
            key: "PractitionerRole/r-closed",
            low: "2024-01-01 00:00:00+00",
            high: "2024-07-01 00:00:00+00",
          },
          {
            key: "PractitionerRole/r-open-end",
            low: "2024-03-01 00:00:00+00",
            high: "infinity",
          },
          {
            key: "PractitionerRole/r-open-start",
            low: "-infinity",
            high: "2024-05-01 00:00:00+00",
          },
          {
            key: "PractitionerRole/r-secret",
            low: "2024-02-01 00:00:00+00",
            high: "2024-05-02 00:00:00+00",
          },
        ]);

        // Verify asc (min date_low) and desc (max date_high) sorting under engine_reader RLS.
        await tx`set local role engine_reader`;
        await tx`select set_config('engine.access', ${JSON.stringify({ scopes: ["public"] })}, true)`;
        const asc = await tx`select r.key from resource r
          left join term s on s.key=r.key and s.code='date'
          where r.kind='PractitionerRole'
          group by r.key
          order by min(s.date_low) filter (where s.code='date') asc nulls last, r.key`;
        expect(asc.map((r: any) => r.key)).toEqual([
          "PractitionerRole/r-open-start",
          "PractitionerRole/r-closed",
          "PractitionerRole/r-open-end",
        ]);
        const desc = await tx`select r.key from resource r
          left join term s on s.key=r.key and s.code='date'
          where r.kind='PractitionerRole'
          group by r.key
          order by max(s.date_high) filter (where s.code='date') desc nulls last, r.key`;
        expect(desc.map((r: any) => r.key)).toEqual([
          "PractitionerRole/r-open-end",
          "PractitionerRole/r-closed",
          "PractitionerRole/r-open-start",
        ]);
        // Roll back manual synthetic terms so verifyIndex stays clean.
        throw new Error("ROLLBACK_TEST");
      }).catch((e) => {
        if (e?.message !== "ROLLBACK_TEST") throw e;
      });

      // Verify existing Engine search, _filter, paging and RLS on primitive dates still work cleanly.
      const engine = new Engine(db, "http://localhost/fhir");
      const pub: Access = { actor: "u", epoch: "1", scopes: ["public"] };
      const all: Access = { actor: "u", epoch: "1", scopes: ["public", "private"] };
      expect((await engine.search(pub, "Composition?date=2024-02")).entry.map((e) => e.resource.id)).toEqual(["c1"]);
      expect((await engine.search(all, "Composition?date=2024-02&_count=1")).entry.map((e) => e.resource.id)).toEqual(["c1"]);
      const page1 = await engine.search(all, "Composition?date=2024-02&_sort=_id&_count=1");
      const nextUrl = page1.link.find((l) => l.relation === "next")?.url;
      expect(nextUrl).toBeDefined();
      const page2 = await engine.search(all, "Composition" + new URL(nextUrl!).search);
      expect(page2.entry.map((e) => e.resource.id)).toEqual(["c2"]);

      // Simulate a generation 7 DB with the older primitive-only term_dates() function.
      await db.unsafe(`
        create or replace function term_dates() returns trigger language plpgsql set timezone='UTC' as $$
        begin
          if new.code in ('date','modified','sent') then
            new.date_low := ${start("new.value")};
            new.date_high := ${end("new.value")};
          else
            new.date_low := null;
            new.date_high := null;
          end if;
          return new;
        end $$;
      `).simple();
      await db`update index_build set definition=${preDateIntervalGeneration}`;
      await expect(engine.search(pub, "Composition?date=2024-02")).rejects.toMatchObject({ status: 503 });

      // Path A: upgradePresence refuses rev 7 once later extractor revisions add new postings (no in-place relabel).
      await expect(upgradePresence(db)).rejects.toThrow("Unrecognized extraction generation");

      // Path B: rebuildGeneration refreshes term_dates() under the publication lock and advances cleanly to generation.
      await rebuildGeneration(db);
      await verifyIndex(db);
      const [defRow] = await db`select definition from index_build join index_state on slot=active`;
      expect(defRow.definition).toBe(generation);
      const [fnDef] = await db`select pg_get_functiondef('public.term_dates()'::regprocedure) as src`;
      expect(fnDef.src).toContain("infinity");
    } finally {
      await db.close();
      await drop();
    }
  }
);

test.skipIf(!dsn)(
  "R4-210 Timing outer-limits interval matches R4 semantics for interior cutoffs, boundsPeriod, offsets and precision",
  async () => {
    const db = new SQL(dsn!);
    const obsDateParam = {
      url: "http://hl7.org/fhir/SearchParameter/clinical-date",
      code: "date",
      type: "date",
      expression: "Observation.effective",
    };
    // 1. Verify dateBoundsMicros matches PostgreSQL start()/end() to the exact microsecond.
    const samples = [
      "2016-12-31T23:59:60Z", "2025-01-01T00:00:00.1234567891234567891Z",
      "0001", "0099-12", "0004-02-29", "0099-12-31T23:59:00Z",
      "2024-02-29T12:00:00.0000005Z",
      "2024-02-29T12:00:00.0000015Z",
      "2024-02-29T12:00:00.1234565Z",
      // Decimal digit rounding disagrees with PostgreSQL after binary conversion.
      "2024-02-29T12:00:00.0001255Z",
      "2024-02-29T12:00:00.500000500000000001Z",
      "2024-02-29T12:00:00.500001499999999999Z",
      "2024-12-31T23:59:59.999999499999999999-05:00",
      "2024",
      "2024-02",
      "2024-02-29",
      "2024-01-15T01:00:00+02:00",
      "2024-01-14T23:30:00Z",
      "2024-02-29T12:00Z",
      "2024-02-29T12:00:00.1Z",
      "2024-02-29T12:00:00.10Z",
      "2024-02-29T12:00:00.1234567Z",
      "2024-02-29T12:00:00.9999999Z",
      "2024-12-31T23:59:59.99-14:00",
    ];
    try {
      await db.begin(async (tx) => {
        await tx`set local timezone='UTC'`;
        for (const s of samples) {
          const js = dateBoundsMicros(s);
          const [pg] = await tx.unsafe(
            `select
              trunc(extract(epoch from ${start("$1::text")}) * 1000000)::bigint::text as low,
              trunc(extract(epoch from ${end("$1::text")}) * 1000000)::bigint::text as high`,
            [s]
          );
          expect(js.low.toString(), s + " low").toBe(pg.low);
          expect(js.high.toString(), s + " high").toBe(pg.high);
        }

        // 2. Extract real Timing fixtures and evaluate all prefixes in PostgreSQL.
        const fixtures: Record<string, any> = {
          janEvents: {
            resourceType: "Observation",
            effectiveTiming: { event: ["2024-01-01", "2024-01-31"] },
          },
          explicitBounds: {
            resourceType: "Observation",
            effectiveTiming: {
              event: ["2024-01-10"],
              repeat: { boundsPeriod: { start: "2024-01-05", end: "2024-02-10" } },
            },
          },
          offsetEvents: {
            resourceType: "Observation",
            effectiveTiming: {
              // 2024-01-15T01:00:00+02:00 = 2024-01-14T23:00:00Z (earlier than 2024-01-14T23:30:00Z)
              event: ["2024-01-14T23:30:00Z", "2024-01-15T01:00:00+02:00"],
            },
          },
          mixedPrecision: {
            resourceType: "Observation",
            effectiveTiming: {
              event: ["2024-01-15T12:00:00.5Z", "2024-01"],
            },
          },
          openEndBounds: {
            resourceType: "Observation",
            effectiveTiming: {
              event: ["2024-01-15"],
              repeat: { boundsPeriod: { start: "2024-01-10" } },
            },
          },
        };
        const extracted = Object.entries(fixtures).map(([id, res]) => {
          const { terms } = extractForParameters(res, [obsDateParam]);
          expect(terms, id).toHaveLength(1);
          return { id, value: terms[0].value };
        });

        const match = async (prefix: string, qVal: string, expression = false) => {
          const cond = compareDate(prefix + qVal, "'date'", () => "$2", "interval", expression)!;
          const rows = await tx.unsafe(
            `with rows as (select * from jsonb_to_recordset($1::text::jsonb) as x(id text, value text)),
             t as (select id, value, 'date' as code, ${rangeStart("value")} date_low, ${rangeEnd("value")} date_high from rows)
             select id from t where ${cond} order by id`,
            [JSON.stringify(extracted), qVal]
          );
          return rows.map((r: any) => r.id as string);
        };

        // Jan 1 + Jan 31 outer limits ("2024-01-01/2024-01-31") against interior cutoff 2024-01-15:
        // Must NOT match eq2024-01-01, eq2024-01-15, sa2024-01-15, or eb2024-01-15!
        expect(await match("eq", "2024-01-01")).toEqual([]);
        expect(await match("eq", "2024-01-15")).toEqual([]);
        expect(await match("eq", "2024-01")).toEqual(["janEvents", "mixedPrecision", "offsetEvents"]);
        expect(await match("ne", "2024-01")).toEqual(["explicitBounds", "openEndBounds"]);
        expect(await match("sa", "2024-01-15")).toEqual([]);
        expect(await match("eb", "2024-01-15")).toEqual(["offsetEvents"]);
        expect(await match("lt", "2024-01-15")).toEqual([
          "explicitBounds",
          "janEvents",
          "mixedPrecision",
          "offsetEvents",
          "openEndBounds",
        ]);
        expect(await match("le", "2024-01-15")).toEqual([
          "explicitBounds",
          "janEvents",
          "mixedPrecision",
          "offsetEvents",
          "openEndBounds",
        ]);
        expect(await match("gt", "2024-01-15")).toEqual([
          "explicitBounds",
          "janEvents",
          "mixedPrecision",
          "openEndBounds",
        ]);
        expect(await match("ge", "2024-01-15")).toEqual([
          "explicitBounds",
          "janEvents",
          "mixedPrecision",
          "openEndBounds",
        ]);
        expect(await match("po", "2024-01-15", true)).toEqual([
          "explicitBounds",
          "janEvents",
          "mixedPrecision",
          "openEndBounds",
        ]);
        // Boundary checks just outside Jan 1..Jan 31:
        expect(await match("sa", "2023-12-31")).toEqual([
          "explicitBounds",
          "janEvents",
          "mixedPrecision",
          "offsetEvents",
          "openEndBounds",
        ]);
        expect(await match("eb", "2024-02-01")).toEqual([
          "janEvents",
          "mixedPrecision",
          "offsetEvents",
        ]);
        // Offset event outer limits: [2024-01-14T23:00:00Z, 2024-01-14T23:30:01Z) contained in 2024-01-14!
        expect(await match("eq", "2024-01-14")).toEqual(["offsetEvents"]);
        expect(await match("po", "2024-01-14T23:15:00Z", true)).toContain("offsetEvents");
      });
    } finally {
      await db.close();
    }
  }
);

test.skipIf(!dsn)(
  "safe migration from actual baseline R58 generation 7 refuses in-place relabel, requires full rebuildGeneration, and indexes pre-existing directory resources",
  async () => {
    // Exact generation 7 fingerprint from baseline commit 9d55b57 (rev 7 + 120-param r4.json).
    const baselineR58Gen7 =
      "664cd71a7219b55871b8d4b0b9dc267da4d658072756f5d22861869fb2b0e1b9";
    const { db, drop } = await freshDb(dsn!);
    try {
      await initialize(db);
      await seed(db, [
        {
          scope: "public",
          resource: {
            resourceType: "Organization",
            id: "smart",
            active: true,
            name: "SMART Health IT",
            alias: ["SMART"],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Practitioner",
            id: "mandel",
            active: true,
            name: [{ family: "Mandel", given: ["Josh"] }],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "PractitionerRole",
            id: "pr-active",
            active: true,
            period: { start: "2024-01-01", end: "2026-12-31" },
            practitioner: { reference: "Practitioner/mandel" },
            organization: { reference: "Organization/smart" },
            code: [{ coding: [{ system: "urn:roles", code: "lead" }] }],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "PractitionerRole",
            id: "pr-open",
            active: true,
            period: { start: "2025-01-01" },
            practitioner: { reference: "Practitioner/mandel" },
            organization: { reference: "Organization/smart" },
          },
        },
      ]);

      // Simulate exact baseline R58 generation 7 state:
      // 1. Old primitive-only term_dates() function.
      // 2. Organization & PractitionerRole have only Resource-level terms (_id, _lastUpdated),
      //    no Organization/PractitionerRole type-specific terms.
      // 3. index_build.definition = baselineR58Gen7.
      await db`delete from indexed_term
        where (key like 'Organization/%' or key like 'PractitionerRole/%')
          and code not in ('_id','_lastUpdated','_profile','_security','_source','_tag')`;
      await db.unsafe(`
        create or replace function term_dates() returns trigger language plpgsql set timezone='UTC' as $$
        begin
          if new.code in ('date','modified','sent') then
            new.date_low := ${start("new.value")};
            new.date_high := ${end("new.value")};
          else
            new.date_low := null;
            new.date_high := null;
          end if;
          return new;
        end $$;
      `).simple();
      await db`update index_build set definition=${baselineR58Gen7}`;

      const engine = new Engine(db, "http://localhost/fhir");
      const pub: Access = { actor: "u", epoch: "1", scopes: ["public"] };

      // Reads and verifyIndex fail with 503 / generation mismatch.
      await expect(engine.search(pub, "Organization?name=SMART")).rejects.toMatchObject({ status: 503 });
      await expect(verifyIndex(db)).rejects.toThrow("generation mismatch");

      // In-place upgrade helper MUST refuse changed metadata (no silent fingerprint relabel).
      await expect(upgradePresence(db)).rejects.toThrow("Unrecognized extraction generation");

      // Installing temporalDDL alone updates term_dates() but does NOT advance index_build.definition.
      await db.begin(async (tx) => {
        await tx.unsafe(temporalDDL).simple();
      });
      const [afterTemporal] = await db`select definition from index_build`;
      expect(afterTemporal.definition).toBe(baselineR58Gen7);
      await expect(engine.search(pub, "Organization?name=SMART")).rejects.toMatchObject({ status: 503 });

      // Reset term_dates() back to primitive-only to prove rebuildGeneration(db) upgrades it safely on its own.
      await db.unsafe(`
        create or replace function term_dates() returns trigger language plpgsql set timezone='UTC' as $$
        begin
          if new.code in ('date','modified','sent') then
            new.date_low := ${start("new.value")};
            new.date_high := ${end("new.value")};
          else
            new.date_low := null;
            new.date_high := null;
          end if;
          return new;
        end $$;
      `).simple();

      const summary = await rebuildGeneration(db);
      expect(summary.generation).toBe(generation);
      await verifyIndex(db);

      // Pre-existing Organization and PractitionerRole resources are now fully indexed and searchable.
      expect((await engine.search(pub, "Organization?name=SMART")).entry.map((e) => e.resource.id)).toEqual([
        "smart",
      ]);
      expect(
        (await engine.search(pub, "PractitionerRole?date=ge2025-06-01&date=le2025-06-30&_sort=_id")).entry.map(
          (e) => e.resource.id
        )
      ).toEqual(["pr-active", "pr-open"]);
      expect(
        (await engine.search(pub, "Practitioner?_has:PractitionerRole:practitioner:organization.name=SMART")).entry.map(
          (e) => e.resource.id
        )
      ).toEqual(["mandel"]);
    } finally {
      await db.close();
      await drop();
    }
  }
);

describe.skipIf(!dsn)("R4-008 timestamps at the PostgreSQL precision boundary", () => {
  const reader = searchFixture();
  const pub: Access = { actor: "reader", epoch: "1", scopes: ["public"] };
  const both = { ...pub, scopes: ["public", "private"] };
  const values = [
    ["zero", "2024-06-15T12:00:00.000000000000000001Z"],
    ["below", "2024-06-15T12:00:00.0000004Z"],
    ["above", "2024-06-15T12:00:00.0000006Z"],
    ["minute", "2024-06-15T12:00:59.9999999Z"],
    ["last", "2024-12-31T23:59:59.9999994Z"],
    ["carry", "2024-12-31T23:59:59.9999999Z"],
    ["exact", "2025-01-01T00:00:00.000000Z"],
    ["restricted", "2024-12-31T23:59:59.9999999Z"],
  ];

  for (const [type, param, property] of [
    ["Communication", "sent", "sent"],
    ["Task", "authored-on", "authoredOn"],
  ]) {
    test(type + " rounds ordinary comparisons and preserves _filter precision", async () => {
      await seed(reader.db, values.map(([id, timestamp]) => ({
        scope: id === "restricted" ? "private" : "public",
        resource: {
          resourceType: type, id, [property]: timestamp,
          ...(type === "Task" ? { status: "requested", intent: "order" } : { status: "completed" }),
        },
      })));
      const ids = (query: string, grant = pub) => reader.matchIds(grant, type, query);
      const ordinary = (date: string, grant = pub) => ids(param + "=" + date + "&_sort=_id", grant);
      expect(await ordinary("2024-06-15T12:00:00.000000Z")).toEqual(["below", "zero"]);
      expect(await ordinary(values[1][1])).toEqual(["below", "zero"]);
      expect(await ordinary("2024-06-15T12:00:00.000001Z")).toEqual(["above"]);
      expect(await ordinary("lt2024-06-15T12:00:00.000001Z")).toEqual(["below", "zero"]);
      expect(await ordinary("2024-06-15T12:01:00.000000Z")).toEqual(["minute"]);
      expect(await ordinary("ge2025-01-01")).toEqual(["carry", "exact"]);
      expect(await ordinary("ge2025-01-01", both)).toEqual(["carry", "exact", "restricted"]);
      expect(await ids("_sort=" + param + ",_id")).toEqual(["below","zero","above","minute","last","carry","exact"]);
      expect(await ids("_sort=-" + param + ",_id")).toEqual(["carry","exact","last","minute","above","below","zero"]);
      for (const [id, value] of values.slice(0, 2))
        expect(await ids(filterQuery(param + " eq " + value))).toEqual([id]);
      const result = await reader.req(pub, "GET", type, param + "=2024-06-15T12:00:00.0000000000000000001Z");
      expect(result.status).toBe(400);
      expect(result.body.resourceType).toBe("OperationOutcome");
    });
  }
});
