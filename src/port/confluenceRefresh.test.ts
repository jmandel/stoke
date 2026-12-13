import { expect, test } from "bun:test";
import { importSourceExt } from "../connectathon/model";
import { EXT } from "../model";
import { sameImportedContent as same } from "./confluenceRefresh";

const url = "https://example.org/display/TEST";
const before = "2025-12-31",
  after = "2026-01-01";
const resource = (resourceType: string, imported: string) => ({
  resourceType,
  extension: [importSourceExt({ url, imported })],
});

test("a date rollover alone leaves imported resources and source timestamps intact", () => {
  const group = (d: string) => ({
    ...resource("Group", d),
    extension: [
      { url: EXT.projectDesc, valueMarkdown: "Ported from the Confluence space [Test](" + url + ") on " + d + "." },
      ...resource("Group", d).extension,
    ],
  });
  const template = (d: string) => ({ ...resource("Composition", d), date: d + "T00:00:00Z" });
  expect(same(group(before), group(after))).toBeTrue();
  expect(same(template(before), template(after))).toBeTrue();
  expect(same(resource("Practitioner", before), resource("Practitioner", after))).toBeTrue();
  const page = (d: string) => ({
    ...template(d),
    extension: [importSourceExt({ url, imported: d, lastEdited: d + "T00:00:00Z" })],
  });
  expect(same(page(before), page(after))).toBeFalse();
  expect(same({ ...template(before), title: before }, { ...template(after), title: after })).toBeFalse();
});

test("nested text changes are edits, generated narrative and versions are ignored", () => {
  const q = (text: string) => ({ resourceType: "Questionnaire", item: [{ item: [{ text }] }] });
  expect(same(q("a"), q("b"))).toBeFalse();
  expect(same({ name: [{ text: "a" }] }, { name: [{ text: "b" }] })).toBeFalse();
  expect(
    same({ ...q("a"), text: { div: "a" }, meta: { versionId: "1" } }, { ...q("a"), text: { div: "b" } }),
  ).toBeTrue();
});
