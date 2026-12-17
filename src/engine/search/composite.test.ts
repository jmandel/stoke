import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { generate } from "../metadata/generate";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generation } from "../metadata";
import inventory from "../metadata/inventory.json";

const dsn = process.env.ENGINE_TEST_DB;
const repoRoot = resolve(import.meta.dir, "../../..");
const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), "hobby/.agent-scratch/neon/r4/package"),
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

function collectAllDeferredNonQuantityCompositePairs(): { pairs: string[]; compositeCount: number } {
  if (!r4PackageDir) throw Error("HL7 R4.0.1 package cache not found");
  const byUrl = new Map<string, { code: string; type: string }>();
  for (const file of readdirSync(r4PackageDir)
    .filter((f) => /^SearchParameter-.*\.json$/.test(f))
    .sort()) {
    const sp = JSON.parse(readFileSync(join(r4PackageDir, file), "utf8"));
    if (sp.version === "4.0.1" && sp.url) byUrl.set(sp.url, { code: sp.code, type: sp.type });
  }
  const pairs = new Set<string>();
  let compositeCount = 0;
  for (const def of inventory.definitions as Array<{
    code: string;
    type: string;
    component?: Array<{ definition: string; expression: string }>;
    bases: Record<string, string>;
  }>) {
    if (def.type !== "composite") continue;
    if (def.component?.some((c) => byUrl.get(c.definition)?.type === "quantity")) continue;
    for (const [base, status] of Object.entries(def.bases)) {
      if (status !== "deferred") continue;
      compositeCount++;
      pairs.add(`${base}.${def.code}`);
      for (const comp of def.component ?? []) {
        const target = byUrl.get(comp.definition);
        if (!target) throw Error("Missing component definition " + comp.definition);
        pairs.add(`${base}.${target.code}`);
      }
    }
  }
  return { pairs: [...pairs].sort(), compositeCount };
}

function buildCandidateR4Json(pairs: readonly string[]): string {
  if (!r4PackageDir) throw Error("HL7 R4.0.1 package cache not found");
  return generate(r4PackageDir, pairs);
}

function stageCandidateTree(r4JsonContent: string): string {
  const dir = mkdtempSync(join(tmpdir(), "r149-composites-"));
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(repoRoot, file))) cpSync(join(repoRoot, file), join(dir, file));
  }
  const nodeModules = join(repoRoot, "node_modules");
  if (existsSync(nodeModules)) symlinkSync(nodeModules, join(dir, "node_modules"));
  writeFileSync(join(dir, "src/engine/metadata/r4.json"), r4JsonContent);
  return dir;
}

describe("R149 non-quantity generalized composites (default invariance)", () => {
  test("classifies installed, deferred and blocked composite searches", () => {
    const counts: Record<string, number> = {};
    for (const def of inventory.definitions as Array<{
      code: string;
      type: string;
      bases: Record<string, string>;
    }>) {
      if (def.type !== "composite") continue;
      for (const status of Object.values(def.bases)) {
        counts[status] = (counts[status] ?? 0) + 1;
      }
    }
    expect(counts).toEqual({
      installed: 1,
      deferred: 70,
      "blocked:swapped-component-definitions": 1,
    });
  });

  test.skipIf(!r4PackageDir)(
    "fails fast when a candidate r4.json enables a composite without its referenced component definitions",
    () => {
      const badJson = buildCandidateR4Json(["Observation.code-value-concept"]);
      const dir = stageCandidateTree(badJson);
      try {
        const proc = Bun.spawnSync(["bun", "-e", 'import "./src/engine/metadata";'], {
          cwd: dir,
          env: process.env,
        });
        expect(proc.exitCode).not.toBe(0);
        expect(proc.stderr.toString("utf8")).toMatch(/missing or unsupported/i);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

describe.skipIf(!dsn || !r4PackageDir)(
  "Q5a all 38 deferred non-quantity composite families (candidate r4.json PG16 integration)",
  () => {
    test("end-to-end PG16: all 38/38 deferred non-quantity composites + Group/Composition/DocumentReference, writes, rebuildGeneration, pagination, EXPLAIN single-join, and RLS", () => {
      const { pairs, compositeCount } = collectAllDeferredNonQuantityCompositePairs();
      expect(compositeCount).toBe(38);
      const candidateJson = buildCandidateR4Json(pairs);
      const dir = stageCandidateTree(candidateJson);
      try {
        const script = "scripts/engine-composite-fixture.ts";
        cpSync(join(repoRoot, script), join(dir, script));
        const proc = Bun.spawnSync([process.execPath, script, generation], {
          cwd: dir,
          env: process.env,
        });
        if (proc.exitCode !== 0) {
          throw Error(
            `Candidate PG16 verification failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString("utf8")}\nSTDERR:\n${proc.stderr.toString("utf8")}`
          );
        }
        expect(proc.stdout.toString("utf8").trim()).toBe("CANDIDATE_OK");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
);
