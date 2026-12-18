import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generate } from "../metadata/generate";
import { defaultGeneration20, generation } from "../metadata";
import { expressionTypes } from "../metadata/expression-types";
import inventory from "../metadata/inventory.json";
import { metaphoneWord, phoneticTokens } from "./phonetic";
import { compareNear, DEFAULT_NEAR_DISTANCE_KM, parseNearParts } from "./near";

const dsn = process.env.ENGINE_TEST_DB;
const repoRoot = resolve(import.meta.dir, "../../..");
const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), "hobby/.agent-scratch/neon/r4/package"),
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

function stageCandidateTree(r4JsonContent: string): string {
  const dir = mkdtempSync(join(tmpdir(), "r4-q6-gaps-"));
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  cpSync(
    join(repoRoot, "scripts/engine-catalog-gaps-fixture.ts"),
    join(dir, "scripts/engine-catalog-gaps-fixture.ts")
  );
  for (const file of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(repoRoot, file))) cpSync(join(repoRoot, file), join(dir, file));
  }
  const nodeModules = join(repoRoot, "node_modules");
  if (existsSync(nodeModules)) symlinkSync(nodeModules, join(dir, "node_modules"));
  writeFileSync(join(dir, "src/engine/metadata/r4.json"), r4JsonContent);
  return dir;
}

describe("Q6 phonetic Metaphone encoder", () => {
  test("groups common spelling variants and folds diacritics and apostrophes", () => {
    expect(metaphoneWord("Smith")).toBe(metaphoneWord("Smyth"));
    expect(metaphoneWord("Smith")).toBe(metaphoneWord("Smythe"));
    expect(metaphoneWord("Catherine")).toBe(metaphoneWord("Katherine"));
    expect(metaphoneWord("Catherine")).toBe(metaphoneWord("Kathryn"));
    expect(metaphoneWord("Catherine")).toBe(metaphoneWord("Katheryn"));
    expect(metaphoneWord("Stephen")).toBe(metaphoneWord("Steven"));
    expect(metaphoneWord("Philip")).toBe(metaphoneWord("Filip"));
    expect(metaphoneWord("Wright")).toBe(metaphoneWord("Right"));
    expect(metaphoneWord("Knight")).toBe(metaphoneWord("Night"));
    expect(phoneticTokens("Müller")).toEqual(phoneticTokens("Miller"));
    expect(phoneticTokens("O'Connor")).toEqual(phoneticTokens("OConnor"));
    expect(phoneticTokens("John Smith")).toEqual(["JN", "SM0"]);
    expect(phoneticTokens("12345 ---")).toEqual([]);
    expect(metaphoneWord("Smith")).not.toBe(metaphoneWord("Jones"));
  });
});

describe("Q6 Location.near parser", () => {
  test("parses coordinates, default distance/units and unit conversions", () => {
    expect(parseNearParts(["42.3601", "-71.0589"])).toEqual({
      latitude: 42.3601,
      longitude: -71.0589,
      radiusKm: DEFAULT_NEAR_DISTANCE_KM,
    });
    expect(parseNearParts(["42.3601", "-71.0589", "5"])).toEqual({
      latitude: 42.3601,
      longitude: -71.0589,
      radiusKm: 5,
    });
    expect(parseNearParts(["42.3601", "-71.0589", "2500", "m"]).radiusKm).toBeCloseTo(2.5, 9);
    expect(parseNearParts(["42.3601", "-71.0589", "1", "[mi_us]"]).radiusKm).toBeCloseTo(1.6093472, 6);
    expect(parseNearParts(["42.3601", "-71.0589", "1", "[nmi_i]"]).radiusKm).toBeCloseTo(1.852, 6);
    for (const bad of [
      ["42"],
      ["91", "0", "1", "km"],
      ["-91", "0", "1", "km"],
      ["0", "181", "1", "km"],
      ["0", "0", "-1", "km"],
      ["0", "0", "", "km"],
      ["0", "0", "5", "unknown"],
      ["0", "0", "5", "toString"],
      ["0", "0", "5", "constructor"],
      ["0", "0", "5", "valueOf"],
      ["0", "0", "5", "__proto__"],
      ["NaN", "0", "5", "km"],
    ]) {
      expect(() => parseNearParts(bad), JSON.stringify(bad)).toThrow();
    }
    const sql = compareNear(["42.3601", "-71.0589", "5", "km"], "$2", (v) => `'${v}'`, "t");
    expect(sql).toContain("case when t.code=$2 and strpos(t.value,',')>0 then t.value end");
  });
});

describe("Q6 residual inventory classification & default invariance", () => {
  test("preserves default generation 19 and reconciles all 1,718 R4.0.1 assignments", () => {
    expect(generation).toBe(defaultGeneration20);
    const counts: Record<string, number> = {};
    const missingExpr: string[] = [];
    const extMismatch: string[] = [];
    for (const def of inventory.definitions as Array<{
      code: string;
      bases: Record<string, string>;
    }>) {
      for (const [base, status] of Object.entries(def.bases)) {
        counts[status] = (counts[status] ?? 0) + 1;
        if (status === "blocked:missing-expression") missingExpr.push(`${base}.${def.code}`);
        if (status === "blocked:extension-definition-mismatch") extMismatch.push(`${base}.${def.code}`);
      }
    }
    expect(counts).toEqual({
      installed: 198,
      deferred: 1504,
      "special:expression": 1,
      "special:narrative": 1,
      "special:communication-only": 1,
      "blocked:unsupported-quantity-type": 3,
      "blocked:swapped-component-definitions": 1,
      "blocked:missing-expression": 3,
      "blocked:extension-definition-mismatch": 6,
    });
    expect(missingExpr.sort()).toEqual([
      "Patient.age",
      "Patient.birthOrderBoolean",
      "Resource._query",
    ]);
    expect(extMismatch.sort()).toEqual([
      "Device.din",
      "Observation.amino-acid-change",
      "Observation.dna-variant",
      "Observation.gene-amino-acid-change",
      "Observation.gene-dnavariant",
      "Patient.mothersMaidenName",
    ]);
    expect(
      expressionTypes(
        "DiagnosticReport.extension('http://hl7.org/fhir/StructureDefinition/DiagnosticReport-geneticsAssessedCondition')",
        "DiagnosticReport"
      )
    ).toEqual(["Reference"]);
    expect(
      expressionTypes(
        "Observation.extension('http://hl7.org/fhir/StructureDefinition/observation-geneticsGene')",
        "Observation"
      )
    ).toEqual(["CodeableConcept"]);
    expect(expressionTypes("name | alias", "InsurancePlan")).toEqual(["string"]);
    expect(
      expressionTypes("Patient.deceased.exists() and Patient.deceased != false", "Patient")
    ).toEqual(["boolean"]);
  });

  test.skipIf(!dsn || !r4PackageDir)(
    "verifies choice dates, typed extensions, all 6 phonetic params, Location.near and non-direct scalars end-to-end on PG16",
    () => {
      const candidatePairs = [
        "CarePlan.activity-date",
        "CarePlan.date",
        "Immunization.date",
        "Procedure.date",
        "Condition.code",
        "DiagnosticReport.assessed-condition",
        "DiagnosticReport.status",
        "Observation.gene-identifier",
        "Patient.phonetic",
        "Person.phonetic",
        "Practitioner.phonetic",
        "RelatedPerson.phonetic",
        "Organization.phonetic",
        "InsurancePlan.phonetic",
        "Location.near",
        "InsurancePlan.name",
        "Patient.deceased",
        "ActivityDefinition.composed-of",
        "ConceptMap.source",
        "ConceptMap.source-uri",
        "MessageHeader.event",
      ];
      const candidateJson = generate(r4PackageDir, candidatePairs);
      const staged = stageCandidateTree(candidateJson);
      try {
        const proc = Bun.spawnSync(
          [process.execPath, "run", join(staged, "scripts/engine-catalog-gaps-fixture.ts"), generation],
          { cwd: staged, env: process.env, stdout: "pipe", stderr: "pipe" }
        );
        const out = proc.stdout.toString();
        const err = proc.stderr.toString();
        expect(proc.exitCode, `stdout:\n${out}\nstderr:\n${err}`).toBe(0);
        const parsed = JSON.parse(out.trim().split("\n").pop()!);
        expect(parsed.ok).toBe(true);
        expect(parsed.generation).not.toBe(generation);
      } finally {
        rmSync(staged, { recursive: true, force: true });
      }
    }
  );
});
