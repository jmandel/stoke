import { expect, test } from "bun:test";
import { collectionResource, collectionExtension, documentCollectionSystem } from "../../src/forms/collection";
import { markdownToSections, pageComposition } from "../../src/wiki/model";
import { pageFormBlock } from "../../src/wiki/pageForm";
import { NS } from "../../src/model";
import { archiveRecordLabel } from "./archiveValue";
import { scheduleExtension } from "../../src/connectathon/schedule";
import { historyPath, loadCollections, placementRows } from "./collections";

test("template index projects direct links only for grouped documents, without fetching answer bodies", async () => {
  const questionnaire = "urn:publication|1";
  const collection = collectionResource({
    id: "publication",
    title: "Publication requests",
    questionnaire,
    home: "publishing",
    status: "closed",
    submit: "disabled",
    visibility: "readers",
    amend: "disabled",
  });
  const response = {
    resourceType: "QuestionnaireResponse",
    id: "r1",
    authored: "2026-04-12",
    status: "completed",
    extension: [collectionExtension(collection.id)],
    subject: { reference: "Composition/request-1", display: "Publication of an implementation guide" },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  const original = globalThis.fetch;
  let calls = 0;
  try {
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://example.org") });
    globalThis.fetch = (async (url: URL) => {
      calls++;
      expect(url.pathname).toBe("/fhir/Basic");
      expect(url.searchParams.get("collection-questionnaire")).toBe(questionnaire);
      expect(url.searchParams.get("_revinclude")).toBe("QuestionnaireResponse:collection");
      const projection = url.searchParams.get("_elements");
      expect(projection).toContain("QuestionnaireResponse.subject");
      expect(projection).toContain("Basic.identifier");
      expect(projection).toContain("Basic.subject");
      expect(projection).not.toContain("item");
      return Response.json({
        entry: [
          response,
          { ...response, id: "draft", status: "in-progress" },
          { ...collection, identifier: [{ system: documentCollectionSystem, value: "publication-request" }] },
          { ...response, id: "r2", authored: "2026-10-12", status: "amended" },
          { ...collection, id: "other" },
          {
            ...collection,
            id: "history",
            subject: { reference: "Composition/publishing" },
            identifier: [{ system: documentCollectionSystem, value: "changes" }],
          },
          {
            ...collection,
            id: "event",
            extension: [...collection.extension, scheduleExtension({ event: "cf-42", tracks: {} })],
          },
          { ...response, id: "ordinary", extension: [collectionExtension("other")] },
        ].map((resource) => ({ resource })),
      });
    }) as typeof fetch;
    const [docs, other, history, event] = await loadCollections(
      new AbortController().signal,
      undefined,
      questionnaire,
    );
    expect(calls).toBe(1);
    expect(docs.count).toBe(2);
    expect(docs.documents?.map((row) => row.id)).toEqual(["r2", "r1"]);
    expect(docs.documents?.[0].subject.display).toBe(response.subject.display);
    expect(other.count).toBe(1);
    expect(other.documents).toBeUndefined();
    expect(docs.historyPage).toBe(false);
    expect(other.historyPage).toBe(false);
    expect(history.documentArchive).toBe(true);
    expect(history.documents).toBeUndefined();
    expect(history.historyPage).toBe(true);
    expect(historyPath({ id: history.home, title: "Project scope" })).toBe(
      "/p/project-scope/publishing?activity=history",
    );
    expect(event.event).toBe("cf-42");
    expect(other.event).toBeUndefined();
  } finally {
    globalThis.fetch = original;
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("Where used keeps a structured page and its history in their own collections", () => {
  const source = "QuestionnaireResponse/published";
  const history = pageFormBlock({ collection: "Basic/history", view: "history" });
  const c = pageComposition({
    id: "cf-42",
    title: "A document",
    space: "example",
    sections: markdownToSections(history),
  });
  c.extension = [{ url: NS + "/StructureDefinition/structured-source", valueReference: { reference: source } }];
  expect(placementRows(c, "requests", new Set([source]))).toEqual([
    { view: "document", title: "A document", response: source, to: "/p/a-document/42" },
  ]);
  const rows = placementRows(c, "history", new Set());
  expect(rows).toHaveLength(1);
  expect(rows[0].view).toBe("history");
  expect(rows[0].to).toStartWith("/p/a-document/42#");
  expect(placementRows(c, "requests", new Set(["QuestionnaireResponse/another"]))).toEqual([]);
});

test("collection links use readable record labels without promoting contact data to a title", () => {
  const label = (values: Record<string, string>) =>
    archiveRecordLabel(new Map(Object.entries(values).map(([key, valueString]) => [key, [{ valueString }]])));
  expect(label({ question: '<a href="https://example.org" title="Homepage"> Tool &amp; Guide </a>' })).toBe(
    "Tool & Guide",
  );
  expect(label({ question: "Tool name", answer: "Functional area" })).toBe("Tool name");
  expect(label({ fname: "Alex", lname: "Smith", email: "private@example.org" })).toBe("Alex Smith");
  expect(label({ fname: "REDACTED", organization: "Example Co." })).toBe("Example Co.");
  expect(label({ email: "private@example.org", question: '<a href=""> </a>' })).toBe("View response");
});
