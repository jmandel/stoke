import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { adopt, checkpoint, stage } from "./community-overlays";

function example(fn: (root: string, local: string, sites: string, combined: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "stoke-decisions-"));
  try {
    for (const plan of ["sites", "reconcile"]) {
      const source = join(root, plan === "sites" ? "inputs" : "preview/inputs");
      const files = [
        "people.json",
        "public-heads.ndjson",
        "profile-practitioners.ndjson",
        "confluence-practitioners.ndjson",
        "board/leaders.fhir.json",
        "board/observations.json",
        "board/chairs.json",
        "source.db",
        "community.db",
        "issue-heads.ndjson",
        "units/inventory.json",
        "units/summary.json",
        "units/units.json",
        "units/issues.ndjson",
        "recovery/earlier.db",
        "recovery/bundles/example",
        "policy.sqlite",
        "leaders.json",
        "profile-navigation.json",
        "units/review.json",
        "declarations.json",
        ...(plan === "sites" ? ["recovery/shared-accounts.json"] : ["recovery/review.json", "recovery/expected.json"]),
      ];
      const inputs: Record<string, string> = {};
      for (const f of files) {
        const path = join(source, f);
        mkdirSync(dirname(path), { recursive: true });
        if (f === "policy.sqlite") {
          const db = new Database(path, { create: true });
          db.exec(
            "create table decisions(seq integer primary key, subject text,event text); insert into decisions values(1,'person','record')",
          );
          db.close();
        } else writeFileSync(path, f === "units/review.json" ? plan : "[]");
        inputs[f] = createHash("sha256").update(readFileSync(path)).digest("hex");
      }
      writeFileSync(join(root, plan), JSON.stringify({ plan, inputs }));
    }
    fn(root, join(root, "local/community"), join(root, "sites"), join(root, "reconcile"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("adopt verifies the working ledgers, never overwrites and selects the right reviews", () =>
  example((root, local, sites, reconcile) => {
    const original = join(root, "inputs/leaders.json");
    writeFileSync(original, "changed");
    expect(() => adopt(root, sites, reconcile, local)).toThrow("differs");
    expect(existsSync(local)).toBeFalse();
    writeFileSync(original, "[]");
    adopt(root, sites, reconcile, local);
    expect(() => adopt(root, sites, reconcile, local)).toThrow("Already adopted");
    writeFileSync(original, "changed");
    for (const plan of ["sites", "refresh", "reconcile"]) {
      const path = join(stage(root, plan, plan, local, join(root, "inputs/board")), "inputs");
      expect(existsSync(join(path, "board/leaders.fhir.json"))).toBeTrue();
      expect(lstatSync(join(path, "board")).isSymbolicLink()).toBe(plan !== "refresh");
      expect(readFileSync(join(path, "leaders.json"), "utf8")).toBe("[]");
      expect(readFileSync(join(path, "units/review.json"), "utf8")).toBe(plan === "reconcile" ? "reconcile" : "sites");
      expect(existsSync(join(path, "recovery/shared-accounts.json"))).toBe(plan !== "reconcile");
      expect(existsSync(join(path, "source.db"))).toBe(plan === "refresh");
    }
    writeFileSync(join(local, "inputs/leaders.json"), "drift");
    expect(() => stage(root, "drift", "sites", local)).toThrow("differs");
  }));

test("checkpoint appends corrections and rejects historical changes", () =>
  example((root, local, sites, reconcile) => {
    adopt(root, sites, reconcile, local);
    const ledger = join(root, "copy.sqlite");
    copyFileSync(join(local, "inputs/policy.sqlite"), ledger);
    const edit = (sql: string) => {
      const db = new Database(ledger);
      db.exec(sql);
      db.close();
    };
    edit("insert into decisions values(2,'person','reopen')");
    expect(checkpoint(local, local + "-v2", ledger).added).toBe(1);
    edit("update decisions set event='replacement' where seq=1");
    expect(() => checkpoint(local, local + "-v3", ledger)).toThrow("Prior review history");
    expect(existsSync(local + "-v3")).toBeFalse();
  }));
