import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { initialize, Engine } from "../store";
import { transaction } from "../commit";
import { BinaryFiles } from "../blobs";
import { deliverOne, installEvents, registerConsumer } from "../events";
import type { Delivery } from "../events";

const endpoint = process.env.ENGINE_TEST_DB;
const sessions: SQL[] = [];
async function fresh() {
  const url = new URL(endpoint!);
  const name = "recovery_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url.href);
  try {
    await admin.unsafe("create database " + name);
  } finally {
    await admin.close();
  }
  url.pathname = "/" + name;
  const db = new SQL(url.href);
  sessions.push(db);
  await initialize(db);
  await installEvents(db);
  return db;
}

describe.skipIf(!endpoint)("operator recovery", () => {
  let source: SQL, target: SQL, root: string, archive: string, files: BinaryFiles, copy: BinaryFiles;
  const actor = "chair";
  const consumer = { id: "one", actor, kinds: ["Binary"] };
  const reader = { actor, epoch: "1", scopes: ["public", "board"] };
  const visitor = { actor: "guest", epoch: "2", scopes: ["public"] };
  const put = (id: string, scope: string, value: string) =>
    transaction(
      source,
      { actor, scope, files },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Binary/" + id },
            resource: {
              resourceType: "Binary",
              id,
              contentType: "text/plain",
              data: Buffer.from(value).toString("base64"),
            },
          },
        ],
      }
    );
  beforeEach(async () => {
    const base = join(homedir(), "hobby/.agent-scratch/engine");
    await mkdir(base, { recursive: true });
    root = await mkdtemp(join(base, "recovery-"));
    archive = join(root, "backup");
    files = new BinaryFiles(join(root, "live"));
    copy = new BinaryFiles(join(root, "copy"));
    source = await fresh();
    target = await fresh();
    await registerConsumer(source, consumer);
  });
  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((db) => db.close()));
    if (root) await rm(root, { recursive: true, force: true });
  });
  test("one cut retains acknowledgements, exclusions and pending leases across public and restricted history", async () => {
    const guest = { ...consumer, id: "two", actor: visitor.actor };
    await registerConsumer(source, guest);
    const ids: string[] = [];
    const delivery: Delivery = {
      resolveAccess: async (_, a) => (a === actor ? reader : visitor),
      send: async (notice) => {
        ids.push(notice.id);
      },
    };
    await put("internal", "board", "first");
    expect(await deliverOne(source, consumer.id, delivery)).toBe("delivered");
    expect(await deliverOne(source, guest.id, delivery)).toBe("suppressed");
    await put("agenda", "public", "open");
    expect(await deliverOne(source, guest.id, delivery)).toBe("delivered");
    await put("internal", "board", "second");
    await source`update event_delivery set lease=gen_random_uuid(),attempts=2,
        available_at=now()+interval '1 hour' where consumer='one' and key='Binary/agenda'`;
    const saved = await files.backup(source, archive);
    expect(saved.objects).toBe(3);
    expect(saved.manifest.files.event_delivery?.rows).toBe(3);
    // The source can change after backup. Pending notices at the cut must
    // have the same delivery ID if the recipient already saw a later retry.
    await source`update event_delivery set lease=null,available_at='2000-01-01' where key='Binary/agenda'`;
    expect(await deliverOne(source, consumer.id, delivery)).toBe("delivered");
    const pendingID = ids.at(-1);
    await put("internal", "board", "third");
    await copy.restore(target, archive);
    const engine = new Engine(target, "http://localhost/fhir", copy);
    expect((await engine.read(reader, "Binary/internal/_history/1")).data).toBe(btoa("first"));
    expect((await engine.read(reader, "Binary/internal")).data).toBe(btoa("second"));
    await expect(engine.read(visitor, "Binary/internal")).rejects.toMatchObject({ status: 404 });
    expect((await engine.search(visitor, "Binary")).total).toBe(1);
    const pending =
      await target`select consumer,key,version,attempts,lease from event_delivery order by consumer,key`;
    expect([...pending]).toEqual([
      { consumer: "one", key: "Binary/agenda", version: 1, attempts: 2, lease: null },
      { consumer: "one", key: "Binary/internal", version: 2, attempts: 0, lease: null },
      { consumer: "two", key: "Binary/internal", version: 2, attempts: 0, lease: null },
    ]);
    await registerConsumer(target, consumer);
    await expect(registerConsumer(target, { ...consumer, actor: "other" })).rejects.toThrow("identity");
    const revoked = {
      ...delivery,
      resolveAccess: async (_: unknown, a: string) => ({ ...visitor, actor: a }),
    };
    const outcomes = [
      await deliverOne(target, consumer.id, revoked),
      await deliverOne(target, consumer.id, revoked),
    ];
    expect(outcomes.sort()).toEqual(["delivered", "suppressed"]);
    expect(ids.at(-1)).toBe(pendingID);
    expect(ids.length).toBe(4);
    expect(await deliverOne(target, guest.id, revoked)).toBe("suppressed");
    expect(await deliverOne(target, guest.id, revoked)).toBe("idle");
    expect(await deliverOne(target, consumer.id, revoked)).toBe("idle");
    // Consumer recovery must also leave the trigger ready for new writes.
    await transaction(
      target,
      { actor, scope: "public", files: copy },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "DELETE", url: "Binary/agenda" },
          },
        ],
      }
    );
    expect(await deliverOne(target, consumer.id, revoked)).toBe("delivered");
    expect(await deliverOne(target, guest.id, revoked)).toBe("delivered");
  });
  test("interrupted object copy leaves no complete backup even after the database snapshot is durable", async () => {
    await put("one", "board", "test");
    await rename(join(root, "live"), join(root, "removed"));
    await expect(files.backup(source, archive)).rejects.toThrow();
    expect(await Bun.file(join(archive, "database/manifest.json")).exists()).toBe(true);
    expect(await Bun.file(join(archive, "manifest.json")).exists()).toBe(false);
    await expect(copy.restore(target, archive)).rejects.toThrow();
    expect((await target`select from resource`).length).toBe(0);
  });
  test("definition corruption, interrupted delivery file and existing consumers prevent restore", async () => {
    await put("one", "board", "test");
    await files.backup(source, archive);
    const definitions = join(archive, "definitions.json");
    const original = await readFile(definitions);
    await writeFile(definitions, "{}");
    await expect(copy.restore(target, archive)).rejects.toThrow("Definition");
    await writeFile(definitions, original);
    const deliveries = join(archive, "database/event_delivery.ndjson");
    const contents = await readFile(deliveries);
    await writeFile(deliveries, "");
    await expect(copy.restore(target, archive)).rejects.toThrow("checksum");
    for (const table of ["resource", "revision", "outbox", "event_consumer", "event_delivery"])
      expect((await target.unsafe("select from " + table)).length).toBe(0);
    await writeFile(deliveries, contents);
    await registerConsumer(target, consumer);
    await expect(copy.restore(target, archive)).rejects.toThrow("empty event registry");
  });
});
