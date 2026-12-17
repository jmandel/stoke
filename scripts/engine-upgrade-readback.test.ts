import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { format, queueFormat, queueTables, tables } from "../src/engine/archive/streams";
import { digestUrl } from "../src/engine/blobs/pointer";
import { release5 } from "../src/engine/generations/release5";
import { generation } from "../src/engine/metadata";
import { finish } from "../src/engine/recovery/manifest";
import { verifyCatchUpCopy, verifyUpgradeReadback } from "./engine-upgrade-readback";

const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
async function fixture(root: string, queued = false) {
  const copy = join(root, "roundtrip"),
    source = join(root, "old"),
    log = join(root, "restore.jsonl");
  for (const dir of [source, copy]) await mkdir(join(dir, "database"), { recursive: true });
  const object = "ABC",
    digest = sha(object),
    key = "Binary/file";
  const objects = { count: 1, bytes: 3, sha256: sha(digest + " 3\n") };
  const body = JSON.stringify({
    resourceType: "Binary",
    id: "file",
    meta: { versionId: "1" },
    contentType: "text/plain",
    _data: { extension: [{ url: digestUrl, valueString: digest }] },
  });
  const recorded = "2026-01-01T00:00:00.000000Z";
  const lines: Record<string, any[]> = {
    resource: [{ key, kind: "Binary", scope: "public", current_version: 2, deleted: true }],
    revision: [
      { key, version: 1, body, recorded },
      { key, version: 2, body: null, recorded },
    ],
    receipt: [],
    outbox: [{ key, version: 2 }],
    event_consumer: queued ? [{ id: "worker", actor: "Practitioner/one", kinds: ["Binary"] }] : [],
    event_delivery: queued ? [{ consumer: "worker", key, version: 2, attempts: 1 }] : [],
  };
  const files: Record<string, any> = {};
  for (const [stream, rows] of Object.entries(lines)) {
    const text = rows.map((row) => JSON.stringify(row) + "\n").join("");
    files[stream] = { rows: rows.length, bytes: Buffer.byteLength(text), sha256: sha(text) };
    await writeFile(join(copy, "database", stream + ".ndjson"), text);
  }
  const sourceTables = queued ? [...tables, ...queueTables] : [...tables];
  const inputDb = JSON.stringify({
    format: queued ? queueFormat : format,
    generation: release5,
    files: Object.fromEntries(sourceTables.map((key) => [key, files[key]])),
  });
  await writeFile(join(source, "database/manifest.json"), inputDb);
  const definitions = JSON.stringify({ generation: release5 });
  await writeFile(join(source, "definitions.json"), definitions);
  const rootBytes = JSON.stringify({
    format: "stoke-workspace-backup-v1",
    objects,
    database: sha(inputDb),
    definitions: sha(definitions),
  });
  await writeFile(join(source, "manifest.json"), rootBytes);
  await writeFile(
    join(copy, "database/manifest.json"),
    JSON.stringify({ format: queueFormat, generation, files })
  );
  await mkdir(join(copy, "objects"));
  await writeFile(join(copy, "objects", digest), object);
  await finish(copy, objects);
  const bytes = await readFile(join(copy, "manifest.json"));
  const marker = sha(JSON.stringify(JSON.parse(bytes.toString("utf8"))));
  const stages: any[] = [
    { stage: "initialize" },
    { stage: "objects", rows: 0 },
    { stage: "import", rows: 1 },
    { stage: "outbox", rows: 1 },
    ...(queued ? queueTables.map((stage) => ({ stage, rows: 1 })) : []),
    { stage: "verify", rows: 1 },
    { stage: "space-history", rows: 0 },
    { stage: "readback", rows: 1 },
    {
      stage: "readback-done",
      rows: 1,
      index: { generation, heads: 1, terms: 0 },
      objects: 1,
      stats: { heads: "1", versions: "2", deleted: "1" },
    },
    { stage: "complete", streams: sourceTables, sha: marker },
  ];
  const save = () =>
    writeFile(
      log,
      stages.map((stage, seconds) => JSON.stringify({ ...stage, seconds }) + "\n").join("")
    );
  await save();
  return {
    copy,
    digest,
    stages,
    save,
    marker,
    bytes,
    later: (root = sha(bytes)) => verifyCatchUpCopy(source, sha(rootBytes), copy, root),
    run: (trusted = sha(rootBytes)) => verifyUpgradeReadback(source, trusted, copy, log),
  };
}

for (const queued of [false, true])
  test(
    "verify offline " +
      (queued ? "six" : "four") +
      " stream copy, archived bytes and historical objects",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "upgrade-test-"));
      try {
        const { run, bytes, marker, digest, copy } = await fixture(root, queued);
        const report = await run();
        expect(report.roundtripRootSha256).toBe(sha(bytes));
        expect(report.roundtripRootSha256).not.toBe(marker);
        expect(report.rows).toMatchObject({
          resource: 1,
          revision: 2,
          outbox: 1,
          event_delivery: queued ? 1 : 0,
        });
        expect(report).toMatchObject({ deleted: 1, versions: 2, objects: 1 });
        await expect(run("0".repeat(64))).rejects.toThrow("Source manifest checksum");
        await writeFile(join(copy, "objects", digest), "XYZ");
        await expect(run()).rejects.toThrow("Binary checksum");
        await writeFile(join(copy, "objects", digest), "ABC");
        await writeFile(join(copy, "database/outbox.ndjson"), "");
        await expect(run()).rejects.toThrow("Archive checksum");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

test("partial passes, wrong export marker and inconsistent readback totals fail before accepting the copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "upgrade-test-"));
  try {
    const { run, stages, save } = await fixture(root);
    const end = stages.pop();
    await save();
    await expect(run()).rejects.toThrow("Incomplete restore log");
    stages.push({ ...end, sha: "0".repeat(64) });
    await save();
    await expect(run()).rejects.toThrow("different copy");
    stages[stages.length - 1] = end;
    stages.at(-2).stats.deleted = "0";
    await save();
    await expect(run()).rejects.toThrow("history totals");
    stages.splice(6, 1);
    await save();
    await expect(run()).rejects.toThrow("Missing or out-of-order");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("catch-up binds the fresh export independently of the earlier restore log", async () => {
  const root = await mkdtemp(join(tmpdir(), "catch-up-copy-"));
  try {
    const { later, copy, stages, save, run } = await fixture(root, true);
    stages.pop();
    await save();
    await expect(run()).rejects.toThrow("Incomplete restore log");
    await expect(later("0".repeat(64))).rejects.toThrow("Later copy manifest checksum");
    const result = await later();
    expect(result).toMatchObject({ heads: 1, versions: 2, deleted: 1, objects: 1 });
    expect(result).not.toHaveProperty("terms");
    await writeFile(join(copy, "database/event_delivery.ndjson"), "");
    await expect(later()).rejects.toThrow("Archive checksum");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
