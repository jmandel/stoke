import { SQL } from "bun";
import { expect, test } from "bun:test";
import { demoDefaultTag, workspaceAccounts } from "../src/model";
import { isPageQuestionnaire } from "../src/forms/pageEligibility";
import { checkForm } from "../src/forms/tree";
import { ownerOf } from "../src/forms/model";
import { initialize, seed, Engine } from "../src/engine/store";
import { installPreviewAdmin, previewAdmin, previewForms } from "./engine-preview-admin";

test("the demo default comes only from its tag and is independent of the administrator label", () => {
  const [ordinary, unrelated, participant, admin] = workspaceAccounts([
    { id: "u-you", name: [{ text: "Demo User" }] },
    { id: "unrelated", meta: { tag: [{ system: "urn:other", code: demoDefaultTag.code }] } },
    { id: "sample", meta: { tag: [demoDefaultTag] } },
    previewAdmin,
  ]);
  expect(ordinary.demoDefault).toBeUndefined();
  expect(unrelated.demoDefault).toBeUndefined();
  expect(participant.demoDefault).toBe(true);
  expect(participant.demoAdmin).toBeUndefined();
  expect(admin.demoAdmin).toBe(true);
  expect(admin.demoDefault).toBeUndefined();
});

const url = process.env.ENGINE_TEST_DB;
test.skipIf(!url)("picker-only provisioning leaves grants alone and does not write twice", async () => {
  const name = "journey_" + crypto.randomUUID().replaceAll("-", "");
  const root = new SQL(url!);
  const dsn = new URL(url!);
  dsn.pathname = "/" + name;
  const db = new SQL(dsn.href, { max: 1 });
  try {
    await root.unsafe("create database " + name);
    await initialize(db);
    const tag = { system: "urn:example", code: "preserve" };
    await seed(db, [{ scope: "public", resource: {
      resourceType: "Practitioner", id: "u-you", name: [{ text: "Participant" }], meta: { tag: [tag] },
    }}]);
    await installPreviewAdmin(db, "stoke", true, "picker");
    expect(await db`select key from revision`).toHaveLength(1);
    for (const site of ["stoke", "woodear"]) {
      await installPreviewAdmin(db, site, false, "picker");
      const rows = await db`select key,body from revision order by key,version`;
      expect(rows).toHaveLength(3);
      expect(JSON.parse(rows[1].body)).toMatchObject({
        id: "u-you", name: [{ text: "Participant" }], meta: { versionId: "2", tag: [tag, demoDefaultTag] },
      });
      expect(JSON.parse(rows[2].body)).toMatchObject({
        resourceType: "Provenance", target: [{ reference: "Practitioner/u-you/_history/2" }],
      });
    }
  } finally {
    await db.close();
    await root.unsafe("drop database if exists " + name);
    await root.close();
  }
}, 30_000);

test("starter forms are eligible for wiki insertion and ordinary form editing", () => {
  const forms = previewForms();
  expect(new Set(forms.map(q => q.url)).size).toBe(3);
  for (const q of forms) {
    expect(q.title).toStartWith("Sample · ");
    expect(checkForm(q)).toEqual([]);
    expect(isPageQuestionnaire(q)).toBe(true);
    expect(ownerOf(q)).toBe(previewAdmin.id);
    expect(q.description).toContain("do not file an official HL7 request");
  }
});

test.skipIf(!url)("install starter forms once without updating accounts, grants or user edits", async () => {
  const name = "journey_" + crypto.randomUUID().replaceAll("-", "");
  const root = new SQL(url!);
  const dsn = new URL(url!);
  dsn.pathname = "/" + name;
  const db = new SQL(dsn.href, { max: 1 });
  try {
    await root.unsafe("create database " + name);
    await initialize(db);
    const participant = { resourceType: "Practitioner", id: "u-you", name: [{ text: "Demo User" }] };
    const edited = { ...previewForms()[0], title: "My own scope statement" };
    const legacy = {...previewForms()[1], title:"Publication request"};
    await seed(db, [participant, previewAdmin, edited, legacy].map(resource => ({ scope: "public", resource })));
    await installPreviewAdmin(db, "stoke", true, "forms");
    expect(await db`select key from revision`).toHaveLength(4);
    for (const site of ["stoke", "woodear"]) {
      await installPreviewAdmin(db, site, false, "forms");
      // Four original resources, one renamed starter, one new and one Provenance.
      expect(await db`select key from revision`).toHaveLength(7);
      const engine = new Engine(db, "http://localhost/fhir");
      const res = await engine.handle(new Request("http://localhost/fhir/Questionnaire?status=active"),
        { actor: "viewer", epoch: "1", scopes: ["public"] });
      const rows = (await res.json() as any).entry.map((e: any) => e.resource);
      expect(rows).toHaveLength(3);
      expect(rows.every(isPageQuestionnaire)).toBe(true);
      expect(rows.find((q: any) => q.id === legacy.id).title).toBe("Sample · Publication request");
      expect(rows.find((q: any) => q.id === edited.id).title).toBe(edited.title);
    }
  } finally {
    await db.close();
    await root.unsafe("drop database if exists " + name);
    await root.close();
  }
}, 30_000);
