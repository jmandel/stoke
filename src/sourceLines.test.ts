import { describe, expect, test } from "bun:test";
import { Marked } from "marked";
import { lineForOffset, monotonic, offsetForLine, renderWithSourceLines, stripComments, type Anchor } from "./sourceLines";

// A heading at line 0, a table at line 4 that renders tall, a list at line 20, the end at line 30.
const anchors: Anchor[] = [{ line: 0, top: 0 }, { line: 4, top: 120 }, { line: 20, top: 1400 }, { line: 30, top: 1700 }];

describe("line → offset", () => {
  test("an anchor's own line is its offset", () => {
    for (const a of anchors) expect(offsetForLine(anchors, a.line)).toBe(a.top);
  });
  test("between anchors: linear, by line", () => {
    expect(offsetForLine(anchors, 2)).toBe(60);
    expect(offsetForLine(anchors, 12)).toBe(120 + (8 / 16) * 1280);
    expect(offsetForLine(anchors, 4.5)).toBeCloseTo(120 + (0.5 / 16) * 1280);
  });
  test("clamped before the first and after the last anchor", () => {
    expect(offsetForLine(anchors, -3)).toBe(0);
    expect(offsetForLine(anchors, 99)).toBe(1700);
    expect(offsetForLine([], 5)).toBe(0);
  });
  test("offset → line inverts it", () => {
    for (const line of [0, 1, 3.25, 4, 9, 19.9, 20, 27, 30]) expect(lineForOffset(anchors, offsetForLine(anchors, line))).toBeCloseTo(line, 6);
    expect(lineForOffset(anchors, -10)).toBe(0);
    expect(lineForOffset(anchors, 5000)).toBe(30);
  });
  test("two blocks at the same offset (an empty one) do not divide by zero", () => {
    const flat: Anchor[] = [{ line: 0, top: 0 }, { line: 2, top: 50 }, { line: 3, top: 50 }, { line: 6, top: 200 }];
    expect(lineForOffset(flat, 50)).toBe(3);
    expect(lineForOffset(flat, 125)).toBe(4.5);
    expect(offsetForLine(flat, 2.5)).toBe(50);
  });
  test("monotonic: sorted by line, blocks that go back up (hidden, out of flow) dropped", () => {
    expect(monotonic([{ line: 9, top: 300 }, { line: 0, top: 0 }, { line: 5, top: 0 }, { line: 3, top: 100 }, { line: 3, top: 140 }]))
      .toEqual([{ line: 0, top: 0 }, { line: 3, top: 100 }, { line: 9, top: 300 }]);
  });
});

describe("source lines in rendered Markdown", () => {
  const m = new Marked({ gfm: true, breaks: true });
  const tags = (html: string) => [...html.matchAll(/<(\w+) data-source-line="(\d+)"/g)].map((x) => `${x[1]}@${x[2]}`);
  test("each top-level block is tagged with its first line", () => {
    const md = "# Title\n\nA paragraph\nover two lines\n\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- x\n  - nested\n- y\n\n> [!NOTE]\n> hi\n\n[r]: http://example.org\n\n![img](/fhir/Binary/1) and [ref][r]\n";
    const html = renderWithSourceLines(m, md, (l) => l + 100);
    expect(tags(html)).toEqual(["h1@100", "p@102", "table@106", "ul@110", "blockquote@114", "p@119"]);
    expect(html).toContain('href="http://example.org"'); // reference definitions still apply
    expect(html.replace(/ data-source-line="\d+"/g, "")).toBe(m.parse(md) as string); // otherwise the same HTML
  });
  test("hints over several lines keep later blocks on their source lines", () => {
    const md = "# A\n<!-- a hint\nover\nthree lines -->\n## B\n\ntext <!-- one line --> more\n\n## C";
    const s = stripComments(md);
    expect(s.text).toBe("# A\n\n## B\n\ntext  more\n\n## C");
    expect(tags(renderWithSourceLines(m, s.text, s.lineOf))).toEqual(["h1@0", "h2@4", "p@6", "h2@8"]);
  });
});
