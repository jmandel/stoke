// bun test src/wiki
import { describe, expect, test } from "bun:test";
import {
  compositionToPage, draftComposition, draftIdOf, isDraft, listItems, markdownToSections, narrative, pageComposition, publishedFrom,
  sectionsToMarkdown, stripHints, withNarrative, EXT_PAGE,
} from "./model";

const MD = `A short summary.

## Links

- [Spec](https://example.org/spec)
- Kickoff Dec 9, 2026 ([Join](https://zoom.example/1))

## Description

What it is.

\`\`\`
## not a heading
### nor this
\`\`\`

## Roles

<!-- One ### per role -->

### Client

Reads things.

### Server

## Scenarios

### Read

**Action:** read

## Notes

### A sub-heading that stays text

Body.
`;

describe("Markdown <-> sections", () => {
  const s = markdownToSections(MD);
  test("intro, ## sections with codes from their headings, ### entries under Roles and Scenarios", () => {
    expect(s.map((x) => [x.title, x.code])).toEqual([[undefined, "summary"], ["Links", "links"], ["Description", "description"], ["Roles", "roles"], ["Scenarios", "scenarios"], ["Notes", undefined]]);
    expect(s[3].sections!.map((x) => [x.title, x.code, x.markdown])).toEqual([["Client", "role", "Reads things."], ["Server", "role", ""]]);
    expect(s[3].markdown).toBe("<!-- One ### per role -->");
    expect(s[4].sections![0].markdown).toBe("**Action:** read");
  });
  test("headings inside fenced code are text; ### elsewhere stays in the section", () => {
    expect(s[2].markdown).toContain("## not a heading");
    expect(s[5].sections).toBeUndefined();
    expect(s[5].markdown).toContain("### A sub-heading that stays text");
  });
  test("round trip", () => {
    expect(sectionsToMarkdown(s)).toBe(MD);
    expect(markdownToSections(sectionsToMarkdown(s))).toEqual(s);
  });
  test("heading codes are case-insensitive; text with no headings is one summary", () => {
    expect(markdownToSections("## ROLES\n### x")[0].code).toBe("roles");
    expect(markdownToSections("## PROPERTIES\nx")[0].code).toBe("properties");
    expect(markdownToSections("just text")).toEqual([{ code: "summary", markdown: "just text" }]);
    expect(markdownToSections("")).toEqual([]);
  });
  test("hints are stripped for display", () => {
    expect(stripHints("a\n<!-- hint -->\nb")).toBe("a\nb");
    expect(stripHints("<!-- multi\nline -->")).toBe("");
  });
  test("list items with indented details", () => {
    expect(listItems("- 2026-12-09: Kickoff\n  - For: leads\n- Not dated: X")).toEqual([{ text: "2026-12-09: Kickoff", more: "- For: leads" }, { text: "Not dated: X", more: "" }]);
  });
});

describe("Composition", () => {
  const c = pageComposition({ id: "p1", title: "Page <1>", space: "g1", sections: markdownToSections(MD), author: "u-a", parent: "p0", order: 2, fromTemplate: "Composition/t/_history/3" });
  test("blank pages and drafts omit empty FHIR sections, including after clearing the last paragraph", () => {
    const blank = { title: "Blank", sections: [] };
    const page = pageComposition({ ...blank, id: "blank", space: "g1" });
    const draft = draftComposition(page, blank);
    const emptied = draftComposition(c, { ...blank, sections: [{ markdown: "  " }] });
    for (const resource of [page, draft, emptied, publishedFrom(c, emptied, "u-a")]) {
      expect(resource).not.toHaveProperty("section");
      expect(resource.text.div).toContain("Blank");
      expect(compositionToPage(resource).sections).toEqual([]);
    }
    expect(c.section.length).toBeGreaterThan(0);
  });
  test("a page: type, subject, author, attester, extensions; sections carry Markdown and a narrative", () => {
    expect(c.status).toBe("final");
    expect(c.subject.reference).toBe("Group/g1");
    expect(c.author).toEqual([{ reference: "Practitioner/u-a" }]);
    expect(c.attester[0].party.reference).toBe("Practitioner/u-a");
    // The page's narrative is the whole page as escaped text (for _text): title, headings, paragraphs; no HTML from the Markdown.
    expect(c.text.div.startsWith('<div xmlns="http://www.w3.org/1999/xhtml"><h1>Page &lt;1&gt;</h1><p>A short summary.</p><h2>Links</h2><p>- [Spec](https://example.org/spec)')).toBe(true);
    expect(c.text.div).toContain("<h2>Roles</h2>");
    expect(c.text.div).toContain("<h3>Server</h3>");
    expect(c.text.div).toContain("Reads things.");
    expect(c.text.div).not.toContain("One ###");
    const roles = c.section[3];
    expect(roles.section[0].extension[0]).toEqual({ url: EXT_PAGE.markdown, valueMarkdown: "Reads things." });
    // An empty section has no Markdown extension (FHIR has no empty strings) but still a narrative (cmp-1).
    expect(roles.section[1].extension).toBeUndefined();
    expect(roles.section[1].text.div).toContain("<p>Server</p>");
    // Hints never reach the narrative.
    expect(roles.text.div).not.toContain("One ###");
    const p = compositionToPage(c);
    expect([p.parent, p.order, p.fromTemplate, p.publishedBy, p.space]).toEqual(["p0", 2, "Composition/t/_history/3", "u-a", "g1"]);
    expect(sectionsToMarkdown(p.sections)).toBe(MD);
  });
  test("narrative escapes and drops XML-invalid characters", () => {
    expect(narrative("a & b \u0001 <c>", "")).toEqual({ status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>a &amp; b  &lt;c&gt;</p></div>' });
    expect(narrative("", "").div).toContain("(empty)");
  });
  test("a draft, then publishing it", () => {
    const page = { ...c, meta: { versionId: "4" } };
    const d = draftComposition(page, { title: "New title", sections: markdownToSections("New text\n\n## Roles\n\n### Only"), parent: undefined });
    expect(d.id).toBe(draftIdOf("p1"));
    expect(isDraft(d)).toBe(true);
    expect(d.status).toBe("preliminary");
    expect(d.attester).toBeUndefined();
    expect(compositionToPage(d).parent).toBeUndefined();
    // The draft's own narrative is one line (search shows published pages only); its sections keep theirs.
    expect(d.text.div).not.toContain("New text");
    expect(d.text.div).toContain("Unpublished draft");
    expect(JSON.stringify(d.section)).toContain("New text");
    const stored = { ...d, author: [{ reference: "Practitioner/u-b" }, { reference: "Practitioner/u-c" }], meta: { versionId: "2" } };
    const next = publishedFrom(page, stored, "u-c", "2026-12-11T10:00:00Z");
    expect(next.id).toBe("p1");
    expect(next.status).toBe("amended");
    expect(isDraft(next)).toBe(false);
    expect(next.title).toBe("New title");
    expect(next.author.map((a: any) => a.reference)).toEqual(["Practitioner/u-a", "Practitioner/u-b", "Practitioner/u-c"]);
    expect(next.attester).toEqual([{ mode: "official", time: "2026-12-11T10:00:00Z", party: { reference: "Practitioner/u-c" } }]);
    expect(sectionsToMarkdown(compositionToPage(next).sections)).toBe("New text\n\n## Roles\n\n### Only\n");
    expect(next.extension.find((e: any) => e.url === EXT_PAGE.fromTemplate)).toBeTruthy();
    expect(next.meta).toBeUndefined();
    // The published page gets the whole-page narrative again (for full-text search).
    expect(withNarrative(next).text.div).toContain("New text");
  });
  test("withNarrative regenerates every section's text from its Markdown", () => {
    const tampered = { ...c, section: [{ ...c.section[0], text: { status: "generated", div: "<div>bad</div>" } }] };
    expect(withNarrative(tampered).section[0].text.div).toContain("A short summary.");
  });
});

test("published changes name a single edition and preserve imported section metadata", () => {
  const page = pageComposition({ id: "sample", title: "Review", space: "demo", sections: markdownToSections("## C#\n\nNotes\n\n## Agenda\n\nNext") });
  const extra = { url: "https://example.org/annotation", valueString: "opaque" };
  page.section[0].id = "stable-anchor";
  page.section[0].extension.push(extra);
  const edited = draftComposition(page, { title: "Review", sections: markdownToSections("## C#\n\nMore notes\n\n## Agenda\n\nNext") });
  const version = publishedFrom(page, edited, "u", undefined, " Added details ");
  expect(version.section[0].title).toBe("C#");
  expect(version.section[0].id).toBe("stable-anchor");
  expect(version.section[0].extension).toContainEqual(extra);
  expect(compositionToPage(version).changeSummary).toBe("Added details");
  expect(compositionToPage(publishedFrom(version, edited, "u")).changeSummary).toBeUndefined();
  expect(() => draftComposition(page, { title: "Review", sections: markdownToSections("## Agenda\n\nNext") })).toThrow("extra FHIR metadata");
});
