import { extract } from "../src/engine/analytics";
import { SQL } from "bun";
import { strict as assert } from "node:assert";
import { seed, Engine, initialize } from "../src/engine/store";
import { backup, restore, verifyIndex } from "../src/engine/archive";
import { rebuildGeneration } from "../src/engine/generations";
import { transaction } from "../src/engine/commit";
import { records } from "../src/engine/oracle";

const mode = process.argv[2];
const n = mode === "full" ? 1000 : 20;
const issues = 55 * n,
  pages = 47 * n;
const url = new URL(process.env.SCALE_URL!);
assert.equal(url.hostname, "127.0.0.1");
assert.match(mode, /^(smoke|full)$/);
const admin = new SQL(url.href, { max: 1 });
const summary: Record<string, unknown> = { mode, issues, pages, storage: process.env.SCALE_STORAGE };
const archive = process.env.TMPDIR + "/snapshot";
const access = { actor: "anonymous", scopes: ["public"], epoch: "1" };
const template = records.find((r) => r.resource.id === "brief")!.resource;
const ref = (reference: string) => ({ reference });
function generate(task: boolean, i: number) {
  const date = new Date(Date.UTC(2020, 0, 1, 0, i * 37)).toISOString();
  const group = ref("Group/g" + (i % 50));
  const person = ref("Practitioner/p" + (i % 128));
  const meta = { lastUpdated: date };
  if (task)
    return {
      ...template,
      id: "issue-" + i,
      authoredOn: date,
      meta,
      owner: person,
      status: i % 4 ? "completed" : "requested",
      identifier: [{ system: "urn:stoke:issue", value: "FHIR-" + i }],
      description:
        "Review the proposed wording for issue " +
        i +
        ". " +
        "Check conformance and clarify the example. ".repeat(7),
      extension: [template.extension[0], { ...template.extension[1], valueReference: group }],
    };
  const text = Array.from(
    { length: i % 20 ? 32 : 192 },
    (_, j) =>
      "Review FHIR-" + ((i * 37 + j * 29) % issues) + " and document the decision in the minutes."
  ).join(" ");
  return {
    resourceType: "Composition",
    id: "page-" + i,
    meta,
    date,
    subject: group,
    author: [person],
    type: { text: "Minutes" },
    status: "final",
    title: "Work group " + (i % 50) + " minutes " + date,
    section: [
      {
        title: "Discussion",
        text: {
          status: "generated",
          div: '<div xmlns="http://www.w3.org/1999/xhtml">' + text + "</div>",
        },
      },
    ],
  };
}
const scope = (i: number) => (i % 17 ? "public" : "admin");
async function load(db: SQL) {
  await seed(db, [
    records.find((r) => r.resource.id === "shared")!,
    ...Array.from({ length: 50 }, (_, i) => ({
      scope: "public",
      resource: { resourceType: "Group", actual: true, type: "practitioner", id: "g" + i },
    })),
    ...Array.from({ length: 128 }, (_, i) => ({
      scope: "public",
      resource: { resourceType: "Practitioner", id: "p" + i, name: [{ family: "Person" + i }] },
    })),
  ]);
  for (const task of [true, false]) {
    const total = task ? issues : pages;
    for (let offset = 0; offset < total; offset += 256) {
      await seed(
        db,
        Array.from({ length: Math.min(256, total - offset) }, (_, j) => ({
          scope: scope(offset + j),
          resource: generate(task, offset + j),
        }))
      );
    }
  }
}

async function open() {
  const name = "scale_" + crypto.randomUUID().replaceAll("-", "");
  await admin.unsafe("create database " + name);
  url.pathname = "/" + name;
  const db = new SQL(url.href, { max: 1 });
  await initialize(db);
  return { name, db };
}
function round(n: number) {
  return Math.round(n * 10) / 10;
}
async function stats(db: SQL) {
  await db`select pg_stat_force_next_flush()`;
  const [s] = await db`select pg_current_wal_insert_lsn()::text as lsn,blks_read,blks_hit,temp_bytes,
    pg_database_size(current_database()) as bytes from pg_stat_database where datname=current_database()`;
  return s;
}
async function phase<T>(db: SQL, name: string, fn: () => Promise<T>) {
  const before = await stats(db);
  const start = performance.now();
  const result = await fn();
  const ms = round(performance.now() - start);
  const after = await stats(db);
  const [wal] = await db`select pg_wal_lsn_diff(${after.lsn}::pg_lsn,${before.lsn}::pg_lsn) as bytes`;
  const entry = {
    ms,
    wal: Number(wal.bytes),
    db: Number(after.bytes),
    readBlocks: after.blks_read - before.blks_read,
    hitBlocks: after.blks_hit - before.blks_hit,
    tempBytes: after.temp_bytes - before.temp_bytes,
    rssMaxKiB: process.resourceUsage().maxRSS,
  };
  summary[name] = entry;
  console.error(name, JSON.stringify(entry));
  return result;
}
async function timed(db: SQL, label: string) {
  await db`analyze`;
  const paths = [
    "Task?_sort=-authored-on&_count=50",
    "Task?space=Group/g1&_sort=-authored-on&_count=50",
    "Composition?_sort=-date&_count=50",
    "Composition?author=Practitioner/p1&_sort=-date&_count=50",
    "Task/issue-1",
    "Composition/page-1",
  ];
  await phase(db, label, async () => {
    const results = [];
    for (const path of paths) {
      const task = path.startsWith("Task");
      const search = path.includes("?");
      const total = task ? issues : pages;
      const matches = [];
      if (search)
        for (let i = total - 1; i >= 0; i--) {
          if (
            scope(i) !== "public" ||
            (path.includes("space=") && i % 50 !== 1) ||
            (path.includes("author=") && i % 128 !== 1)
          )
            continue;
          matches.push((task ? "issue-" : "page-") + i);
        }
      const times = [];
      for (let j = 0; j < (mode === "full" ? 11 : 4); j++) {
        // One client per measurement so abandoned first pages do not exhaust a cursor budget.
        const client = new Engine(db, "http://localhost/fhir");
        const start = performance.now();
        if (search) {
          const b = await client.search(access, path);
          times.push(performance.now() - start);
          assert.equal(b.total, matches.length);
          assert.deepEqual(
            b.entry.map((e: any) => e.resource.id),
            matches.slice(0, 50)
          );
        } else {
          const r = await client.read(access, path);
          times.push(performance.now() - start);
          assert.equal(r.resourceType + "/" + r.id, path);
        }
      }
      const first = times.shift()!;
      times.sort((a, b) => a - b);
      results.push({
        path,
        count: search ? matches.length : 1,
        first: round(first),
        median: round(times[Math.floor((times.length - 1) / 2)]),
        max: round(times.at(-1)!),
      });
    }
    summary[label + "Queries"] = results;
    console.error(label, JSON.stringify(results));
  });
}
// Keep a second database connection busy with ordinary user reads. Time
// the public projection input scan, excluding Parquet encoding and upload.
async function overlap(db: SQL) {
  const other = new SQL(url.href, { max: 1 });
  const engine = new Engine(other, "http://localhost/fhir");
  const visible = (total: number) => total - Math.ceil(total / 17);
  const expected = Array.from({ length: issues }, (_, i) => i)
    .filter((i) => i % 50 === 1 && scope(i) === "public")
    .reverse();
  const counts = { Task: 0, Composition: 0 };
  const read: number[] = [],
    search: number[] = [];
  let running = true;
  try {
    await engine.read(access, "Task/issue-1");
    await Promise.all([
      extract(
        db,
        () => {},
        (resource, historical) => {
          assert(!historical);
          const type = resource.resourceType;
          if (type !== "Task" && type !== "Composition") return;
          assert.equal(scope(Number(resource.id.split("-")[1])), "public");
          counts[type as keyof typeof counts]++;
        }
      ).finally(() => {
        running = false;
      }),
      (async () => {
        do {
          const start = performance.now();
          assert.equal(
            (await engine.read(access, "Task/issue-1")).id,
            "issue-1"
          );
          const mid = performance.now();
          read.push(mid - start);
          const result = await engine.search(
            access,
            "Task?space=Group/g1&_sort=-authored-on&_count=50"
          );
          search.push(performance.now() - mid);
          assert.equal(result.total, expected.length);
          assert.deepEqual(
            result.entry.map((e: any) => e.resource.id),
            expected.slice(0, 50).map((i) => "issue-" + i)
          );
        } while (running);
      })(),
    ]);
    assert.deepEqual(counts, {
      Task: visible(issues),
      Composition: visible(pages),
    });
    function distribution(values: number[]) {
      values.sort((a, b) => a - b);
      return {
        samples: values.length,
        median: round(values[Math.ceil(values.length / 2) - 1]),
        p95: round(values[Math.ceil(values.length * 0.95) - 1]),
      };
    }
    summary.overlap = {
      counts,
      read: distribution(read),
      search: distribution(search),
    };
    console.error("overlap", JSON.stringify(summary.overlap));
  } finally {
    await other.close();
  }
}
try {
  const { name, db } = await open();
  summary.postgres = (await db`show server_version`)[0].server_version;
  summary.bun = Bun.version;
  await phase(db, "seed", () => load(db));
  await timed(db, "before");
  await phase(db, "analyticsWithReads", () => overlap(db));
  // Measure the entire publication transaction including the lock request, final scan and commit.
  await db`alter table index_state add column switched timestamptz`;
  await db
    .unsafe(
      `create function record_switch() returns trigger language plpgsql as $$
    begin new.switched=transaction_timestamp();return new;end $$;
    create trigger record_switch before update of active on index_state for each row execute function record_switch();`
    )
    .simple();
  let changed = false;
  const index = await phase(db, "rebuild", () =>
    rebuildGeneration(db, {
      batchSize: 256,
      onBatch: async ({ processed }) => {
        if (changed || processed < (102 * n) / 2) return;
        changed = true;
        await transaction(
          db,
          { actor: "scale", scope: "public" },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: Array.from({ length: 8 }, (_, i) => ({
              request: { method: "PUT", url: "Composition/page-" + (i + 1) },
              resource: { ...generate(false, i + 1), title: "Revised " + i },
            })),
          }
        );
      },
    })
  );
  assert(changed);
  summary.index = index;
  summary.switchMs = round(
    Number(
      (
        await db`select 1000*extract(epoch from pg_xact_commit_timestamp(xmin)-switched) as ms from index_state`
      )[0].ms
    )
  );
  console.error("switchMs", summary.switchMs);
  await timed(db, "published");
  const manifest = await phase(db, "backup", () => backup(db, archive));
  summary.archive = manifest.files;
  assert.equal(manifest.files.revision.rows, index.heads + 8);
  await db.close();
  await admin.unsafe("drop database " + name);
  const { db: copy } = await open();
  const restored = await phase(copy, "restore", () => restore(copy, archive));
  assert.deepEqual(restored.index, index);
  assert.deepEqual(await phase(copy, "verify", () => verifyIndex(copy)), index);
  const reader = new Engine(copy, "http://localhost/fhir");
  assert.equal((await reader.read(access, "Composition/page-1")).title, "Revised 0");
  assert.equal(
    (await reader.read(access, "Composition/page-1/_history/1")).title,
    generate(false, 1).title
  );
  await timed(copy, "recovered");
  await copy.close();
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await admin.close();
}
