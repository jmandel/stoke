import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { load } from "./deck";
import { packets } from "./review";

test("review packets retain every group and hide timing, arm identity and raw scores", () => {
  const dir = mkdtempSync(tmpdir() + "/review-");
  try {
    const { digest, inputs } = load("development");
    const rows = inputs.map(({ id }) => ({
      id,
      ms: 12,
      failed: [],
      groups: ["pages", "issues"].map((kind) => ({
        kind,
        more: true,
        hits: [{ title: "title", to: "/x", context: "ctx", score: 1.7 }],
      })),
    }));
    function run(arm: string, stamp: string, n = rows.length) {
      const path = dir + "/" + arm;
      const manifest = {
        arm,
        split: "development",
        digest,
        counts: [],
        state: { stamp },
        now: "fixed",
      };
      writeFileSync(
        path,
        [manifest, ...rows.slice(0, n)].map((x) => JSON.stringify(x)).join("\n")
      );
      return path;
    }
    const paths = [run("secret1", "same"), run("secret2", "same")];
    const { packet, key } = packets(paths);
    for (const entry of packet) {
      expect(key[entry.id].slice().sort()).toEqual(paths);
      for (const arm of entry.arms) {
        expect(arm.groups.map((g) => g.kind)).toEqual(["pages", "issues"]);
        expect(arm.groups[0].hits[0]).not.toHaveProperty("score");
        expect(arm).not.toHaveProperty("ms");
      }
    }
    expect(JSON.stringify(packet)).not.toContain("secret");
    expect(() => packets([...paths, run("new", "different")])).toThrow(
      "Different input"
    );
    expect(() => packets([run("short", "same", 1)])).toThrow("Incomplete");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
