import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import broadPreset from "../metadata/configs/broad.json";
import { generateProfile } from "../metadata/generate";

const dsn = process.env.ENGINE_TEST_DB;
const repoRoot = resolve(import.meta.dir, "../../..");
const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

function stageCandidateTree(r4JsonContent: string): string {
  const dir = mkdtempSync(join(tmpdir(), "r4-q7-cross-"));
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(repoRoot, file))) cpSync(join(repoRoot, file), join(dir, file));
  }
  const nodeModules = join(repoRoot, "node_modules");
  if (existsSync(nodeModules)) symlinkSync(nodeModules, join(dir, "node_modules"));
  writeFileSync(join(dir, "src/engine/metadata/r4.json"), r4JsonContent);
  const script = "scripts/engine-cross-cutting-fixture.ts";
  cpSync(join(repoRoot, script), join(dir, script));
  return dir;
}

describe.skipIf(!dsn)("Q7 cross-cutting modifiers, capability, search controls & pagination", () => {
  test("default Stoke profile passes full cross-cutting PG16 matrix", () => {
    const proc = Bun.spawnSync(
      [process.execPath, "scripts/engine-cross-cutting-fixture.ts", "default"],
      { cwd: repoRoot, env: process.env }
    );
    if (proc.exitCode !== 0) {
      throw Error(
        `Default Q7 failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`
      );
    }
    const out = JSON.parse(proc.stdout.toString().trim());
    expect(out.ok).toBe(true);
    expect(out.mode).toBe("default");
    expect(out.advParams).toBe(1404);
  }, 30_000);

  test.skipIf(!r4PackageDir)("minimal build-up profile passes full cross-cutting PG16 matrix", () => {
    const minimalBuildup = {
      version: 1,
      name: "q7-minimal",
      base: "minimal",
      resources: ["Patient", "Device", "Practitioner", "List"],
      include: [
        "Patient.name",
        "Patient.birthdate",
        "Patient.gender",
        "Device.manufacturer",
        "Device.patient",
        "Practitioner.family",
        "List.source",
      ],
      custom: false,
      require: {
        list: true,
        compartments: { Practitioner: ["Practitioner", "List"] },
        includes: ["Device:patient:Patient"],
        chains: ["Device.patient->Patient.name"],
        sort: ["Patient.birthdate", "Device._lastUpdated"],
      },
    };
    const { json } = generateProfile(minimalBuildup, r4PackageDir!);
    const dir = stageCandidateTree(json);
    try {
      const proc = Bun.spawnSync(
        [process.execPath, "scripts/engine-cross-cutting-fixture.ts", "minimal"],
        { cwd: dir, env: process.env }
      );
      if (proc.exitCode !== 0) {
        throw Error(
          `Minimal Q7 failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`
        );
      }
      const out = JSON.parse(proc.stdout.toString().trim());
      expect(out.ok).toBe(true);
      expect(out.mode).toBe("minimal");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test.skipIf(!r4PackageDir)("broad (1,693-param) profile passes full cross-cutting PG16 matrix & all 3 regression fixes", () => {
    const { json } = generateProfile(broadPreset, r4PackageDir!);
    const dir = stageCandidateTree(json);
    try {
      const proc = Bun.spawnSync(
        [process.execPath, "scripts/engine-cross-cutting-fixture.ts", "broad"],
        { cwd: dir, env: process.env }
      );
      if (proc.exitCode !== 0) {
        throw Error(
          `Broad Q7 failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`
        );
      }
      const out = JSON.parse(proc.stdout.toString().trim());
      expect(out.ok).toBe(true);
      expect(out.mode).toBe("broad");
      expect(out.advParams).toBe(2855);
      expect(out.advIncludes).toBe(642);
      expect(out.advRevIncludes).toBe(10828);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
