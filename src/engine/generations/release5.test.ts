import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMUNITY } from "../../model";
import { BinaryFiles } from "../blobs";
import { transaction as retryTransaction } from "../commit";
import { installEvents } from "../events";
import { generation, prePresenceGeneration } from "../metadata";
import { base, searchFixture } from "../search/search-fixture";
import { backupRelease5, catchUpRelease5, restoreRelease5, release5 } from "./release5";
import { verifyCatchUpCopy } from "../../../scripts/engine-upgrade-readback";
import { upgradeCatalog } from "./index";

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const source = process.env.STOKE_RELEASE5_SOURCE;

describe.skipIf(!process.env.ENGINE_TEST_DB)("shipped generation 5", () => {
  const target = searchFixture();
  test("rejects a different backup package and prevents staging directly on the release schema", async () => {
    const { db } = target;
    expect(release5).not.toBe(prePresenceGeneration);
    const root = await mkdtemp(join(tmpdir(), "release5-negative-"));
    try {
      const files = new BinaryFiles(join(root, "files")), dir = join(root, "archive");
      await files.backup(db, dir);
      const digest = sha(await readFile(join(dir, "manifest.json")));
      await expect(restoreRelease5(db, files, dir, digest, base)).rejects.toThrow("definition package");
      await db`update index_build set definition=${release5}`;
      await expect(upgradeCatalog(db)).rejects.toThrow("Unexpected source index generation");
      expect(await db`select definition from index_build`).toEqual([{ definition: release5 }]);
    } finally {
      await db`update index_build set definition=${generation}`;
      await rm(root, { recursive: true, force: true });
    }
  });

  // Use the actual pinned application sources if supplied. The test never
  // uses their database, object directory, configuration or network services.
  test.skipIf(!source)("migrates an authentic v5 schema, private history, receipt, delivery and Binary objects", async () => {
    const old = (path: string) => import(join(source!, "src/engine", path));
    const { initialize, seed } = await old("store.ts");
    const { transaction } = await old("commit.ts");
    const { BinaryFiles: ReleaseFiles } = await old("blobs/index.ts");
    const events = await old("events/index.ts");
    expect((await old("metadata/index.ts")).generation).toBe(release5);

    const root = await mkdtemp(join(tmpdir(), "release5-"));
    const dsn = new URL(process.env.ENGINE_TEST_DB!);
    const admin = new SQL(dsn.href);
    const name = "legacy_" + crypto.randomUUID().replaceAll("-", "");
    await admin.unsafe("create database " + name);
    dsn.pathname = "/" + name;
    const db = new SQL(dsn.href);
    try {
      await initialize(db);
      await events.installEvents(db);
      await events.registerConsumer(db, { id: "test", actor: "synthetic", kinds: ["Binary"] });
      const unit = { resourceType: "Organization", id: "unit", name: "Protected" };
      const issue = {
        resourceType: "Task", id: "issue", status: "requested", intent: "order", description: "First\u2028Second\u2029Third",
        executionPeriod: { start: "2026-09-13", end: "2026-09-18" },
        extension: [{ url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/unit" } }],
      };
      await seed(db, [issue, unit].map(resource => ({ resource, scope: "staff" })));
      expect(await db`select from term where code in ('responsible-unit','period')`).toHaveLength(0);
      const files = new ReleaseFiles(join(root, "old"));
      const writer = { actor: "synthetic", scope: "staff", files };
      const payload = Buffer.from("private attachment").toString("base64");
      const binary = { resourceType: "Binary", id: "example", contentType: "text/plain", data: payload };
      for (const method of ["PUT", "DELETE"])
        await transaction(db, { ...writer, key: method }, { resourceType: "Bundle", type: "transaction", entry: [
          { request: { method, url: "Binary/example" }, ...(method === "PUT" && { resource: binary }) },
        ] });
      const backup = join(root, "archive");
      const saved = await backupRelease5(db, new BinaryFiles(join(root, "old")), backup, {
        backup: (await old("archive/index.ts")).backup,
        finish: (await old("recovery/manifest.ts")).finish,
      });
      expect(saved.objects).toBe(1);
      const digest = sha(await readFile(join(backup, "manifest.json")));
      expect(saved.digest).toBe(digest);
      const copy = new BinaryFiles(join(root, "new"));
      await installEvents(target.db);
      const progress: [string, number][] = [];
      const migrate = (sum = digest) => restoreRelease5(target.db, copy, backup, sum, base,
        (stage, rows) => progress.push([stage, rows]));
      await expect(copy.restore(target.db, backup)).rejects.toThrow("Definition");
      await expect(migrate("invalid")).rejects.toThrow("manifest checksum");
      const definitions = join(backup, "definitions.json");
      const original = await readFile(definitions);
      await writeFile(definitions, "{}");
      await expect(migrate()).rejects.toThrow("definition package");
      await writeFile(definitions, original);
      // A validly checksummed partial export is still the wrong input.
      const manifestPath = join(backup, "manifest.json"), dbPath = join(backup, "database", "manifest.json");
      const rootBytes = await readFile(manifestPath), dbBytes = await readFile(dbPath);
      for (const change of [{ selection: { scopes: ["public"] } }, { generation: prePresenceGeneration }]) {
        const altered = Buffer.from(JSON.stringify({ ...saved.manifest, ...change }));
        const changedRoot = Buffer.from(JSON.stringify({ ...JSON.parse(rootBytes.toString()), database: sha(altered) }));
        await writeFile(dbPath, altered);
        await writeFile(manifestPath, changedRoot);
        await expect(migrate(sha(changedRoot))).rejects.toThrow("full generation 5");
      }
      await writeFile(dbPath, dbBytes);
      await writeFile(manifestPath, rootBytes);
      const objects = join(backup, "objects");
      const object = join(objects, (await readdir(objects))[0]);
      await rename(object, object + ".missing");
      await expect(migrate()).rejects.toThrow();
      expect(await target.db`select from resource`).toHaveLength(0);
      await rename(object + ".missing", object);
      progress.length = 0;
      const result = await migrate();
      expect(progress.map(([stage]) => stage)).toEqual([
        "objects", "import", "receipt", "outbox", "event_consumer", "event_delivery", "verify", "space-history", "readback",
      ]);
      expect(progress.at(-1)).toEqual(["readback", 3]);
      expect(result.index).toMatchObject({ generation, heads: 3 });
      expect(result.manifest).toEqual(saved.manifest);
      expect(result.objects).toBe(1);
      // Compare all six portable streams byte-for-byte. PostgreSQL transaction
      // IDs and outstanding delivery leases belong to the old installation.
      const again = await copy.backup(target.db, join(root, "readback"));
      expect(again.manifest.files).toEqual(saved.manifest.files);
      for (const detail of Object.values(again.manifest.files)) expect(detail.rows).toBeGreaterThan(0);
      const [past] = await target.db`select body from revision where key='Binary/example' and version=1`;
      expect((await copy.hydrate(JSON.parse(past.body))).data).toBe(payload);
      const visitor = { actor: "visitor", epoch: "0", scopes: ["public"] };
      for (const query of ["period=2026", "responsible-unit=Organization/unit"]) {
        expect(await target.matchIds(visitor, "Task", query)).toEqual([]);
        expect(await target.matchIds({ ...visitor, scopes: ["public", "staff"] }, "Task", query)).toEqual(["issue"]);
      }
      await expect(migrate()).rejects.toThrow("empty");
      // Writes continued on the fenced-off source's predecessor while the
      // initial copy was loading. Include intermediate edits, an old file's
      // resurrection, a new file, a deletion, a move and a delivery ack.
      const cut = async (name: string) => {
        const directory = join(root, name);
        const { digest, manifest } = await backupRelease5(db, new BinaryFiles(join(root, "old")), directory, {
          backup: (await old("archive/index.ts")).backup,
          finish: (await old("recovery/manifest.ts")).finish,
        });
        return { directory, digest, manifest };
      };
      const initial = { directory: backup, digest };
      const change = (url: string, resource?: any) => ({
        resourceType: "Bundle", type: "transaction", entry: [
          { request: { method: resource ? "PUT" : "DELETE", url }, ...(resource ? { resource } : {}) },
        ] });
      const write = async (key: string, url: string, resource?: any) =>
        transaction(db, { ...writer, key }, change(url, resource));
      const intermediate = { ...issue, description: "intermediate" };
      const firstReply = await write("draft-1", "Task/issue", intermediate);
      await write("draft-2", "Task/issue", { ...issue, description: "final", status: "completed" });
      await write("restore", "Binary/example", { ...binary, data: btoa("restored") });
      await write("new", "Binary/new", { ...binary, id: "new", data: btoa("new") });
      await write("remove", "Binary/new");
      await db`delete from event_delivery where key='Binary/example' and version=1`;
      await db`update event_delivery set attempts=4,lease=gen_random_uuid() where key='Binary/example' and version=3`;
      await db.begin(async (tx: any) => {
        await tx`set constraints revision_key_scope_fkey,term_key_scope_fkey deferred`;
        await tx`update resource set scope='ops' where key='Organization/unit'`;
        await tx`update revision set scope='ops' where key='Organization/unit'`;
        await tx`update indexed_term set scope='ops' where key='Organization/unit'`;
      });
      const latest = await cut("latest");
      const apply = (progress?: (stage: string) => void) =>
        catchUpRelease5(target.db, copy, initial, latest, base, progress);
      await expect(apply(stage => {
        if (stage === "confirmed") throw Error("crash before commit");
      })).rejects.toThrow("crash before commit");
      expect((await copy.backup(target.db, join(root, "after-crash"))).manifest.files).toEqual(saved.manifest.files);

      await target.db`update event_delivery set attempts=attempts+1`;
      await expect(apply()).rejects.toThrow("pinned snapshot");
      await target.db`update event_delivery set attempts=attempts-1`;

      // A lost response after commit is safe to retry against the same cuts.
      await expect(apply(stage => {
        if (stage === "space-history") throw Error("lost response");
      })).rejects.toThrow("lost response");
      expect((await apply()).alreadyApplied).toBe(true);
      // The original client lost the reply before cutover. A retry now sees
      // the old receipt even after a second editor has saved a later version.
      const retry = (resource: any) => retryTransaction(target.db,
        { actor: writer.actor, scope: writer.scope, key: "draft-1" }, change("Task/issue", resource));
      expect(await retry(intermediate)).toEqual(firstReply);
      await expect(retry({ ...intermediate, description: "different" })).rejects.toThrow("Request key already used");
      // Comparing all streams below also checks the retry didn't write a
      // revision, receipt or outbox entry.
      const caught = join(root, "caught-up");
      expect((await copy.backup(target.db, caught)).manifest.files).toEqual(latest.manifest.files);
      const copyDigest = sha(await readFile(join(caught, "manifest.json")));
      const evidence = await verifyCatchUpCopy(latest.directory, latest.digest, caught, copyDigest);
      expect(evidence.rows.revision).toBe(latest.manifest.files.revision.rows);
      expect(evidence.rows.receipt).toBeGreaterThan(0);
      expect(await target.db`select from event_delivery where lease is not null`).toHaveLength(0);
      const staff = { ...visitor, scopes: ["public", "staff"] };
      const ops = { ...visitor, scopes: ["public", "ops"] };
      expect(await target.matchIds(staff, "Task", "status=completed")).toEqual(["issue"]);
      expect(await target.matchIds(staff, "Task", "status=requested")).toEqual([]);
      expect(await target.matchIds(staff, "Organization", "_id=unit")).toEqual([]);
      expect(await target.matchIds(ops, "Organization", "_id=unit")).toEqual(["unit"]);
      const [second] = await target.db`select body from revision where key='Task/issue' and version=2`;
      expect(JSON.parse(second.body).description).toBe("intermediate");
      const [file] = await target.db`select body from revision where key='Binary/new' and version=1`;
      expect((await copy.hydrate(JSON.parse(file.body))).data).toBe(btoa("new"));

      // An acknowledgement can be the only difference between snapshots.
      await db`delete from event_delivery`;
      const ack = await cut("acknowledged");
      expect((await catchUpRelease5(target.db, copy, latest, ack, base)).alreadyApplied).toBe(false);
      expect(await target.db`select from event_delivery`).toHaveLength(0);
      await expect(verifyCatchUpCopy(ack.directory, ack.digest, caught, copyDigest))
        .rejects.toThrow("Portable stream changed: event_delivery");
      await db`update revision set recorded=recorded+interval '1 microsecond'
        where key='Task/issue' and version=1`;
      const rewritten = await cut("rewritten");
      await expect(catchUpRelease5(target.db, copy, ack, rewritten, base)).rejects.toThrow("Rewritten revision");
      expect((await copy.backup(target.db, join(root, "unchanged"))).manifest.files).toEqual(ack.manifest.files);
      expect((await db`select definition from index_build`)[0].definition).toBe(release5);
    } finally {
      await db.close();
      await admin.unsafe("drop database " + name + " with (force)");
      await admin.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});
