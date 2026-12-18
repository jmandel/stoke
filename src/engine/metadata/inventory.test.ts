import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resources } from "../conformance/inventory";
import {
  isCanonical,
  isIdentifierToken,
  localReference,
  supportsTokenText,
} from "../search/traversal";
import { terminologySource } from "../search/terminology";
import wire from "../wire/r4.json";
import core from "./r4.json";
import stoke from "./configs/stoke.json";
import { assignmentDisposition, assignments } from "./config";
import { expressionTypes } from "./expression-types";
import type {
  AssignmentReport,
  InventorySummary,
  ServingState,
  UnboundReport,
} from "./capability";

// Keep this independent of the generator. Regenerating both files must not
// silently expand the set of active extractors. See the promotion checklist.
test("published R4 definitions stay within the reviewed extraction baseline", () => {
  const digest = createHash("sha256").update(JSON.stringify(core.definitions)).digest("hex");
  expect(digest, "R4 promotion requires populated permission fixtures, migration verification and reader checks (metadata/README.md)")
    .toBe("0e8b1198639ade20276adc4120d19a4aa4382c09de6dc2ee044c926ff92b8d77");
});

type Entry = {
  code: string;
  type: string;
  expression?: string;
  component?: { definition: string; expression: string }[];
  url: string;
  bases: Record<string, string>;
  reason?: string;
};

test("R4 composite parts resolve in order and flag conflicting reference and code paths", async () => {
  const { definitions }: { definitions: Entry[] } =
    await Bun.file(new URL("./inventory.json", import.meta.url)).json();
  const byUrl = new Map(definitions.map(p => [p.url,p]));
  const composites = definitions.filter(p => p.type === "composite");
  expect(composites).toHaveLength(46);
  const conflicts: string[] = [];
  for (const p of composites) {
    expect(p.component?.length, p.url).toBeGreaterThan(1);
    for (const part of p.component!) {
      const parameter = byUrl.get(part.definition);
      expect(parameter, part.definition).toBeDefined();
      expect(part.expression).toBeTruthy();
      // Only diagnose unambiguous simple paths. A choice such as Group's
      // value[x] needs the parameter's branch restrictions during extraction.
      if (!/^\w+(\.\w+)+$/.test(p.expression!) || !/^\w+$/.test(part.expression)) continue;
      const path = p.expression + "." + part.expression;
      const types = expressionTypes(path, path.split(".")[0]);
      if (types.length !== 1) continue;
      if ((types[0] === "code" && parameter!.type === "reference") ||
          (types[0] === "Reference" && parameter!.type === "token")) {
        conflicts.push(path + " -> " + parameter!.code);
        expect(Object.values(p.bases)).not.toContain("installed");
      }
    }
  }
  expect(conflicts).toEqual([
    "DocumentReference.relatesTo.code -> relatesto",
    "DocumentReference.relatesTo.target -> relation",
  ]);
});

test("every package definition has a disposition and installed pairs match the reader", async () => {
  // Read the checked-in sidecar. CI and the application need no package cache.
  const inventory: { package: string; catalogOnly: string[]; definitions: Entry[] } =
    await Bun.file(new URL("./inventory.json", import.meta.url)).json();
  expect(inventory.package).toBe(core.package);
  expect(inventory.definitions).toHaveLength(1397);
  const seen = new Set<string>();
  const installed: string[] = [];
  const activeTypes = new Set<string>();
  const types = new Set(["Resource", "DomainResource", ...wire.resources]);
  const specials: string[] = [];
  let unbound = 0;
  for (const p of inventory.definitions) {
    if (!Object.keys(p.bases).length) {
      expect(p.reason).toBe("missing-base");
      unbound++;
    }
    for (const [base, state] of Object.entries(p.bases)) {
      const key = base + "." + p.code;
      expect(types.has(base)).toBe(true);
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
      if (state === "installed") {
        expect(p.expression).toBeTruthy();
        installed.push(JSON.stringify([key, p.type, p.url, p.expression]));
        activeTypes.add(base);
      } else if (state.startsWith("special:")) {
        specials.push(key + "=" + state);
      } else if (state === "deferred") {
        expect(p.expression).toBeTruthy();
      } else {
        expect(state).toMatch(/^blocked:[a-z-]+$/);
      }
    }
  }
  expect(seen.size).toBe(1718);
  expect(unbound).toBe(10);
  expect(specials.sort()).toEqual([
    "DomainResource._text=special:narrative",
    "Resource._content=special:communication-only",
    "Resource._filter=special:expression",
  ]);
  expect(inventory.catalogOnly).toEqual(wire.resources.filter(t => !activeTypes.has(t)).sort());
  expect(installed.sort()).toEqual(core.definitions.flatMap(p => p.base.map(base =>
    JSON.stringify([base + "." + p.code, p.type, p.url, p.expression]))).sort());

  for (const {type, searches} of resources) {
    const advertised = searches.filter(s => s.definition?.startsWith("http://hl7.org/fhir/SearchParameter/") && s.name !== "_filter");
    const expected = core.definitions.filter(p => p.base.includes(type) || p.base.includes("Resource"));
    expect(advertised.map(s => s.definition).sort(), type).toEqual(expected.map(p => p.url).sort());
    expect(searches.some(s => s.name === "_content")).toBe(type === "Communication");
    expect(searches.some(s => s.name === "_filter")).toBe(true);
    expect(searches.some(s => s.name === "_text")).toBe(Object.hasOwn(wire.shapes[type as keyof typeof wire.shapes], "text"));
  }
});

type FullInventory = {
  schemaVersion: number;
  package: string;
  serving: ServingState;
  summary: InventorySummary;
  catalogOnly: string[];
  unbound: UnboundReport[];
  assignments: AssignmentReport[];
  definitions: Entry[];
};

test("capability report separates engine capability, configuration and serving state across all 1,718 assignments", async () => {
  const repoRoot = resolve(import.meta.dir, "../../..");
  const inv: FullInventory = await Bun.file(new URL("./inventory.json", import.meta.url)).json();
  expect(inv.schemaVersion).toBe(2);

  // 1. Reconcile unbound definitions separately from declared assignments
  expect(inv.unbound).toHaveLength(10);
  const zeroBaseDefs = inv.definitions.filter(d => !Object.keys(d.bases).length).map(d => d.url).sort();
  expect(inv.unbound.map(u => u.url)).toEqual(zeroBaseDefs);
  for (const u of inv.unbound) {
    expect(u.reason).toBe("missing-base");
    expect(u.capability.status).toBe("source-definition");
    expect(u.configuration.omission).toBe("blocked");
    expect(u.serving.defaultBuild).toBe("not-advertised");
    expect(u.serving.inheritedAcross).toBe(0);
    for (const file of u.capability.evidence) {
      expect(existsSync(resolve(repoRoot, file)), file).toBe(true);
    }
  }

  // 2. Reconcile every (url, base, code) assignment 1:1 with definitions (including multi-base)
  expect(inv.assignments).toHaveLength(1718);
  const fromDefs = inv.definitions.flatMap(d =>
    Object.entries(d.bases).map(([base, disposition]) =>
      JSON.stringify([d.url, base, d.code, disposition, Object.keys(d.bases).length > 1])
    )
  ).sort();
  const fromAssignments = inv.assignments.map(a =>
    JSON.stringify([a.url, a.base, a.code, a.disposition, a.multiBase])
  ).sort();
  expect(fromAssignments).toEqual(fromDefs);

  // 3. Reconcile summary counts directly against assignment records
  expect(inv.summary.definitions).toEqual({
    total: 1397,
    bound: 1387,
    unbound: 10,
    multiBase: 37,
  });
  expect(inv.summary.assignments.total).toBe(1718);
  expect(inv.summary.assignments.byDisposition).toEqual({
    installed: 198,
    special: 3,
    deferred: 1504,
    blocked: 13,
  });
  expect(inv.summary.assignments.deferredRouting).toEqual({
    directPathAccepted: 884,
    outsideDirectSelector: 620,
    outsideDirectBreakdown: {
      composite: 70,
      "union-or-non-base-root": 352,
      "complex-fhirpath": 121,
      "non-direct-datatype": 77,
    },
  });
  expect(inv.summary.assignments.byCapability).toEqual({
    demonstrated: 293,
    candidate: 1412,
    gap: 3,
    "source-definition": 10,
  });
  expect(inv.summary.assignments.byOmission).toEqual({
    choice: 92,
    unverified: 1412,
    blocked: 13,
  });
  expect(inv.summary.assignments.byServing).toEqual({
    advertised: 201,
    "not-advertised": 1517,
  });
  // Inherited concrete parameters are counted separately from declared assignments.
  expect(inv.summary.inherited).toEqual({
    resourceCommon: 876,
    narrativeText: 143,
    filter: 146,
    communicationContent: 1,
    total: 1166,
  });

  // 4. Serving state matches default r4.json digest and advertised concrete searches
  const r4Sha256 = createHash("sha256")
    .update(readFileSync(new URL("./r4.json", import.meta.url), "utf8"))
    .digest("hex");
  expect(inv.serving.defaultBuild.r4Sha256).toBe(r4Sha256);
  expect(inv.serving.defaultBuild.r4SourceHash).toBe(core.sourceHash);
  expect(inv.serving.defaultBuild.stage).toBe("workspace-integrated");
  expect(inv.serving.defaultBuild.deployment).toBe("untracked-in-source");
  expect(inv.serving.defaultBuild.advertisedConcreteTotal).toBe(
    resources.reduce((sum, r) => sum + r.searches.length, 0)
  );

  // 5. Enforce no-overclaiming, omission-choice discipline, and evidence file existence
  const buildIds = new Set(inv.serving.localCandidateBuilds.map(b => b.id));
  const byKey = new Map<string, AssignmentReport>();
  let inheritedSum = 0;
  for (const a of inv.assignments) {
    const key = a.base + "." + a.code;
    expect(byKey.has(key), key).toBe(false);
    byKey.set(key, a);
    inheritedSum += a.serving.inheritedAcross;
    for (const file of a.capability.evidence) {
      expect(existsSync(resolve(repoRoot, file)), key + " -> " + file).toBe(true);
    }
    if (a.capability.status === "demonstrated") {
      expect(a.capability.evidence.length, key).toBeGreaterThan(0);
    } else {
      expect(a.capability.reason, key).toBeTruthy();
      expect(a.capability.untested?.length ?? 0, key).toBeGreaterThan(0);
    }
    if (a.configuration.omission === "choice") {
      expect(a.capability.status, key).toBe("demonstrated");
      expect(a.configuration.alternativeProfiles?.length ?? 0, key).toBeGreaterThan(0);
      for (const altId of a.configuration.alternativeProfiles ?? []) {
        expect(buildIds.has(altId), key + " -> " + altId).toBe(true);
      }
    }
    if (a.capability.status === "gap" || a.capability.status === "source-definition") {
      expect(a.configuration.omission, key).toBe("blocked");
      expect(a.capability.modifiers, key).toEqual([]);
      expect(a.serving.defaultBuild, key).toBe("not-advertised");
    }
    if (a.serving.defaultBuild === "advertised") {
      expect(a.configuration.omission, key).toBeUndefined();
      expect(a.serving.stage, key).toBe("workspace-integrated");
    }
  }
  expect(inheritedSum).toBe(inv.summary.inherited.total);

  // Verify every localCandidateBuilds entry references real deferred assignments & existing evidence files
  expect(inv.serving.localCandidateBuilds.length).toBeGreaterThanOrEqual(6);
  for (const build of inv.serving.localCandidateBuilds) {
    expect(build.evidence.length, build.id).toBeGreaterThan(0);
    for (const file of build.evidence) {
      expect(existsSync(resolve(repoRoot, file)), build.id + " -> " + file).toBe(true);
    }
    for (const key of [
      ...build.demonstratedAssignments,
      ...build.partialAssignments,
      ...build.supportingScalarAssignments,
    ]) {
      const a = byKey.get(key);
      expect(a, build.id + " missing " + key).toBeDefined();
      expect(a!.disposition, build.id + " non-deferred " + key).toBe("deferred");
    }
  }

  // Zero-drift invariant: inventory.json disposition === shared config.ts assignmentDisposition() for all 1,718 assignments
  const baseline = assignments(stoke);
  const defsWithBases = inv.definitions.map(d => ({ ...d, base: Object.keys(d.bases) }));
  const defByUrl = new Map(defsWithBases.map(d => [d.url, d]));
  for (const a of inv.assignments) {
    const def = defByUrl.get(a.url)!;
    const expected = assignmentDisposition(def, a.base, defByUrl, baseline);
    expect(a.disposition, `${a.base}.${a.code}`).toBe(expected);
  }

  // Specific factual accuracy checks (Device.manufacturer, phonetic :exact, Money gap, extension mismatch)
  const devMfg = byKey.get("Device.manufacturer")!;
  expect(devMfg.capability.status).toBe("demonstrated");
  expect(devMfg.capability.reason).toBeUndefined();
  expect(devMfg.configuration.omission).toBe("choice");
  expect(devMfg.serving.stage).toBe("local-candidate");
  expect(devMfg.capability.evidence).toContain("src/engine/metadata/profile.test.ts");

  const phoneticRows = inv.assignments.filter(a => a.code === "phonetic");
  expect(phoneticRows).toHaveLength(6);
  for (const p of phoneticRows) {
    expect(p.capability.limits, `${p.base}.phonetic`).toContain(
      "exact-matches-metaphone-code-not-original-spelling"
    );
    expect(p.capability.limits, `${p.base}.phonetic`).not.toContain("exact-preserves-original");
  }

  const priceOverride = byKey.get("ChargeItem.price-override")!;
  expect(priceOverride.capability.status).toBe("gap");
  expect(priceOverride.capability.trackerIds).toContain("R4-209");

  const aminoAcid = byKey.get("Observation.amino-acid-change")!;
  expect(aminoAcid.capability.status).toBe("source-definition");
  expect(aminoAcid.capability.untested).toEqual(["extension-definition-mismatched-in-r4-package"]);

  // 6. Verify multi-base reconciliation & source-definition vs gap separation
  const clinicalDate = inv.assignments.filter(a => a.url === "http://hl7.org/fhir/SearchParameter/clinical-date");
  expect(clinicalDate).toHaveLength(17);
  expect(clinicalDate.every(a => a.multiBase)).toBe(true);
  expect(clinicalDate.filter(a => a.disposition === "installed")).toHaveLength(2);
  expect(clinicalDate.filter(a => a.disposition === "deferred")).toHaveLength(15);
  expect(clinicalDate.filter(a => a.capability.status === "gap")).toHaveLength(0);

  const sourceDefKeys = inv.assignments
    .filter(a => a.capability.status === "source-definition")
    .map(a => a.base + "." + a.code)
    .sort();
  expect(sourceDefKeys).toEqual([
    "Device.din",
    "DocumentReference.relationship",
    "Observation.amino-acid-change",
    "Observation.dna-variant",
    "Observation.gene-amino-acid-change",
    "Observation.gene-dnavariant",
    "Patient.age",
    "Patient.birthOrderBoolean",
    "Patient.mothersMaidenName",
    "Resource._query",
  ]);

  // 7. Cross-check installed modifiers against live planner helpers
  for (const def of core.definitions) {
    for (const base of def.base) {
      const a = byKey.get(base + "." + def.code)!;
      expect(a.disposition).toBe("installed");
      expect(a.configuration.profiles).toEqual(["stoke"]);
      if (def.type === "composite") {
        expect(a.capability.modifiers).toEqual([]);
        continue;
      }
      const expectedMods: string[] = [":missing"];
      if (def.type === "token") {
        expectedMods.push(":not");
        if (isIdentifierToken(base, def)) expectedMods.push(":of-type");
        if (supportsTokenText(base, def)) expectedMods.push(":text");
        if (terminologySource(base, def)) expectedMods.push(":in", ":not-in", ":above", ":below");
      } else if (def.type === "string") {
        expectedMods.push(":exact", ":contains");
      } else if (def.type === "reference") {
        expectedMods.push(":not");
        if (isCanonical(def.expression)) expectedMods.push(":below");
        else if (localReference(def)) expectedMods.push(":identifier", ":<Type>");
      } else if (def.type === "uri") {
        expectedMods.push(":below");
        if (!isCanonical(def.expression)) expectedMods.push(":above");
      }
      expect(a.capability.modifiers, base + "." + def.code).toEqual(expectedMods);
    }
  }
});

const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

test.skipIf(!r4PackageDir)("generate.ts --check and --report reproduce exact capability counts", () => {
  const check = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "generate.ts"),
    "--check",
    r4PackageDir!,
  ]);
  expect(check.exitCode, check.stderr.toString()).toBe(0);

  const report = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "generate.ts"),
    "--report",
    r4PackageDir!,
  ]);
  expect(report.exitCode, report.stderr.toString()).toBe(0);
  const out = report.stdout.toString();
  expect(out).toContain("1397 total (1387 bound, 10 unbound listed separately, 37 multi-base definitions)");
  expect(out).toContain("198 installed, 3 special, 1504 deferred (884 direct-path accepted + 620 outside direct selector), 13 blocked");
  expect(out).toContain("293 demonstrated, 1412 unverified candidates, 3 implementation gaps, 10 source definition problems");
  expect(out).toContain("Inherited concrete pairs (counted separately from declared assignments):** 1166");
  expect(out).toContain("Default build advertised concrete searches:** 1404");
});
