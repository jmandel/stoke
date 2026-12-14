import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { publicSpaces } from "./public-spaces";

test("publication requires both space approval and a complete restriction-filtered tree", () => {
  const root = process.env.HOME + "/hobby/.agent-scratch";
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(root + "/public-");
  const file = dir + "/sample.db";
  const db = new Database(file);
  try {
    db.exec(`
    create table spaces(space_key text,space_type text default 'global',space_status text default 'current',default_included integer default 1,excluded_reason text,page_count integer default 1);
    create table pages(id integer primary key,space_key text,parent_id integer,ancestors_json text default '[]',is_deleted integer default 0);
    create table excluded_pages(id integer primary key);
    create table comments(page_id integer,space_key text);
    create table attachments(page_id integer,space_key text);
    insert into spaces(space_key) values ('FHIRI'),('AP'),('Ant'),('MnM'),('CFO'),('HL7BM'),('HL7P'),('CTO'),('ZA'),('FT'),('BF'),('GSC'),('MR2'),('HSC'),('HL7UK'),('TSC'),('COD'),('HEU'),('DVP'),('CAR'),('BPMDEV'),('NEW');
    insert into spaces(space_key,excluded_reason) values ('FMG','private');
    insert into pages(id,space_key) values (1,'FHIRI');
    insert into excluded_pages values(2);
    `);
    expect(publicSpaces(file)).toEqual(["AP", "Ant", "FHIRI", "MnM"]);
    for (const sql of [
      "insert into pages(id,space_key) values(2,'AP')",
      "insert into pages(id,space_key) values(2,'FHIRI')",
      'update pages set ancestors_json=\'[{"id":"2"}]\'',
      "update pages set parent_id=3",
      "insert into comments values(1,'MnM')",
      "insert into attachments values(2,'FHIRI')",
    ]) {
      db.exec(sql);
      expect(() => publicSpaces(file)).toThrow("Unsafe or incomplete");
      db.exec(
        "delete from pages where id=2;update pages set parent_id=null,ancestors_json='[]';delete from comments;delete from attachments"
      );
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { publicText } from "./public-text";
test("public meeting fields omit explicit access codes and URL parameters", () => {
  for (const input of [
    "?pwd=123456&stay=yes",
    "?pwd%3D123456",
    "**Passcode:** 123456",
    "<strong>Password:</strong> 123456",
    "?x=1&amp;pwd=123456",
  ]) {
    expect(publicText(input)).not.toContain("123456");
    expect(publicText(publicText(input))).toBe(publicText(input));
  }
  expect(publicText("Password policies")).toBe("Password policies");
});

test("public profile links retain ordinary handles without publishing account addresses", () => {
  for (const link of [
    "/display/~user%40example.org",
    "/secure/ViewProfile.jspa?name=user@example.org",
  ])
    expect(publicText(link)).not.toContain("example.org");
  expect(publicText("/display/~user")).toBe("/display/~user");
});
