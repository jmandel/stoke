import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseContentDecisions } from "../src/port/contentPolicy";
import { useContentFixture } from "./fixtures/content";
import fixture from "./fixtures/content-decisions.json";
import { reviewContent } from "./review-content";

useContentFixture();

test("content decisions reject incomplete, duplicate or contradictory reviews", () => {
  expect(() => parseContentDecisions({ version: 1 })).toThrow();
  const [row] = fixture.approvedRoleComments;
  for (const approvedRoleComments of [[row, row], [{ ...row, role: "Unknown" }], [{ ...row, issue: fixture.withheldIssues[0] }]]) {
    expect(() => parseContentDecisions({ ...fixture, approvedRoleComments })).toThrow();
  }
});

test("content changes report new keys, omitted subtrees and stale decisions without titles", () => {
  const dir = mkdtempSync(join(tmpdir(), "content-"));
  const file = join(dir, "community.db");
  const db = new Database(file);
  try {
    db.exec(`
      create table spaces(space_key,space_type default 'global',space_status default 'current',default_included default 1,excluded_reason,page_count default 1);
      create table pages(id integer primary key,space_key,parent_id,ancestors_json default '[]',is_deleted default 0,version_number default 1,version_when);
      create table excluded_pages(id);
      create table comments(page_id,space_key);
      create table attachments(page_id,space_key);
      create table issues(key text primary key, data text);
      insert into spaces(space_key) values ('FHIRI'),('NEW');
      insert into pages(id,space_key,parent_id) values (42,'FHIRI',null),(990099,'FHIRI',null),(43,'FHIRI',990099);
      insert into issues values ('FHIR-1','{"key":"FHIR-1","summary":"private title"}');
    `);
    const { inventory, missing } = reviewContent(file);
    expect(inventory.pages).toEqual(["42"]);
    expect(inventory.unapprovedSpaces).toEqual(["NEW"]);
    expect(missing.pageRoots).toEqual([]);
    expect(missing.withheldIssues).toEqual(["FHIR-9999998"]);
    db.exec(`delete from pages where id=42; insert into issues values ('NEW-1','{"key":"NEW-1"}')`);
    const report = reviewContent(file, inventory);
    expect(report.changes?.issues.added).toEqual(["NEW-1"]);
    expect(report.changes?.pages.removed).toEqual(["42"]);
    expect(report.inventory.unconfiguredProjects).toEqual(["NEW"]);
    expect(JSON.stringify(report)).not.toContain("private title");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
