import { parseDecisions } from "./refresh";
import { collectionId, hash } from "./source";
import { collectionExtension, collectionOf } from "../../src/forms/collection";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { compile, selections } from "./archive-r4";
import { familyFor } from "./families";
import { pageAnchors, suggestion, entryFingerprint } from "./placement";
import { inspect } from "./prepare";
import { replay } from "./replay";
import { validateResource } from "../../src/engine/wire";
const ignore = () => {};
const f = (name: string, type: string) => ({ name, type, title: name });
const family = familyFor("sessions", new Set(["tracks"]));
const row = {
  id: "local",
  created: "1710000000000",
  answers: {
    tracks: "<values><label>Former label</label>1</values><values>2</values>",
    legacy: "unlisted",
    ok: "false",
    date: "1710028800000",
    start: "36000000",
    contactphone: "0012",
    captcha: "skip",
    __useragent: "skip",
  },
};
test("typed answers, original coded labels, supplemental historical questions, no CAPTCHA", () => {
  const s = compile(
    family,
    [
      { ...f("tracks", "checkbox_group"), valuePairs: [{ id: "1", value: "New label" }] },
      f("date", "date"),
      f("ok", "checkbox"),
      f("contactphone", "number"),
      f("start", "time"),
      f("captcha", "captcha"),
    ],
    [row],
    ignore,
  );
  const qr = s.convert("1", "sessions", row, ignore, ignore);
  for (const r of [s.questionnaire, qr]) validateResource(r);
  const a = Object.fromEntries(qr.item!.map((it) => [it.linkId, it.answer]));
  expect(a.tracks).toEqual([{ valueCoding: { code: "1", display: "Former label" } }, { valueCoding: { code: "2" } }]);
  expect(a.ok).toEqual([{ valueBoolean: false }]);
  expect(a.contactphone).toEqual([{ valueString: "0012" }]);
  expect(a.start).toEqual([{ valueTime: "10:00:00" }]);
  expect(a.date).toEqual([{ valueDate: "2024-03-10" }]);
  expect(a.legacy).toEqual([{ valueString: "unlisted" }]);
  expect(JSON.stringify(qr)).not.toContain("skip");
  expect(qr.questionnaire).toBe(s.canonical);
});
test("answer changes retain identity, template changes version, collection changes identity", () => {
  const fields = [f("tracks", "text")];
  const r = { ...row, answers: { tracks: "ABC" } };
  const s = compile(family, fields, [r], ignore);
  const id = s.convert("1", "sessions", r, ignore, ignore).id;
  expect(s.convert("2", "sessions", r, ignore, ignore).id).not.toBe(id);
  const changed = compile(family, [{ ...fields[0], required: true }], [r], ignore);
  expect(s.questionnaire.url).toBe(changed.questionnaire.url);
  expect(s.canonical).not.toBe(changed.canonical);
  expect(changed.convert("1", "sessions", { ...r, answers: { tracks: "XYZ" } }, ignore, ignore).id).toBe(id);
  const pair = [r, { ...r, id: "second" }];
  const choice = {
    page: 1,
    name: "example",
    reason: "more detail",
    preferredEntry: "second",
    fingerprint: entryFingerprint(pair),
  };
  expect(suggestion(pair, choice)?.preferredEntry).toBe("second");
  expect(suggestion([...pair, r], choice)?.reason).toBe("review-again");
});
test("both XML encodings preserve multiple values and versioned files", () => {
  expect(
    selections('<values><value label="A &amp; B">x</value><value>y</value></values>').map((v) => [v.value, v.label]),
  ).toEqual([
    ["x", "A & B"],
    ["y", ""],
  ]);
  expect(selections("<values/>")).toEqual([]);
  const values = selections(
    '<values><id>42</id><version>3</version>a.pdf</values><values><value id="43" version="4">b.pdf</value></values>',
  );
  expect(values.map((v) => [v.id, v.version, v.value])).toEqual([
    ["42", "3", "a.pdf"],
    ["43", "4", "b.pdf"],
  ]);
  expect(() => selections("<values><unsupported>data</unsupported></values>")).toThrow();
});
test("wrapper embeds both PSS datasets at the same macro without collapsing them", () => {
  const xml = 'prefix<ac:structured-macro ac:name="pss-simple" ac:macro-id="x"/>tail';
  const anchors = pageAnchors("1", 1, xml);
  expect(anchors.map((x) => x.name)).toEqual(["form", "myauditform"]);
  expect(anchors.map((x) => x.mode)).toEqual(["request", "history"]);
  expect(xml.slice(anchors[0].start, anchors[0].end)).toEndWith("/>");
});
test("completed archive replay is deterministic, scoped, and fails closed on corruption", () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-replay-"));
  const path = join(dir, "test.db");
  const db = new Database(path, { create: true });
  try {
    db.exec(`CREATE TABLE runs(run,finished);
 INSERT INTO runs VALUES(1,'done'),(2,null);
 CREATE TABLE forms(run,page,name,status,entries);
 CREATE TABLE entries(run,page,name,id,created,answers);
 CREATE TABLE form_versions(run,page,name,kind,sha256);
 CREATE TABLE payloads(sha256,data);
 CREATE TABLE attachments(run,page,id,version,blob_key,sha256);
 CREATE TABLE placements(run,page,storage,name);
 CREATE TABLE source_pages(run,page,version,xml);
 CREATE TABLE exceptions(run,page,name,reason);
 INSERT INTO forms VALUES (1,9,'attendance','denied',null);`);
    function payload(page: number, name: string, kind: string, obj: unknown) {
      const data = Buffer.from(JSON.stringify(obj));
      const sha = createHash("sha256").update(data).digest("hex");
      db.run("insert into payloads values(?,?)", [sha, Bun.zstdCompressSync(data)]);
      db.run("insert into form_versions values(1,?,?,?,?)", [page, name, kind, sha]);
    }
    const pageXml = (page: number, xml: string) =>
      db.run("insert into source_pages values(1,?,7,?)", [page, Bun.zstdCompressSync(Buffer.from(xml))]);
    for (const [p, n] of [
      [1, "InformativePubRequest"],
      [2, "NormativePubRequest"],
    ] as const) {
      db.run("insert into forms values(1,?,?,?,?)", [p, n, p === 1 ? "exported" : "denied", p === 1 ? 1 : null]);
      payload(p, n, "definition", { formName: n, fields: { name: f("name", "text") } });
      db.run("insert into placements values(1,?,?,?)", [p, p, n]);
      pageXml(
        p,
        '<ac:structured-macro ac:macro-id="wrapper" ac:name="' +
          (p === 1 ? "informative" : "normative") +
          '-publication-request"/>',
      );
    }
    payload(1, "InformativePubRequest", "raw", {
      data: "<list><entry><id>one</id><createdBy>person</createdBy><fields><name>A</name></fields></entry></list>",
    });
    db.run("insert into entries values(1,1,'InformativePubRequest','one','1710000000000',?)", [
      JSON.stringify({ name: "A" }),
    ]);
    db.run("insert into placements values(1,3,1,'InformativePubRequest')");
    pageXml(
      3,
      '<ac:structured-macro ac:macro-id="table" ac:name="confiform-table"><ac:parameter ac:name="formName">InformativePubRequest</ac:parameter><ac:parameter ac:name="pageTitle">Elsewhere</ac:parameter></ac:structured-macro>',
    );
    const a = join(dir, "a"),
      b = join(dir, "b");
    expect(() => replay(path, a)).toThrow("completed");
    const first = replay(path, a, 1);
    expect(first).toMatchObject({
      questionnaires: 1,
      responses: 1,
      definitions: 2,
      denied: 1,
      crossPage: 1,
      anchorsMissing: 0,
    });
    expect(() => replay(path, a, 1)).toThrow();
    replay(path, b, 1);
    for (const file of readdirSync(a))
      expect(readFileSync(join(a, file)).equals(readFileSync(join(b, file)))).toBe(true);
    const qr = JSON.parse(readFileSync(join(a, "QuestionnaireResponse.ndjson"), "utf8"));
    const placements = readFileSync(join(a, "placements.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((v) => JSON.parse(v));
    expect(qr.author.identifier.value).toBe("person");
    expect(placements[0].collection).toBe(placements[2].collection);
    expect(placements[1].collection).not.toBe(placements[2].collection);
    const {
      summary: { snapshot },
      approve,
      forSite,
    } = inspect(path, a, 1);
    const grant = {
      collection: placements[0].collection,
      scope: "private",
      reviewer: "reviewer",
      access: "all-records-and-fields" as const,
      pages: [1, 3],
    };
    const example = forSite("stoke", new Set([1]));
    const response = example.resources[2].resource;
    expect(response.item).toEqual(qr.item);
    expect(response.author).toBeUndefined();
    expect(response.identifier.value).toBe(response.id);
    expect(example.pages[0].replacement?.after).toContain("page-form");
    expect(forSite("woodear", new Set([1])).resources[2].resource.author).toEqual(qr.author);
    expect(forSite("stoke", new Set([3])).pages[0].anchors[0].block.view).toBe("unavailable");
    const denied = { ...grant, collection: placements[1].collection, pages: [2] };
    expect(approve({ snapshot, grants: [] }).resources).toEqual([]);
    expect(() => approve({ snapshot: "changed", grants: [grant] })).toThrow();
    expect(() => approve({ snapshot, grants: [denied] })).toThrow();
    const partial = { ...grant, fields: ["name"] };
    expect(() => approve({ snapshot, grants: [partial] })).toThrow("whole-collection");
    expect(() => approve({ snapshot, grants: [grant, grant] })).toThrow();
    expect(() => approve({ snapshot, grants: [{ ...grant, pages: [3] }] })).toThrow();
    const definition = approve({ snapshot, grants: [{ ...denied, access: "definition" }] });
    expect(definition.resources).toHaveLength(2);
    expect(definition.pages[0].anchors[0].block.view).toBe("unavailable");
    expect(definition.pages[0].anchors[0].block.collection).toEndWith("/" + denied.collection);
    const pkg = approve({ snapshot, grants: [grant] });
    expect(pkg.resources).toHaveLength(3);
    expect(collectionOf(pkg.resources[1].resource)).toMatchObject({
      id: grant.collection, home: "cf-1", status: "closed", questionnaire: qr.questionnaire,
      submit: "disabled", amend: "disabled", visibility: "readers",
    });
    expect(pkg.resources[2].resource).toEqual({ ...qr, extension: [collectionExtension(grant.collection)] });
    expect(pkg.pages.map((p) => p.page)).toEqual([1, 3]);
    const [local, remote] = pkg.pages.map((p) => p.anchors[0].block);
    expect(remote).toEqual({ ...local, view: "table", columns: [] });
    expect(approve({ snapshot, grants: [{ ...grant, pages: [1] }] }).pages).toHaveLength(1);
    const prior = { page: 72, name: "Old publication request" };
    const stable = collectionId("72", prior.name);
    const mapping = { ...prior, source: { page: 1, name: "InformativePubRequest" }, templateName: "InformativePubRequest",
      reviewer: "reviewer", reason: "verified migration log" };
    const aliases = parseDecisions({ version: 1, decisions: { [stable]: mapping } });
    const moved = join(dir, "moved");
    replay(path, moved, 1, aliases);
    const migrated = inspect(path, moved, 1, aliases).forSite("woodear", new Set([1, 3]));
    expect(migrated.pages.map(p => p.anchors[0].block.collection)).toEqual(["Basic/" + stable, "Basic/" + stable]);
    expect(collectionOf(migrated.resources[1].resource)?.home).toBe("cf-1");
    expect(migrated.resources[2].resource.id).toBe("cfm-" + hash([stable, "one"]));
    expect(migrated.resources[2].resource.questionnaire).toBe(qr.questionnaire);
    expect(() => parseDecisions({ version: 1, decisions: { [stable]: mapping,
      [collectionId("73", prior.name)]: { ...mapping, page: 73 } } })).toThrow("Conflicting");
    db.run("update entries set id='mismatch'");
    expect(() => replay(path, join(dir, "c"), 1)).toThrow("Unmatched entry ID");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
