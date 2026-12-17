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
  const dir = mkdtempSync(join(tmpdir(), "r4-f4-broad-"));
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(repoRoot, file))) cpSync(join(repoRoot, file), join(dir, file));
  }
  const nodeModules = join(repoRoot, "node_modules");
  if (existsSync(nodeModules)) symlinkSync(nodeModules, join(dir, "node_modules"));
  writeFileSync(join(dir, "src/engine/metadata/r4.json"), r4JsonContent);
  cpSync(
    join(repoRoot, "scripts/engine-broad-regression-fixture.ts"),
    join(dir, "scripts/engine-broad-regression-fixture.ts")
  );
  return dir;
}

describe.skipIf(!dsn || !r4PackageDir)(
  "F4 broad-profile independent regression verification (generateProfile)",
  () => {
    test("actual generateProfile(broadPreset) passes Location.near prototype-unit & cast-guard regressions, typed extensions, Range, quantities, 10-hop chains & stale-503", () => {
      const { json, resolved } = generateProfile(broadPreset, r4PackageDir!);
      expect(resolved.selected.has("Location.near")).toBe(true);
      const dir = stageCandidateTree(json);
      try {
        const proc = Bun.spawnSync(
          [process.execPath, "scripts/engine-broad-regression-fixture.ts"],
          { cwd: dir, env: process.env }
        );
        if (proc.exitCode !== 0) {
          throw Error(
            `F4 broad regression fixture failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`
          );
        }
        expect(proc.stdout.toString().trim()).toMatch(/^BROAD_REGRESSION_OK:[0-9a-f]{64}$/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  }
);
