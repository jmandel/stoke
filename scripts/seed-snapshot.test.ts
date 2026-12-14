import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedSnapshot } from "./seed-snapshot";
import { stageFiles } from "./release-files";
import { digest } from "../src/port/pageImage";

test("seed freezes versioned file references and verifies the selected bytes in the collection", async () => {
  const root = mkdtempSync(join(tmpdir(), "seed-"));
  const source = join(root, "source.db");
  const target = join(root, "snapshot.db");
  const db = new Database(source);
  try {
    db.exec(`
      pragma user_version=2;
      create table pages(id,space_key,title,is_deleted,body_storage);
      insert into pages values(1,'WG','Minutes',0,'');
      create table attachments(id,page_id,space_key,title,media_type,file_size,version_number);
      insert into attachments values(42,1,'WG','doc.pdf','application/pdf',3,1);
      create table excluded_pages(id);
      create table revisions(page,version);
      create table issues(key);
      create table raw_items(kind,id);
      insert into raw_items values('space-backup',1);
      create table raw(kind);
      create table file_transfers(id,key,status,sha256);
      create table attachment_blobs(sha256,codec,data);
    `);
    for (const table of [
      "spaces",
      "users",
      "comments",
      "templates",
      "page_macros",
      "restricted",
      "filters",
      "filter_dependencies",
    ])
      db.exec(`create table ${table}(id)`);
    const bytes = Buffer.from("abc");
    db.run("insert into attachment_blobs values(?,'identity',?)", [
      digest(bytes),
      bytes,
    ]);
    db.run("insert into file_transfers values(1,'cf-att-42-v1',200,?)", [
      digest(bytes),
    ]);
    seedSnapshot(source, target);
    const copy = new Database(target, {readonly:true});
    expect(copy.query("pragma user_version").get()).toEqual({user_version:2});
    copy.close();
    db.exec("delete from file_transfers");
    const frozen = new Database(target, { readonly: true });
    expect(frozen.query("select * from raw_items").all()).toEqual([]);
    expect(
      frozen
        .query("select name from sqlite_master where name='attachment_blobs'")
        .all()
    ).toEqual([]);
    frozen.close();
    const stage = (out: string) =>
      stageFiles(target, [{ id: 1, space_key: "WG" }], out, root, out, source);
    mkdirSync(join(root, "ok"));
    mkdirSync(join(root, "bad"));
    stage(join(root, "ok"));
    expect(await Bun.file(join(root, "ok/files/cf-att-42-v1")).text()).toBe(
      "abc"
    );
    db.exec("update attachment_blobs set data=x'646566'");
    expect(() => stage(join(root, "bad"))).toThrow(
      "Invalid archived attachment"
    );
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});
