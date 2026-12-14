import { SQL } from "bun";
import { test, describe, expect, afterEach, beforeEach } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { backup, restore, reindex, verifyIndex } from "./index";
import { initialize, seed, Engine } from "../store";
import { commitDecision } from "../commit";
import { decisionFixtures } from "../decisions";
import { parseResource } from "../wire";

const url = process.env.ENGINE_TEST_DB;
const active: SQL[] = [];
async function fresh() {
  const name = "archive_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  try {
    await admin.unsafe("create database " + name);
  } finally {
    await admin.close();
  }
  const target = new URL(url!);
  target.pathname = "/" + name;
  const db = new SQL(target.href);
  active.push(db);
  await initialize(db);
  return db;
}
describe.skipIf(!url)("Portable engine archives", () => {
  let scratch: string, dir: string;
  beforeEach(async () => {
    const base = join(homedir(), "hobby/.agent-scratch/engine");
    await mkdir(base, { recursive: true });
    scratch = await mkdtemp(join(base, "archive-"));
    dir = join(scratch, "backup");
  });
  afterEach(async () => {
    await Promise.all(active.splice(0).map((db) => db.close()));
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });
  test("a restored snapshot preserves all history, access scopes, receipts, pending events and exact JSON", async () => {
    const db = await fresh(),
      copy = await fresh();
    const f = await decisionFixtures();
    await seed(
      db,
      f.seed.map((resource) => ({ scope: "public", resource }))
    );
    const submission = f.submissions.change;
    const response = await commitDecision(db, "public", submission);
    const resource = parseResource(
      `{"resourceType":"Basic","id":"sample","code":{"text":"test"},"extension":[{"url":"urn:sample","valueDecimal":42.00000000000000000001}]}`
    );
    await seed(db, [
      { scope: "admin", resource },
      ...Array.from({ length: 71 }, (_, i) => ({
        scope: "admin",
        resource: {
          resourceType: "Practitioner",
          id: "p" + i,
          name: [{ family: "Å".repeat(i === 0 ? 35000 : 2) }],
        },
      })),
    ]);
    await db.begin(async (tx) => {
      await tx`update resource set current_version=2,deleted=true where key='Basic/sample'`;
      await tx`insert into revision(key,version,body,recorded) values ('Basic/sample',2,null,'2026-02-03T12:34:56.123456Z')`;
      await tx`delete from term where key='Basic/sample'`;
    });
    const original = await verifyIndex(db);
    const manifest = await backup(db, dir);
    expect(manifest.files.outbox.rows).toBe(3);
    expect(manifest.files.receipt.rows).toBe(1);
    expect(manifest.files.revision.rows).toBe(original.heads + 2);
    const result = await restore(copy, dir);
    expect(result.index).toEqual(original);
    expect(
      (await copy`select body from revision where key='Basic/sample' order by version`).map((r: any) => r.body)
    ).toEqual([expect.stringContaining("42.00000000000000000001"), null]);
    expect(await commitDecision(copy, "public", submission)).toEqual(response);
    const engine = new Engine(copy, "http://localhost/fhir");
    const account = { actor: "test", epoch: "1", scopes: ["public"] };
    expect((await engine.search(account, "Practitioner?family=Å")).total).toBe(0);
    expect((await engine.search({ ...account, scopes: ["admin"] }, "Practitioner?family=Å")).total).toBe(71);
    expect(await backup(copy, join(scratch, "repeat"))).toEqual(manifest);
    await expect(restore(copy, dir)).rejects.toThrow("empty initialized");
    await expect(backup(copy, dir)).rejects.toThrow();
  });
  test("the bulk owner join rejects an orphan revision even when every file checksum passes", async () => {
    const db = await fresh(),
      copy = await fresh();
    await seed(db, [{ scope: "admin", resource: { resourceType: "Practitioner", id: "p" } }]);
    const manifest = await backup(db, dir);
    await writeFile(join(dir, "resource.ndjson"), "");
    manifest.files.resource = { rows: 0, bytes: 0, sha256: createHash("sha256").digest("hex") };
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
    await expect(restore(copy, dir)).rejects.toThrow("Missing revision owner");
    expect((await copy`select * from revision`).length).toBe(0);
  });
  test("checksum failure rolls back an otherwise valid restore, stale projections can be detected and rebuilt", async () => {
    const db = await fresh(),
      copy = await fresh();
    await seed(db, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "p", name: [{ family: "Gray" }] } },
    ]);
    const original = await verifyIndex(db);
    await backup(db, dir);
    const file = join(dir, "revision.ndjson");
    const data = await readFile(file, "utf8");
    await writeFile(file, data.replace("Gray", "Grey"));
    await expect(restore(copy, dir)).rejects.toThrow("checksum");
    expect((await copy`select * from resource`).length).toBe(0);
    await writeFile(file, data);
    await restore(copy, dir);
    await copy`update term set value='wrong' where code='family'`;
    await expect(verifyIndex(copy)).rejects.toThrow("differs");
    expect(await reindex(copy)).toEqual(original);
    expect(await verifyIndex(copy)).toEqual(original);
    await copy`update resource set deleted=true`;
    await expect(backup(copy, join(scratch, "inconsistent"))).rejects.toThrow("tombstone");
  });
});
