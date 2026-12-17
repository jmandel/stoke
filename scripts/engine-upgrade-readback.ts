// Offline only. Compare a sealed generation 5 cut with the independently
// exported generation 15 or 18 copy. Never open the restored or serving database.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { archiveLines } from "../src/engine/archive/lines";
import { format, queueFormat, queueTables, records, tables } from "../src/engine/archive/streams";
import type { Manifest } from "../src/engine/archive/streams";
import { BinaryFiles } from "../src/engine/blobs";
import { pointer } from "../src/engine/blobs/pointer";
import { release5 } from "../src/engine/generations/release5";
import { generation } from "../src/engine/metadata";
import { verify } from "../src/engine/recovery/manifest";
import { parseResource } from "../src/engine/wire";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const empty = { rows: 0, bytes: 0, sha256: sha("") };
const streams = [...tables, ...queueTables];
const release15 = "6b1a9e211929487a840bdf45c7ea99f1bec7a72dbe14bd1f40ab7ccd9ecaa5bc";

const release18 = "327c5643df6c45342e2b82a2832ddbfe1b69f959ae5c282c656cdd6efe4119d3";
// The destination manifest and every index readback must match the running build.
const target = generation;

async function manifest(dir: string, digest: string, source: boolean): Promise<Manifest> {
  const bytes = await readFile(join(dir, "database", "manifest.json"));
  assert.equal(sha(bytes), digest, "Database manifest checksum mismatch");
  const data = JSON.parse(bytes.toString("utf8"));
  assert(
    !("selection" in data) && data.generation === (source ? release5 : target),
    "Expected a full archive of the matching generation"
  );
  const four = source && data.format === format;
  assert(four || data.format === queueFormat, "Unexpected archive format");
  assert.deepEqual(
    Object.keys(data.files).sort(),
    (four ? [...tables] : [...streams]).sort(),
    "Unexpected portable streams"
  );
  return data;
}

// The pinned R106b worker logs a digest of compact JSON. Bind that marker
// to the copy but always issue a separate digest of the exact archived bytes.
async function readbackLog(
  log: string,
  heads: number,
  objects: number,
  marker: string,
  source: Manifest
) {
  const passes = new Map([["import", heads]]);
  for (const table of ["receipt", "outbox", ...queueTables] as const) {
    const rows = source.files[table]?.rows;
    if (rows) passes.set(table, rows);
  }
  const stages = [
    "initialize",
    "objects",
    ...passes.keys(),
    "verify",
    "space-history",
    "readback",
    "readback-done",
    "complete",
  ];
  passes.set("verify", heads);
  passes.set("readback", heads);
  let index = -1,
    progress = 0,
    seconds = 0,
    done;
  for await (const lines of archiveLines(log))
    for (const line of lines) {
      const row = JSON.parse(line);
      const stage = stages.indexOf(row.stage);
      assert(
        stage >= 0 && Number.isFinite(row.seconds) && row.seconds >= seconds,
        "Unexpected restore log record"
      );
      seconds = row.seconds;
      if (stage !== index) {
        const expected = passes.get(stages[index]);
        if (expected !== undefined) assert(progress === expected, "Incomplete restore pass");
        assert(stage === index + 1, "Missing or out-of-order restore stage");
        index = stage;
        progress = 0;
      } else assert(passes.has(row.stage), "Repeated restore stage");
      const total = passes.get(row.stage);
      if (total !== undefined) {
        assert(
          Number.isSafeInteger(row.rows) && row.rows > progress && row.rows <= total,
          "Invalid restore progress"
        );
        progress = row.rows;
      }
      if (row.stage === "readback-done") {
        assert(
          row.index?.generation === target &&
            row.rows === heads &&
            row.index.heads === heads &&
            row.objects === objects &&
            Number(row.stats?.heads) === heads &&
            Number.isSafeInteger(row.index.terms) &&
            row.index.terms >= 0,
          "Readback totals disagree"
        );
        done = row;
      }
      if (row.stage === "complete") {
        assert.equal(row.sha, marker, "Completion marker belongs to a different copy");
        assert.deepEqual(row.streams, Object.keys(source.files), "Completion stream list disagrees");
      }
    }
  assert(index === stages.length - 1 && done, "Incomplete restore log");
  return {
    seconds,
    terms: done.index.terms,
    deleted: Number(done.stats.deleted),
    versions: Number(done.stats.versions),
  };
}

export function verifyUpgradeReadback(source: string, trustedRoot: string, copy: string, log: string) {
  return readback(source, trustedRoot, copy, { log });
}

// A later export has a different root. The initial runner log cannot attest
// to it. Check both authenticated root digests and read the new bytes back.
export function verifyCatchUpCopy(source: string, trustedRoot: string, copy: string, copyDigest: string) {
  return readback(source, trustedRoot, copy, { copyDigest });
}

async function readback(
  source: string, trustedRoot: string, copy: string, evidence: { log: string } | { copyDigest: string }
) {
  assert([release15, release18].includes(generation), "Use the generation 15 or 18 build matching the copy");
  const input = await readFile(join(source, "manifest.json"));
  assert.equal(sha(input), trustedRoot, "Source manifest checksum mismatch");
  const original = JSON.parse(input.toString("utf8"));
  assert(
    original.format === "stoke-workspace-backup-v1" &&
      sha(await readFile(join(source, "definitions.json"))) === original.definitions,
    "Invalid source definition package"
  );
  const initial = await manifest(source, original.database, true);
  const bytes = await readFile(join(copy, "manifest.json"));
  if ("copyDigest" in evidence)
    assert.equal(sha(bytes), evidence.copyDigest, "Later copy manifest checksum mismatch");
  const output = await verify(copy);
  assert.deepEqual(JSON.parse(bytes.toString("utf8")), output, "Output manifest changed");
  const final = await manifest(copy, output.database, false);
  assert.deepEqual(output.objects, original.objects, "Object inventory changed");
  for (const table of streams)
    assert.deepEqual(
      final.files[table],
      initial.files[table] ?? empty,
      "Portable stream changed: " + table
    );
  const heads = initial.files.resource.rows;
  const logStats = "log" in evidence ? await readbackLog(
    evidence.log,
    heads,
    output.objects.count,
    sha(JSON.stringify(output)),
    initial
  ) : undefined;

  // Check the bytes on disk, including superseded Binary versions, instead of
  // relying solely on hashes computed by the exporter before each write.
  const files = new BinaryFiles(join(copy, "objects"));
  const inventory = createHash("sha256"),
    seen = new Set<string>();
  let objectBytes = 0,
    deleted = 0,
    versions = 0;
  for (const table of streams) {
    for await (const page of records(join(copy, "database"), table, final.files[table]!)) {
      if (table === "resource")
        for (const row of page) {
          deleted += Number(row.deleted);
          versions += row.current_version;
        }
      if (table === "revision")
        for (const row of page) {
          if (!row.key.startsWith("Binary/") || !row.body) continue;
          const binary = parseResource(row.body),
            hash = pointer(binary);
          if (!hash || seen.has(hash)) continue;
          const size = Buffer.byteLength((await files.hydrate(binary)).data, "base64");
          inventory.update(hash + " " + size + "\n");
          objectBytes += size;
          seen.add(hash);
        }
    }
  }
  assert.deepEqual(
    output.objects,
    { count: seen.size, bytes: objectBytes, sha256: inventory.digest("hex") },
    "Object readback disagrees"
  );
  assert.equal(versions, final.files.revision.rows, "Revision count disagrees with head versions");
  if (logStats)
    assert(deleted === logStats.deleted && versions === logStats.versions, "Head history totals disagree");
  return {
    sourceGeneration: release5,
    generation,
    sourceRootSha256: trustedRoot,
    roundtripRootSha256: sha(bytes),
    heads, deleted, versions,
    ...logStats,
    objects: seen.size,
    rows: Object.fromEntries(streams.map((table) => [table, final.files[table]!.rows])),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const later = args[0] === "--catch-up-copy";
  if (later) args.shift();
  const [source, trustedRoot, copy, proof] = args;
  assert(
    source && trustedRoot && copy && proof && args.length === 4,
    "Pass source directory, authenticated root digest, roundtrip directory and completed JSONL log"
  );
  const check = later ? verifyCatchUpCopy : verifyUpgradeReadback;
  console.log(JSON.stringify(await check(source, trustedRoot, copy, proof)));
}
