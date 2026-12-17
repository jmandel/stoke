import { expect, test } from "bun:test";
import { compositionToPage, markdownToSections, pageComposition, sectionsToMarkdown } from "../../src/wiki/model";
import { pageFormBlock, type PageFormBlock } from "../../src/wiki/pageForm";
import { restoreForms } from "./restore";

const hint =
  "<!-- Ported from Confluence https://confluence.hl7.org/spaces/G/pages/1 (version 4, last edited by Test on 2021-01-01). Port: lossy: macro:confiform (dropped); table (exact) -->";
const placeholder = '*(Form "legacy" was not ported: it needs a Stoke form.)*';
const block = (view: PageFormBlock["view"]) => ({
  view,
  collection: "Basic/" + view,
});
const answer = block("answer"),
  history = block("history"),
  register = block("register");
const md = (...parts: string[]) => parts.filter(Boolean).join("\n\n");
const properties = "## Properties\n\n- Labels: preserved";
function stored(content: string) {
  return {
    ...pageComposition({
      id: "cf-1",
      author: "u-importer",
      space: "g",
      title: "Example",
      sections: markdownToSections(md(hint, content, properties)),
    }),
    meta: { versionId: "1" },
  };
}
function source(before: string, after: string, ...blocks: PageFormBlock[]) {
  return {
    page: 1,
    version: 4,
    xmlSha256: "abc",
    replacement: { before, after },
    anchors: blocks.map((block, i) => ({ block, id: "m" + i, macro: "confiform", start: i, end: i + 1 })),
  };
}
const content = (c: any) => sectionsToMarkdown(compositionToPage(c).sections);
test("restores a page form under its heading, preserves resolved links and FHIR metadata", () => {
  const original = "Read [the page](https://example.org/elsewhere).";
  const mapped = "Read [[Elsewhere]].";
  const heading = "## Instructions";
  const c = stored(md(heading, original, placeholder).replace(original, mapped));
  c.section[1].extension.push({ url: "urn:other", valueString: "keep" });
  const page = source(md(heading, original, placeholder), md(heading, original, pageFormBlock(answer)), answer);
  const out = restoreForms(c, page);
  expect(content(out)).toContain(md(heading, mapped, pageFormBlock(answer), properties));
  expect(content(c)).toContain(placeholder);
  expect(content(out)).not.toContain("dropped");
  expect(out.text.div).not.toContain("was not ported");
  expect(out.section[1].extension.at(-1)).toEqual(c.section[1].extension.at(-1));
  expect(out.author).toEqual(c.author);
  expect(out.meta).toBeUndefined();
  expect(restoreForms(out, page)).toBeUndefined();
});
test("a partially restored project gains its history exactly once", () => {
  const text = "Project 23";
  const expected = md(text, pageFormBlock(answer), pageFormBlock(history));
  const page = source(text, expected, answer, history);
  const out = restoreForms(stored(md(text, pageFormBlock(answer))), page);
  expect(content(out)).toContain(expected);
  expect(restoreForms(out, page)).toBeUndefined();
});
test("registration moves below a table with the generated cell reference intact", () => {
  const table = "| Label | Link |\n| --- | --- |\n| Registration |   |";
  const expected = md(table.replace("   ", " See list 1 below "), "**List 1**", pageFormBlock(register));
  const out = restoreForms(stored(table), source(table, expected, register));
  expect(content(out)).toContain(expected);
});
test("reject unrelated replacement prose, changed layout and unexpected existing forms", () => {
  const page = source(placeholder, pageFormBlock(answer), answer);
  expect(() => restoreForms(stored(placeholder), source("Unrelated", pageFormBlock(answer), answer))).toThrow(
    "changed since import",
  );
  expect(() => restoreForms(stored(md("## Surprise", placeholder)), page)).toThrow("layout changed");
  expect(() => restoreForms(stored(pageFormBlock(history)), page)).toThrow("unexpected");
});
