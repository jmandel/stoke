import { expect, test } from "bun:test";
import { Compartment, EditorState } from "@codemirror/state";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { issueKey, linkDestination, lineStyle, toggleInline } from "./format";
import { visualProjection } from "./visual";

test("visual/source switches leave document, selection and unknown blocks untouched", () => {
  const doc = "## Next\n\n- [ ] @alex Call\n\n![[Policy#Default]]\n\n```issues\nshow summary\n```\n\n```other\n## Never a heading\n```\n\n<!-- html -->\n\n| A |\n| -- |\n| a |\n";
  const c = new Compartment();
  let state = EditorState.create({ doc, selection: { anchor: 3, head: 7 }, extensions: [markdown({ base: markdownLanguage }), c.of([])] });
  for (const ext of [visualProjection(() => {}), []]) {
    const t = state.update({ effects: c.reconfigure(ext) });
    expect(t.docChanged).toBe(false);
    expect(t.state.doc.toString()).toBe(doc);
    expect(t.state.selection.eq(state.selection)).toBe(true);
    state = t.state;
  }
});
test("toolbar toggles emphasis reversibly and formats only selected lines", () => {
  let s = EditorState.create({ doc: "Hello\nworld", selection: { anchor: 0, head: 5 } });
  s = s.update(toggleInline(s, "**")).state;
  expect(s.doc.toString()).toBe("**Hello**\nworld");
  s = s.update(toggleInline(s, "**")).state;
  expect(s.doc.toString()).toBe("Hello\nworld");
  s = s.update(lineStyle(s, "## ")).state;
  expect(s.doc.toString()).toBe("## Hello\nworld");
  expect(s.selection.main.from).toBe(3);
  expect(s.selection.main.to).toBe(8);
});
test("issue links and search links stay distinct", () => {
  expect(issueKey("https://jira.hl7.org/browse/FHIR-123")).toBe("FHIR-123");
  expect(issueKey("/browse/TASK-123")).toBe("TASK-123");
  expect(issueKey("https://jira.hl7.org/issues/?jql=project%3DFHIR")).toBeUndefined();
});

test("inserted and pasted links use safe Markdown destinations even in table cells", () => {
  expect(linkDestination("/browse/FHIR-60100")).toBe("/browse/FHIR-60100");
  expect(linkDestination("https://example.org/(a|b)?q=1&x=2")).toBe("https://example.org/%28a%7Cb%29?q=1&x=2");
  expect(linkDestination("mailto:scribe@example.org")).toBe("mailto:scribe@example.org");
  for (const href of ["//example.org", "/\\example.org", "data:text/plain,html", "javascript:alert(1)", "/a\nb"]) {
    expect(linkDestination(href)).toBeUndefined();
  }
});

import { codeBlock, indentJson, jsonDocument } from "./format";
test("FHIR JSON formatting preserves numeric tokens and string escapes", () => {
  const source = String.raw`{"value":1.00,"id":9007199254740993,"text":"test \"a,b\" }","items":[{},[]]}`;
  expect(jsonDocument(source)).toBe(true);
  expect(indentJson(source)).toBe(String.raw`{
  "value": 1.00,
  "id": 9007199254740993,
  "text": "test \"a,b\" }",
  "items": [
    {},
    []
  ]
}`);
  expect(jsonDocument("[link](/pages/test)")).toBe(false);
  expect(jsonDocument('{"invalid"}')).toBe(false);
  expect(() => indentJson("[1,]")).toThrow();
  expect(codeBlock("  foo\n```\nbar\n","markdown")).toBe("````markdown\n  foo\n```\nbar\n````");
});
