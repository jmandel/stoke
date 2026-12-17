import { expect, test } from "bun:test";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importSourceExt } from "../src/connectathon/model";
import { initialize, seed } from "../src/engine/store";
import { confluenceKeySystem, namePin, sha, type AuthorEvidence } from "../src/port/confluenceAuthors";
import { prepareAuthors, sourceEdit } from "./confluence-author-evidence";
import { authorPlan, importAuthors } from "./engine-preview-authors";
import { revisionDocument } from "./source-revisions";
import { useContentFixture } from "./fixtures/content";

useContentFixture();

const when = "2025-01-01T01:02:03.000Z";
const by = { displayName: "Original credit", userKey: "source-id" };
const version = { when, by, number: 1 };
const source = { id: "42", version, space: { key: "FHIRI" } };
const old = { ...source, space: "FHIRI", body: { value: "<p>Old text</p>" } };
const doc = revisionDocument(source, old, {});
const evidence: AuthorEvidence = {
  edits: { [doc.id]: sourceEdit(when, by) },
  pages: { "cf-42": { space: "FHIRI", current: doc.id } }, reviewed: {},
};
const account = {
  resourceType: "Practitioner", id: "account", active: false,
  name: [{ text: "Current name" }], identifier: [{ system: confluenceKeySystem, value: by.userKey }],
};
const other = { resourceType: "Practitioner", id: "other", name: [{ text: by.displayName }] };
const page = {
  resourceType: "Composition", id: "cf-42", status: "final", date: when,
  title: "Minutes", type: { text: "Page" }, subject: { reference: "Group/cf-fhiri" },
  extension: [importSourceExt({ pageId: "42", imported: "2026-12-01", lastEdited: when })],
  author: [{ reference: "Practitioner/u-importer" }],
};
const author = [{ display: by.displayName, reference: "Practitioner/account" }];

test("a stable key links the original display even when names change or collide", () => {
  const credit = (key: string) => key === by.userKey ? account.id : undefined;
  expect(revisionDocument(source, old, {}, credit)).toEqual({ ...doc, author });
  const anonymous = { ...old, version: { ...version, by: { displayName: by.displayName } } };
  expect(revisionDocument(source, anonymous, {}, credit)).toEqual(doc);
  const plan = authorPlan(evidence, [other, account]);
  expect(plan.document(doc)).toEqual({ ...doc, author });
  expect(plan.document({ ...doc, author })).toBeUndefined();
  expect(plan.document({ ...doc, author: [{ ...author[0], reference: "Practitioner/other" }] })).toBeUndefined();
  expect(plan.docs).toMatchObject({ changed: 1, linked: 1, conflict: 1 });
  for (const changed of [
    { date: "2020-01-01" }, { author: [{ display: "Different" }] }, { id: "cf-rev-42-2" },
    { context: { related: [{ reference: "Composition/cf-43" }] } }, { identifier: [] }, { type: {} },
  ]) expect(plan.document({ ...doc, ...changed })).toBeUndefined();
  expect(authorPlan(evidence, [other]).document(doc)).toBeUndefined();
  expect(authorPlan(evidence, [account, { ...account, id: "duplicate" }]).document(doc)).toBeUndefined();
});

test("a reviewed exact key needs a current target and cannot silently override a conflicting account", () => {
  const reviewed = { [sha(by.userKey)]: { target: other.id, name: namePin(by.displayName) } };
  const input = { ...evidence, reviewed };
  expect(authorPlan(input, [other]).document(doc)?.author[0].reference).toBe("Practitioner/other");
  expect(authorPlan(input, [other, account]).document(doc)).toBeUndefined();
  expect(authorPlan(input, [{ ...other, name: [{ text: "Changed" }] }]).document(doc)).toBeUndefined();
  expect(authorPlan(input, []).document(doc)).toBeUndefined();
});

test("backfill an importer-only byline without replacing edited, draft or already credited pages", () => {
  const plan = authorPlan(evidence, [account]);
  const result = plan.page(page, false);
  expect(result.attester[0].party.reference).toBe("Practitioner/account");
  expect(result.author).toEqual([...page.author, { reference: "Practitioner/account" }]);
  expect(plan.page(result, false)).toBeUndefined();
  expect(plan.page(page, true)).toBeUndefined();
  expect(plan.page({ ...page, status: "amended" }, false)).toBeUndefined();
  expect(plan.page({ ...page, attester: [{ mode: "official", time: when, party: { reference: "Practitioner/other" } }] }, false)).toBeUndefined();
});

const url = process.env.ENGINE_TEST_DB;
test.skipIf(!url)("offline author install appends once, reindexes and leaves protected documents intact", async () => {
  const name = "authors_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  await admin.unsafe("create database " + name);
  const db = new SQL(new URL("/" + name, url!).href);
  try {
    await initialize(db);
    const hidden = { ...doc, id: "cf-rev-42-2" };
    const input = { ...evidence, edits: { ...evidence.edits, [hidden.id]: sourceEdit(when, by) } };
    await seed(db, [
      ...[account, page, doc].map(resource => ({ scope: "public", resource })),
      { scope: "private", resource: hidden },
    ]);
    const check = await importAuthors(db, input);
    expect(check.documents.changed).toBe(1);
    expect(check.pages.changed).toBe(1);
    expect(await importAuthors(db, input, true)).toEqual(check);
    expect((await importAuthors(db, input, true)).documents.changed).toBe(0);
    const rows = await db`select body from revision where key='DocumentReference/cf-rev-42-1' order by version`;
    expect(rows.length).toBe(2);
    const [before, after] = rows.map((r: any) => JSON.parse(r.body));
    expect(after).toEqual({ ...before, meta: after.meta, author });
    expect(await db`select key from term where code='author' and value='Practitioner/account'`).toHaveLength(2);
    expect(await db`select key from revision where scope='private' and version>1`).toHaveLength(0);
  } finally {
    await db.close();
    await admin.unsafe("drop database " + name + " with (force)");
    await admin.close();
  }
});

test("the private builder reconciles stripped heads by frozen key and ID, never a matching display", () => {
  const root = mkdtempSync(join(tmpdir(), "author-evidence-"));
  const run = join(root, "runs/build"), inputs = join(root, "inputs"), path = join(root, "source.db");
  try {
    mkdirSync(join(run, "review"), { recursive: true });
    mkdirSync(inputs);
    const db = new Database(path);
    db.exec(`
      create table spaces(space_key,space_type,space_status,default_included,excluded_reason,page_count);
      insert into spaces values ('FHIRI','global','current',1,null,1);
      create table pages(id,space_key,parent_id,ancestors_json,is_deleted,version_number,version_when,version_by_key,creator_key,version_by);
      insert into pages values (42,'FHIRI',null,'[]',0,2,'2025-06-01T00:00:00Z','source-id','source-id',null);
      create table users(user_key,display_name);
      insert into users values ('source-id','Original credit');
      create table excluded_pages(id);
      create table comments(page_id,space_key);
      create table attachments(page_id,space_key);
      create table revisions(page,version,status,data);
    `);
    db.query("insert into revisions values (42,1,200,?)").run(Bun.zstdCompressSync(Buffer.from(JSON.stringify(old))));
    db.close();
    const stripped = { ...account, identifier: undefined };
    const duplicateName = { ...stripped, id: "same-name" };
    const save = (file: string, text: string) => {
      writeFileSync(file, text);
      return sha(text);
    };
    const people = (file: string, rows: any[]) => save(join(inputs, file),
      rows.map(p => JSON.stringify({ scope: "public", key: "Practitioner/" + p.id, body: JSON.stringify(p) })).join("\n"));
    const profile = "profile-practitioners.ndjson", original = "confluence-practitioners.ndjson";
    const manifest = {
      bindings: save(join(run, "review/bindings.json"), "[]"),
      inputs: { [profile]: people(profile, [duplicateName, stripped]), [original]: people(original, [account]) },
    };
    save(join(run, "manifest.json"), JSON.stringify(manifest));
    const prepared = prepareAuthors(path, run);
    expect(prepared.edits["cf-rev-42-2"].author).toBe(prepared.edits["cf-rev-42-1"].author);
    expect(JSON.stringify(prepared)).not.toContain(by.userKey);
    expect(JSON.stringify(prepared)).not.toContain(by.displayName);
    expect(authorPlan(prepared, [duplicateName, stripped]).document(doc)?.author).toEqual(author);
    expect(authorPlan(prepared, [duplicateName]).document(doc)).toBeUndefined();
    people(original, [duplicateName]);
    expect(() => prepareAuthors(path, run)).toThrow("Changed Practitioner inventory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
