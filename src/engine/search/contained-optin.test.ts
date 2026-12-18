import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { capability } from "../capability";
import { controls } from "../conformance/inventory";
import {
  containedCompositeStride,
  containedEnabled,
  extract,
  defaultGeneration20,
  generation,
  indexContainedChild,
} from "../metadata";
import { ProfileValidationError, resolveProfile } from "../metadata/config";
import broadPreset from "../metadata/configs/broad.json";
import { generateProfile } from "../metadata/generate";
import { plan } from "../query";
import { cloneResource, parseResource, serializeResource, validateResource } from "../wire";
import { indexedValues } from "./text";

const dsn = process.env.ENGINE_TEST_DB;
const repoRoot = resolve(import.meta.dir, "../../..");
const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
  "/home/exedev/hobby/.agent-scratch/neon/r4/package",
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

function stageContainedTree(r4JsonContent: string): string {
  const dir = mkdtempSync(join(tmpdir(), "r4-contained-optin-"));
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(repoRoot, file))) cpSync(join(repoRoot, file), join(dir, file));
  }
  const nodeModules = join(repoRoot, "node_modules");
  if (existsSync(nodeModules)) symlinkSync(nodeModules, join(dir, "node_modules"));
  writeFileSync(join(dir, "src/engine/metadata/r4.json"), r4JsonContent);
  cpSync(join(repoRoot, "scripts/engine-contained-fixture.ts"), join(dir, "scripts/engine-contained-fixture.ts"));
  return dir;
}

describe("F1 / R4-213 opt-in contained search: default Stoke invariance, linear chaining & wire rules", () => {
  test("default Stoke leaves contained search OFF, preserves gen 15, and emits zero contained postings", () => {
    expect(containedEnabled).toBe(false);
    expect(generation).toBe(defaultGeneration20);

    const controlNames = controls.map((c) => c.name);
    expect(controlNames).not.toContain("_contained");
    expect(controlNames).not.toContain("_containedType");
    const capDoc = capability().rest[0].documentation;
    expect(capDoc).not.toContain("_contained —");
    expect(capDoc).not.toContain("_containedType —");

    expect(() => plan("Practitioner", new URLSearchParams("_contained=true"))).toThrow();
    expect(() => plan("Practitioner", new URLSearchParams("_containedType=contained"))).toThrow();

    const taskWithContained = {
      resourceType: "Task",
      id: "t-default",
      status: "requested",
      intent: "order",
      owner: { reference: "#c1" },
      contained: [{ resourceType: "Practitioner", id: "c1", name: [{ family: "Hidden" }] }],
    };
    const rows = indexedValues(taskWithContained);
    expect(rows.some((r) => r.code.startsWith("@contained:") || r.code.startsWith("@c:"))).toBe(false);
  });

  test("10-hop ordinary chain stays strictly linear on default Stoke (bounded SQL & binds)", () => {
    const q = plan("Task", new URLSearchParams([["part-of:Task.".repeat(10) + "status", "requested"]]));
    expect(q.sql.length).toBeLessThanOrEqual(15_000);
    expect(q.values.length).toBeLessThanOrEqual(50);
  });

  test("indexContainedChild extracts per-occurrence & packed composite postings without polluting outer extract()", () => {
    const task = {
      resourceType: "Task",
      id: "t-unit",
      status: "requested",
      intent: "order",
      owner: { reference: "#c-mandel" },
      contained: [
        {
          resourceType: "Practitioner",
          id: "c-mandel",
          active: false,
          name: [{ family: "Mandel", given: ["Josh"] }],
          identifier: [{ system: "urn:npi", value: "111" }],
        },
        {
          resourceType: "Group",
          id: "g-in",
          type: "person",
          actual: true,
          characteristic: [
            { code: { coding: [{ system: "urn:c", code: "eligible" }] }, valueBoolean: true, exclude: false },
            { code: { coding: [{ system: "urn:c", code: "verified" }] }, valueBoolean: false, exclude: false },
          ],
        },
      ],
    };

    const outer = extract(task);
    expect(outer.some((t) => t.code.startsWith("@c") || t.code === "family")).toBe(false);

    const rows0 = indexContainedChild(task.contained[0], 0);
    expect(rows0).toEqual(
      expect.arrayContaining([
        { code: "@contained:Practitioner", type: "string", value: "c-mandel", occurrence: 0 },
        { code: "@c:Practitioner:family", type: "string", value: "Mandel", occurrence: 0 },
        { code: "@c:Practitioner:active", type: "token", value: "false", occurrence: 0 },
      ])
    );

    const rows1 = indexContainedChild(task.contained[1], 2);
    const baseOcc = 2 * containedCompositeStride;
    expect(rows1).toEqual(
      expect.arrayContaining([
        { code: "@cc:Group:characteristic-value:0", type: "token", system: "urn:c", value: "eligible", occurrence: baseOcc },
        { code: "@cc:Group:characteristic-value:1", type: "token", value: "true", occurrence: baseOcc },
        { code: "@cc:Group:characteristic-value:0", type: "token", system: "urn:c", value: "verified", occurrence: baseOcc + 1 },
        { code: "@cc:Group:characteristic-value:1", type: "token", value: "false", occurrence: baseOcc + 1 },
      ])
    );
  });

  test("cloneResource preserves exact decimals and validateResource is container-aware only for searchset fragments", () => {
    const parsed = parseResource(
      '{"resourceType":"Observation","id":"o1","status":"final","code":{"text":"x"},"valueQuantity":{"value":1.50,"unit":"mg"}}'
    );
    const copy = cloneResource(parsed);
    copy.valueQuantity.unit = "g";
    expect(parsed.valueQuantity.unit).toBe("mg");
    expect(serializeResource(copy)).toContain('"value":1.50');

    const fragmentEntry = {
      fullUrl: "http://localhost/fhir/Practitioner/parent-p#role1",
      resource: {
        resourceType: "PractitionerRole",
        id: "role1",
        practitioner: { reference: "#" },
        organization: { reference: "#sib-org" },
      },
      search: { mode: "match" },
    };
    expect(() =>
      validateResource({ resourceType: "Bundle", type: "searchset", entry: [fragmentEntry] })
    ).not.toThrow();
    expect(() =>
      validateResource({
        resourceType: "Bundle",
        type: "collection",
        entry: [{ fullUrl: fragmentEntry.fullUrl, resource: fragmentEntry.resource }],
      })
    ).toThrow("unresolved local reference");
    expect(() => validateResource(fragmentEntry.resource)).toThrow("unresolved local reference");
    expect(() =>
      validateResource({
        resourceType: "Bundle",
        type: "searchset",
        entry: [
          {
            ...fragmentEntry,
            resource: { ...fragmentEntry.resource, meta: { versionId: "1" } },
          },
        ],
      })
    ).toThrow("forbidden contained metadata");
  });

  test.skipIf(!r4PackageDir)("profile config validates contained boolean and opt-in build keeps 10-hop chains strictly linear", () => {
    const { json: offJson, resolved: offResolved } = generateProfile(
      { version: 1, name: "stoke-off", base: "stoke", contained: false },
      r4PackageDir!
    );
    expect(offResolved.contained).toBe(false);
    expect(offJson).not.toContain('"contained"');

    expect(() =>
      resolveProfile({ version: 1, base: "stoke", contained: "true" as any }, new Set(), [])
    ).toThrow(ProfileValidationError);

    const { json: onJson, resolved: onResolved } = generateProfile(
      { version: 1, name: "stoke-contained", base: "stoke", contained: true },
      r4PackageDir!
    );
    expect(onResolved.contained).toBe(true);
    expect(onJson).toContain('"contained": true');

    const dir = stageContainedTree(onJson);
    try {
      const proc = Bun.spawnSync(
        [process.execPath, "scripts/engine-contained-fixture.ts", "unit", generation],
        { cwd: dir, env: process.env }
      );
      if (proc.exitCode !== 0) {
        throw Error(
          `Contained unit build check failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`
        );
      }
      const report = JSON.parse(proc.stdout.toString().trim());
      expect(report.ok).toBe("CONTAINED_UNIT_OK");
      expect(report.generation).not.toBe(generation);
      expect(report.tenHopSqlLen).toBeLessThanOrEqual(15_000);
      expect(report.tenHopBinds).toBeLessThanOrEqual(50);
      expect(report.tenHopContainedSqlLen).toBeLessThanOrEqual(15_000);
      expect(report.tenHopContainedBinds).toBeLessThanOrEqual(50);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!dsn || !r4PackageDir)("F1 / R4-213 opt-in contained search PG16 end-to-end (stoke+contained & broad+contained)", () => {
  test("stoke + contained:true passes all 14/14 review probes, BinaryFiles isolation, 10-hop live chain, composites & stale-503 rebuild", () => {
    const { json } = generateProfile(
      { version: 1, name: "stoke-contained", base: "stoke", contained: true },
      r4PackageDir!
    );
    const dir = stageContainedTree(json);
    try {
      const proc = Bun.spawnSync(
        [process.execPath, "scripts/engine-contained-fixture.ts", "stoke-pg", generation],
        { cwd: dir, env: process.env }
      );
      if (proc.exitCode !== 0) {
        throw Error(
          `Stoke+contained PG16 failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`
        );
      }
      expect(proc.stdout.toString().trim()).toMatch(/^CONTAINED_STOKE_PG_OK:[0-9a-f]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("broad + contained:true shares sort compiler (quantity/Range/special), phonetic multi-word correlation, Location.near, generalized composites & stale-503 rebuild", () => {
    const { json } = generateProfile(
      { ...broadPreset, name: "broad-contained", contained: true },
      r4PackageDir!
    );
    const dir = stageContainedTree(json);
    try {
      const proc = Bun.spawnSync(
        [process.execPath, "scripts/engine-contained-fixture.ts", "broad-pg", generation],
        { cwd: dir, env: process.env }
      );
      if (proc.exitCode !== 0) {
        throw Error(
          `Broad+contained PG16 failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`
        );
      }
      expect(proc.stdout.toString().trim()).toMatch(/^CONTAINED_BROAD_PG_OK:[0-9a-f]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
