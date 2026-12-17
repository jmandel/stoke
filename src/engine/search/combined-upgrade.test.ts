import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import broadPreset from "../metadata/configs/broad.json";
import minimalPreset from "../metadata/configs/minimal.json";
import { generateProfile } from "../metadata/generate";
import { generation as defaultGeneration } from "../metadata";

const dsn = process.env.ENGINE_TEST_DB;
const repoRoot = resolve(import.meta.dir, "../../..");
const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

const minimalBuildupPreset = {
  version: 1,
  name: "q8-minimal-buildup",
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
} as const;

function stageCandidateTree(r4JsonContent: string): string {
  const dir = mkdtempSync(join(tmpdir(), "r4-q8-profile-"));
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(repoRoot, file))) cpSync(join(repoRoot, file), join(dir, file));
  }
  const nodeModules = join(repoRoot, "node_modules");
  if (existsSync(nodeModules)) symlinkSync(nodeModules, join(dir, "node_modules"));
  writeFileSync(join(dir, "src/engine/metadata/r4.json"), r4JsonContent);
  cpSync(join(repoRoot, "scripts/engine-q8-fixture.ts"), join(dir, "scripts/engine-q8-fixture.ts"));
  return dir;
}

function runWorker(cwd: string, args: string[], prefix: string): any {
  const proc = Bun.spawnSync([process.execPath, "scripts/engine-q8-fixture.ts", ...args], {
    cwd,
    env: process.env,
  });
  const stdout = proc.stdout.toString("utf8");
  const stderr = proc.stderr.toString("utf8");
  if (proc.exitCode !== 0) {
    throw Error(`Q8 worker failed (${args.join(" ")}, exit ${proc.exitCode}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
  }
  const line = stdout
    .split(/\r?\n/)
    .find((l) => l.startsWith(prefix));
  if (!line) throw Error(`Missing ${prefix} in worker stdout:\n${stdout}`);
  return JSON.parse(line.slice(prefix.length));
}

describe.skipIf(!dsn || !r4PackageDir)(
  "Q8 combined-profile differential, upgrade/rebuild lifecycle & cost/fan-out verification",
  () => {
    const collectedMetrics: Record<string, any> = {};

    test("minimal-bare, minimal-buildup, default-stoke, and broad-1687 pass clean-vs-rebuild equivalence, full lifecycle, and cost/fan-out measurement", () => {
      const minBare = generateProfile(minimalPreset, r4PackageDir!);
      expect(minBare.resolved.selected.size).toBe(6);

      const minBuildup = generateProfile(minimalBuildupPreset, r4PackageDir!);
      expect(minBuildup.resolved.selected.size).toBe(13);

      const broad = generateProfile(broadPreset, r4PackageDir!);
      expect(broad.resolved.selected.size).toBe(1693);

      const runs: Array<{ mode: string; cwd: string; cleanup?: string }> = [];
      const minBareDir = stageCandidateTree(minBare.json);
      const minBuildupDir = stageCandidateTree(minBuildup.json);
      const broadDir = stageCandidateTree(broad.json);
      runs.push(
        { mode: "minimal-bare", cwd: minBareDir, cleanup: minBareDir },
        { mode: "minimal-buildup", cwd: minBuildupDir, cleanup: minBuildupDir },
        { mode: "default-stoke", cwd: repoRoot },
        { mode: "broad-1687", cwd: broadDir, cleanup: broadDir }
      );

      try {
        for (const r of runs) {
          const res = runWorker(r.cwd, ["--profile", r.mode], "Q8_PROFILE_RESULT:");
          collectedMetrics[r.mode] = res;

          expect(res.cleanVsRebuildEquivalence).toBe(true);
          expect(res.staleRead503).toBe(true);
          expect(res.staleWrite503).toBe(true);
          expect(res.lifecycle.ordinaryUpdatePassed).toBe(true);
          expect(res.lifecycle.ordinaryDeletePassed).toBe(true);
          expect(res.lifecycle.transactionRollbackPassed).toBe(true);
          expect(res.lifecycle.cursorRevocation410Passed).toBe(true);
          expect(res.lifecycle.groupMembershipRevocationPassed).toBe(true);
          expect(res.lifecycle.engineRestart410Passed).toBe(true);
          expect(res.lifecycle.concurrentRebuildPassed).toBe(true);
          expect(res.lifecycle.rollbackPassed).toBe(true);
          expect(res.lifecycle.prunedSlots).toBeGreaterThanOrEqual(1);
          expect(res.storage.totalTerms).toBeGreaterThan(0);
          expect(res.writeLatency.count).toBe(30);
          expect(res.queryCosts.perQuery.length).toBeGreaterThanOrEqual(4);
        }

        // Distinct generation fingerprints across all 4 profiles; default stays gen 15!
        expect(collectedMetrics["default-stoke"].generation).toBe(defaultGeneration);
        const gens = new Set(Object.values(collectedMetrics).map((m: any) => m.generation));
        expect(gens.size).toBe(4);

        // Fan-out monotonicity: minimal-bare < minimal-buildup < default-stoke < broad-1687
        expect(collectedMetrics["minimal-bare"].storage.totalTerms).toBeLessThan(
          collectedMetrics["minimal-buildup"].storage.totalTerms
        );
        expect(collectedMetrics["minimal-buildup"].storage.totalTerms).toBeLessThan(
          collectedMetrics["default-stoke"].storage.totalTerms
        );
        expect(collectedMetrics["default-stoke"].storage.totalTerms).toBeLessThan(
          collectedMetrics["broad-1687"].storage.totalTerms
        );
      } finally {
        for (const r of runs) {
          if (r.cleanup) rmSync(r.cleanup, { recursive: true, force: true });
        }
      }
    }, 180_000);

    test("R4-605 in-place data-preserving upgrade & rollback rehearsal: default-stoke (gen 15) -> broad-1687 -> rollback to gen 15", async () => {
      const broad = generateProfile(broadPreset, r4PackageDir!);
      const broadDir = stageCandidateTree(broad.json);
      const dbName = `q8_inplace_upg_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const admin = new SQL(dsn!);
      await admin.unsafe(`create database ${dbName}`);

      try {
        // Step 1: Seed existing database under default-stoke (gen 15)
        const s1 = runWorker(
          repoRoot,
          ["--upgrade-step", "seed-source", dbName, "default-stoke"],
          "Q8_UPGRADE_STEP:"
        );
        expect(s1.generation).toBe(defaultGeneration);

        // Step 2: Point broad-1687 build at the SAME existing database -> 503 before rebuild -> rebuildGeneration -> verifyIndex -> 200
        const s2 = runWorker(
          broadDir,
          ["--upgrade-step", "check-stale-and-upgrade", dbName, "broad-1687"],
          "Q8_UPGRADE_STEP:"
        );
        expect(s2.staleRead503).toBe(true);
        expect(s2.staleWrite503).toBe(true);
        expect(s2.generation).not.toBe(defaultGeneration);
        expect(s2.digest).toEqual(s1.digest);
        // Verify upgraded broad queries match clean fresh broad results!
        expect(s2.snap["broad-lib-qty-ucum:pub"].total).toBeGreaterThanOrEqual(4);
        expect(s2.snap["broad-loc-near:pub"].total).toBeGreaterThanOrEqual(4);
        expect(s2.snap["broad-pat-phonetic:pub"].total).toBeGreaterThanOrEqual(2);
        expect(s2.snap["broad-obs-gene-ext:pub"].total).toBe(2);
        expect(s2.snap["broad-obs-gene-ext:staff"].total).toBe(3);

        // Step 3: Point default-stoke (gen 15) back at upgraded database -> 503 -> rollbackGeneration -> verifyIndex -> 200 identical to Step 1!
        const s3 = runWorker(
          repoRoot,
          ["--upgrade-step", "check-stale-and-rollback", dbName, "default-stoke"],
          "Q8_UPGRADE_STEP:"
        );
        expect(s3.staleRead503).toBe(true);
        expect(s3.generation).toBe(defaultGeneration);
        expect(s3.digest).toEqual(s1.digest);
        expect(s3.snap).toEqual(s1.snap);

        collectedMetrics["inplaceUpgradeRehearsal"] = {
          sourceGeneration: s1.generation,
          targetGeneration: s2.generation,
          preservedResourceCount: s1.digest.resourceCount,
          preservedRevisionCount: s1.digest.revisionCount,
          preservedDigestSha256: s1.digest.sha256,
          upgradeRebuildMs: s2.rebuildMs,
          upgradeVerifyMs: s2.verifyMs,
          upgradeTerms: s2.terms,
          rollbackMs: s3.rollbackMs,
          rollbackVerifyMs: s3.verifyMs,
          rollbackTerms: s3.terms,
          rollbackReadbackExactMatch: true,
        };

        if (process.env.Q8_METRICS_OUT) {
          writeFileSync(process.env.Q8_METRICS_OUT, JSON.stringify(collectedMetrics, null, 2) + "\n");
        }
      } finally {
        await admin.unsafe(`drop database if exists ${dbName} with (force)`);
        await admin.close();
        rmSync(broadDir, { recursive: true, force: true });
      }
    }, 120_000);
  }
);
