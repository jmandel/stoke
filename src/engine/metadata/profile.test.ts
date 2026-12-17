import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import broadPreset from "./configs/broad.json";
import { generateProfile } from "./generate";
import { generation } from "./index";

const dsn = process.env.ENGINE_TEST_DB;
const repoRoot = resolve(import.meta.dir, "../../..");
const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

function stageCandidateTree(r4JsonContent: string): string {
  const dir = mkdtempSync(join(tmpdir(), "r4-profile-pg-"));
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(repoRoot, file))) cpSync(join(repoRoot, file), join(dir, file));
  }
  const nodeModules = join(repoRoot, "node_modules");
  if (existsSync(nodeModules)) symlinkSync(nodeModules, join(dir, "node_modules"));
  writeFileSync(join(dir, "src/engine/metadata/r4.json"), r4JsonContent);
  const script = "scripts/engine-profile-fixture.ts";
  cpSync(join(repoRoot, script), join(dir, script));
  return dir;
}

describe.skipIf(!dsn || !r4PackageDir)("Q1 offline preset PG16 verification (minimal & broad)", () => {
  test("a Practitioner-only compartment supports wildcard GET and POST", () => {
    const { json } = generateProfile({
      version: 1, name: "owner", base: "minimal", resources: ["Practitioner"], custom: false,
    }, r4PackageDir!);
    const dir = stageCandidateTree(json);
    try {
      const proc = Bun.spawnSync(
        [process.execPath, "scripts/engine-profile-fixture.ts", "owner", generation],
        { cwd: dir, env: process.env }
      );
      if (proc.exitCode !== 0) throw Error(proc.stderr.toString());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
  test("minimal build-up profile executes writes, queries, chains, includes, _list, paging, RLS, dynamic guards, and stale-503 rebuild", () => {
    const minimalBuildup = {
      version: 1,
      name: "minimal-buildup",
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
    const { json, resolved } = generateProfile(minimalBuildup, r4PackageDir!);
    expect(resolved.selected.size).toBe(13);
    const dir = stageCandidateTree(json);
    try {
      const proc = Bun.spawnSync(
        [process.execPath, "scripts/engine-profile-fixture.ts", "minimal", generation],
        { cwd: dir, env: process.env }
      );
      if (proc.exitCode !== 0) {
        throw Error(
          `Minimal profile PG16 failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`
        );
      }
      expect(proc.stdout.toString().trim()).toMatch(/^PROFILE_MINIMAL_OK:[0-9a-f]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("broad all-supported preset (1,693 params) executes writes, queries, composites, canonical versions, paging, RLS, exclusions, and stale-503 rebuild", () => {
    const { json, resolved } = generateProfile(broadPreset, r4PackageDir!);
    expect(resolved.selected.size).toBe(1693);
    const dir = stageCandidateTree(json);
    try {
      const proc = Bun.spawnSync(
        [process.execPath, "scripts/engine-profile-fixture.ts", "broad", generation],
        { cwd: dir, env: process.env }
      );
      if (proc.exitCode !== 0) {
        throw Error(
          `Broad profile PG16 failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`
        );
      }
      expect(proc.stdout.toString().trim()).toMatch(/^PROFILE_BROAD_OK:[0-9a-f]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
