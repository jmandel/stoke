import { SQL, type TransactionSQL } from "bun";
import { test, describe, expect, afterEach, beforeEach } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { backup, restore, reindex, verifyIndex } from "./index";
import { advance } from "./advance";
import { installEvents } from "../events";
import { append, transaction } from "../commit";
import { policyResource, resolveAccess } from "../access";
import { requireGeneration } from "../generations";
import { initialize, seed, Engine } from "../store";
import { commitDecision } from "../decisions/submit";
import { decisionFixtures } from "../decisions";
import { parseResource } from "../wire";
import { directoryScope } from "../../community/account";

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
  test("restoring an archive repopulates the dated text index from private and public revisions", async () => {
    const db = await fresh(), copy = await fresh();
    const page = (id:string, date:string) => ({
      resourceType:"Composition", id, date, title:id, status:"final",
      type:{coding:[{code:"wiki-page"}]}, author:[{display:"Chair"}],
      text:{status:"generated", div:'<div xmlns="http://www.w3.org/1999/xhtml">minutes</div>'},
    });
    await seed(db, [
      {scope:"public",resource:page("first","2026-03-01T00:00:00Z")},
      {scope:"public",resource:page("second","2026-04-01T00:00:00Z")},
      {scope:"ops",resource:page("private","2026-05-01T00:00:00Z")},
    ]);
    await backup(db, dir);
    await restore(copy, dir);
    const engine = new Engine(copy, "http://localhost/fhir");
    const path = "Composition?_text=minutes&_sort=-date,_id&_count=10&_total=none&_maxresults=10";
    const ids = async (scopes:string[]) => (await engine.search({actor:"test",epoch:"1",scopes},path))
      .entry.map(e => e.resource.id);
    expect(await ids(["public"])).toEqual(["second","first"]);
    expect(await ids(["public","ops"])).toEqual(["private","second","first"]);
  });
  test("bounded restore flushes complete projections, spans history pages and still rolls back as one unit", async () => {
    const db = await fresh(), copy = await fresh();
    await seed(db, Array.from({ length: 1025 }, (_, i) => ({
      scope: i % 2 ? "private" : "public",
      resource: { resourceType: "Task", id: "t" + String(i).padStart(4, "0"), status: "requested", intent: "order" },
    })));
    // Split the last owner in the first 64-row resource page across several
    // history pages. A current body may arrive long after its head.
    await db.begin(async tx => {
      await tx`insert into revision(key,scope,version,body)
        select key,scope,n,jsonb_set(body::jsonb,'{meta,versionId}',to_jsonb(n::text))::text
        from revision cross join generate_series(2,135) n where key='Task/t0063'`;
      await tx`update resource set current_version=135 where key='Task/t0063'`;
    });
    const manifest = await backup(db, dir);
    await expect(restore(copy, dir, undefined, undefined, (stage, rows) => {
      if (stage === "import" && rows === 1024) throw Error("stopped after flush");
    })).rejects.toThrow("stopped after flush");
    for (const table of ["resource","revision","index_head","indexed_term","task_listing"])
      expect(await copy.unsafe("select from " + table + " limit 1"), table).toHaveLength(0);
    const progress: [string, number][] = [];
    const result = await restore(copy, dir, undefined, undefined, (stage, rows) => progress.push([stage, rows]));
    expect(progress).toEqual([["import",1024],["import",1025],["verify",1024],["verify",1025]]);
    // PostgreSQL must learn that the previously empty listing is populated
    // inside the restore. Autovacuum cannot inspect the open transaction.
    expect((await copy`select reltuples > 0 as populated from pg_class
      where oid='public.task_listing'::regclass`)[0].populated).toBe(true);
    expect((await copy`select count(*)::int n from task_listing where 'requested'=any(statuses)`)[0].n).toBe(1025);
    expect((await copy`select version,scope from task_listing where key='Task/t0063'`)[0])
      .toMatchObject({ version: 135, scope: "private" });
    expect(result.index).toEqual(await verifyIndex(copy));
    expect(await backup(copy, join(scratch, "readback"))).toEqual(manifest);
  }, 30000);
  test("offline bulk build preserves index definitions and rolls back DDL on either side of the build", async () => {
    const source = await fresh(), db = await fresh();
    await seed(source, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "one", active: true } },
      { scope: "staff", resource: { resourceType: "Practitioner", id: "two", active: true } },
    ]);
    const manifest = await backup(source, dir);
    const catalog = () => db`select c.relname,pg_get_indexdef(i.indexrelid) as definition,
      i.indisvalid,i.indisready,obj_description(c.oid,'pg_class') as comment
      from pg_index i join pg_class c on c.oid=i.indexrelid
      where indrelid='public.indexed_term'::regclass order by c.relname`;
    const oid = async () => (await db`select 'public.exact_term'::regclass::oid::text as id`)[0].id;
    const original = await catalog(), id = await oid();
    for (const step of ["import", "verify"]) {
      await expect(restore(db, dir, undefined, undefined, stage => {
        if (stage === step) throw Error("interrupted " + step);
      }, "bulk-exact")).rejects.toThrow("interrupted " + step);
      expect(await oid()).toBe(id);
      expect(await catalog()).toEqual(original);
      expect(await db`select from resource`).toHaveLength(0);
    }
    const result = await restore(db, dir, undefined, undefined, undefined, "bulk-exact");
    expect(await oid()).not.toBe(id);
    expect(await catalog()).toEqual(original);
    expect(await verifyIndex(db)).toEqual(result.index);
    expect(await backup(db, join(scratch, "bulk"))).toEqual(manifest);
    const engine = new Engine(db, "http://localhost/fhir");
    for (const scopes of [["public"], ["staff", "public"]])
      expect((await engine.search({ actor: "user", epoch: "1", scopes }, "Practitioner?active=true")).total)
        .toBe(scopes.length);
    const other = await fresh();
    await other`comment on index public.exact_term is 'operator managed'`;
    const before = await other`select 'public.exact_term'::regclass::oid::text as id`;
    await restore(other, dir, undefined, undefined, undefined, "bulk-exact");
    expect(await other`select 'public.exact_term'::regclass::oid::text as id`).toEqual(before);
  });
  test("archive catch-up cannot move a directory record into the public scope or vice versa", async () => {
    const before = await fresh(), after = await fresh();
    const resource = { resourceType: "Practitioner", id: "visitor", active: false };
    for (const [db, scope] of [[before, directoryScope], [after, "public"]] as const) {
      await installEvents(db);
      await seed(db, [{ scope, resource }]);
    }
    const later = join(scratch, "later");
    const a = await backup(before, dir), b = await backup(after, later);
    await expect(advance(before, a, later, b, async () => {})).rejects.toThrow("protected administration");
    await expect(advance(after, b, dir, a, async () => {})).rejects.toThrow("protected administration");
    expect(await before`select scope from resource`).toEqual([{ scope: directoryScope }]);
    expect(await after`select scope from resource`).toEqual([{ scope: "public" }]);
  });
  test("catch-up from four streams preserves history and fails closed on gaps and conflicting receipts", async () => {
    const db = await fresh(), copy = await fresh();
    const person = (id: string, family: string) => ({
      resourceType: "Practitioner", id, name: [{ family }],
    });
    await seed(db, Array.from({ length: 129 }, (_, i) => ({
      scope: "private", resource: person("p" + String(i).padStart(3, "0"), "Before"),
    })));
    await db`insert into receipt values ('op','prior','unchanged')`;
    const prior = await backup(db, dir);
    expect(prior.format).toBe("stoke-engine-v1");
    await installEvents(copy);
    await restore(copy, dir);
    // The archive merge crosses both cursor and file page boundaries.
    await seed(db, ["a", "p063a", "z"].map(id => ({ scope: "private", resource: person(id, "New") })));
    const put = async (version: number) => transaction(db, { actor: "test", scope: "private", key: "v" + version }, {
      resourceType: "Bundle", type: "transaction", entry: [{
        resource: person("p064", "After" + version), request: { method: "PUT", url: "Practitioner/p064" },
      }],
    });
    await put(2);
    await put(3);
    const replay = async (name: string) => {
      const path = join(scratch, name);
      return advance(copy, prior, path, await backup(db, path), async () => {});
    };
    await db`update receipt set response='conflict' where operation='op'`;
    await expect(replay("receipts")).rejects.toThrow("Rewritten receipt");
    await db`update receipt set response='unchanged' where operation='op'`;
    // The old and new heads both exist. An absent middle version must
    // prevent publication even if every hash in the new archive agrees.
    await db`delete from outbox where key='Practitioner/p064' and version=2`;
    const [middle] = await db`delete from revision where key='Practitioner/p064' and version=2
      returning key,scope,version,body,recorded`;
    await expect(replay("gap")).rejects.toThrow("intervening revision");
    await db`insert into revision ${db(middle)}`;
    expect((await copy`select current_version from resource where key='Practitioner/p064'`)[0].current_version).toBe(1);
    const result = await replay("final");
    expect(result).toMatchObject({ alreadyApplied: false, changes: { changed: 4, created: 3, revisions: 5 } });
    expect((await verifyIndex(copy)).heads).toBe(132);
    const engine = new Engine(copy, "http://localhost/fhir");
    const reader = { actor: "test", epoch: "1", scopes: ["private"] };
    expect((await engine.read(reader, "Practitioner/p064/_history/2")).name[0].family).toBe("After2");
    expect((await engine.read(reader, "Practitioner/p064")).name[0].family).toBe("After3");
    expect(await copy`select from event_delivery`).toHaveLength(0);
    expect((await replay("retry")).alreadyApplied).toBe(true);
  }, 30000);
  test("catch-up revokes group-based reads of unchanged resources and history", async () => {
    const db = await fresh(), copy = await fresh();
    const group = {
      resourceType: "Group", id: "reviewers", type: "practitioner", actual: true, active: true,
      member: ["former", "remaining"].map(id => ({ entity: { reference: "Practitioner/" + id } })),
    };
    await seed(db, [
      ...["former", "remaining", "manager"].map(id => ({
        scope: "public", resource: { resourceType: "Practitioner", id, active: true },
      })),
      { scope: "authority", resource: group },
      { scope: "authority", resource: policyResource({
        id: "rule", scope: "committee", root: "Basic/committee", managers: ["Practitioner/manager"],
        readers: [{ kind: "group", reference: "Group/reviewers" }],
      }) },
      { scope: "committee", resource: { resourceType: "Basic", id: "committee", code: { text: "Tracker" } } },
      { scope: "committee", resource: { resourceType: "Task", id: "draft", status: "requested", intent: "order" } },
    ]);
    const prior = await backup(db, dir);
    await installEvents(copy);
    await restore(copy, dir);
    const engine = new Engine(copy, "http://localhost/fhir");
    const reader = (id: string) => (tx: TransactionSQL) =>
      resolveAccess(tx, { actor: id, practitioner: "Practitioner/" + id, epoch: "1" });
    const paths = ["Task/draft", "Task/draft/_history/1"];
    for (const path of paths) expect((await engine.read(reader("former"), path)).id).toBe("draft");
    await db.begin(async tx => {
      await requireGeneration(tx, true);
      await tx`update resource set current_version=2 where key='Group/reviewers'`;
      await append(tx, { ...group, member: group.member.slice(1) }, 2);
    });
    const later = join(scratch, "later");
    await advance(copy, prior, later, await backup(db, later), async () => {});
    for (const path of paths) {
      await expect(engine.read(reader("former"), path)).rejects.toMatchObject({ status: 404 });
      expect((await engine.read(reader("remaining"), path)).id).toBe("draft");
    }
    expect((await engine.search(reader("former"), "Task?_id=draft")).total).toBe(0);
    expect((await engine.search(reader("remaining"), "Task?_id=draft")).total).toBe(1);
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
  test("archive validation checks the latest version of every key, including tombstones", async () => {
    const db = await fresh();
    await seed(db, ["a", "b"].map(id => ({
      scope: "public", resource: { resourceType: "Practitioner", id },
    })));
    await db`insert into revision(key,scope,version,body) values ('Practitioner/b','public',2,null)`;
    await expect(backup(db, join(scratch, "later"))).rejects.toThrow("Inconsistent revision head");
    await db`update resource set current_version=2 where key='Practitioner/b'`;
    await expect(verifyIndex(db)).rejects.toThrow("tombstone");
    await db`update resource set deleted=true where key='Practitioner/b'`;
    const saved = await backup(db, dir);
    expect(saved.files.resource.rows).toBe(2);
    expect(saved.files.revision.rows).toBe(3);
    // A correctly checksummed resource stream can still point past the
    // last stored revision. Reject it before committing the restore.
    const path = join(dir, "resource.ndjson");
    const missing = (await readFile(path, "utf8")).replace('"current_version":2', '"current_version":3');
    await writeFile(path, missing);
    saved.files.resource.sha256 = createHash("sha256").update(missing).digest("hex");
    await writeFile(join(dir, "manifest.json"), JSON.stringify(saved));
    const copy = await fresh();
    await expect(restore(copy, dir)).rejects.toThrow("resource_key_current_version_fkey");
    expect(await copy`select from resource`).toHaveLength(0);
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
