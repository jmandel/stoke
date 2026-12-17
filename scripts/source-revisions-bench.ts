// Time recovered Confluence bodies from a frozen, privately prepared release.
// No server, publication, generated FHIR input or on-disk converted output.
// Resolve no external references. This measures just the shared converter.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { revisionDocument } from "./source-revisions";

type Page = { id: number; space_key: string; version_number: number };
type Job = Page & { versions: number; compressedBytes: number };
type Row = { version: number; data: Uint8Array };
type Partition = { file: string; jobs: Job[] };

function inventory(dir: string, file: string) {
  const pages: Page[] = JSON.parse(readFileSync(join(dir, "pages.json"), "utf8"));
  const byId = new Map(pages.map(page => [page.id, page]));
  if (byId.size !== pages.length) throw Error("Duplicate page in release inventory");
  const db = new Database(file, { readonly: true });
  try {
    const jobs: Job[] = [];
    const query = db.query<{ page: number; versions: number; compressedBytes: number }, []>(
      "SELECT page, count(*) versions, sum(length(data)) compressedBytes FROM revisions WHERE status=200 GROUP BY page"
    );
    for (const { page, versions, compressedBytes } of query.iterate()) {
      const current = byId.get(page);
      if (!current) throw Error("History outside release inventory");
      jobs.push({ ...current, versions, compressedBytes });
    }
    if (!jobs.length) throw Error("No recovered revisions");
    return jobs;
  } finally {
    db.close();
  }
}

function convertPartition({ file, jobs }: Partition) {
  const start = performance.now();
  const db = new Database(file, { readonly: true });
  const hashes: [number, string][] = [];
  let versions = 0, inputBytes = 0, outputBytes = 0, largestInput = 0;
  const decoder = new TextDecoder();
  try {
    const rows = db.query<Row, [number]>(
      "SELECT version,data FROM revisions WHERE page=? AND status=200 ORDER BY version"
    );
    for (const job of jobs) {
      const page = { id: job.id, space: { key: job.space_key }, version: { number: job.version_number } };
      const context = { pageId: String(job.id), spaceKey: job.space_key };
      const digest = createHash("sha256");
      let previous = 0, count = 0;
      for (const { version, data } of rows.iterate(job.id)) {
        const input = Bun.zstdDecompressSync(data);
        const source = JSON.parse(decoder.decode(input));
        if (source.version?.number !== version || version <= previous || version >= job.version_number)
          throw Error("Invalid historical version");
        previous = version;
        const line = JSON.stringify(revisionDocument(page, source, context)) + "\n";
        digest.update(line);
        inputBytes += input.length;
        largestInput = Math.max(largestInput, input.length);
        outputBytes += Buffer.byteLength(line);
        count++;
      }
      if (count !== job.versions) throw Error("History changed during conversion");
      versions += count;
      hashes.push([job.id, digest.digest("hex")]);
    }
  } finally {
    db.close();
  }
  return { versions, inputBytes, outputBytes, largestInput, hashes, ms: Math.round(performance.now() - start) };
}

function runPartition(partition: Partition) {
  return new Promise<ReturnType<typeof convertPartition>>((resolve, reject) => {
    const worker = new Worker(import.meta.filename, { workerData: partition });
    let result: ReturnType<typeof convertPartition> | undefined;
    worker.once("message", value => { result = value; });
    worker.once("error", () => reject(Error("History worker failed")));
    worker.once("exit", code => {
      if (code === 0 && result) resolve(result);
      else reject(Error("History worker failed"));
    });
  });
}

export async function benchmarkHistory(dir: string, workers: number) {
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 32) throw Error("Expected 1 to 32 workers");
  const start = performance.now();
  const file = join(dir, "history.db");
  const jobs = inventory(dir, file);
  const partitions = Array.from({ length: Math.min(workers, jobs.length) }, () => ({ jobs: [] as Job[], weight: 0 }));
  // Keep a page together. Charge 1 KiB per row for decompression, JSON and FHIR overhead.
  const weight = (job: Job) => job.compressedBytes + 1024 * job.versions;
  for (const job of jobs.sort((a, b) => weight(b) - weight(a) || a.id - b.id)) {
    const lightest = partitions.reduce((a, b) => a.weight <= b.weight ? a : b);
    lightest.jobs.push(job);
    lightest.weight += weight(job);
  }
  const inventoryMs = Math.round(performance.now() - start);
  // Wait for every reader to close SQLite before propagating any failure.
  const statuses = await Promise.allSettled(partitions.map(({ jobs }) =>
    runPartition({ file, jobs: jobs.sort((a, b) => a.id - b.id) })
  ));
  const results = statuses.map(status => {
    if (status.status === "rejected") throw status.reason;
    return status.value;
  });
  const hashes = results.flatMap(r => r.hashes).sort(([a], [b]) => a - b);
  if (hashes.length !== jobs.length || jobs.sort((a, b) => a.id - b.id).some((job, i) => job.id !== hashes[i][0]))
    throw Error("Incomplete history result");
  return {
    pages: jobs.length, versions: results.reduce((n, r) => n + r.versions, 0),
    inputBytes: results.reduce((n, r) => n + r.inputBytes, 0),
    largestInput: Math.max(...results.map(r => r.largestInput)),
    outputBytes: results.reduce((n, r) => n + r.outputBytes, 0),
    sha256: createHash("sha256").update(JSON.stringify(hashes)).digest("hex"),
    workers: results.map(({ versions, inputBytes, ms }) => ({ versions, inputBytes, ms })),
    inventoryMs, totalMs: Math.round(performance.now() - start), peakKiB: process.resourceUsage().maxRSS,
  };
}

if (parentPort && workerData) {
  try {
    parentPort.postMessage(convertPartition(workerData));
  } catch {
    // Never report parser errors containing the original page.
    process.exitCode = 1;
  }
} else if (import.meta.main) {
  try {
    console.log(JSON.stringify(await benchmarkHistory(process.argv[2], Number(process.argv[3]))));
  } catch {
    console.error("History benchmark failed. Expected a frozen release directory and worker count.");
    process.exitCode = 1;
  }
}
