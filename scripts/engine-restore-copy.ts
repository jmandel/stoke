// Offline only. Intermediate commits leave an unusable database until every
// check passes. The caller owns the new database and discards any failed build.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openSync, closeSync, readSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { archiveLines } from "../src/engine/archive/lines";
import { checked, format, queueFormat, type Manifest } from "../src/engine/archive/streams";
import { restore, verifyIndex } from "../src/engine/archive";
import { projectPage } from "../src/engine/generations/project";
import { deferCoreForeignKeys, deferProjections } from "./engine-restore-projections";
import { requireGeneration } from "../src/engine/generations";
import { foldAndAnalyze } from "../src/engine/generations/perf";
import { generation } from "../src/engine/metadata";
import { parseResource } from "../src/engine/wire";
import { indexedValues } from "../src/engine/search/text";
import { initialize } from "../src/engine/store";
import { installEvents } from "../src/engine/events";

type Block = { end: string; resource: number; revision: number; resourceHash: string; revisionHash: string };
type Slice = { from: Block; to: Block };
type Job = { url: string; dir: string; pg: string; name: string; slot: string; slices: Slice[] };
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// Boundaries only at complete histories. Validate byte counts and digests
// while finding ranges, then let each worker parse only its assigned rows.
async function split(dir: string, pin: string, count: number) {
  const bytes = readFileSync(join(dir, "manifest.json"));
  assert.equal(hash(bytes), pin);
  const m: Manifest = JSON.parse(bytes.toString());
  assert([format, queueFormat].includes(m.format) && m.generation === generation);
  const blocks: Block[] = [];
  for (const file of ["resource", "revision", "receipt", "outbox", "event_consumer", "event_delivery"] as const) {
    if (m.format === format && file.startsWith("event_")) continue;
    const detail = m.files[file]!;
    const digest = createHash("sha256");
    // Bind the second read by each worker to the actual ranges seen in
    // the manifest-verified pass, even if an input file is replaced.
    let block = createHash("sha256");
    function finish() {
      const value = block.digest("hex");
      block = createHash("sha256");
      return value;
    }
    let length = 0,
      rows = 0,
      index = 0,
      last = "";
    for await (const page of archiveLines(join(dir, file + ".ndjson"), (b) => digest.update(b))) {
      for (const line of page) {
        assert(file === "revision" || file === "resource", "Only clean archives with empty queues are eligible");
        const key = /^\{"key":"([A-Za-z0-9.\/-]+)"/.exec(line)?.[1];
        assert(key && (file === "resource" ? key > last : key >= last), "Expected ordered native archive");
        length += Buffer.byteLength(line) + 1;
        rows++;
        last = key;
        if (file === "resource") {
          block.update(line).update("\n");
          if (rows % 256 === 0)
            blocks.push({ end: key, resource: length, revision: 0, resourceHash: finish(), revisionHash: "" });
        } else {
          while (blocks[index] && blocks[index]!.end < key) blocks[index++]!.revisionHash = finish();
          block.update(line).update("\n");
          assert(index < blocks.length, "Revision outside resource ranges");
          blocks[index]!.revision = length;
        }
      }
    }
    if (file === "resource" && rows % 256)
      blocks.push({ end: last, resource: length, revision: 0, resourceHash: finish(), revisionHash: "" });
    if (file === "revision" && rows) blocks[index]!.revisionHash = finish();
    assert.deepEqual({ bytes: length, rows, sha256: digest.digest("hex") }, detail);
  }
  const jobs: Slice[][] = Array.from({ length: count }, () => []);
  let from: Block = { end: "", resource: 0, revision: 0, resourceHash: "", revisionHash: "" };
  for (const [i, to] of blocks.entries()) {
    assert(to.revision > from.revision);
    jobs[i % count]!.push({ from, to });
    from = to;
  }
  return { jobs, manifest: m };
}

function read(fd: number, start: number, end: number, expected: string) {
  const buf = Buffer.allocUnsafe(end - start);
  for (let at = 0; at < buf.length;) {
    const n = readSync(fd, buf, at, buf.length - at, start + at);
    assert(n > 0, "Short read");
    at += n;
  }
  assert.equal(hash(buf), expected, "Archive changed during import");
  return buf.toString("utf8", 0, buf.length - 1).split("\n");
}

const esc = (v: string | undefined | null) =>
  v == null
    ? "\\N"
    : v.replaceAll("\\", "\\\\").replaceAll("\t", "\\t").replaceAll("\n", "\\n").replaceAll("\r", "\\r");

async function worker({ dir, pg, name, slot, slices }: Job) {
  const resource = openSync(join(dir, "resource.ndjson"), "r");
  const revision = openSync(join(dir, "revision.ndjson"), "r");
  const p = Bun.spawn(
    ["docker", "exec", "-i", pg, "psql", "-U", "postgres", "-Xq", "-v", "ON_ERROR_STOP=1", "-d", name],
    { stdin: "pipe", stdout: "ignore", stderr: "ignore" },
  );
  const write = async (chunk: string) => {
    p.stdin.write(chunk);
    await p.stdin.flush();
  };
  try {
    // A failed load is discarded. Let the loader group WAL flushes, then
    // synchronously commit the final index after all writers have exited.
    await write("set synchronous_commit=off;\n");
    let sent = 0;
    for (const { from, to } of slices) {
      const keys = new Map<string, { scope: string; current_version: number; deleted: boolean }>();
      let owners = "",
        history = "",
        terms = "";
      for (const raw of read(resource, from.resource, to.resource, to.resourceHash)) {
        const r = checked("resource", JSON.parse(raw))!;
        assert(r.key && r.scope && r.current_version && r.deleted !== undefined);
        keys.set(r.key, { scope: r.scope, current_version: r.current_version, deleted: r.deleted });
        owners += [r.key, r.kind, esc(r.scope), r.current_version, r.deleted].join("\t") + "\n";
      }
      for (const raw of read(revision, from.revision, to.revision, to.revisionHash)) {
        const r = checked("revision", JSON.parse(raw))!;
        assert(r.key);
        const owner = keys.get(r.key);
        assert(owner && r.version <= owner.current_version, "Invalid revision owner or version");
        const scope = esc(owner.scope);
        history += [r.key, scope, r.version, esc(r.body), r.recorded].join("\t") + "\n";
        if (r.version !== owner.current_version) continue;
        assert.equal(owner.deleted, r.body === null);
        if (r.body === null) continue;
        let ordinal = 0;
        for (const t of indexedValues(parseResource(r.body))) {
          terms +=
            [slot, r.key, scope, ordinal++, esc(t.code), esc(t.value), esc(t.system), t.occurrence ?? "\\N"].join(
              "\t",
            ) + "\n";
        }
      }
      // Bounded transactions keep deferred trigger memory proportional
      // to a single block. No partial DB is ever eligible for promotion.
      await write(
        "begin;\ncopy resource(key,kind,scope,current_version,deleted) from stdin;\n" +
          owners +
          "\\.\ncopy revision(key,scope,version,body,recorded) from stdin;\n" +
          history +
          "\\.\ncopy indexed_term(slot,key,scope,ordinal,code,value,system,occurrence) from stdin;\n" +
          terms +
          "\\.\ncommit;\n",
      );
      sent += keys.size;
      if (sent >= 4096) {
        parentPort!.postMessage({ sent });
        sent = 0;
      }
    }
    if (sent) parentPort!.postMessage({ sent });
  } finally {
    closeSync(resource);
    closeSync(revision);
    await p.stdin.end();
    assert.equal(await p.exited, 0, "COPY worker failed");
  }
}

// Only for an offline, quiescent candidate. Read the just-written data
// independently and use the same projection comparison as verifyIndex.
async function checkRanges({ url, slot, slices }: Job) {
  const db = new SQL(url, { max: 1 });
  try {
    const result = await db.begin(async (tx) => {
      await tx`set transaction isolation level repeatable read read only`;
      await tx`set local row_security=off`;
      let heads = 0,
        terms = 0;
      for (const { from, to } of slices) {
        const rows = await tx`select r.key,r.scope,r.current_version as version,r.deleted,v.body
          from resource r join revision v on v.key=r.key and v.version=r.current_version
          where r.key > ${from.end} and r.key <= ${to.end} order by r.key`;
        assert(rows.length);
        terms += await projectPage(tx, slot, rows, "verify");
        heads += rows.length;
      }
      return { heads, terms };
    });
    parentPort!.postMessage(result);
  } finally {
    await db.close();
  }
}

async function parallel(
  jobs: Slice[][],
  opts: Omit<Job, "slices">,
  verify: boolean,
  onSent?: (count: number) => void,
) {
  let heads = 0,
    terms = 0;
  await Promise.all(
    jobs
      .filter((slices) => slices.length)
      .map(
        (slices) =>
          new Promise<void>((resolve, reject) => {
            const w = new Worker(import.meta.filename, { workerData: { ...opts, slices, verify } });
            let reported = !verify;
            w.on("message", (data) => {
              if (data.sent !== undefined) {
                onSent?.(data.sent);
                return;
              }
              heads += data.heads;
              terms += data.terms;
              reported = true;
            });
            w.once("error", reject);
            w.once("exit", (code) => (code === 0 && reported ? resolve() : reject(Error("Worker stopped"))));
          }),
      ),
  );
  return { generation, heads, terms };
}

// Called immediately after initialize/installEvents, with no application connected.
export async function loadCleanArchive(
  db: SQL,
  url: URL,
  pg: string,
  dir: string,
  pin: string,
  count: number,
  mode: "copy" | "bulk" | "parallel" = "parallel",
  progress: (stage: string, n: number) => void = () => {},
) {
  const begin = performance.now();
  const name = url.pathname.slice(1);
  assert(Number.isInteger(count) && count >= 1 && count <= 8);
  assert(
    url.hostname === "127.0.0.1" && /^(candidate|journey_[a-f0-9]{32})$/.test(name) && /^[a-f0-9]{64}$/.test(pg),
  );
  assert.equal(execFileSync("docker", ["port", pg, "5432/tcp"], { encoding: "utf8" }).trim(), url.host);
  await requireGeneration(db);
  const { jobs, manifest } = await split(dir, pin, count);
  const [{ active: slot }] = await db`select active from index_state where current_database()=${name}`;
  const finish = mode !== "copy" ? await db.begin(deferProjections) : null;
  const validate = mode === "parallel" ? await db.begin(deferCoreForeignKeys) : null;
  await db`drop index public.exact_term`;
  const ready = performance.now();
  const opts = { pg, name, dir, slot, url: url.href };
  let sent = 0,
    reported = 0;
  progress("copy-sent", 0);
  await parallel(jobs, opts, false, (n) => {
    sent += n;
    if (sent - reported >= 32768) {
      progress("copy-sent", sent);
      reported = sent;
    }
  });
  progress("copy-committed", manifest.files.resource.rows);
  const written = performance.now();
  progress("constraints", manifest.files.revision.rows);
  await db`analyze resource,revision,index_head,indexed_term`;
  if (validate) await db.begin((tx) => validate(tx));
  const validated = performance.now();
  if (finish) progress("listings", manifest.files.resource.rows);
  const projectionMs = finish ? await db.begin((tx) => finish(tx)) : null;
  const built = performance.now();
  progress("index-and-verify", manifest.files.resource.rows);
  // Building a B-tree and checking term contents are both readers. All
  // writes and trigger changes must be finished before this point.
  const createIndex = async () => {
    await db.begin(async (tx) => {
      await tx`set local synchronous_commit=on`;
      await tx`create index exact_term on indexed_term (slot,code,folded_digest,key)`;
    });
    return Math.round(performance.now() - built);
  };
  const [indexMs, index] = await Promise.all([
    createIndex(),
    validate ? parallel(jobs, opts, true) : verifyIndex(db),
  ]);
  const [counts] = await db`select (select count(*)::int from resource) as heads,
    (select count(*)::int from revision) as versions,
    (select count(*)::int from index_head) as projected,
    (select count(*)::int from indexed_term) as terms`;
  assert(counts.heads === index.heads && counts.projected === index.heads && counts.terms === index.terms);
  assert.equal(index.heads, manifest.files.resource.rows);
  assert.equal(counts.versions, manifest.files.revision.rows);
  await foldAndAnalyze(db);
  const done = performance.now();
  return {
    manifest,
    index,
    timing: {
      mode,
      count,
      splitMs: Math.round(ready - begin),
      copyMs: Math.round(written - ready),
      validateMs: Math.round(validated - written),
      projectionMs,
      buildMs: Math.round(built - written),
      indexMs,
      indexAndVerifyMs: Math.round(done - built),
      elapsedMs: Math.round(done - begin),
    },
  };
}

async function run() {
  const [dir, pin, n, mode] = process.argv.slice(2);
  const count = Number(n);
  assert(dir && pin && Number.isInteger(count) && count >= 1 && count <= 8);
  assert(mode === "copy" || mode === "bulk" || mode === "parallel");
  const pg = process.env.STOKE_COPY_CONTAINER!;
  const url = new URL(process.env.ENGINE_TEST_DB!);
  assert(url.hostname === "127.0.0.1" && url.pathname === "/postgres" && /^[a-f0-9]{64}$/.test(pg));
  const owner = new SQL(url.href);
  const open = async (name: string) => {
    await owner.unsafe("create database " + name + " template template0");
    const db = new SQL(new URL("/" + name, url).href, { max: 1, idleTimeout: 0 });
    await initialize(db);
    await installEvents(db);
    return db;
  };
  const ref = await open("reference");
  const name = "candidate";
  const db = await open(name);
  try {
    const start = performance.now();
    const reference = await restore(ref, dir, pin, undefined, undefined, "bulk-exact");
    const begin = performance.now();
    console.log(JSON.stringify({ referenceMs: Math.round(begin - start), ...reference.index }));
    const trial = await loadCleanArchive(db, new URL("/candidate", url), pg, dir, pin, count, mode);
    assert.deepEqual(trial.index, reference.index);
    console.log(JSON.stringify({ ...trial.timing, ...trial.index }));
  } finally {
    await Promise.all([ref.close(), db.close(), owner.close()]);
  }
}

if (!isMainThread) await (workerData.verify ? checkRanges(workerData) : worker(workerData));
else if (import.meta.main) await run();
