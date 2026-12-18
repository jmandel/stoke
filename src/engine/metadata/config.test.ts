import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  additions,
  assignments,
  ProfileValidationError,
  REQUIRED_COMMON_ASSIGNMENTS,
  resolveProfile,
} from "./config";
import stoke from "./configs/stoke.json";
import minimal from "./configs/minimal.json";
import broad from "./configs/broad.json";
import core from "./r4.json";
import { defaultGeneration20, generation } from "./index";

test("offline Stoke config reproduces the deployed assignments and generation", () => {
  const pairs = core.definitions.flatMap(d => d.base.map(base => base + "." + d.code));
  expect([...assignments(stoke)].sort()).toEqual(pairs.sort());
  expect(generation).toBe(defaultGeneration20);
});

test("experimental assignments only extend Stoke and reject unhandled choice values", async () => {
  const { definitions }: { definitions: { bases: Record<string, string>; code: string; type: string; expression?: string }[] } = await Bun.file(new URL("./inventory.json", import.meta.url)).json();
  const source = definitions.map(d => ({ ...d, base: Object.keys(d.bases) }));
  const baseline = assignments(stoke);
  const include = ["Device.manufacturer"];
  const expanded = additions({include}, baseline, source);
  expect(expanded).toEqual(new Set([...baseline, ...include]));
  expect(baseline.has("Device.manufacturer")).toBe(false);
  for (const key of [
    "RiskAssessment.probability", "Consent.source-reference", "Bundle.composition", "Bundle.message",
    "Library.context-quantity", "Group.characteristic", "Device.unknown", "*.*",
  ]) expect(() => additions({include: [key]}, baseline, source), key).toThrow();
  for (const config of [
    {}, { include: [] }, { include: [...include, ...include] }, { include, exclude: ["Group.value"] },
    { include, resources: ["Patient"] }, { include, includeCustom: false },
  ]) expect(() => additions(config, baseline, source)).toThrow();
});

test("the generator writes experiments only to a new directory", () => {
  const root = mkdtempSync(join(tmpdir(), "r4-catalog-"));
  try {
    const pkg = join(root, "package");
    const config = join(root, "extra.json");
    const out = join(root, "candidate");
    mkdirSync(pkg);
    writeFileSync(join(pkg, "package.json"), JSON.stringify({name: "hl7.fhir.r4.core", version: "4.0.1"}));
    const extra = {base: ["Device"], code: "manufacturer", type: "string", expression: "Device.manufacturer",
      url: "http://hl7.org/fhir/SearchParameter/Device-manufacturer"};
    [...core.definitions, extra].forEach((d, i) => {
      writeFileSync(join(pkg, "SearchParameter-" + i + ".json"),
        JSON.stringify({...d, resourceType: "SearchParameter", version: "4.0.1"}));
    });
    writeFileSync(config, JSON.stringify({include: ["Device.manufacturer"]}));
    const run = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "generate.ts"), "--config", config, out, pkg]);
    const result = run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const file = join(out, "r4.json");
    const candidate = JSON.parse(readFileSync(file, "utf8"));
    expect(candidate.definitions).toContainEqual(extra);
    expect(candidate.definitions).toHaveLength(core.definitions.length + 1);
    writeFileSync(file, "keep");
    expect(run().exitCode).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe("keep");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

async function loadInventorySource() {
  const { definitions }: {
    definitions: {
      url: string;
      bases: Record<string, string>;
      code: string;
      type: string;
      expression?: string;
      component?: { definition: string; expression: string }[];
    }[];
  } = await Bun.file(new URL("./inventory.json", import.meta.url)).json();
  return definitions.map((d) => ({ ...d, base: Object.keys(d.bases) }));
}

function expectRejectionCodes(fn: () => unknown, expectedCodes: string[]) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ProfileValidationError);
  const codes = (caught as ProfileValidationError).diagnostics.map((d) => d.code);
  for (const code of expectedCodes) {
    expect(codes, JSON.stringify((caught as ProfileValidationError).diagnostics)).toContain(code);
  }
}

test("checked-in versioned presets (minimal, broad, stoke-equivalent) reconcile all 1,718 assignments", async () => {
  const source = await loadInventorySource();
  const baseline = assignments(stoke);

  const minResolved = resolveProfile(minimal, baseline, source);
  expect([...minResolved.selected].sort()).toEqual([...REQUIRED_COMMON_ASSIGNMENTS].sort());
  expect(minResolved.custom).toBe(false);
  expect(minResolved.selected.size + minResolved.omissions.length).toBe(1718);
  expect(minResolved.omissionCounts["not-selected"]).toBe(1696);
  expect(minResolved.omissionCounts["blocked:unsupported-quantity-type"]).toBe(3);

  const broadResolved = resolveProfile(broad, baseline, source);
  expect(broadResolved.custom).toBe(false);
  expect(broadResolved.selected.size).toBe(1693);
  expect(broadResolved.selected.size + broadResolved.omissions.length).toBe(1718);
  expect(broadResolved.omissionCounts["excluded-by-rule"]).toBe(9);
  expect(broadResolved.omissionCounts["blocked:unsupported-quantity-type"]).toBe(3);
  expect(broadResolved.omissionCounts["blocked:composite-component-unsupported"]).toBeUndefined();
  expect(broadResolved.selected.has("Observation.value-quantity")).toBe(true);
  expect(broadResolved.selected.has("Observation.component-value-quantity")).toBe(true);
  expect(broadResolved.selected.has("Observation.combo-value-quantity")).toBe(true);
  expect(broadResolved.selected.has("Observation.code-value-quantity")).toBe(true);
  expect(broadResolved.selected.has("Observation.component-code-value-quantity")).toBe(true);
  expect(broadResolved.selected.has("Observation.combo-code-value-quantity")).toBe(true);
  expect(broadResolved.selected.has("Practitioner.address-city")).toBe(false);
  expect(broadResolved.selected.has("Practitioner.telecom")).toBe(false);
  expect(broadResolved.selected.has("Device.manufacturer")).toBe(true);
  expect(broadResolved.selected.has("Observation.code-value-concept")).toBe(true);
  expect(broadResolved.selected.has("Library.context-quantity")).toBe(true);
  expect(broadResolved.selected.has("Library.context-type-quantity")).toBe(true);
  expect(broadResolved.selected.has("Location.near")).toBe(true);
  expect(broadResolved.selected.has("Patient.phonetic")).toBe(true);

  const stokeEquivalent = resolveProfile(
    {
      version: 1,
      name: "stoke-v1",
      base: "stoke",
      custom: true,
      require: {
        list: true,
        compartments: ["Practitioner"],
        workbench: true,
        canonicalDefinitions: true,
        includes: ["Task:owner:Practitioner", "PractitionerRole:organization:Organization"],
        chains: ["Task.owner->Practitioner.family", "PractitionerRole.organization->Organization.name"],
        sort: ["Task._lastUpdated", "Task.modified", "Composition.date"],
      },
    },
    baseline,
    source
  );
  expect([...stokeEquivalent.selected].sort()).toEqual([...baseline].sort());
  expect(stokeEquivalent.custom).toBe(true);
});

test("versioned presets support build-up from minimal/none, resource subsets, wildcards, canonical selectors, and exclusions", async () => {
  const source = await loadInventorySource();
  const baseline = assignments(stoke);

  // Build-up from none requires explicit common Resource.* fields
  expectRejectionCodes(
    () => resolveProfile({ version: 1, base: "none", include: ["Device.manufacturer"] }, baseline, source),
    ["missing-common-parameter"]
  );
  const fromNone = resolveProfile(
    {
      version: 1,
      base: "none",
      include: [...REQUIRED_COMMON_ASSIGNMENTS, "Device.manufacturer"],
      custom: false,
    },
    baseline,
    source
  );
  expect(fromNone.selected.size).toBe(7);
  expect(fromNone.selected.has("Device.manufacturer")).toBe(true);

  // Resource subset + wildcards (Type.*, *.code) + canonical selector + exclusion precedence
  const subset = resolveProfile(
    {
      version: 1,
      name: "clinical-subset",
      base: "minimal",
      resources: ["Patient", "Observation", "Device", "Practitioner", "List"],
      include: [
        "Patient.*",
        "*.identifier",
        "http://hl7.org/fhir/SearchParameter/clinical-code",
        "Device.manufacturer",
        "Observation.value-concept",
        "Observation.code-value-concept",
        "List.source",
      ],
      exclude: [
        "Patient.address-city",
        "http://hl7.org/fhir/SearchParameter/individual-address-country",
        "Device.identifier",
      ],
      custom: false,
      require: {
        list: true,
        compartments: { Practitioner: ["Practitioner", "List"] },
        sort: ["Patient.birthdate", "Observation._lastUpdated"],
      },
    },
    baseline,
    source
  );

  // Bounded by resources: clinical-code selected Observation.code ONLY (not Condition.code!)
  expect(subset.selected.has("Observation.code")).toBe(true);
  expect(subset.selected.has("Condition.code")).toBe(false);
  expect(subset.selected.has("Patient.name")).toBe(true);
  expect(subset.selected.has("Patient.identifier")).toBe(true);
  expect(subset.selected.has("Observation.code-value-concept")).toBe(true);
  // Exclusions win over wildcards and exact/canonical includes (canonical individual-address-country
  // covers both Patient and Practitioner within resources, leaving Person/RelatedPerson outside-resource-bounds)
  expect(subset.selected.has("Patient.address-city")).toBe(false);
  expect(subset.selected.has("Patient.address-country")).toBe(false);
  expect(subset.selected.has("Practitioner.address-country")).toBe(false);
  expect(subset.selected.has("Device.identifier")).toBe(false);
  expect(subset.omissionCounts["excluded-by-rule"]).toBe(4);
  expect(subset.omissionCounts["outside-resource-bounds"]).toBeGreaterThan(1000);
});

test("offline validator enforces resource bounds and all 9 dependency contracts with explicit rejection reasons", async () => {
  const source = await loadInventorySource();
  const baseline = assignments(stoke);

  // 1. Common fields cannot be excluded
  expectRejectionCodes(
    () => resolveProfile({ version: 1, base: "minimal", exclude: ["Resource._id"] }, baseline, source),
    ["required-common-parameter"]
  );

  // 2. Resource bounds reject out-of-subset includes and custom searches
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          resources: ["Patient"],
          include: ["Device.manufacturer"],
          custom: true,
        },
        baseline,
        source
      ),
    ["outside-resource-bounds", "custom-outside-resource-bounds"]
  );

  // 3. Core & custom composite component dependencies
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          include: ["Observation.code-value-concept"],
        },
        baseline,
        source
      ),
    ["missing-composite-component"]
  );
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "stoke",
          exclude: ["Group.value"],
        },
        baseline,
        source
      ),
    ["missing-composite-component"]
  );
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          custom: ["Composition.action-owner-state"],
        },
        baseline,
        source
      ),
    ["missing-composite-component"]
  );

  // 4. List resource bound
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          resources: ["Patient"],
          require: { list: true },
        },
        baseline,
        source
      ),
    ["missing-list-resource"]
  );

  // 5. Compartments completeness & supported member types
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          require: { compartments: ["Practitioner"] },
        },
        baseline,
        source
      ),
    ["incomplete-compartment"]
  );
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          require: { compartments: { Practitioner: ["DocumentReference"] } },
        },
        baseline,
        source
      ),
    ["unsupported-compartment-member"]
  );

  // 6. Chains & Includes dependencies
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          include: ["Task.status"],
          require: {
            chains: ["Task.owner->Practitioner.family"],
            includes: ["Task:owner:Practitioner"],
          },
        },
        baseline,
        source
      ),
    ["missing-chain-reference", "missing-include-reference"]
  );
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          include: ["Task.owner"],
          require: {
            chains: ["Task.owner->Practitioner.family"],
          },
        },
        baseline,
        source
      ),
    ["missing-chain-target-parameter"]
  );

  // 7. Workbench & Sort & Canonical definitions
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          include: ["Library.url"],
          require: {
            workbench: true,
            sort: ["Patient.birthdate"],
            canonicalDefinitions: true,
          },
        },
        baseline,
        source
      ),
    ["missing-workbench-parameter", "missing-sort-parameter", "missing-canonical-version"]
  );
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "stoke",
          require: { sort: ["Group.characteristic-value"] },
        },
        baseline,
        source
      ),
    ["unsortable-parameter"]
  );

  // 8. Blocked & unsupported choice branch explicit rejection
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          include: [
            "ChargeItem.price-override",
            "Patient.mothersMaidenName",
            "http://hl7.org/fhir/SearchParameter/codesystem-extensions-CodeSystem-author",
          ],
        },
        baseline,
        source
      ),
    ["unsupported-parameter", "unbound-definition"]
  );

  // 9. Unknown resource types in chains/includes (including untyped references like QuestionnaireResponse.item-subject)
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          include: ["QuestionnaireResponse.item-subject"],
          require: {
            chains: ["QuestionnaireResponse.item-subject->Typo._id"],
          },
        },
        baseline,
        source
      ),
    ["unknown-resource"]
  );
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          include: ["QuestionnaireResponse.item-subject"],
          require: {
            chains: ["Typo.item-subject->Patient._id"],
            includes: ["Typo:subject", "QuestionnaireResponse:item-subject:Typo"],
          },
        },
        baseline,
        source
      ),
    ["unknown-resource"]
  );
  // Valid concrete target on untyped QuestionnaireResponse.item-subject succeeds
  const validUntypedChain = resolveProfile(
    {
      version: 1,
      base: "minimal",
      include: ["QuestionnaireResponse.item-subject"],
      require: {
        chains: ["QuestionnaireResponse.item-subject->Patient._id"],
        includes: ["QuestionnaireResponse:item-subject:Patient"],
      },
    },
    baseline,
    source
  );
  expect(validUntypedChain.selected.has("QuestionnaireResponse.item-subject")).toBe(true);

  // 10. Malformed require booleans & compartment/spec element types fail fast
  for (const badRequire of [
    { list: "false" },
    { list: 1 },
    { workbench: 0 },
    { workbench: "true" },
    { canonicalDefinitions: "true" },
    { canonicalDefinitions: 0 },
    { compartments: [] },
    { compartments: {} },
    { compartments: [123] },
    { compartments: { Practitioner: [42] } },
  ]) {
    expectRejectionCodes(
      () =>
        resolveProfile(
          {
            version: 1,
            base: "minimal",
            require: badRequire,
          },
          baseline,
          source
        ),
      ["invalid-field"]
    );
  }
  expectRejectionCodes(
    () =>
      resolveProfile(
        {
          version: 1,
          base: "minimal",
          require: {
            chains: [123],
            includes: [null],
          },
        },
        baseline,
        source
      ),
    ["invalid-chain-spec", "invalid-include-spec"]
  );
});

const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

test.skipIf(!r4PackageDir)("generate.ts --config and --explain support versioned presets without modifying checked-in files", () => {
  const root = mkdtempSync(join(tmpdir(), "r4-preset-"));
  try {
    const minOut = join(root, "minimal");
    const broadOut = join(root, "broad");
    const run = (args: string[]) =>
      Bun.spawnSync([process.execPath, join(import.meta.dir, "generate.ts"), ...args]);

    const minRes = run(["--config", join(import.meta.dir, "configs/minimal.json"), minOut, r4PackageDir!]);
    expect(minRes.exitCode, minRes.stderr.toString()).toBe(0);
    const minJson = JSON.parse(readFileSync(join(minOut, "r4.json"), "utf8"));
    expect(minJson.custom).toBe(false);
    expect(minJson.definitions).toHaveLength(6);

    const broadRes = run(["--config", join(import.meta.dir, "configs/broad.json"), broadOut, r4PackageDir!]);
    expect(broadRes.exitCode, broadRes.stderr.toString()).toBe(0);
    const broadJson = JSON.parse(readFileSync(join(broadOut, "r4.json"), "utf8"));
    expect(broadJson.custom).toBe(false);
    const broadAssignments = broadJson.definitions.reduce((n: number, d: { base: string[] }) => n + d.base.length, 0);
    expect(broadAssignments).toBe(1693);

    const explainRes = run(["--explain", join(import.meta.dir, "configs/broad.json"), r4PackageDir!]);
    expect(explainRes.exitCode, explainRes.stderr.toString()).toBe(0);
    const explain = JSON.parse(explainRes.stdout.toString());
    expect(explain.selectedCount).toBe(1693);
    expect(explain.omissionCount).toBe(25);
    expect(explain.omissionCounts["excluded-by-rule"]).toBe(9);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
