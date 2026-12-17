import { SQL } from "bun";
import { test, describe, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdir,
  mkdtemp,
  rm,
  readdir,
  readFile,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Engine, initialize } from "../store";
import { backup, restore, verifyIndex } from "../archive";
import { backupWorkspace, recoverWorkspace } from "../recovery";
import { inlineBinaries, requireInlineBinaries } from "./inline";
import { transaction } from "../commit";
import { BinaryFiles, prepareBinaries } from "./index";
import { digestUrl, pointer } from "./pointer";

const url = process.env.ENGINE_TEST_DB;
const base = "http://localhost/fhir";
const active: SQL[] = [];
async function fresh() {
  const name = "binary_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  try {
    await admin.unsafe("create database " + name);
  } finally {
    await admin.close();
  }
  const dsn = new URL(url!);
  dsn.pathname = "/" + name;
  const db = new SQL(dsn.href);
  active.push(db);
  await initialize(db);
  return db;
}
const reader = { actor: "tester", epoch: "1", scopes: ["private"] };
const outsider = { ...reader, scopes: ["public"] };
const binary = (text: string) => ({
  resourceType: "Binary",
  id: "file",
  contentType: "text/plain",
  _data: { id: "original" },
  data: Buffer.from(text).toString("base64"),
});
const bundle = (text?: string) => ({
  resourceType: "Bundle",
  type: "transaction",
  entry: [
    {
      request: { method: text ? "PUT" : "DELETE", url: "Binary/file" },
      resource: text ? binary(text) : undefined,
    },
  ],
});

describe("Immutable Binary files", () => {
  let dir: string, files: BinaryFiles;
  beforeEach(async () => {
    const root = join(homedir(), "hobby/.agent-scratch/engine");
    await mkdir(root, { recursive: true });
    dir = await mkdtemp(join(root, "binary-"));
    files = new BinaryFiles(join(dir, "objects"));
  });
  afterEach(async () => {
    await Promise.all(active.splice(0).map((db) => db.close()));
    if (dir) await rm(dir, { force: true, recursive: true });
  });
  test.skipIf(!url)("an inline upload is recoverable with only PostgreSQL, including its previous bytes", async () => {
    const db = await fresh(), copy = await fresh();
    const writer = { actor: "author", scope: "private" };
    const upload = { ...writer, key: "upload" };
    const response = await transaction(db, upload, bundle("first"));
    expect(response.entry[0].resource.data).toBeUndefined();
    expect(response.entry[0].resource._data).toEqual({ id: "original" });
    expect((await db`select response from receipt`)[0].response).not.toContain(btoa("first"));
    const invalid = bundle("second");
    invalid.entry[0].resource!.data = "AB==";
    await expect(transaction(db, writer, invalid)).rejects.toThrow("Invalid base64");
    await transaction(db, writer, bundle("second"));
    const archive = join(dir, "standalone");
    const saved = await backupWorkspace(db, archive);
    expect(saved.objects).toBe(0);
    expect(await readdir(archive)).not.toContain("objects");
    await expect(recoverWorkspace(copy, archive, "0".repeat(64))).rejects.toThrow("checksum");
    const recovered = await recoverWorkspace(copy, archive, saved.digest);
    expect(await verifyIndex(copy)).toEqual(recovered.index);
    expect(await transaction(copy, upload, bundle("first"))).toEqual(response);
    const engine = new Engine(copy, base);
    for (const [suffix, text] of [["", "second"], ["/_history/1", "first"]]) {
      const req = new Request(base + "/Binary/file" + suffix);
      expect(await (await engine.handle(req, reader)).text()).toBe(text);
      expect((await engine.handle(req, outsider)).status).toBe(404);
    }
    expect((await backupWorkspace(copy, join(dir, "readback"))).digest).toEqual(saved.digest);
  });
  test.skipIf(!url)("migrates every external revision atomically, including deleted files", async () => {
    const db = await fresh(), copy = await fresh();
    const writer = { actor: "author", scope: "private", files };
    await transaction(db, writer, bundle("old"));
    await transaction(db, writer, bundle("last"));
    await transaction(db, writer, bundle());
    const native = bundle("native");
    native.entry[0].request.url = "Binary/current";
    native.entry[0].resource!.id = "current";
    await transaction(db, {actor: writer.actor, scope: writer.scope}, native);
    const metadata = () => db`select key,scope,version,recorded::text,written_by::text from revision order by key,version`;
    const prior = await metadata();
    const root = join(dir, "objects");
    const original = () => db`select body from revision where key='Binary/file' order by version`;
    const rows = await original();
    await expect(db.begin(tx => requireInlineBinaries(tx))).rejects.toThrow("migration");
    await expect(backupWorkspace(db, join(dir, "incomplete"))).rejects.toThrow("migration");
    const legacy = join(dir, "legacy");
    const saved = await files.backup(db, legacy);
    await expect(recoverWorkspace(copy, legacy, saved.digest)).rejects.toThrow("external");
    await expect(restore(copy, join(legacy, "database"))).rejects.toThrow("migration");
    expect(await copy`select key from resource`).toHaveLength(0);
    const path = join(root, pointer(JSON.parse(rows[1].body))!);
    await unlink(path);
    await expect(inlineBinaries(db, root)).rejects.toThrow();
    expect(await original()).toEqual(rows);
    await writeFile(path, "damaged");
    await expect(inlineBinaries(db, root)).rejects.toThrow("checksum");
    expect(await original()).toEqual(rows);
    await writeFile(path, "last");
    expect(await inlineBinaries(db, root)).toEqual({ converted: 2, bytes: 7 });
    await rm(root, { recursive: true });
    expect(await inlineBinaries(db, root)).toEqual({ converted: 0, bytes: 0 });
    expect(await metadata()).toEqual(prior);
    await db.begin(tx => requireInlineBinaries(tx));
    await verifyIndex(db);
    const portable = join(dir, "portable");
    await backup(db, portable);
    await restore(copy, portable);
    const engine = new Engine(copy, base);
    await expect(engine.read(reader, "Binary/file")).rejects.toMatchObject({ status: 410 });
    for (const [version, text] of [[1, "old"], [2, "last"]] as const) {
      const path = "Binary/file/_history/" + version;
      expect(await engine.read(reader, path)).toMatchObject(binary(text));
      await expect(engine.read(outsider, path)).rejects.toMatchObject({ status: 404 });
    }
    expect((await engine.read(reader, "Binary/current")).data).toEqual(btoa("native"));
  });
  test("contained uploads stay inline and reject noncanonical bytes and reserved pointers", async () => {
    const raw = (child: any) => JSON.stringify({
      resourceType: "Bundle", type: "transaction", entry: [{
        request: { method: "PUT", url: "DocumentReference/doc" },
        resource: {
          resourceType: "DocumentReference", id: "doc", status: "current",
          content: [{ attachment: { url: "#file" } }], contained: [child],
        },
      }],
    });
    const file = binary("embedded");
    for (const store of [undefined, files]) {
      expect(await prepareBinaries(raw(file), store)).toBe(raw(file));
      await expect(prepareBinaries(raw({ ...file, data: "AB==" }), store)).rejects.toThrow("Invalid base64");
      const _data = { extension: [{ url: digestUrl, valueString: "a".repeat(64) }] };
      await expect(prepareBinaries(raw({ ...file, data: undefined, _data }), store)).rejects.toThrow("Reserved");
    }
  });
  test("publishes one checked object without replacement and refuses forged references", async () => {
    const b = binary("shared bytes");
    const [staged] = await Promise.all(
      Array.from({ length: 5 }, () => files.stage(b))
    );
    const key = pointer(staged)!;
    expect(await readdir(join(dir, "objects"))).toEqual([key]);
    expect(await files.hydrate(staged)).toEqual(b);
    const raw = JSON.stringify({
      resourceType: "Bundle",
      entry: [{ resource: staged }],
    });
    await expect(prepareBinaries(raw)).rejects.toThrow("Reserved");
    await expect(prepareBinaries(raw, files)).rejects.toThrow("Reserved");
    await expect(files.stage({ ...b, data: "AA==invalid" })).rejects.toThrow(
      "Invalid"
    );
    const path = join(dir, "objects", key);
    await unlink(path);
    await writeFile(path, "damaged");
    await expect(files.hydrate(staged)).rejects.toThrow("checksum");
    await expect(files.stage(b)).rejects.toThrow("checksum");
    expect(await readFile(path, "utf8")).toBe("damaged");
  });
  test.skipIf(!url)(
    "collection respects history, grace, in-flight reuse and database identity",
    async () => {
      const db = await fresh(),
        other = await fresh();
      const writer = { actor: "tester", scope: "private", files };
      const root = join(dir, "objects");
      await transaction(db, writer, bundle("historical"));
      await transaction(db, writer, bundle());
      const stale = bundle("abandoned");
      Object.assign(stale.entry[0].request, { ifMatch: 'W/"1"' });
      await expect(transaction(db, writer, stale)).rejects.toMatchObject({
        status: 412,
      });
      const reuse = await files.stage(binary("reused"));
      for (const file of await readdir(root)) {
        if (!file.startsWith(".")) await utimes(join(root, file), 1, 1);
      }
      const recent = await files.stage(binary("recent"));
      await expect(files.collect(other, 60000)).rejects.toThrow(
        "another database"
      );
      const checks: boolean[] = [];
      await transaction(
        db,
        {
          ...writer,
          requiredCheck: {
            timeoutMs: 2000,
            async validate() {
              checks.push((await files.collect(db, 60000)).busy);
              return {
                resourceType: "OperationOutcome",
                issue: [{ severity: "information", code: "informational" }],
              };
            },
          },
        },
        bundle("reused")
      );
      expect(checks).toEqual([true]);
      expect(await files.collect(db, 60000)).toEqual({
        busy: false,
        removed: 1,
        bytes: 9,
      });
      expect(await files.hydrate(reuse)).toEqual(binary("reused"));
      expect(await files.hydrate(recent)).toEqual(binary("recent"));
      const engine = new Engine(db, base, files);
      expect(await engine.read(reader, "Binary/file/_history/1")).toMatchObject(
        binary("historical")
      );
      expect((await files.collect(db, 60000)).removed).toBe(0);
    }
  );
  test.skipIf(!url)(
    "authorizes the exact version before native or FHIR delivery, even for conditionals",
    async () => {
      const db = await fresh();
      const engine = new Engine(db, base, files);
      const writer = { actor: "test", scope: "private", files };
      const first = await transaction(
        db,
        { ...writer, key: "upload" },
        bundle("old bytes")
      );
      expect(first.entry[0].resource.data).toBeUndefined();
      expect(JSON.stringify(first)).not.toContain(digestUrl);
      expect(
        await transaction(db, { ...writer, key: "upload" }, bundle("old bytes"))
      ).toEqual(first);
      await transaction(db, writer, bundle("new bytes"));
      const [v] = await db`select body from revision where version=1`;
      expect(v.body).not.toContain(binary("old bytes").data);
      const path = "Binary/file";
      const current = new Request(base + "/" + path);
      const previous = new Request(current.url + "/_history/1");
      const download = await engine.handle(previous, reader);
      expect(download.headers.get("content-disposition")).toBe("attachment");
      expect(download.headers.get("cache-control")).toContain("no-store");
      expect(await download.text()).toBe("old bytes");
      const request = new Request(current, {
        headers: { "if-none-match": 'W/"2"' },
      });
      expect((await engine.handle(request, reader)).status).toBe(304);
      expect((await engine.handle(request, outsider)).status).toBe(404);
      expect((await engine.handle(previous, outsider)).status).toBe(404);
      const head = await engine.handle(
        new Request(current, { method: "HEAD" }),
        reader
      );
      expect(head.headers.get("content-length")).toBe("9");
      expect(await head.text()).toBe("");
      const fhir = await engine.handle(
        new Request(current, { headers: { accept: "application/fhir+json" } }),
        reader
      );
      expect(await fhir.json()).toMatchObject(binary("new bytes"));
      await transaction(db, writer, {
        resourceType: "Bundle", type: "transaction",
        entry: [{
          request: { method: "PUT", url: "Practitioner/tester" },
          resource: { resourceType: "Practitioner", id: "tester" },
        }],
      });
      const system = new Request(base + "?_type=Binary,Practitioner");
      const response = await (await engine.handle(system, reader)).json();
      expect(response.entry[0].resource).toMatchObject(binary("new bytes"));
      expect(response.entry[1].resource).toMatchObject({ resourceType: "Practitioner", id: "tester" });
      expect(JSON.stringify(response)).not.toContain(digestUrl);
      expect(await (await engine.handle(system, outsider)).json()).toMatchObject({ total: 0 });
      expect(
        (await engine.history(reader, path + "/_history")).entry.map(
          (e: any) => e.resource.data
        )
      ).toEqual([binary("new bytes").data, binary("old bytes").data]);
      expect(
        (await engine.search(reader, "Binary")).entry[0].resource
      ).toMatchObject(binary("new bytes"));
      const offline = new Engine(db, base);
      expect((await offline.handle(current, reader)).status).toBe(503);
      await expect(offline.search(reader, "Binary")).rejects.toMatchObject({
        status: 503,
      });
      await expect(
        offline.history(reader, path + "/_history")
      ).rejects.toMatchObject({ status: 503 });
      await unlink(join(dir, "objects", pointer(JSON.parse(v.body))!));
      expect((await engine.handle(previous, outsider)).status).toBe(404);
      const failed = await engine.handle(previous, reader);
      expect(failed.status).toBe(500);
      expect(await failed.text()).not.toContain(dir);
    }
  );
  test.skipIf(!url)(
    "backs up only reachable versions, validates before restore and retains tombstones",
    async () => {
      const db = await fresh(),
        copy = await fresh();
      const writer = { actor: "test", scope: "private", files };
      await transaction(db, writer, bundle("old"));
      await transaction(db, writer, bundle("current"));
      const rejected = bundle("orphan");
      Object.assign(rejected.entry[0].request, { ifMatch: 'W/"1"' });
      await expect(transaction(db, writer, rejected)).rejects.toMatchObject({
        status: 412,
      });
      await transaction(db, writer, bundle());
      const archive = join(dir, "archive");
      expect((await files.backup(db, archive)).objects).toBe(2);
      const restored = new BinaryFiles(join(dir, "restored"));
      const folder = join(archive, "objects");
      const object = join(folder, (await readdir(folder))[0]);
      const bytes = await readFile(object);
      await unlink(object);
      await writeFile(object, "invalid");
      await expect(restored.restore(copy, archive)).rejects.toThrow("checksum");
      expect(await copy`select key from resource`).toHaveLength(0);
      await writeFile(object, bytes);
      expect((await restored.restore(copy, archive)).objects).toBe(2);
      const engine = new Engine(copy, base, restored);
      await expect(engine.read(reader, "Binary/file")).rejects.toMatchObject({
        status: 410,
      });
      expect(await engine.read(reader, "Binary/file/_history/1")).toMatchObject(
        binary("old")
      );
      expect(await engine.read(reader, "Binary/file/_history/2")).toMatchObject(
        binary("current")
      );
    }
  );
});
