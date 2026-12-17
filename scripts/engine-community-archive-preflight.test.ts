import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, appendFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { release5 } from "../src/engine/generations/release5";
import { generation } from "../src/engine/metadata";
import { compareArchive } from "./engine-community-archive-preflight";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
async function fixture(
  check: (root: string, sha: string) => Promise<void>,
  alter?: (heads: any[], revisions: any[]) => void,
  engine = release5,
) {
  const root = await mkdtemp(join(tmpdir(), "placement-cut-"));
  try {
    const dir = join(root, "database");
    await mkdir(dir);
    const resource = Array.from({ length: 65 }, (_, i) => ({
      key: "Practitioner/p" + String(i).padStart(2, "0"), kind: "Practitioner",
      current_version: i === 63 ? 2 : 1, deleted: i === 63, scope: i === 63 ? "private" : "public",
    }));
    const revision = resource.flatMap(({ key, current_version }) =>
      Array.from({ length: current_version }, (_, i) => ({
        key, version: i + 1, recorded: "2026-01-01T00:00:00.000000Z",
        body: i ? null : JSON.stringify({ resourceType: "Practitioner", id: key.split("/")[1],
          meta: { versionId: "1" }, name: [{ text: "A\u2028B" }] }),
      })));
    alter?.(resource, revision);
    const files: Record<string, unknown> = {};
    for (const [table, rows] of Object.entries({ resource, revision, receipt: [], outbox: [] })) {
      const text = rows.map(row => JSON.stringify(row) + "\n").join("");
      files[table] = { bytes: Buffer.byteLength(text), sha256: hash(text), rows: rows.length };
      await writeFile(join(dir, table + ".ndjson"), text);
    }
    const db = JSON.stringify({ format: "stoke-engine-v1", generation: engine, files });
    const definitions = JSON.stringify({ generation: engine });
    const cut = JSON.stringify({ format: "stoke-workspace-backup-v1", database: hash(db), definitions: hash(definitions) });
    await writeFile(join(dir, "manifest.json"), db);
    await writeFile(join(root, "definitions.json"), definitions);
    await writeFile(join(root, "manifest.json"), cut);
    await check(root, hash(cut));
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

for (const engine of [release5, generation]) test("streams a scoped tombstone across batches on " + engine.slice(0, 8), () =>
  fixture(async (root, sha) => {
    const rows: any[] = [];
    expect(await compareArchive(root, sha, r => rows.push(r))).toEqual({ heads: 65, revisions: 66 });
    expect(rows[63].body).toContain("\u2028");
    expect(rows[64]).toEqual({ key: "Practitioner/p63", scope: "private", current_version: 2, version: 2, deleted: true, body: null });
    expect(rows[65].key).toBe("Practitioner/p64");
  }, undefined, engine));

for (const table of ["resource", "revision"]) test("rejects untrusted or truncated " + table, () =>
  fixture(async (root, sha) => {
    await expect(compareArchive(root, hash("wrong"), () => {})).rejects.toThrow(/checksum/);
    await appendFile(join(root, "database", table + ".ndjson"), "{");
    await expect(compareArchive(root, sha, () => {})).rejects.toThrow(/Incomplete/);
  }));

test("even sealed cuts require complete ordered chains and consistent tombstones", async () => {
  for (const alter of [
    (heads: any[]) => { heads[63].deleted = false; },
    (heads: any[]) => { heads.push(heads[64]); },
    (_: any[], revisions: any[]) => { revisions.splice(63, 1); },
    (_: any[], revisions: any[]) => { revisions.push(revisions[64]); },
    (_: any[], revisions: any[]) => { revisions.pop(); },
    (heads: any[], revisions: any[]) => { heads.reverse(); revisions.reverse(); },
  ]) {
    await fixture(async (root, sha) => {
      await expect(compareArchive(root, sha, () => {})).rejects.toThrow();
    }, alter);
  }
});
