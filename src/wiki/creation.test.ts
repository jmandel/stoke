import { expect, test } from "bun:test";
import { marked } from "marked";
import { creationMarkdown, creationFromPath, parseCreation, suggestedTitle } from "./creation";

const link = {
  space: "FHIRI",
  parent: "cf-108070589",
  template: "cf-tpl-41386035",
  title: "@currentDate • @spaceKey (A & B)",
};
test("a template link is readable Markdown and round-trips title punctuation", () => {
  const label = "Create [new] <page> (A & B) | *sample*";
  const md = creationMarkdown(label, link);
  expect(parseCreation(md)).toEqual({ ...link, label });
  expect(marked.parse(md)).toContain(
    'href="/pages/new?space=FHIRI&amp;parent=cf-108070589&amp;template=cf-tpl-41386035&amp;title=',
  );
  expect(marked.parse(md)).not.toContain("<page>");
});
test("only explicit local links with complete destination and template are editable as creation links", () => {
  const path = "/pages/new?space=FHIRI&parent=cf-1&template=cf-tpl-2";
  expect(creationFromPath(path)?.parent).toBe("cf-1");
  for (const x of [
    path + "&minutes",
    "/pages/new?space=FHIRI&template=cf-tpl-2",
    path + "&parent=cf-2",
    "https://example.org" + path,
    path + "/edit",
    path.replace("cf-1", ".."),
  ])
    expect(creationFromPath(x)).toBeUndefined();
});
test("tokens expand once, on opening, using the selected space and local calendar date", () => {
  expect(
    suggestedTitle("@CURRENTDATE @spaceName / @spaceKey @unknown", "2027-01-01", {
      name: "FHIR Infrastructure",
      key: "FHIRI",
    }),
  ).toBe("2027-01-01 FHIR Infrastructure / FHIRI @unknown");
});
