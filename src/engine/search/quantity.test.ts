import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractForParameters, extractLocated, defaultGeneration18, generation } from "../metadata";
import { generateProfile } from "../metadata/generate";
import inventory from "../metadata/inventory.json";
import core from "../metadata/r4.json";
import { parseResource } from "../wire";
import { compareQuantity, convertToUcumCanonical, quantityTerm, supportedUcumUnits, UCUM_SYSTEM as U } from "./quantity";

const dsn = process.env.ENGINE_TEST_DB;
const repoRoot = resolve(import.meta.dir, "../../..");
const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

function buildCandidateR4Json(extraSupported: Record<string, string>): string {
  if (!r4PackageDir) throw Error("HL7 R4.0.1 package cache not found");
  const include = Object.entries(extraSupported).flatMap(([base, codes]) =>
    codes.split(" ").map((code) => base + "." + code)
  );
  return generateProfile(
    { version: 1, name: "q3-scalar-quantity", base: "stoke", include, custom: true },
    r4PackageDir
  ).json;
}

function stageCandidateTree(r4JsonContent: string): string {
  const dir = mkdtempSync(join(tmpdir(), "r4-209-quantity-"));
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(repoRoot, file))) cpSync(join(repoRoot, file), join(dir, file));
  }
  const nodeModules = join(repoRoot, "node_modules");
  if (existsSync(nodeModules)) symlinkSync(nodeModules, join(dir, "node_modules"));
  writeFileSync(join(dir, "src/engine/metadata/r4.json"), r4JsonContent);
  return dir;
}

describe("R4-209 UCUM conversions, exact decimal bounds, and scalar extraction", () => {
  test("converts all 8 supported UCUM dimensions to exact independent canonical values", () => {
    const expected: [string, string, string, string][] = [
      // Mass -> g
      ["1e12", "pg", "g", "1"],
      ["1e9", "ng", "g", "1"],
      ["5400", "ug", "g", "0.0054"],
      ["5.4", "mg", "g", "0.0054"],
      ["1", "g", "g", "1"],
      ["0.001", "kg", "g", "1"],
      // Length -> m
      ["1000", "mm", "m", "1"],
      ["100", "cm", "m", "1"],
      ["1", "m", "m", "1"],
      ["0.001", "km", "m", "1"],
      ["1", "[in_i]", "m", "0.0254"],
      ["12", "[in_i]", "m", "0.3048"],
      ["1", "[ft_i]", "m", "0.3048"],
      // Volume -> L
      ["1000000", "uL", "L", "1"],
      ["1000", "mL", "L", "1"],
      ["10", "dL", "L", "1"],
      ["1", "L", "L", "1"],
      ["1", "m3", "L", "1000"],
      // Time -> s (UCUM mean Julian month/year: 12 mo = 1 a = 365.25 d)
      ["1000", "ms", "s", "1"],
      ["1", "s", "s", "1"],
      ["1", "min", "s", "60"],
      ["1", "h", "s", "3600"],
      ["1", "d", "s", "86400"],
      ["1", "wk", "s", "604800"],
      ["12", "mo", "s", "31557600"],
      ["1", "a", "s", "31557600"],
      ["365.25", "d", "s", "31557600"],
      // Mass concentration -> g/L
      ["1000000", "ng/mL", "g/L", "1"],
      ["1000000", "ug/L", "g/L", "1"],
      ["1000", "ug/mL", "g/L", "1"],
      ["1000", "mg/L", "g/L", "1"],
      ["100", "mg/dL", "g/L", "1"],
      ["1", "g/L", "g/L", "1"],
      ["0.1", "g/dL", "g/L", "1"],
      // Pressure -> Pa (UCUM exact mm[Hg] = 133.322 Pa)
      ["1", "Pa", "Pa", "1"],
      ["1", "kPa", "Pa", "1000"],
      ["1", "mm[Hg]", "Pa", "133.322"],
      // Ratio -> 1
      ["1", "1", "1", "1"],
      ["50", "%", "1", "0.5"],
      // Affine temperature -> 9K (exact rational without rounding)
      ["0", "K", "9K", "0"],
      ["-273.15", "Cel", "9K", "0"],
      ["-459.67", "[degF]", "9K", "0"],
      ["-40", "Cel", "9K", "2098.35"],
      ["-40", "[degF]", "9K", "2098.35"],
      ["233.15", "K", "9K", "2098.35"],
      ["0", "Cel", "9K", "2458.35"],
      ["32", "[degF]", "9K", "2458.35"],
      ["273.15", "K", "9K", "2458.35"],
      ["20", "Cel", "9K", "2638.35"],
      ["68", "[degF]", "9K", "2638.35"],
      ["293.15", "K", "9K", "2638.35"],
      ["37", "Cel", "9K", "2791.35"],
      ["98.6", "[degF]", "9K", "2791.35"],
      ["100", "Cel", "9K", "3358.35"],
      ["212", "[degF]", "9K", "3358.35"],
    ];
    for (const [token, code, dimension, value] of expected) {
      expect(convertToUcumCanonical(token, code), `${token} ${code}`).toEqual({ dimension, value });
    }
    expect(supportedUcumUnits.size).toBe(40);
    expect(new Set(expected.map((e) => e[1])).size).toBe(supportedUcumUnits.size);
  });

  test("rejects unsupported UCUM codes, prototype keys, wrong case, and invalid decimals safely", () => {
    for (const code of [
      "constructor", "__proto__", "toString", "valueOf", "hasOwnProperty",
      "mol/L", "mmol/L", "[lb_av]", "[oz_av]", "m2", "km/h", "ml", "MG", "cel", "mm[hg]", "",
    ]) {
      expect(convertToUcumCanonical("1", code), code).toBeUndefined();
    }
    for (const bad of ["", "bogus", "1e1000", "+5", ".5", "5.", "NaN", "Infinity"]) {
      expect(convertToUcumCanonical(bad, "g"), bad).toBeUndefined();
    }
  });

  test("encodes Quantity comparators, open/mixed Ranges, ExactNumber precision, and rejects malformed inputs", () => {
    const parse = (v: any, range = false) => {
      const raw = quantityTerm(v, range);
      return raw ? JSON.parse(raw) : undefined;
    };
    const uq = (value: number, code: string, extra: Record<string, any> = {}) => ({ value, code, system: U, ...extra });

    expect(parse(uq(1, "g", { comparator: "<" }))).toEqual({
      raw: "(,1e0)", canonical: "(,1e0)", dimension: "g", system: U, code: "g",
    });
    expect(parse(uq(1, "g", { comparator: "<=" }))).toEqual({
      raw: "(,1e0]", canonical: "(,1e0]", dimension: "g", system: U, code: "g",
    });
    expect(parse(uq(1, "g", { comparator: ">" }))).toEqual({
      raw: "(1e0,)", canonical: "(1e0,)", dimension: "g", system: U, code: "g",
    });
    expect(parse(uq(1, "g", { comparator: ">=" }))).toEqual({
      raw: "[1e0,)", canonical: "[1e0,)", dimension: "g", system: U, code: "g",
    });
    expect(parse(uq(1, "g", { comparator: "!=" }))).toBeUndefined();

    // Open-ended and open-started Ranges
    expect(parse({ low: uq(0.9, "g") }, true)).toEqual({
      raw: "[9e-1,)", canonical: "[9e-1,)", dimension: "g", system: U, code: "g",
    });
    expect(parse({ high: uq(10, "a") }, true)).toEqual({
      raw: "(,10e0]", canonical: "(,315576000e0]", dimension: "s", system: U, code: "a",
    });

    // Mixed compatible UCUM Ranges omit raw and retain canonical
    expect(parse({ low: uq(500, "mg"), high: uq(1, "g") }, true)).toEqual({
      canonical: "[500e-3,1e0]", dimension: "g", system: U,
    });
    expect(parse({ low: uq(20, "Cel"), high: uq(77, "[degF]") }, true)).toEqual({
      canonical: "[263835e-2,268335e-2]", dimension: "9K", system: U,
    });

    // High-precision wire ExactNumber preserved without float64 rounding
    const exactRes = parseResource(
      '{"resourceType":"Library","status":"active","type":{"coding":[{"code":"logic-library"}]},"useContext":[{"code":{"code":"c"},"valueQuantity":{"value":5.400000000000000001,"system":"http://unitsofmeasure.org","code":"mg"}}]}'
    );
    expect(parse(exactRes.useContext[0].valueQuantity)).toEqual({
      raw: "[5400000000000000001e-18,5400000000000000001e-18]",
      canonical: "[5400000000000000001e-21,5400000000000000001e-21]",
      dimension: "g",
      system: U,
      code: "mg",
    });

    // Reversed ultra-close Range (1 g vs 999.999999999999999 mg) rejected by exact BigInt arithmetic
    const almostReversed = parseResource(
      '{"resourceType":"Library","status":"active","type":{"coding":[{"code":"logic-library"}]},"useContext":[{"code":{"code":"c"},"valueRange":{"low":{"value":1,"system":"http://unitsofmeasure.org","code":"g"},"high":{"value":999.999999999999999,"system":"http://unitsofmeasure.org","code":"mg"}}}]}'
    );
    expect(parse(almostReversed.useContext[0].valueRange, true)).toBeUndefined();

    // Malformed / reversed / incompatible / comparator-bearing Ranges and value-less Quantities emit no term
    for (const [val, isRange] of [
      [{ unit: "mg" }, false],
      [{ low: uq(1, "g"), high: uq(500, "mg") }, true],
      [{ low: uq(20, "Cel"), high: uq(60, "[degF]") }, true],
      [{ low: { value: 10, unit: "pts" }, high: { value: 5, unit: "pts" } }, true],
      [{ low: uq(1, "mg"), high: uq(2, "mL") }, true],
      [{ low: uq(1, "mmol/L"), high: uq(2, "mol/L") }, true],
      [{ low: uq(1, "mg"), high: { value: 2, unit: "mg" } }, true],
      [{ low: { value: 1, unit: "mg" }, high: { value: 2 } }, true],
      [{ low: uq(1, "g", { comparator: ">=" }), high: uq(2, "g") }, true],
      [{ low: { unit: "mg" }, high: uq(2, "mg") }, true],
    ] as [any, boolean][]) {
      expect(parse(val, isRange), JSON.stringify(val)).toBeUndefined();
    }
  });

  test("compareQuantity computes exact stated-unit affine approximation, precision bounds, custom alias, and rejects invalid inputs", () => {
    const capture = (parts: string[], operator?: string, alias?: string) => {
      const values: string[] = [];
      const sql = compareQuantity(parts, "$0", (v) => "$" + values.push(v), operator, alias);
      return { sql, values };
    };
    // 20 Cel ± 10% in Cel = [18, 22] Cel = [2620.35, 2656.35] in 9K
    expect(capture(["ap20", U, "Cel"]).values).toEqual(["[262035e-2,265635e-2]", "9K"]);
    // 68 [degF] ± 10% in [degF] = [61.2, 74.8] °F = [2604.35, 2672.35] in 9K
    expect(capture(["ap68", U, "[degF]"]).values).toEqual(["[260435e-2,267235e-2]", "9K"]);
    // 0 Cel ± max(0, 0.5 Cel) = [-0.5, +0.5] Cel = [2453.85, 2462.85] in 9K
    expect(capture(["ap0", U, "Cel"]).values).toEqual(["[245385e-2,246285e-2]", "9K"]);
    // -10 Cel ± 1 Cel = [-11, -9] Cel = [2359.35, 2377.35] in 9K
    expect(capture(["ap-10", U, "Cel"]).values).toEqual(["[235935e-2,237735e-2]", "9K"]);
    // ap1 g uses half-step floor [0.5, 1.5], ap1.0 g uses ±10% [0.9, 1.1]
    expect(capture(["ap1", U, "g"]).values).toEqual(["[5e-1,15e-1]", "g"]);
    expect(capture(["ap1.0", U, "g"]).values).toEqual(["[90e-2,110e-2]", "g"]);
    // Precision half-open [5.35, 5.45) mg = [535e-5, 545e-5) g
    expect(capture(["5.4", U, "mg"]).values).toEqual(["[535e-5,545e-5)", "g"]);
    // Custom table alias support for future composite joins
    expect(capture(["5.4", U, "mg"], undefined, "t1").sql).toContain("t1.code=$0");
    // Invalid syntax returns undefined
    for (const [parts, op] of [
      [["5.4", "", ""], undefined],
      [["5.4", U, ""], undefined],
      [["5.4", "a"], undefined],
      [["", U, "mg"], undefined],
      [["bogus"], undefined],
      [["1e1000"], undefined],
      [["+5"], undefined],
      [["po5"], undefined],
      [["eq"], undefined],
      [["gt1", U, "g"], "eq"],
      [["gt1", U, "g"], "within"],
      [["5", U, "g"], "sw"],
      [["5", U, "g"], "co"],
    ] as [string[], string | undefined][]) {
      expect(compareQuantity(parts, "$0", () => "$1", op), JSON.stringify([parts, op])).toBeUndefined();
    }
  });

  test("extractForParameters handles scalar Quantity/Range/Age/Duration definitions and complex presence", () => {
    const libParam = {
      url: "http://hl7.org/fhir/SearchParameter/Library-context-quantity",
      code: "context-quantity",
      type: "quantity",
      expression: "(Library.useContext.value as Quantity) | (Library.useContext.value as Range)",
    };
    const encParam = {
      url: "http://hl7.org/fhir/SearchParameter/Encounter-length",
      code: "length",
      type: "quantity",
      expression: "Encounter.length",
    };
    const condParam = {
      url: "http://hl7.org/fhir/SearchParameter/Condition-onset-age",
      code: "onset-age",
      type: "quantity",
      expression: "Condition.onset.as(Age) | Condition.onset.as(Range)",
    };

    const lib = extractForParameters(
      {
        resourceType: "Library",
        useContext: [
          { code: { code: "a" }, valueQuantity: { value: 5.4, system: U, code: "mg" } },
          { code: { code: "b" }, valueRange: { low: { value: 500, system: U, code: "mg" }, high: { value: 1, system: U, code: "g" } } },
          { code: { code: "c" }, valueCodeableConcept: { text: "ignored" } },
        ],
      },
      [libParam]
    );
    expect(lib.terms).toHaveLength(2);
    expect(lib.presence).toEqual([]);

    const emptyQty = extractForParameters(
      { resourceType: "Library", useContext: [{ code: { code: "a" }, valueQuantity: { unit: "mg" } }] },
      [libParam]
    );
    expect(emptyQty.terms).toEqual([]);
    expect(emptyQty.presence).toEqual([{ code: "@present", type: "string", value: "context-quantity" }]);

    const reversedRange = extractForParameters(
      {
        resourceType: "Library",
        useContext: [{ code: { code: "a" }, valueRange: { low: { value: 1, system: U, code: "g" }, high: { value: 500, system: U, code: "mg" } } }],
      },
      [libParam]
    );
    expect(reversedRange.terms).toEqual([]);
    expect(reversedRange.presence).toEqual([{ code: "@present", type: "string", value: "context-quantity" }]);

    const extOnly = extractForParameters(
      {
        resourceType: "Library",
        useContext: [{ code: { code: "a" }, valueQuantity: { _value: { extension: [{ url: "urn:x", valueCode: "y" }] } } }],
      },
      [libParam]
    );
    expect(extOnly.terms).toEqual([]);
    expect(extOnly.presence).toEqual([]);

    const enc = extractForParameters({ resourceType: "Encounter", length: { value: 45, system: U, code: "min" } }, [encParam]);
    expect(enc.terms).toHaveLength(1);
    expect(JSON.parse(enc.terms[0].value)).toMatchObject({ canonical: "[2700e0,2700e0]", dimension: "s" });

    const condAge = extractForParameters({ resourceType: "Condition", onsetAge: { value: 10, system: U, code: "a" } }, [condParam]);
    expect(condAge.terms).toHaveLength(1);
    expect(JSON.parse(condAge.terms[0].value)).toMatchObject({ dimension: "s" });

    const condRange = extractForParameters(
      { resourceType: "Condition", onsetRange: { low: { value: 1, system: U, code: "a" }, high: { value: 5, system: U, code: "a" } } },
      [condParam]
    );
    expect(condRange.terms).toHaveLength(1);

    // Observation Quantity | SampledData choice unions extract Quantity and skip SampledData without bogus @present
    const obsQtyParams = [
      {
        url: "http://hl7.org/fhir/SearchParameter/Observation-value-quantity",
        code: "value-quantity",
        type: "quantity",
        expression: "(Observation.value as Quantity) | (Observation.value as SampledData)",
      },
      {
        url: "http://hl7.org/fhir/SearchParameter/Observation-component-value-quantity",
        code: "component-value-quantity",
        type: "quantity",
        expression: "(Observation.component.value as Quantity) | (Observation.component.value as SampledData)",
      },
      {
        url: "http://hl7.org/fhir/SearchParameter/Observation-combo-value-quantity",
        code: "combo-value-quantity",
        type: "quantity",
        expression:
          "(Observation.value as Quantity) | (Observation.value as SampledData) | (Observation.component.value as Quantity) | (Observation.component.value as SampledData)",
      },
    ];
    const sampledOnly = extractForParameters(
      {
        resourceType: "Observation",
        valueSampledData: { origin: { value: 0 }, period: 10, dimensions: 1, data: "1 2 3" },
        component: [
          {
            code: { text: "wave" },
            valueSampledData: { origin: { value: 0 }, period: 5, dimensions: 1, data: "4 5" },
          },
        ],
      },
      obsQtyParams
    );
    expect(sampledOnly.terms).toEqual([]);
    expect(sampledOnly.presence).toEqual([]);

    const mixedSampledAndQty = extractForParameters(
      {
        resourceType: "Observation",
        valueSampledData: { origin: { value: 0 }, period: 10, dimensions: 1, data: "1 2 3" },
        component: [
          { code: { text: "wave" }, valueSampledData: { origin: { value: 0 }, period: 5, dimensions: 1, data: "4 5" } },
          { code: { text: "sys" }, valueQuantity: { value: 120, comparator: "<", system: U, code: "mm[Hg]" } },
        ],
      },
      obsQtyParams
    );
    expect(mixedSampledAndQty.terms.map((t) => t.code).sort()).toEqual(["combo-value-quantity", "component-value-quantity"]);
    expect(mixedSampledAndQty.presence).toEqual([]);

    const emptyObsQty = extractForParameters(
      { resourceType: "Observation", valueQuantity: { unit: "mg" } },
      obsQtyParams
    );
    expect(emptyObsQty.terms).toEqual([]);
    expect(emptyObsQty.presence.map((p) => p.value).sort()).toEqual(["combo-value-quantity", "value-quantity"]);
  });

  test("default r4.json, generation 18, inventory classification, and union deduplication stay invariant", () => {
    const digest = createHash("sha256").update(JSON.stringify(core.definitions)).digest("hex");
    expect(digest).toBe("5f4e0894fbd7f83fb1902fa54b239f9be8cad650738d49b92cc54c7c7b85c202");
    expect(generation).toBe(defaultGeneration18);

    const scalarCounts: Record<string, number> = {};
    const compositeCounts: Record<string, number> = {};
    for (const def of inventory.definitions as Array<{ type: string; bases: Record<string, string> }>) {
      if (def.type === "quantity") {
        for (const s of Object.values(def.bases)) scalarCounts[s] = (scalarCounts[s] ?? 0) + 1;
      } else if (def.type === "composite") {
        for (const s of Object.values(def.bases)) compositeCounts[s] = (compositeCounts[s] ?? 0) + 1;
      }
    }
    expect(scalarCounts).toEqual({
      deferred: 37,
      "blocked:unsupported-quantity-type": 3,
    });
    expect(compositeCounts).toEqual({
      installed: 1,
      deferred: 70,
      "blocked:swapped-component-definitions": 1,
    });

    // Native FHIRPath union deduplication on Organization and Device remains intact
    const org = extractLocated({ resourceType: "Organization", name: "ABC", alias: ["ABC", "DEF"] });
    expect(org.filter((t) => t.code === "name").map((t) => [t.value, t.path])).toEqual([
      ["ABC", "Organization.name"],
      ["DEF", "Organization.alias[1]"],
    ]);
    const dev = extractLocated({
      resourceType: "Device",
      deviceName: [{ name: "ABC", type: "user-friendly-name" }],
      type: { coding: [{ display: "ABC" }, { display: "DEF" }] },
    });
    expect(dev.filter((t) => t.code === "device-name").map((t) => [t.value, t.path])).toEqual([
      ["ABC", "Device.deviceName[0].name"],
      ["DEF", "Device.type.coding[1].display"],
    ]);
  });
});

describe.skipIf(!dsn || !r4PackageDir)(
  "R4-209 Quantity, Range, UCUM & boundaries (candidate r4.json PG16 integration)",
  () => {
    test("end-to-end PG16: Library, Questionnaire, Encounter, Condition, ChargeItem, UCUM dimensions, boundaries, _filter, RLS, continuation, and concurrent rebuilds", () => {
      const candidateJson = buildCandidateR4Json({
        Library: "context-quantity",
        Questionnaire: "context-quantity",
        Encounter: "length",
        Condition: "onset-age",
        ChargeItem: "quantity",
      });
      const dir = stageCandidateTree(candidateJson);
      try {
        const script = "scripts/engine-quantity-fixture.ts";
        cpSync(join(repoRoot, script), join(dir, script));
        const proc = Bun.spawnSync([process.execPath, script, generation], {
          cwd: dir,
          env: process.env,
        });
        if (proc.exitCode !== 0) {
          throw Error(
            `Candidate PG16 quantity verification failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString("utf8")}\nSTDERR:\n${proc.stderr.toString("utf8")}`
          );
        }
        expect(proc.stdout.toString("utf8").trim()).toBe("QUANTITY_CANDIDATE_OK");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30000);
  }
);
