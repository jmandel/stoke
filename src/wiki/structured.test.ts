import { test, expect } from "bun:test";
import { editDraft } from "../live/server/draftEdit";
import { igTemplate } from "./igProposal";
import { draftComposition, pageComposition, publishedFrom, compositionToPage, sectionsToMarkdown } from "./model";
import { pageFormBlock } from "./pageForm";
import {
  structuredContent,
  structuredTemplate,
  readableDocument,
  editorMarkdown,
  promoteDocument,
  dataOn,
  sourceDocument,
} from "./structured";
import { verifyDocument } from "./structuredWrite";

function proposal() {
  const template = {
    ...pageComposition({
      id: igTemplate,
      title: "Proposal",
      space: "FHIR",
      type: "wiki-template",
      sections: [
        { title: "Scope", markdown: "" },
        { title: "Proposed IG Title:", markdown: "" },
      ],
    }),
    meta: { versionId: "2" },
  };
  const page = {
    ...pageComposition({
      id: "project",
      title: "Proposal",
      space: "FHIR",
      sections: [],
      fromTemplate: "Composition/" + igTemplate + "/_history/2",
    }),
    meta: { versionId: "1" },
  };
  const draft = {
    ...draftComposition(page, {
      title: "Cardiology",
      ...structuredTemplate(compositionToPage(template), "Cardiology")!,
    }),
    meta: { versionId: "1" },
  };
  return { template, page, draft };
}
test("IG templates pin an editable schema, with the chosen title as an answer", async () => {
  const { template, page, draft } = proposal();
  const read = async () => template;
  await verifyDocument(draft, page, undefined, read);
  const published = publishedFrom(page, draft, "sam");
  expect(dataOn(published)?.qr.status).toBe("completed");
  expect(dataOn(published)?.qr.item[1].answer[0].valueString).toBe("Cardiology");
  expect(dataOn(published)?.schema.version).toBe("2");
  await verifyDocument(published, page, page, read);
  const changed = structuredClone(draft);
  changed.contained[0].item[1].answer[0].valueString = "other";
  await expect(verifyDocument(changed, page, draft, read)).rejects.toThrow("differ");
  changed.contained[1].item.pop();
  await expect(verifyDocument(changed, page, draft, read)).rejects.toThrow("template");
});
test("an agent fills an empty field with a shared-draft revision, leaving the other answer intact", async () => {
  const { page, draft } = proposal();
  let written: any;
  const call = (params?: Record<string, string>) =>
    editDraft(
      { liveDraft: () => undefined } as any,
      {} as any,
      { page, draft, name: "sam" },
      params &&
        JSON.stringify({
          resourceType: "Parameters",
          parameter: Object.entries(params).map(([name, valueString]) => ({ name, valueString })),
        }),
      async (body) => {
        written = body;
        return Response.json(body);
      },
    );
  const r = (await (await call()).json()) as any;
  const revision = r.parameter.find((v: any) => v.name === "revision").valueString;
  await call({ revision, linkId: "section-1", replace: "**Example**\n\nAnother paragraph" });
  expect(dataOn(written)?.qr.item[0].answer[0].valueString).toContain("Another paragraph");
  expect(dataOn(written)?.qr.item[1].answer[0].valueString).toBe("Cardiology");
  await expect(call({ revision, linkId: "section-2", replace: "Other" })).rejects.toThrow();
  await expect(call({ revision, find: "<!-- /stoke-document -->", replace: "Other" })).rejects.toThrow();
});
test("document projection preserves context, false, rich answers, repeats and a history block through conversion", async () => {
  const q = {
    resourceType: "Questionnaire",
    id: "cfm-doc",
    url: "https://example.org/q",
    version: "1",
    status: "retired",
    item: [
      { linkId: "details", type: "text", text: "Description" },
      { linkId: "ready", type: "boolean", text: "Ready" },
      { linkId: "parts", type: "url", text: "Parts", repeats: true },
    ],
  };
  const qr = {
    id: "cfm-record",
    questionnaire: q.url + "|1",
    item: [
      { linkId: "details", answer: [{ valueString: "**Bold**\n\n## Goal\n\nText" }] },
      { linkId: "ready", answer: [{ valueBoolean: false }] },
      { linkId: "parts", answer: [{ valueUri: "https://a.example.org" }, { valueUri: "https://b.example.org" }] },
    ],
  };
  const original = pageComposition({
    id: "one",
    space: "FHIR",
    title: "Report",
    sections: [
      {
        markdown:
          "Note\n\n" + pageFormBlock({ view: "answer", response: "QuestionnaireResponse/" + qr.id }) + "\n\nHistory",
      },
    ],
  });
  const page = promoteDocument(original, q, qr);
  const wire = editorMarkdown(compositionToPage(page));
  const saved = draftComposition(page, { title: "Report", ...structuredContent(wire.replace("**Bold**", "**New**")) });
  await verifyDocument(saved, page, undefined, async () => q);
  const converted = draftComposition(
    page,
    { title: "Report", ...structuredContent(readableDocument(editorMarkdown(compositionToPage(saved)))) },
    saved,
  );
  const published = publishedFrom(page, converted, "sam");
  await verifyDocument(published, page, page, async () => q);
  const text = sectionsToMarkdown(compositionToPage(published).sections);
  for (const content of ["Note", "**New**", "## Goal", "No", "https://b.example.org", "History"])
    expect(text).toContain(content);
  expect(text).not.toContain("stoke-document");
  expect(dataOn(published)).toBeUndefined();
  expect(sourceDocument(published)).toBe("QuestionnaireResponse/" + qr.id);
  expect(dataOn(page)?.qr.item[0].answer[0].valueString).toContain("**Bold**");
});

test("native Y.Map('fields') + nested Y.Text round-trips arbitrary prose including literal stoke-field comments", async () => {
  const Y = await import("yjs");
  const { seedStructuredDoc, readStructuredDoc, setStructuredField, structuredDocToContent } = await import("./structuredDoc");
  const { template, draft } = proposal();
  const initial = dataOn(draft)!;
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  seedStructuredDoc(docA, initial, { before: "Intro\n\n", after: "\n\nFooter" });
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

  // Concurrent edits across two peers, including literal HTML comment markers that used to crash!
  const proseA = docA.getMap("fields").get("section-1") as InstanceType<typeof Y.Text>;
  proseA.insert(0, "Example <!-- stoke-field {\"linkId\":\"injected\"} --> prose");
  setStructuredField(docB, "section-2", "Updated IG Title");

  // Sync bidirectionally as pure binary Yjs updates
  Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA)));
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB)));

  const readA = readStructuredDoc(docA)!;
  const readB = readStructuredDoc(docB)!;
  expect(readA.data.qr.item[0].answer[0].valueString).toBe('Example <!-- stoke-field {"linkId":"injected"} --> prose');
  expect(readA.data.qr.item[1].answer[0].valueString).toBe("Updated IG Title");
  expect(readB.data.qr.item).toEqual(readA.data.qr.item);
  const projected = structuredDocToContent(docA);
  expect(projected.structured?.qr.item[1].answer[0].valueString).toBe("Updated IG Title");
  expect(template.id).toBeTruthy();
  docA.destroy();
  docB.destroy();
});
