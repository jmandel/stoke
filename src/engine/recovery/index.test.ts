import { policyResource } from "../access";
import { verifyIndex } from "../archive";
import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { initialize, Engine, seed } from "../store";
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
  test("Unicode line and paragraph separators inside a revision survive backup and restore", async () => {
    const description = "Agenda\u2028Decision\u2029Follow-up";
    await seed(source, [{
      scope: "board",
      resource: { resourceType: "Task", id: "minutes", status: "requested", intent: "order", description },
    }]);
    await put("agenda", "board", "file");
    const saved = await files.backup(source, archive);
    expect(saved.objects).toBe(1);
    expect(await readFile(join(archive, "database/revision.ndjson"), "utf8")).toContain(description);
    await expect(copy.recoverWorkspace(target, archive, "")).rejects.toThrow("Workspace manifest checksum");
    const restored = await copy.recoverWorkspace(target, archive, saved.digest);
    expect(await verifyIndex(target)).toEqual(restored.index);
    const engine = new Engine(target, "http://localhost/fhir", copy);
    expect((await engine.read(reader, "Task/minutes")).description).toBe(description);
    expect((await engine.read(reader, "Binary/agenda")).data).toBe(btoa("file"));
  });
  test("a portable scope restores its own history, tombstones and files without authority or delivery state", async () => {
    const principal = { actor: "chair", practitioner: "Practitioner/chair", epoch: "trusted" };
    const request = { principal, scopes: ["panel"] };
    const policy = policyResource({
      id: "private-rule",
      scope: "panel",
      root: "Group/panel",
      readers: [{ kind: "person", reference: principal.practitioner }],
      managers: ["Practitioner/administrator"],
    });
    await seed(source, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "chair" } },
      { scope: "panel", resource: { resourceType: "Group", id: "panel", actual: true, type: "practitioner" } },
      {
        scope: "panel",
        resource: {
          resourceType: "Task",
          id: "vote",
          status: "requested",
          intent: "order",
          owner: { reference: principal.practitioner },
          basedOn: [
            { reference: "Binary/obsolete/_history/1" },
            { reference: "Binary/obsolete/_history/2" },
            { reference: "Binary/agenda" },
            { reference: "Binary/unrelated" },
          ],
        },
      },
      { scope: "authority", resource: policy },
    ]);
    await put("unrelated", "other", "Never exported");
    await put("shared", "public", "Extra public data");
    await put("agenda", "panel", "first");
    await put("agenda", "panel", "revised");
    await put("obsolete", "panel", "retired");
    await transaction(
      source,
      { actor, scope: "panel", key: "retire" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ request: { method: "DELETE", url: "Binary/obsolete", ifMatch: 'W/"1"' } }],
      }
    );
    for (const [i, invalid] of [
      { ...request, scopes: [] },
      { ...request, scopes: ["panel", "authority"] },
      { ...request, scopes: ["panel", "other"] },
      { ...request, principal: { ...principal, delegation: { scope: "panel", issue: "Task/vote" } } },
    ].entries()) {
      const path = join(root, "refused-" + i);
      await expect(files.exportScopes(source, path, invalid)).rejects.toThrow("Export scope unavailable");
      expect(await Bun.file(join(path, "manifest.json")).exists()).toBe(false);
    }
    const saved = await files.exportScopes(source, archive, request);
    expect(saved.objects).toBe(3);
    expect(saved.manifest.selection?.scopes).toEqual(["panel"]);
    expect(saved.manifest.selection?.policies[0].root).toBe("Group/panel");
    expect(saved.manifest.selection?.omitted).toEqual({ "Task.owner": 1, "Task.basedOn": 2 });
    expect(saved.manifest.files.resource.rows).toBe(4);
    expect(saved.manifest.files.revision.rows).toBe(6);
    expect(saved.manifest.files.event_consumer).toBeUndefined();
    for (const file of ["manifest.json", "resource.ndjson", "revision.ndjson"]) {
      expect(await readFile(join(archive, "database", file), "utf8")).not.toMatch(
        /private-rule|administrator|Never exported|Binary\/shared/
      );
    }
    await transaction(
      source,
      { actor, scope: "authority" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ request: { url: "Basic/private-rule", method: "DELETE", ifMatch: 'W/"1"' } }],
      }
    );
    await expect(files.exportScopes(source, join(root, "revoked"), request)).rejects.toThrow(
      "Export scope unavailable"
    );
    await put("agenda", "panel", "after export");
    await expect(copy.recoverWorkspace(target, archive, saved.digest)).rejects.toThrow("full backup");
    const restored = await copy.restore(target, archive);
    expect(restored.objects).toBe(3);
    expect(await verifyIndex(target)).toEqual(restored.index);
    for (const table of ["outbox", "receipt", "event_consumer", "event_delivery"])
      expect(await target.unsafe("select 1 from " + table + " limit 1")).toHaveLength(0);
    const engine = new Engine(target, "http://localhost/fhir", copy);
    const grant = { actor, epoch: "restored", scopes: ["panel"] };
    expect((await engine.search(grant, "Binary")).total).toBe(1);
    expect((await engine.search(visitor, "Binary")).total).toBe(0);
    expect((await engine.history(grant, "Binary/obsolete/_history")).total).toBe(2);
    for (const [key, text] of [
      ["agenda", "revised"],
      ["agenda/_history/1", "first"],
      ["obsolete/_history/1", "retired"],
    ]) {
      const file = await engine.read(grant, "Binary/" + key);
      expect(Buffer.from(file.data, "base64").toString()).toBe(text);
    }
    await expect(engine.read(grant, "Binary/obsolete")).rejects.toThrow("Deleted");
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
