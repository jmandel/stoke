import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { revisionDocument } from "./source-revisions";
import { benchmarkHistory } from "./source-revisions-bench";
import { useContentFixture } from "./fixtures/content";

useContentFixture();

test("one and two workers hash the same ordered FHIR revisions, preserving gaps and excluding failed rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stoke-revisions-"));
  const db = new Database(join(dir, "history.db"));
  try {
    const pages = [42, 43, 44].map(id => ({ id, space_key: "FHIRI", version_number: 4 }));
    writeFileSync(join(dir, "pages.json"), JSON.stringify(pages));
    db.exec("CREATE TABLE revisions(page integer,version integer,status integer,data blob)");
    const expected = pages.map(({ id }) => {
      const digest = createHash("sha256");
      db.run("INSERT INTO revisions VALUES (?,2,404,null)", [id]);
      for (const number of id === 42 ? [1, 3] : [1]) {
        const version = { number, when: "2026-01-01T00:00:00Z", by: { displayName: "a@example.org" } };
        const source = { id, space: "FHIRI", version, title: "Test", body: { value: "<h2>Notes</h2><p>Passcode: test</p>" } };
        db.run("INSERT INTO revisions VALUES (?,?,200,?)", [id, number, Bun.zstdCompressSync(Buffer.from(JSON.stringify(source)))]);
        const doc = revisionDocument({ id, space: { key: "FHIRI" }, version: { number: 4 } }, source, {});
        digest.update(JSON.stringify(doc) + "\n");
      }
      return [id, digest.digest("hex")];
    });
    const sha256 = createHash("sha256").update(JSON.stringify(expected)).digest("hex");
    for (const workers of [1, 2]) {
      const result = await benchmarkHistory(dir, workers);
      expect(result).toMatchObject({ pages: 3, versions: 4, sha256 });
      expect(result.workers).toHaveLength(workers);
    }
    db.exec("UPDATE revisions SET version=4 WHERE version=3");
    await expect(benchmarkHistory(dir, 2)).rejects.toThrow("History worker failed");
    db.exec("UPDATE revisions SET page=45 WHERE version=4");
    await expect(benchmarkHistory(dir, 1)).rejects.toThrow("outside release inventory");
  } finally {
    db.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
