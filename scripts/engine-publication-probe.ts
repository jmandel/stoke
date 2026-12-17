// Run with bash scripts/engine-check.sh --publication 2048
// Like catalog.test.ts this simulates G13 with a source marker and missing
// period terms. Both publisher and writer run current code. No late changes
// to reconcile. The measured guard interval includes the client round trip
// from receiving the lock result to receiving COMMIT, including deferred work.
import assert from "node:assert/strict";
import { SQL, type TransactionSQL } from "bun";
import { verifyIndex } from "../src/engine/archive";
import { transaction } from "../src/engine/commit";
import { upgradeCatalog } from "../src/engine/generations";
import { generation, preCatalogGeneration } from "../src/engine/metadata";
import { initialize, seed } from "../src/engine/store";

const size = Number(process.argv[2] ?? 2048);
assert(Number.isInteger(size) && size >= 256 && size <= 8192);
const url = new URL(process.env.ENGINE_TEST_DB!);
assert(url.protocol === "postgres:" && url.hostname === "127.0.0.1" && url.pathname === "/postgres" &&
  url.username === "postgres" && url.port && !url.search && !url.hash, "Use a disposable engine-check PG16 server");
const now = () => performance.now();
const ms = (n: number) => +n.toFixed(3);

// Observe the existing guard query on the publishing connection. Launch the
// writer as soon as the exclusive lock is held. No barrier, sleep or extra
// queries on the publisher. Fail closed if the guard statement changes.
function observePublisher(db: SQL, acquired: () => void) {
  return new Proxy(db, {
    get(target, key) {
      if (key !== "begin") return Reflect.get(target, key);
      return (body: (tx: TransactionSQL) => Promise<unknown>) => target.begin(tx => body(new Proxy(tx, {
        apply(sql, receiver, args) {
          const result = Reflect.apply(sql, receiver, args);
          if (args[0]?.[0] !== "select job from index_state for update") return result;
          return result.then((rows: unknown) => { acquired(); return rows; });
        },
      })));
    },
  });
}

type Attempt = { elapsedMs: number; status: string };
async function write(db: SQL, version: number) {
  const attempts: Attempt[] = [];
  // Keep the normal serializable retry loop, including its backoff.
  const observed = new Proxy(db, {
    get(target, key) {
      if (key !== "begin") return Reflect.get(target, key);
      return async (options: string, body: (tx: TransactionSQL) => Promise<unknown>) => {
        const start = now();
        try {
          const result = await target.begin(options, body);
          attempts.push({ elapsedMs: ms(now() - start), status: "committed" });
          return result;
        } catch (e) {
          attempts.push({ elapsedMs: ms(now() - start), status: String((e as { errno?: string }).errno) });
          throw e;
        }
      };
    },
  });
  const bundle = {
    resourceType: "Bundle", type: "transaction",
    entry: [{
      request: { method: "PUT", url: "Patient/writer", ifMatch: 'W/"' + (version - 1) + '"' },
      resource: { resourceType: "Patient", id: "writer", name: [{ family: "Revision" + version }] },
    }],
  };
  const start = now();
  const result = await transaction(observed, { scope: "public", actor: "probe" }, bundle);
  const elapsedMs = ms(now() - start);
  assert.equal(result.entry[0].response.location, "Patient/writer/_history/" + version);
  return { elapsedMs, attempts };
}

async function measure(db: SQL, writer: SQL, monitor: SQL) {
  await initialize(db);
  await seed(db, [
    ...Array.from({ length: size }, (_, i) => ({
      scope: "public", resource: { resourceType: "Patient", id: "row-" + i },
    })),
    { scope: "public", resource: { resourceType: "Patient", id: "writer" } },
    { scope: "public", resource: { resourceType: "Task", id: "period", intent: "order",
      status: "requested", executionPeriod: { start: "2026-01-01", end: "2026-01-02" } } },
  ]);
  await write(writer, 2); // Warm the connection, prepared statements and write path.
  const idle: number[] = [];
  for (let v = 3; v <= 7; v++) {
    const sample = await write(writer, v);
    assert.equal(sample.attempts.length, 1);
    idle.push(sample.elapsedMs);
  }
  const removed = await db`delete from indexed_term where code='period' and key='Task/period' returning key`;
  assert(removed.length);
  await db`update index_build set definition=${preCatalogGeneration}`;
  await db`analyze resource, revision, index_head, indexed_term`;
  const [publisher] = await db`select pg_backend_pid() as pid, active, stamp from index_state`;
  const [client] = await writer`select pg_backend_pid() as pid`;
  // Query only the two dedicated backend IDs. Do not retain query text.
  async function blocked() {
    const [row] = await monitor`select ${publisher.pid}::int=any(pg_blocking_pids(pid))
      and wait_event_type='Lock' and query like 'select active from index_state for share%' as waiting
      from pg_stat_activity where pid=${client.pid}`;
    return row?.waiting === true;
  }
  assert(!await blocked()); // Warm the observer too.
  const guard = Promise.withResolvers<void>();
  let acquired = 0, committed = 0;
  const publishing = observePublisher(db, () => {
    assert.equal(acquired, 0);
    acquired = now();
    guard.resolve();
  });
  const start = now();
  const upgrade = upgradeCatalog(publishing, { batchSize: 256 })
    .finally(() => { committed = now(); })
    .then(result => {
      assert(acquired, "Final guard not observed");
      return result;
    });
  const [result, competing, witnessed] = await Promise.all([
    upgrade,
    guard.promise.then(() => write(writer, 8)),
    guard.promise.then(async () => {
      while (!committed && now() - acquired < 5000) if (await blocked()) return true;
      return false;
    }),
  ]);
  assert(result);
  assert(witnessed, "Missed the lock wait. Retry with more rows.");
  assert.equal(competing.attempts.at(-1)?.status, "committed");
  assert.equal(result.heads, size + 2);
  assert.equal(result.generation, generation);
  const [state] = await db`select previous, active, stamp, building, job,
    (select version from index_head where slot=previous and key='Patient/writer') as before,
    (select version from index_head where slot=active and key='Patient/writer') as after,
    (select count(*)::int from revision where key='Patient/writer') as revisions,
    (select body::jsonb#>>'{name,0,family}' from revision where key='Patient/writer' and version=8) as family,
    exists(select from term where key='Task/period' and code='period') as period
    from index_state`;
  assert.equal(state.previous, publisher.active);
  assert.notEqual(state.active, publisher.active);
  assert.notEqual(state.stamp, publisher.stamp);
  assert.deepEqual([state.building, state.job, state.before, state.after, state.revisions, state.family, state.period],
    [null, null, 7, 8, 8, "Revision8", true]);
  // Same term cardinality for both writer revisions. Compare complete current content as well.
  assert.deepEqual(await verifyIndex(db), result);
  console.log(JSON.stringify({
    heads: result.heads, terms: result.terms, upgradeMs: ms(committed - start),
    guardResponseToCommitMs: ms(committed - acquired), witnessed,
    idleMs: idle, idleMedianMs: idle.toSorted((a, b) => a - b)[2], competing, verified: true,
  }));
}

const admin = new SQL(url.href, { max: 1 });
const name = "publication_" + crypto.randomUUID().replaceAll("-", "");
try {
  const [version] = await admin`select current_setting('server_version_num')::int / 10000 as major`;
  assert.equal(version.major, 16);
  await admin.unsafe("create database " + name);
  try {
    url.pathname = "/" + name;
    const connect = () => new SQL(url.href, { max: 1 });
    const db = connect(), writer = connect(), monitor = connect();
    try {
      await measure(db, writer, monitor);
    } finally {
      await Promise.all([db.close(), writer.close(), monitor.close()]);
    }
  } finally {
    await admin.unsafe("drop database " + name);
  }
} finally {
  await admin.close();
}
