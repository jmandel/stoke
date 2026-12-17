import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractLocated, defaultGeneration18, generation } from "../metadata";
import { ProfileValidationError } from "../metadata/config";
import { generateProfile } from "../metadata/generate";
import inventory from "../metadata/inventory.json";
import core from "../metadata/r4.json";

const dsn = process.env.ENGINE_TEST_DB;
const repoRoot = resolve(import.meta.dir, "../../..");
const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

function stageCandidateTree(r4JsonContent: string): string {
  const dir = mkdtempSync(join(tmpdir(), "q5b-qty-composites-"));
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(repoRoot, file))) cpSync(join(repoRoot, file), join(dir, file));
  }
  const nodeModules = join(repoRoot, "node_modules");
  if (existsSync(nodeModules)) symlinkSync(nodeModules, join(dir, "node_modules"));
  writeFileSync(join(dir, "src/engine/metadata/r4.json"), r4JsonContent);
  return dir;
}

const CONTEXT_QUANTITY_BASES = [
  "ActivityDefinition",
  "ChargeItemDefinition",
  "EffectEvidenceSynthesis",
  "EventDefinition",
  "Evidence",
  "EvidenceVariable",
  "ExampleScenario",
  "Library",
  "Measure",
  "PlanDefinition",
  "Questionnaire",
  "ResearchDefinition",
  "ResearchElementDefinition",
  "RiskEvidenceSynthesis",
  "TestScript",
  "CapabilityStatement",
  "CodeSystem",
  "CompartmentDefinition",
  "ConceptMap",
  "GraphDefinition",
  "ImplementationGuide",
  "MessageDefinition",
  "NamingSystem",
  "OperationDefinition",
  "SearchParameter",
  "StructureDefinition",
  "StructureMap",
  "TerminologyCapabilities",
  "ValueSet",
] as const;

const ALL_32_QUANTITY_COMPOSITES = [
  ...CONTEXT_QUANTITY_BASES.map((b) => `${b}.context-type-quantity`),
  "Observation.code-value-quantity",
  "Observation.component-code-value-quantity",
  "Observation.combo-code-value-quantity",
] as const;

describe("Q5b quantity-bearing composites (default invariance, inventory & generateProfile)", () => {
  test("unblocks all 32 quantity-bearing composites and Observation Quantity|SampledData scalars while keeping Money blocked and default build invariant", () => {
    const digest = createHash("sha256").update(JSON.stringify(core.definitions)).digest("hex");
    expect(digest).toBe("5f4e0894fbd7f83fb1902fa54b239f9be8cad650738d49b92cc54c7c7b85c202");
    expect(generation).toBe(defaultGeneration18);

    const byUrl = new Map(
      (inventory.definitions as Array<{ url: string; code: string; type: string; component?: { definition: string }[]; bases: Record<string, string> }>).map(
        (d) => [d.url, d]
      )
    );
    const qtyCompositeKeys: string[] = [];
    const compositeCounts: Record<string, number> = {};
    const moneyBlocked: string[] = [];
    for (const def of byUrl.values()) {
      if (def.type === "quantity") {
        for (const [base, status] of Object.entries(def.bases)) {
          if (status === "blocked:unsupported-quantity-type") moneyBlocked.push(`${base}.${def.code}`);
        }
        continue;
      }
      if (def.type !== "composite") continue;
      const hasQty = def.component?.some((c) => byUrl.get(c.definition)?.type === "quantity");
      for (const [base, status] of Object.entries(def.bases)) {
        compositeCounts[status] = (compositeCounts[status] ?? 0) + 1;
        if (hasQty) {
          expect(status, `${base}.${def.code}`).toBe("deferred");
          qtyCompositeKeys.push(`${base}.${def.code}`);
        }
      }
    }
    expect(qtyCompositeKeys).toHaveLength(32);
    expect(moneyBlocked.sort()).toEqual([
      "ChargeItem.price-override",
      "Invoice.totalgross",
      "Invoice.totalnet",
    ]);
    expect(compositeCounts).toEqual({
      installed: 1,
      deferred: 70,
      "blocked:swapped-component-definitions": 1,
    });

    // Scalar union deduplication on Organization & Device remains untouched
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

  test.skipIf(!r4PackageDir)(
    "generateProfile({ base: 'all' }) selects all 32/32 quantity-bearing composites and Observation Quantity|SampledData scalars while rejecting pure Money and incomplete composites",
    () => {
      const { resolved } = generateProfile(
        { version: 1, name: "all-check", base: "all", custom: false },
        r4PackageDir!
      );
      for (const key of ALL_32_QUANTITY_COMPOSITES) {
        expect(resolved.selected.has(key), `base:'all' must select ${key}`).toBe(true);
      }
      for (const key of [
        "Observation.value-quantity",
        "Observation.component-value-quantity",
        "Observation.combo-value-quantity",
      ]) {
        expect(resolved.selected.has(key), `base:'all' must select ${key}`).toBe(true);
      }
      expect(resolved.omissionCounts["blocked:composite-component-unsupported"]).toBeUndefined();
      expect(resolved.omissionCounts["blocked:unsupported-quantity-type"]).toBe(3);

      // Pure Money parameters remain rejected by profile validation
      for (const moneyKey of ["ChargeItem.price-override", "Invoice.totalgross", "Invoice.totalnet"]) {
        expect(() =>
          generateProfile(
            { version: 1, name: "bad-money", base: "stoke", include: [moneyKey], custom: false },
            r4PackageDir!
          )
        ).toThrow(ProfileValidationError);
      }

      // Incomplete quantity composite (missing referenced Observation.value-quantity) is rejected by profile validation
      expect(() =>
        generateProfile(
          {
            version: 1,
            name: "incomplete-qty-comp",
            base: "minimal",
            include: ["Observation.code", "Observation.code-value-quantity"],
            custom: false,
          },
          r4PackageDir!
        )
      ).toThrow(ProfileValidationError);
    }
  );
});

describe.skipIf(!dsn || !r4PackageDir)(
  "Q5b quantity-bearing composites (all 32/32 via actual generateProfile({ base: 'all' }) PG16 integration)",
  () => {
    test("end-to-end PG16 through generateProfile({ base: 'all' }): all 29 context-type-quantity + 3 Observation quantity composites, SampledData non-match & no bogus @present, UCUM, affine ap, Ranges, comparators, EXPLAIN single-join, RLS, writes, and rebuildGeneration", () => {
      const { json, resolved } = generateProfile(
        {
          version: 1,
          name: "q5b-all-composites",
          base: "all",
          custom: true,
        },
        r4PackageDir!
      );
      for (const key of ALL_32_QUANTITY_COMPOSITES) {
        expect(resolved.selected.has(key), key).toBe(true);
      }
      const dir = stageCandidateTree(json);
      try {
        const script = "scripts/engine-quantity-composite-fixture.ts";
        cpSync(join(repoRoot, script), join(dir, script));
        const proc = Bun.spawnSync([process.execPath, script, generation], {
          cwd: dir,
          env: process.env,
        });
        if (proc.exitCode !== 0) {
          throw Error(
            `Candidate PG16 quantity-composite verification failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString("utf8")}\nSTDERR:\n${proc.stderr.toString("utf8")}`
          );
        }
        expect(proc.stdout.toString("utf8").trim()).toBe("QUANTITY_COMPOSITES_OK");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60000);
  }
);
