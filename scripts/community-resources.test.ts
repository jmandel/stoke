import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { records } from "./community-resources";

test("snapshot reader preserves UTF-8 across chunks and the final unterminated row", () => {
  const root = mkdtempSync(join(tmpdir(), "stoke-stream-"));
  try {
    const path = join(root, "snapshot.ndjson");
    const line = JSON.stringify("a".repeat(1024 * 1024 - 2) + "界");
    writeFileSync(path, line + '\n{"n":2}', { mode: 0o600 });
    const rows = [...records(path)];
    expect(rows.length).toBe(2);
    expect(JSON.stringify(rows[0]) === line).toBe(true);
    expect(rows[1]).toEqual({ n: 2 });
    writeFileSync(path, Buffer.from([34, 0xe7, 0x95]));
    expect(() => [...records(path)]).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
