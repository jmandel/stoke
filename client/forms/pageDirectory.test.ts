import { test, expect } from "bun:test";
import { pageTemplateId, templateFamilies } from "./pageDirectory";
import { NS } from "../../src/model";
import { EXT_PAGE } from "../../src/wiki/model";
test("template filters follow the Questionnaire canonical through version changes", () => {
  const family = templateFamilies([
    { id: "a", url: "urn:pub" },
    { id: "b", url: "urn:pub" },
    { id: "c", url: "urn:another" },
    { id: "plain" },
  ]);
  expect(family("b")).toBe(family("a"));
  expect(family("c")).not.toBe(family("a"));
  expect(family("plain")).toBe("plain");
});
test("structured pages group by their actual template, never a historical source or a common fragment", () => {
  const form = (reference: string) => ({
    url: NS + "/StructureDefinition/structured-questionnaire",
    valueReference: { reference },
  });
  const wiki = { url: EXT_PAGE.fromTemplate, valueUri: "Composition/track/_history/4" };
  expect(pageTemplateId({ extension: [wiki, form("#page-schema")] })).toBe("wiki:track");
  expect(pageTemplateId({ extension: [form("Questionnaire/request")] })).toBe("request");
  expect(
    pageTemplateId({
      extension: [
        wiki,
        {
          url: NS + "/StructureDefinition/structured-source",
          valueReference: { reference: "QuestionnaireResponse/old" },
        },
      ],
    }),
  ).toBeUndefined();
});
