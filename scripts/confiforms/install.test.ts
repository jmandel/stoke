import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { contentFixture } from "../fixtures/content";
import { collectionExtension, responseCollection } from "../../src/forms/collection";
import { importSourceExt } from "../../src/connectathon/model";
import { searchFixture } from "../../src/engine/search/search-fixture";
import { seed } from "../../src/engine/store";
import { convertStorage, portedPageMarkdown } from "../../src/port/confluence";
import { sha } from "../../src/port/confluenceAuthors";
import { applyData, sourceDocument } from "../../src/wiki/structured";
import { compositionToPage, markdownToSections, pageComposition, sectionsToMarkdown } from "../../src/wiki/model";
import { loadPageForm, pageFormBlock } from "../../src/wiki/pageForm";
import { compile } from "./archive-r4";
import { familyFor } from "./families";
import { importForms, restorePage, verify } from "./install";
import { documentCollection, archiveCollection, checkBlocks, type ApprovedForms } from "./package";
import { pageAnchors } from "./placement";
import { collectionId } from "./source";

const xml = '<p>Before 📋</p><ac:structured-macro ac:name="publication-requests" ac:macro-id="verified"/><p>After</p>';
const name = "pubrequest";
const row = { id: "same-entry", created: "1710000000000", answers: { notes: "Synthetic value" } };
const ignore = () => {};
const schema = compile(
  familyFor(name, new Set(["notes"])),
  [{ name: "notes", title: "Notes", type: "text" }],
  [row],
  ignore,
);
const q = schema.questionnaire;
const scope = "committee";
const when = "2026-01-03T12:00:00Z";

function fixture() {
  const pkg: ApprovedForms = {
    format: 2,
    snapshot: sha("synthetic"),
    collections: [],
    pages: [],
    resources: [{ scope, resource: q }],
  };
  const pages = [1, 2].map((page) => {
    const id = String(page);
    const source = { id, space: { key: "EXAMPLE" }, version: { number: 7, when } };
    const qr = schema.convert(id, name, row, ignore, ignore);
    const system = qr.identifier.system;
    pkg.collections.push({
      storage: page,
      scope,
      pages: [page],
      reviewer: "reviewer",
      collection: collectionId(id, name),
      access: "all-records-and-fields",
      system,
      form: q.id,
      count: 1,
    });
    const collection = collectionId(id, name);
    pkg.resources.push({ scope, resource: archiveCollection(collection, page, q) });
    pkg.resources.push({ scope, resource: { ...qr, extension: [collectionExtension(collection)] } });
    const { macro, id: macroId, start, end } = pageAnchors(id, 7, xml)[0];
    const block = { collection: "Basic/" + collection, view: "answer" as const };
    const archivedForms = {
      page,
      version: 7,
      xmlSha256: sha(xml),
      anchors: [{ id: macroId!, macro, start, end, block }],
    };
    pkg.pages.push(archivedForms);
    const out = convertStorage(xml, { pageId: id, sourceVersion: 7, archivedForms });
    const { markdown, url } = portedPageMarkdown(source, out);
    checkBlocks(markdown, archivedForms);
    const resource = pageComposition({
      id: "cf-" + id,
      title: "Example",
      date: when,
      space: "cf-example",
      author: "u-importer",
      sections: markdownToSections(markdown),
    });
    resource.extension = [importSourceExt({ url, pageId: id, lastEdited: when, imported: "2026-12-16" })];
    return { scope, resource };
  });
  return { pkg, pages };
}

test("anchor requires the exact page, version, source XML, macro ID and UTF-16 range", () => {
  const archivedForms = fixture().pkg.pages[0];
  const ctx = { pageId: "1", sourceVersion: 7, archivedForms };
  const anchor = archivedForms.anchors[0];
  expect(convertStorage(xml, ctx).markdown).toBe("Before 📋\n\n" + pageFormBlock(anchor.block) + "\n\nAfter\n");
  expect(convertStorage(xml, { pageId: "1" }).markdown).not.toContain("page-form");
  for (const changed of [{ sourceVersion: 8 }, { pageId: "2" }])
    expect(() => convertStorage(xml, { ...ctx, ...changed })).toThrow("Stale");
  expect(() => convertStorage(xml.replace("Before", "Before "), ctx)).toThrow("Stale");
  for (const changed of [{ id: "wrong" }, { macro: "other" }, { start: anchor.start - 1 }, { end: anchor.end + 1 }])
    expect(() =>
      convertStorage(xml, { ...ctx, archivedForms: { ...archivedForms, anchors: [{ ...anchor, ...changed }] } }),
    ).toThrow("Stale");
});

test("the wiki port emits only references directly from SQLite for an approved current source page", async () => {
  const { pkg } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "stoke-archived-forms-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.method !== "GET") throw Error("Unexpected write");
      return new URL(req.url).search
        ? Response.json({ resourceType: "Bundle", type: "searchset", total: 0 })
        : new Response(null, { status: 404 });
    },
  });
  try {
    mkdirSync(join(dir, "pages"));
    mkdirSync(join(dir, "exports/confluence"), { recursive: true });
    mkdirSync(join(dir, "overlay"), { recursive: true });
    writeFileSync(join(dir, "overlay/decisions.json"), JSON.stringify({ version: 1, decisions: {} }));
    const wikiDb = new Database(join(dir, "exports/confluence/data.db"));
    wikiDb.exec(`
      create table spaces(space_key,space_type,space_status,default_included,excluded_reason,page_count);
      insert into spaces values ('FHIRI','global','current',1,null,2);
      create table pages(id,space_key,title,parent_id,ancestors_json,version_number,version_when,is_deleted);
      create table excluded_pages(id);
      create table comments(page_id,space_key);
      create table attachments(page_id,space_key);
    `);
    const formsDb = new Database(join(dir, "exports/confluence/confiforms.db"));
    formsDb.exec(`
      create table runs(run integer primary key, finished text);
      insert into runs values (1, '2026-01-03T12:00:00Z');
      create table forms(run int, page int, name text, status text, entries int);
      create table form_versions(run int, page int, name text, kind text, sha256 text);
      create table payloads(sha256 text primary key, data blob);
      create table attachments(run int, page int, id text, version int, blob_key text, sha256 text);
      create table entries(run int, page int, name text, id text, created text, answers text);
      create table placements(run int, page int, storage int, name text);
      create table source_pages(run int, page int, version int, xml blob);
      create table exceptions(run int, reason text, page int, name text);
    `);
    const defBytes = Buffer.from(
      JSON.stringify({ formName: name, fields: { notes: { name: "notes", title: "Notes", type: "text" } } }),
    );
    const defSha = sha(defBytes);
    formsDb.run("insert into payloads values (?,?)", [defSha, Bun.zstdCompressSync(defBytes)]);
    const rawBytes = Buffer.from(
      JSON.stringify({
        data: `<list><entry><id>${row.id}</id><createdBy>person</createdBy><fields><notes>Synthetic value</notes></fields></entry></list>`,
      }),
    );
    const rawSha = sha(rawBytes);
    formsDb.run("insert into payloads values (?,?)", [rawSha, Bun.zstdCompressSync(rawBytes)]);
    for (const page of pkg.pages) {
      const id = String(page.page);
      wikiDb.run("insert into pages values (?,'FHIRI',?,null,'[]',7,?,0)", [page.page, "Example " + id, when]);
      formsDb.run("insert into forms values (1,?,?,'exported',1)", [page.page, name]);
      formsDb.run("insert into form_versions values (1,?,?,'definition',?)", [page.page, name, defSha]);
      formsDb.run("insert into form_versions values (1,?,?,'raw',?)", [page.page, name, rawSha]);
      formsDb.run("insert into entries values (1,?,?,?,?,?)", [
        page.page,
        name,
        row.id,
        row.created,
        JSON.stringify(row.answers),
      ]);
      formsDb.run("insert into placements values (1,?,?,?)", [page.page, page.page, name]);
      formsDb.run("insert into source_pages values (1,?,7,?)", [page.page, Bun.zstdCompressSync(Buffer.from(xml))]);
      writeFileSync(
        join(dir, "pages", id + ".json"),
        JSON.stringify({
          id,
          title: "Example " + id,
          space: { key: "FHIRI" },
          version: { number: 7, when },
          restrictions: { read: { restrictions: { user: [], group: [] } } },
          body: { storage: { value: xml } },
        }),
      );
    }
    wikiDb.close();
    formsDb.close();
    const proc = Bun.spawn(
      [
        Bun.which("bun")!,
        "--no-env-file",
        join(import.meta.dir, "../port-confluence.ts"),
        "http://127.0.0.1:" + server.port + "/fhir",
        "--dry-run",
        "--export",
        dir,
        "--dump",
        join(dir, "dump"),
        "--forms-site",
        "woodear",
      ],
      {
        cwd: dir,
        env: {
          STOKE_EXPORTS: join(dir, "exports"),
          STOKE_FORMS_OVERLAY: join(dir, "overlay"),
          STOKE_CONTENT_DECISIONS: contentFixture,
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const errors = await new Response(proc.stderr).text();
    expect(await proc.exited, errors).toBe(0);
    for (const page of pkg.pages) {
      const markdown = readFileSync(join(dir, "dump", page.page + ".md"), "utf8");
      expect(markdown).toContain("```page-form");
      expect(markdown).not.toContain("Synthetic value");
      expect(markdown).not.toContain("same-entry");
    }
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!process.env.ENGINE_TEST_DB)("offline native ConfiForms import", () => {
  const f = searchFixture();
  test("requires every host, isolates exact collections and versions under RLS, and is create-only", async () => {
    const { pkg, pages } = fixture();
    const pub = { actor: "visitor", epoch: "1", scopes: ["public"] };
    const member = { ...pub, actor: "member", scopes: ["public", scope] };
    const responses = "QuestionnaireResponse";
    const response = pkg.resources[2].resource;
    const key = responses + "/" + response.id;
    const block = pkg.pages[0].anchors[0].block;
    await seed(f.db, [pages[0]]);
    await expect(importForms(f.db, pkg, true)).rejects.toThrow("Missing");
    await seed(f.db, [pages[1]]);
    const stale = structuredClone(pkg);
    stale.pages[1].version++;
    await expect(importForms(f.db, stale, true)).rejects.toThrow("mismatch");
    expect((await importForms(f.db, pkg)).create).toBe(5);
    expect(await f.matchIds(member, responses, "")).toEqual([]);
    expect((await importForms(f.db, pkg, true)).create).toBe(5);
    expect((await importForms(f.db, pkg, true)).create).toBe(0);
    expect(await f.matchIds(pub, responses, "")).toEqual([]);
    await expect(f.engine.read(pub, key)).rejects.toThrow("Unavailable");
    await expect(f.engine.read(pub, "Questionnaire/" + q.id)).rejects.toThrow("Unavailable");
    expect(responseCollection(await f.engine.read(member, key))).toBe(pkg.collections[0].collection);
    const query = (canonical: string) =>
      new URLSearchParams({ collection: block.collection!, questionnaire: canonical }).toString();
    expect(await f.matchIds(pub, responses, query(schema.canonical))).toEqual([]);
    expect(await f.matchIds(member, responses, query(schema.canonical))).toEqual([response.id]);
    expect(await f.matchIds(member, responses, query(q.url + "|wrong"))).toEqual([]);
    expect(await f.matchIds(member, responses, "questionnaire=" + encodeURIComponent(schema.canonical))).toHaveLength(
      2,
    );
    const result = await loadPageForm(block, {
      read: (path) => f.engine.read(member, path),
      all: async (path) => (await f.engine.search(member, path)).entry.map((e: any) => e.resource),
    });
    expect(result.responses.map((r) => r.id)).toEqual([response.id]);
    const changed = structuredClone(pkg);
    changed.resources[2].resource.item[0].answer[0].valueString = "Changed";
    await expect(importForms(f.db, changed, true)).rejects.toThrow("Changed");
    await expect(importForms(f.db, { ...pkg, resources: [], pages: [], collections: [] }, true)).rejects.toThrow(
      "Unapproved",
    );
    expect(await f.db`select key from revision where version>1`).toHaveLength(0);
    expect(await f.db`select key from outbox`).toHaveLength(0);
  });
});

describe.skipIf(!process.env.ENGINE_TEST_DB)("incremental ConfiForms import", () => {
  const f = searchFixture();
  test("restores exact placements atomically, keeps history, refuses edited pages and can be rerun", async () => {
    const { pkg, pages } = fixture();
    for (const [i, page] of pkg.pages.entries()) {
      const ctx = { pageId: String(page.page), sourceVersion: page.version };
      const original = convertStorage(xml, ctx);
      page.replacement = {
        before: original.markdown.trim(),
        after: convertStorage(xml, { ...ctx, archivedForms: page }).markdown.trim(),
      };
      const source = { id: ctx.pageId, space: { key: "EXAMPLE" }, version: { number: 7, when } };
      const { markdown } = portedPageMarkdown(source, original);
      const resource = pages[i].resource;
      resource.section = pageComposition({
        title: resource.title,
        space: "cf-example",
        sections: markdownToSections(markdown),
      }).section;
    }
    await seed(f.db, pages);
    const changed = structuredClone(pkg);
    changed.pages[1].replacement!.before = "Another text";
    await expect(importForms(f.db, changed, true)).rejects.toThrow("changed since import");
    expect(await f.db`select key from revision where version>1`).toHaveLength(0);
    expect(await importForms(f.db, pkg)).toMatchObject({ create: 5, update: 2 });
    expect(await importForms(f.db, pkg, true)).toMatchObject({ create: 5, update: 2 });
    expect(await importForms(f.db, pkg, true)).toMatchObject({ create: 0, update: 0 });
    expect(await f.db`select key from revision where version>1`).toHaveLength(2);
  });
});

test("a package can't grant submissions, move a collection or transplant an answer", () => {
  for (const tamper of [
    (c: any) => {
      c.extension.find((e: any) => e.url.endsWith("collection-submit")).valueCode = "signed-in-readers";
    },
    (c: any) => {
      c.extension.find((e: any) => e.url.endsWith("collection-home")).valueReference.reference = "Composition/cf-2";
    },
    (_: any, r: any) => {
      r.extension = [collectionExtension(collectionId("2", name))];
    },
    (_: any, r: any) => {
      r.extension.push(collectionExtension(collectionId("1", name)));
    },
  ]) {
    const { pkg } = fixture();
    tamper(pkg.resources[1].resource, pkg.resources[2].resource);
    expect(() => verify(pkg)).toThrow();
  }
});

describe.skipIf(!process.env.ENGINE_TEST_DB)("R155 collection conversion", () => {
  const f = searchFixture();
  test("dry-run recognizes only the exact archived prior heads, retains history and converges", async () => {
    const { pkg, pages } = fixture();
    pkg.site = "woodear";
    const old = [{ scope, resource: q }];
    for (const [i, page] of pkg.pages.entries()) {
      const grant = pkg.collections[i];
      const { extension, ...answer } = pkg.resources[2 + 2 * i].resource;
      old.push({ scope, resource: { ...answer, subject: { reference: "Composition/cf-" + page.page } } });
      const block = pageFormBlock(page.anchors[0].block);
      const prior = { form: q.id, canonical: schema.canonical, collection: grant.system, view: "answer" };
      const md = pages[i].resource.section[0].extension.find((e: any) => e.valueMarkdown);
      md.valueMarkdown = md.valueMarkdown.replace(block, "```page-form\n" + JSON.stringify(prior) + "\n```");
      page.replacement = { before: "", after: block };
    }
    await seed(f.db, [...pages, ...old]);
    const stale = structuredClone(pkg);
    stale.resources[2].resource.item[0].answer[0].valueString = "Unexpected edit";
    await expect(importForms(f.db, stale, true)).rejects.toThrow("Changed archive");
    expect(await importForms(f.db, pkg)).toMatchObject({ create: 2, update: 4 });
    expect(await f.db`select key from revision where version > 1`).toHaveLength(0);
    expect(await importForms(f.db, pkg, true)).toMatchObject({ create: 2, update: 4 });
    expect(await f.db`select key from revision where version = 1`).toHaveLength(7);
    expect(await f.db`select key from revision where version = 2`).toHaveLength(4);
    expect(await importForms(f.db, pkg)).toMatchObject({ create: 0, update: 0 });
  });
});

function answers(qr: any) {
  return new Map(qr.item.filter((x: any) => x.answer?.length).map((x: any) => [x.linkId, x.answer]));
}

function documents() {
  const { pkg, pages } = fixture();
  pkg.site = "woodear";
  const shared = documentCollection(q)!;
  const home = { ...pages[0].resource, id: "cf-5996924", section: undefined };
  for (const g of pkg.collections) g.scope = "public";
  for (const r of [...pages, ...pkg.resources]) r.scope = "public";
  const prior = structuredClone([...pages, ...pkg.resources, { scope: "public", resource: home }]);
  pkg.resources = pkg.resources.filter((r) => r.resource.resourceType !== "Basic");
  pkg.resources.push({ scope: "public", resource: shared });
  for (const [i, g] of pkg.collections.entries()) {
    g.document = { title: "Project " + g.storage };
    const qr = pkg.resources.find((r) => r.resource.identifier?.system === g.system)!.resource;
    qr.extension = [collectionExtension(shared.id)];
    qr.subject = { reference: "Composition/cf-" + g.storage, display: g.document.title };
    const page = pkg.pages[i];
    page.anchors[0].block = { view: "answer", response: "QuestionnaireResponse/" + qr.id };
    page.replacement = { before: "", after: pageFormBlock(page.anchors[0].block) };
  }
  return { pkg, pages, prior, shared };
}

test("a preferred answer never selects a page document from two completed records", () => {
  const { pkg } = documents();
  const { resource: original, scope } = pkg.resources[1];
  const extra = structuredClone(original);
  extra.id = "cfm-" + "d".repeat(32);
  extra.identifier.value = "another-entry";
  pkg.resources.push({ scope, resource: extra });
  pkg.collections[0].count++;
  pkg.collections[0].document!.preferred = original.id;
  const page = pkg.pages[0];
  page.anchors.push({ ...page.anchors[0], block: { view: "answer", response: "QuestionnaireResponse/" + extra.id } });
  expect([...verify(pkg).promotions.keys()]).toEqual(["Composition/cf-2"]);
});

test("a single public document preserves prose, history and a later edit on replay", () => {
  const { pkg, pages } = documents();
  const page = pkg.pages[0];
  const history = fixture().pkg;
  const g = history.collections[0];
  const historyId = collectionId("1", "history");
  pkg.collections.push({
    ...g,
    scope: "public",
    count: 0,
    collection: historyId,
    system: g.system.replace(g.collection, historyId),
  });
  pkg.resources.push({ scope: "public", resource: archiveCollection(historyId, 1, q) });
  const block = { view: "history" as const, collection: "Basic/" + historyId };
  page.anchors.push({ ...page.anchors[0], block });
  const historyBlock = pageFormBlock(block);
  const c = pages[0].resource;
  const md = c.section[0].extension.find((e: any) => e.valueMarkdown);
  md.valueMarkdown =
    md.valueMarkdown.replace(pageFormBlock(history.pages[0].anchors[0].block), pageFormBlock(page.anchors[0].block)) +
    "\n\n" +
    historyBlock;
  page.replacement!.after += "\n\n" + historyBlock;
  const plan = verify(pkg);
  const next = restorePage(c, page, plan);
  expect(sourceDocument(next)).toBe(page.anchors[0].block.response);
  const markdown = sectionsToMarkdown(compositionToPage(next).sections);
  for (const token of ["Before 📋", "After", historyBlock]) expect(markdown).toContain(token);
  expect(markdown).not.toContain(pageFormBlock(page.anchors[0].block));
  const working = next.contained.find((r: any) => r.id === "page-answers");
  expect(answers(working)).toEqual(answers(pkg.resources[1].resource));
  working.item[0].answer[0].valueString = "Later edit";
  expect(restorePage(next, page, plan)).toBeUndefined();
  expect(restorePage(applyData(next, null), page, plan)).toBeUndefined();
  const transplanted = { ...next, id: "cf-2" };
  expect(() => restorePage(transplanted, pkg.pages[1], plan)).toThrow("Unexpected document source");
  expect(pkg.resources[1].resource.item[0].answer[0].valueString).toBe("Synthetic value");
});

describe.skipIf(!process.env.ENGINE_TEST_DB)("document collection migration", () => {
  const f = searchFixture();
  test("preserves responses and their individual wiki pages when consolidating, then converges", async () => {
    const { pkg, prior, shared } = documents();
    await seed(f.db, prior);
    const wrong = structuredClone(pkg);
    wrong.pages[0].anchors[0].block = wrong.pages[1].anchors[0].block;
    expect(() => verify(wrong)).toThrow();
    const changed = structuredClone(pkg);
    changed.resources[1].resource.item[0].answer[0].valueString = "Changed";
    await expect(importForms(f.db, changed, true)).rejects.toThrow("Changed archive");
    expect(await importForms(f.db, pkg)).toMatchObject({ documents: 2, promote: 2 });
    expect(await importForms(f.db, pkg, true)).toMatchObject({ collections: 1, create: 1, update: 6, promote: 2 });
    expect(await importForms(f.db, pkg, true)).toMatchObject({ create: 0, update: 0 });
    expect(await f.db`select key from resource where kind='Basic' and not deleted`).toHaveLength(1);
    expect((await importForms(f.db, pkg)).promote).toBe(0);
    const reader = { actor: "visitor", epoch: "1", scopes: ["public"] };
    for (const page of pkg.pages) {
      const ref = page.anchors[0].block.response!;
      const c = await f.engine.read(reader, "Composition/cf-" + page.page);
      const qr = await f.engine.read(reader, ref);
      expect(sourceDocument(c)).toBe(ref);
      expect(answers(c.contained.find((r: any) => r.id === "page-answers"))).toEqual(answers(qr));
    }
    expect(await f.db`select key from term where code='collection' and value=${"Basic/" + shared.id}`).toHaveLength(2);
    expect(
      await f.db`select key from term where code='@form-placement' and value like 'QuestionnaireResponse/%'`,
    ).toHaveLength(2);
  });
});

describe.skipIf(!process.env.ENGINE_TEST_DB)("edited documents", () => {
  const f = searchFixture();
  test("refuses to promote over a published edit and leaves the other pages unchanged", async () => {
    const { pkg, prior } = documents();
    prior[1].resource.date = "2026-12-16T12:00:00Z";
    await seed(f.db, prior);
    await expect(importForms(f.db, pkg, true)).rejects.toThrow("mismatch on page 2");
    expect(await f.db`select key from revision where version > 1`).toHaveLength(0);
  });
});
