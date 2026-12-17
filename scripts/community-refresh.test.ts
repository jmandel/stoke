import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { gzipSync } from "node:zlib";
import { inventory, prepareUnits } from "../src/port/communityOrganizations";
import { readRevisions } from "./community-refresh";
import { useContentFixture } from "./fixtures/content";

useContentFixture();

test("keeping a small slice still checks other raw IDs and every restriction", () => {
  const db = new Database(":memory:");
  const updated = "2020-01-01T00:00:00Z";
  const key = "FHIR-1";
  const { issue } = prepareUnits(inventory([], []));
  const row = issue({ key, project: "FHIR", updated_at: updated }, "12");
  const raw = { key, id: "12", fields: { updated } };
  try {
    db.exec(`create table issues(key text,data text);
      create table restricted(key text);
      create table raw(id integer primary key,kind text,key text,body blob)`);
    for (const k of [key, "FHIR-2"])
      db.run("insert into issues values (?, ?)", [k, JSON.stringify({ key: k, updated_at: updated })]);
    function records(...issues: unknown[]) {
      db.exec("delete from raw");
      db.run("insert into raw(kind,key,body) values('search','FHIR:0',?)",
        [gzipSync(JSON.stringify({ issues }))]);
      return readRevisions(db, [row]);
    }
    expect(records(raw, raw).size).toBe(1);
    expect(records(raw, { ...raw, key: "FHIR-2", id: "13" }).size).toBe(1);
    expect(records(raw, { ...raw, key: "FHIR-2" }).size).toBe(0);
    expect(records(raw, { ...raw, changelog: { histories: [] } }).size).toBe(0);
    expect(records(raw, { ...raw, fields: { security: { id: "lock" } } }).size).toBe(0);
    db.exec("insert into restricted values ('FHIR-1')");
    expect(records(raw).size).toBe(0);
  } finally {
    db.close();
  }
});
