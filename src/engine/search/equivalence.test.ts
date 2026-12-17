import { searchFixture, base, idsOf } from "./search-fixture";
import { beforeAll, describe, expect, test } from "bun:test";
import { csv } from "../../../client/issues/query";
import { listingPath } from "../../../client/issues/listing";
import { EXT, taskToIssue } from "../../model";
import { seed, type Access } from "../store";

const dsn = process.env.ENGINE_TEST_DB;
const wgSys = "https://stoke.exe.xyz/fhir/field/workgroup";

describe.skipIf(!dsn)("R4-307 Compiler equivalence (ordinary, _filter, and Task/$or)", () => {
  const fixedNow = new Date("2026-01-25T12:00:00.000Z");
  const reader = searchFixture(() => fixedNow);
  const publicGrant: Access = { actor: "eq-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "eq-admin", epoch: "1", scopes: ["public", "private"] };
  const delegatedGrant: Access = {
    actor: "eq-delegated",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Task/t-secret-1"],
  };

  async function runGet(grant: Access, pathAndQuery: string) {
    const res = await reader.engine.handle(new Request(`${base}/${pathAndQuery}`), grant);
    const body = await res.json();
    expect(res.status, `GET ${pathAndQuery}: ${JSON.stringify(body)}`).toBe(200);
    return body as any;
  }

  function facetsOf(bundle: any) {
    const exts = bundle.meta?.extension ?? [];
    expect(exts.length).toBeGreaterThan(0);
    // Compare the complete bucket (including coding system and missing flag).
    return exts.map((e: unknown) => JSON.stringify(e)).sort();
  }

  async function collectAllPages(grant: Access, pathAndQuery: string): Promise<{ total: number; ids: string[] }> {
    let page = await runGet(grant, pathAndQuery);
    const total = page.total;
    const ids: string[] = [];
    while (true) {
      expect(page.total).toBe(total);
      expect(idsOf(page).length).toBeGreaterThan(0);
      ids.push(...idsOf(page));
      const next = page.link?.find((l: any) => l.relation === "next")?.url;
      if (!next) break;
      expect(ids.length).toBeLessThan(total);
      const res = await reader.engine.handle(new Request(next), grant);
      expect(res.status).toBe(200);
      page = await res.json();
    }
    expect(ids.length).toBe(total);
    expect(new Set(ids).size).toBe(total);
    return { total, ids };
  }

  async function assertThreeWay(
    grant: Access,
    ordinary: string,
    filterExpr: string,
    branches: string[],
    extraControls = "_sort=_id"
  ) {
    const ordQuery = `Task?${ordinary}${ordinary && extraControls ? "&" : ""}${extraControls}`;
    const fltQuery = `Task?_filter=${encodeURIComponent(filterExpr)}${extraControls ? "&" : ""}${extraControls}`;
    const orParams = new URLSearchParams();
    for (const b of branches) orParams.append("branch", `Task?${b}`);
    for (const [k, v] of new URLSearchParams(extraControls)) orParams.append(k, v);
    const orQuery = `Task/$or?${orParams.toString()}`;

    const [ordBody, fltBody, orBody] = await Promise.all([
      runGet(grant, ordQuery),
      runGet(grant, fltQuery),
      runGet(grant, orQuery),
    ]);
    expect(fltBody.total, `total(_filter vs ordinary): ${ordinary}`).toBe(ordBody.total);
    expect(orBody.total, `total($or vs ordinary): ${ordinary}`).toBe(ordBody.total);
    expect(idsOf(fltBody), `ids(_filter vs ordinary): ${ordinary}`).toEqual(idsOf(ordBody));
    expect(idsOf(orBody), `ids($or vs ordinary): ${ordinary}`).toEqual(idsOf(ordBody));
    if (extraControls.includes("_facet")) {
      expect(facetsOf(fltBody), `facets(_filter vs ordinary): ${ordinary}`).toEqual(facetsOf(ordBody));
      expect(facetsOf(orBody), `facets($or vs ordinary): ${ordinary}`).toEqual(facetsOf(ordBody));
    }
    return idsOf(ordBody);
  }

  beforeAll(async () => {
    const fieldExt = (wg: string) => ({
      url: EXT.issueField,
      extension: [{ url: "index", valueCoding: { system: wgSys, code: wg } }],
    });

    await seed(reader.db, [
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-1",
          name: [{ family: "Mandel" }, { family: "Café" }],
          identifier: [
            { system: "urn:emp", value: "E1" },
            { system: "urn:emp", value: "E2" },
          ],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-Mix",
          status: "requested",
          intent: "order",
          priority: "urgent",
          description: "Café éclair review, alpha",
          authoredOn: "2026-01-15",
          lastModified: "2026-01-15T10:00:00Z",
          owner: { reference: "Practitioner/p-1" },
          code: {
            coding: [
              { system: "urn:c", code: "MixCase" },
              { system: "urn:c", code: "B" },
            ],
          },
          identifier: [
            { system: "urn:s|1", value: "v,1" },
            { system: "urn:sys-only" },
          ],
          extension: [fieldExt("fhir-i"), fieldExt("vocab")],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-textonly",
          status: "in-progress",
          intent: "order",
          priority: "routine",
          description: 'Quoted "a,b" and Café',
          authoredOn: "2026-01-16",
          lastModified: "2026-01-16T10:00:00Z",
          owner: { identifier: { system: "urn:emp", value: "LOGICAL" } },
          code: { text: "Text only concept" },
          extension: [fieldExt("fhir-i")],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-minimal",
          status: "completed",
          intent: "order",
          priority: "stat",
          authoredOn: "2026-01-10",
          lastModified: "2026-01-10T10:00:00Z",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-month",
          status: "requested",
          intent: "order",
          priority: "asap",
          description: "Éclair notes",
          authoredOn: "2026-01",
          lastModified: "2026-01-20T10:00:00Z",
          code: { coding: [{ system: "urn:c", code: "B" }] },
          extension: [fieldExt("vocab")],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Task",
          id: "t-secret-1",
          status: "requested",
          intent: "order",
          priority: "urgent",
          description: "Café secret one",
          authoredOn: "2026-01-15",
          lastModified: "2026-01-18T10:00:00Z",
          code: { coding: [{ system: "urn:c", code: "MixCase" }] },
          extension: [fieldExt("fhir-i")],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Task",
          id: "t-secret-2",
          status: "requested",
          intent: "order",
          priority: "routine",
          description: "Café secret two",
          authoredOn: "2026-01-15",
          lastModified: "2026-01-19T10:00:00Z",
          code: { coding: [{ system: "urn:c", code: "B" }] },
          extension: [fieldExt("vocab")],
        },
      },
      // Period fixtures for ordinary vs _filter date interval equivalence
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-closed",
          active: true,
          period: { start: "2026-01-10", end: "2026-01-20" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-open-start",
          active: true,
          period: { end: "2026-01-15" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-open-end",
          active: true,
          period: { start: "2026-01-15" },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-secret",
          active: true,
          period: { start: "2026-01-14", end: "2026-01-16" },
        },
      },
    ]);
  });

  test("agrees across ordinary, _filter, and Task/$or on missing values, repeated values, casing, accents, and escaping", async () => {
    for (const grant of [publicGrant, delegatedGrant, allGrant]) {
      // 1. Missing values & complex @present exceptions (text-only code, logical-only owner)
      await assertThreeWay(grant, "code:missing=false", "code pr true", ["code:missing=false"]);
      await assertThreeWay(grant, "code:missing=true", "code pr false", ["code:missing=true"]);
      await assertThreeWay(grant, "owner:missing=false", "owner pr true", ["owner:missing=false"]);
      await assertThreeWay(grant, "owner:missing=true", "owner pr false", ["owner:missing=true"]);

      // Negation (:not vs not(exact)) includes missing values; _filter ne requires an unequal value.
      const notIds = await assertThreeWay(
        grant,
        "code:not=urn:c|MixCase",
        "not (code exact urn:c|MixCase)",
        ["code:not=urn:c|MixCase"]
      );
      expect(notIds).toContain("t-minimal");
      expect(notIds).toContain("t-textonly");
      expect(notIds).not.toContain("t-Mix");

      const neBody = await runGet(grant, `Task?_filter=${encodeURIComponent("code ne urn:c|MixCase")}&_sort=_id`);
      expect(idsOf(neBody)).not.toContain("t-minimal");
      expect(idsOf(neBody)).toContain("t-Mix"); // multi-coding task has unequal coding "B"!

      // R4-001 system-only token equivalence
      await assertThreeWay(grant, "identifier=urn:sys-only|", "identifier exact urn:sys-only|", [
        "identifier=urn:sys-only|",
      ]);
      await assertThreeWay(grant, "identifier:not=urn:sys-only|", "not (identifier exact urn:sys-only|)", [
        "identifier:not=urn:sys-only|",
      ]);

      // 2. Repeated values: AND, OR (with deduplication across branches), and multi-value workgroup fields
      await assertThreeWay(
        grant,
        "code=urn:c|MixCase&code=urn:c|B",
        "code exact urn:c|MixCase and code exact urn:c|B",
        ["code=urn:c|MixCase&code=urn:c|B"]
      );
      await assertThreeWay(
        grant,
        "code=urn:c|MixCase,urn:c|B",
        "code exact urn:c|MixCase or code exact urn:c|B",
        ["code=urn:c|MixCase", "code=urn:c|B"]
      );
      await assertThreeWay(
        grant,
        `field=${wgSys}|fhir-i,${wgSys}|vocab`,
        `field exact ${wgSys}|fhir-i or field exact ${wgSys}|vocab`,
        [`field=${wgSys}|fhir-i`, `field=${wgSys}|vocab`]
      );

      // 3. Casing & accents across general (_sort=_id) AND task_listing (_sort=-modified)
      for (const sort of ["_sort=_id", "_sort=-modified"]) {
        await assertThreeWay(grant, "summary=CAFÉ", 'summary sw "cafe"', ["summary=CAFÉ"], sort);
        await assertThreeWay(grant, "summary:contains=ÉCLAIR", 'summary co "eclair"', ["summary:contains=ÉCLAIR"], sort);
      }

      // Case-sensitive token & _id exactness
      expect(await assertThreeWay(grant, "_id=t-Mix", "_id exact t-Mix", ["_id=t-Mix"])).toEqual(["t-Mix"]);
      expect(await assertThreeWay(grant, "_id=t-mix", "_id exact t-mix", ["_id=t-mix"])).toEqual([]);
      await assertThreeWay(grant, "code=urn:c|MixCase", "code exact urn:c|MixCase", ["code=urn:c|MixCase"]);

      // 4. Escaped delimiters (pipe, comma, quotes)
      expect(
        await assertThreeWay(
          grant,
          "identifier=" + encodeURIComponent("urn:s\\|1|v\\,1"),
          'identifier exact "urn:s\\\\|1|v\\\\,1"',
          ["identifier=" + encodeURIComponent("urn:s\\|1|v\\,1")]
        )
      ).toEqual(["t-Mix"]);
      expect(
        await assertThreeWay(
          grant,
          "summary:contains=" + encodeURIComponent('"a\\,b"'),
          'summary co "\\"a,b\\""',
          ["summary:contains=" + encodeURIComponent('"a\\,b"')]
        )
      ).toEqual(["t-textonly"]);
    }
  });

  test("the same visible revisions reach CSV via each spelling and listing projection", async () => {
    const directory = { trackers: [], spaces: [], users: new Map(), me: "id" };
    const paths = [
      "Task?status=requested,in-progress",
      "Task?_filter=" + encodeURIComponent("status eq requested or status eq in-progress"),
      "Task/$or?branch=Task%3Fstatus%3Drequested&branch=Task%3Fstatus%3Din-progress",
    ];
    for (const grant of [publicGrant, delegatedGrant, allGrant]) {
      let reference: string | undefined;
      for (const path of paths) for (const projected of [false, true]) {
        const query = listingPath(path + "&_sort=-modified&_count=2", projected);
        const rows = [];
        for (;;) {
          const bundle = await runGet(grant, query + "&_offset=" + rows.length);
          expect(bundle.entry.length).toBeGreaterThan(0);
          rows.push(...bundle.entry.map((e: any) => taskToIssue(e.resource)));
          expect(rows.length).toBeLessThanOrEqual(bundle.total);
          if (rows.length === bundle.total) break;
        }
        expect(new Set(rows.map(r => r.id)).size).toBe(rows.length);
        expect(rows.every(r => !!r.versionId)).toBe(true);
        const text = csv(rows, ["summary"], directory, {summary: "Title"});
        expect(text.includes("t-secret-1")).toBe(grant !== publicGrant);
        reference ??= text;
        expect(text).toBe(reference);
      }
    }
  });

  test("agrees on date precision, Period intervals, sorts, totals, facets, pagination, and grants", async () => {
    // 1. Date prefixes across ordinary, _filter, and Task/$or (eq/within, lt, le, gt, ge, sa, eb, ap)
    for (const [ordPrefix, fltOp] of [
      ["eq", "within"],
      ["lt", "lt"],
      ["le", "le"],
      ["gt", "gt"],
      ["ge", "ge"],
      ["sa", "sa"],
      ["eb", "eb"],
      ["ap", "ap"],
    ]) {
      await assertThreeWay(
        publicGrant,
        `authored-on=${ordPrefix}2026-01-15`,
        `authored-on ${fltOp} 2026-01-15`,
        [`authored-on=${ordPrefix}2026-01-15`]
      );
    }

    // Period intervals on PractitionerRole.date: ordinary == _filter for every prefix
    for (const [ordPrefix, fltOp] of [
      ["eq", "within"],
      ["lt", "lt"],
      ["le", "le"],
      ["gt", "gt"],
      ["ge", "ge"],
      ["sa", "sa"],
      ["eb", "eb"],
      ["ap", "ap"],
    ]) {
      for (const grant of [publicGrant, allGrant]) {
        const ord = await runGet(grant, `PractitionerRole?date=${ordPrefix}2026-01-15&_sort=_id`);
        const flt = await runGet(
          grant,
          `PractitionerRole?_filter=${encodeURIComponent(`date ${fltOp} 2026-01-15`)}&_sort=_id`
        );
        expect(idsOf(flt), `PractitionerRole ${ordPrefix}/${fltOp}`).toEqual(idsOf(ord));
        expect(flt.total).toBe(ord.total);
      }
    }

    // 2. Sorting, totals, facets, and multi-page pagination across all 3 entry points and all 3 grants!
    for (const grant of [publicGrant, delegatedGrant, allGrant]) {
      for (const sort of ["_sort=_id", "_sort=-_id", "_sort=-modified", "_sort=-authored-on", "_sort=priority-order"]) {
        await assertThreeWay(
          grant,
          "status=requested,in-progress",
          "status eq requested or status eq in-progress",
          ["status=requested", "status=in-progress"],
          `${sort}&_facet=status,priority,field`
        );
        // Also compare with _summary=false (forces general resource plan vs task_listing)!
        await assertThreeWay(
          grant,
          "status=requested,in-progress",
          "status eq requested or status eq in-progress",
          ["status=requested", "status=in-progress"],
          `${sort}&_summary=false`
        );
      }

      // Multi-page pagination (_count=2) collects identical ordered IDs and totals across all 3 paths!
      const pOrd = await collectAllPages(grant, "Task?status=requested,in-progress&_sort=-modified&_count=2");
      const pFlt = await collectAllPages(
        grant,
        `Task?_filter=${encodeURIComponent("status eq requested or status eq in-progress")}&_sort=-modified&_count=2`
      );
      const pOr = await collectAllPages(
        grant,
        "Task/$or?branch=Task%3Fstatus%3Drequested&branch=Task%3Fstatus%3Din-progress&_sort=-modified&_count=2"
      );
      expect(pFlt).toEqual(pOrd);
      expect(pOr).toEqual(pOrd);
    }
  });
});

describe.skipIf(!dsn)("R4-006 token case policy v1", () => {
  const reader = searchFixture();
  const known = "https://example.org/system";
  const grant = { actor: "reader", epoch: "1", scopes: ["public"] };
  const both = { ...grant, scopes: ["public", "private"] };

  beforeAll(async () => {
    await seed(reader.db, [
      { scope: "public", resource: {
        resourceType: "CodeSystem", id: "cs", url: known, status: "active",
        content: "complete", caseSensitive: false, concept: [{code: "Alpha"}],
      } },
      ...["Upper", "upper", "private"].flatMap((id, i) => {
        const scope = i === 2 ? "private" : "public";
        const lower = i === 1;
        return [
          { scope, resource: {
            resourceType: "Questionnaire", id, status: "active", version: lower ? "beta" : "Beta",
          } },
          { scope, resource: {
            resourceType: "Task", id, status: "requested", intent: "order",
            lastModified: "2026-01-0" + (i + 1) + "T10:00:00Z",
            code: { coding: [{ system: lower ? "urn:unknown" : known, code: lower ? "alpha" : "Alpha" }] },
            businessStatus: { coding: [{ system: lower ? "urn:casesys" : "urn:CaseSys", code: lower ? "open" : "Open" }] },
            identifier: [{ system: "urn:id", value: lower ? "beta" : "Beta" }],
          } },
        ];
      }),
    ]);
  });

  for (const [type, field, value, otherCase, folded] of [
    ["Task", "code", known + "|Alpha", known + "|alpha", ["Upper"]],
    ["Task", "code", "urn:unknown|alpha", "urn:unknown|ALPHA", ["upper"]],
    ["Task", "business-status", "urn:CaseSys|Open", "urn:CASESYS|OPEN", ["Upper", "upper"]],
    ["Task", "identifier", "urn:id|Beta", "urn:id|BETA", ["Upper", "upper"]],
    ["Task", "_id", "Upper", "UPPER", ["Upper", "upper"]],
    ["Questionnaire", "version", "Beta", "BETA", ["Upper", "upper"]],
  ] as const) {
    test(type + "." + field + " " + value, async () => {
      for (const sort of type === "Task" ? ["_id", "-modified,_id"] : ["_id"]) {
        for (const method of ["GET", "POST"] as const) {
          const search = (name: string, term: string, access = grant) =>
            reader.matchIds(access, type, new URLSearchParams({ [name]: term, _sort: sort }).toString(), method);
          const expression = (expr: string, access = grant) => search("_filter", field + " " + expr, access);
          const literal = [folded[0]];
          expect(await search(field, value)).toEqual(literal);
          expect(await expression("exact " + value)).toEqual(literal);
          expect(await search(field, otherCase)).toEqual([]);
          expect(await expression("exact " + otherCase)).toEqual([]);
          expect(await expression("eq " + otherCase)).toEqual(sort === "_id" ? [...folded] : [...folded].reverse());
          expect(await expression("ne " + otherCase)).toEqual(["Upper", "upper"].filter(id => !folded.some(v => v === id)));
          expect(await expression("exact " + value, both)).toEqual(await search(field, value, both));
        }
      }
    });
  }
});
