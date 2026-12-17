import { searchFixture, filterQuery } from "./search-fixture";
import { beforeAll, describe, expect, test } from "bun:test";
import { seed, type Access } from "../store";

const dsn = process.env.ENGINE_TEST_DB;

describe.skipIf(!dsn)("R4-305 _filter namespace shortcuts", () => {
  const reader = searchFixture();
  const { req, matchIds } = reader;
  const publicGrant: Access = { actor: "ns-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "ns-admin", epoch: "1", scopes: ["public", "private"] };

  beforeAll(async () => {
    const task = (id: string, code: any, extra: Record<string, any> = {}) => ({
      resourceType: "Task",
      id,
      status: "requested",
      intent: "order",
      ...(code ? { code } : {}),
      ...extra,
    });

    await seed(reader.db, [
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-ns",
          active: true,
          identifier: [{ system: "http://loinc.org", value: "PID-1" }],
        },
      },
      // Full-URI fixtures for all 4 R4 shortcuts
      {
        scope: "public",
        resource: task(
          "t-loinc",
          { coding: [{ system: "http://loinc.org", code: "1234-5" }] },
          { owner: { reference: "Practitioner/p-ns" } }
        ),
      },
      {
        scope: "public",
        resource: task("t-loinc-upper", { coding: [{ system: "http://loinc.org", code: "AbC-1" }] }),
      },
      {
        scope: "public",
        resource: task("t-loinc-sysonly", { coding: [{ system: "http://loinc.org" }] }),
      },
      {
        scope: "public",
        resource: task(
          "t-snomed",
          { coding: [{ system: "http://snomed.info/sct", code: "404684003" }] },
          { owner: { reference: "Practitioner/p-ns" } }
        ),
      },
      {
        scope: "public",
        resource: task("t-rxnorm", {
          coding: [{ system: "http://www.nlm.nih.gov/research/umls/rxnorm", code: "860975" }],
        }),
      },
      {
        scope: "public",
        resource: task("t-ucum", {
          coding: [{ system: "http://unitsofmeasure.org", code: "mg/dL" }],
        }),
      },
      // Decoys: literal system "loinc", bare code "loinc", literal code "loinc|1234-5", and missing code
      {
        scope: "public",
        resource: task("t-literal-sys", { coding: [{ system: "loinc", code: "1234-5" }] }),
      },
      {
        scope: "public",
        resource: task("t-bare-loinc", { coding: [{ code: "loinc" }] }),
      },
      {
        scope: "public",
        resource: task("t-escaped-pipe", { coding: [{ code: "loinc|1234-5" }] }),
      },
      {
        scope: "public",
        resource: task("t-no-code", undefined),
      },
      // Private fixtures to verify RLS isolation
      {
        scope: "private",
        resource: task("t-secret-loinc", { coding: [{ system: "http://loinc.org", code: "1234-5" }] }),
      },
      {
        scope: "private",
        resource: task("t-secret-snomed", { coding: [{ system: "http://snomed.info/sct", code: "404684003" }] }),
      },
    ]);
  });

  test("expands loinc, snomed, rxnorm and ucum identically to full URIs across eq, ne, not(), and system-only", async () => {
    const cases: [string, string, string, string[]][] = [
      ["loinc", "http://loinc.org", "1234-5", ["t-loinc"]],
      ["snomed", "http://snomed.info/sct", "404684003", ["t-snomed"]],
      ["rxnorm", "http://www.nlm.nih.gov/research/umls/rxnorm", "860975", ["t-rxnorm"]],
      ["ucum", "http://unitsofmeasure.org", "mg/dL", ["t-ucum"]],
    ];

    for (const [short, full, code, expected] of cases) {
      for (const sort of ["_sort=_id", "_sort=-modified"]) {
        // eq (unquoted and quoted)
        const byShort = await matchIds(publicGrant, "Task", filterQuery(`code eq ${short}|${code}`, sort));
        const byFull = await matchIds(publicGrant, "Task", filterQuery(`code eq ${full}|${code}`, sort));
        const byQuoted = await matchIds(publicGrant, "Task", filterQuery(`code eq "${short}|${code}"`, sort));
        expect(byShort).toEqual(expected);
        expect(await matchIds(publicGrant, "Task", filterQuery(`code eq ${short.toUpperCase()}|${code}`, sort))).toEqual(expected);
        expect(byFull).toEqual(expected);
        expect(byQuoted).toEqual(expected);

        // Ordinary search lowered to exact preserves literal system names.
        const exactShort = await matchIds(publicGrant, "Task", filterQuery(`code exact ${short}|${code}`, sort));
        const exactFull = await matchIds(publicGrant, "Task", filterQuery(`code exact ${full}|${code}`, sort));
        expect(exactShort).toEqual(short === "loinc" ? ["t-literal-sys"] : []);
        expect(exactFull).toEqual(expected);

        // ne (requires unequal value, excludes missing code)
        const neShort = await matchIds(publicGrant, "Task", filterQuery(`code ne ${short}|${code}`, sort));
        const neFull = await matchIds(publicGrant, "Task", filterQuery(`code ne ${full}|${code}`, sort));
        expect(neShort).toEqual(neFull);
        expect(neShort).not.toContain(expected[0]);
        expect(neShort).not.toContain("t-no-code");

        // not (code eq ...) (includes missing code)
        const notShort = await matchIds(publicGrant, "Task", filterQuery(`not (code eq ${short}|${code})`, sort));
        const notFull = await matchIds(publicGrant, "Task", filterQuery(`not (code eq ${full}|${code})`, sort));
        expect(notShort).toEqual(notFull);
        expect(notShort).not.toContain(expected[0]);
        expect(notShort).toContain("t-no-code");
      }
    }

    // Case sensitivity: eq ignores case, exact preserves case (both shortcut & full URI agree).
    expect(await matchIds(publicGrant, "Task", filterQuery("code eq loinc|abc-1"))).toEqual(["t-loinc-upper"]);
    expect(await matchIds(publicGrant, "Task", filterQuery("code exact http://loinc.org|abc-1"))).toEqual([]);
    expect(await matchIds(publicGrant, "Task", filterQuery("code exact http://loinc.org|AbC-1"))).toEqual(["t-loinc-upper"]);
    expect(await matchIds(publicGrant, "Task", filterQuery("code exact http://unitsofmeasure.org|mg/dl"))).toEqual([]);
    expect(await matchIds(publicGrant, "Task", filterQuery("code eq ucum|mg/dl"))).toEqual(["t-ucum"]);

    // System-only shortcuts (including R4-001 system-only coding with no code!)
    expect(await matchIds(publicGrant, "Task", filterQuery("code eq loinc|"))).toEqual([
      "t-loinc",
      "t-loinc-sysonly",
      "t-loinc-upper",
    ]);
    expect(await matchIds(publicGrant, "Task", filterQuery("code eq http://loinc.org|"))).toEqual([
      "t-loinc",
      "t-loinc-sysonly",
      "t-loinc-upper",
    ]);
    expect(await matchIds(publicGrant, "Task", filterQuery("code eq snomed|"))).toEqual(["t-snomed"]);
    expect(await matchIds(publicGrant, "Task", filterQuery("code eq rxnorm|"))).toEqual(["t-rxnorm"]);
    expect(await matchIds(publicGrant, "Task", filterQuery("code eq ucum|"))).toEqual(["t-ucum"]);
  });

  test("preserves escaped pipes, bare codes, ordinary search semantics, chains, RLS, and GET/POST parity", async () => {
    // Bare code "loinc", empty-system "|loinc", and escaped pipe "loinc\|1234-5" MUST NOT expand!
    expect(await matchIds(publicGrant, "Task", filterQuery("code eq loinc"))).toEqual(["t-bare-loinc"]);
    expect(await matchIds(publicGrant, "Task", filterQuery("code eq |loinc"))).toEqual(["t-bare-loinc"]);
    expect(await matchIds(publicGrant, "Task", filterQuery('code eq "loinc\\\\|1234-5"'))).toEqual([
      "t-escaped-pipe",
    ]);

    // Ordinary search (non-_filter) keeps literal system "loinc" unchanged.
    expect(await matchIds(publicGrant, "Task", "code=loinc|1234-5&_sort=_id")).toEqual(["t-literal-sys"]);
    expect(await matchIds(publicGrant, "Task", "code=http://loinc.org|1234-5&_sort=_id")).toEqual(["t-loinc"]);

    // Forward chain and reverse _has inside _filter both expand shortcuts.
    expect(
      await matchIds(publicGrant, "Task", filterQuery("owner:Practitioner.identifier eq loinc|PID-1"))
    ).toEqual(["t-loinc", "t-snomed"]);
    expect(
      await matchIds(publicGrant, "Practitioner", filterQuery("_has:Task:owner[code eq snomed|404684003]"))
    ).toEqual(["p-ns"]);

    // Boolean token sources still reject pipe syntax even with a shortcut system.
    const badBool = await req(publicGrant, "GET", "Practitioner", filterQuery("active eq loinc|true"));
    expect(badBool.status).toBe(400);
    expect(badBool.body.resourceType).toBe("OperationOutcome");

    // RLS isolation and GET/POST parity.
    expect(await matchIds(publicGrant, "Task", filterQuery("code eq loinc|1234-5"), "POST")).toEqual(["t-loinc"]);
    expect(
      (await req(publicGrant, "GET", "Task", filterQuery("code eq loinc|1234-5", "_summary=count"))).body.total
    ).toBe(1);
    expect(await matchIds(allGrant, "Task", filterQuery("code eq loinc|1234-5"))).toEqual([
      "t-loinc",
      "t-secret-loinc",
    ]);
    expect(await matchIds(allGrant, "Task", filterQuery("code eq snomed|404684003"))).toEqual([
      "t-secret-snomed",
      "t-snomed",
    ]);
  });
});
